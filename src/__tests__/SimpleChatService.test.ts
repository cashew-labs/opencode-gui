import { describe, it, expect } from "vitest";
import { buildMentionItems } from "../webview/utils/mentionSuggestion";
import {
  parseChatCompletionChunk,
  splitSseData,
  resolveWorkspacePath,
  matchesPermissionPattern,
  resolvePermissionEffect,
  parseGitStatus,
  applyNumstat,
  truncateOutput,
  compressImageDataUrl,
  extractChunkImages,
  extractMessageImages,
  chatImageFromDataUrl,
  decodeBase64Bytes,
  encodeBase64Bytes,
  resolveFileKind,
  mimeForExtension,
  encodeUtf8Bytes,
  buildPdfBytes,
  buildZipBytes,
  trimExchangeMessages,
  verbosityDirective,
  stripDiffHeaders,
  SimpleChatService,
  DEFAULT_PERMISSIONS,
  EXCHANGE_TEXT_LIMIT,
  EXCHANGE_MESSAGE_LIMIT,
  type PermissionRule,
  type SimpleChatHostMessage,
  type SimpleChatPlatform,
} from "../SimpleChatService";

describe("parseChatCompletionChunk", () => {
  it("extracts content deltas", () => {
    const chunk = JSON.stringify({
      choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }],
    });
    expect(parseChatCompletionChunk(chunk)).toEqual({ content: "hello" });
  });

  it("extracts reasoning_content deltas", () => {
    const chunk = JSON.stringify({
      choices: [{ index: 0, delta: { reasoning_content: "thinking" }, finish_reason: null }],
    });
    expect(parseChatCompletionChunk(chunk)).toEqual({ reasoning: "thinking" });
  });

  it("extracts finish reasons", () => {
    const chunk = JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    });
    expect(parseChatCompletionChunk(chunk)).toEqual({ finishReason: "tool_calls" });
  });

  it("accumulates streamed tool-call arguments", () => {
    const chunk = JSON.stringify({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "read_file", arguments: '{"path":"a' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
    expect(parseChatCompletionChunk(chunk)).toEqual({
      toolCalls: [
        { index: 0, id: "call_1", name: "read_file", argumentsDelta: '{"path":"a' },
      ],
    });
  });

  it("returns null for [DONE], keep-alives, and malformed JSON", () => {
    expect(parseChatCompletionChunk("[DONE]")).toBeNull();
    expect(parseChatCompletionChunk("")).toBeNull();
    expect(parseChatCompletionChunk("   ")).toBeNull();
    expect(parseChatCompletionChunk("{not json")).toBeNull();
  });

  it("returns null for chunks with no usable delta", () => {
    const chunk = JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: null }] });
    expect(parseChatCompletionChunk(chunk)).toBeNull();
  });

  it("returns null when there are no choices", () => {
    expect(parseChatCompletionChunk(JSON.stringify({ id: "x" }))).toBeNull();
  });
});

describe("splitSseData", () => {
  it("splits complete data lines and keeps the remainder", () => {
    const { payloads, rest } = splitSseData(
      'data: {"a":1}\n\ndata: {"b":2}\n\ndata: {"c":',
    );
    // The trailing partial line has no newline yet, so it stays in the buffer.
    expect(payloads).toEqual(['{"a":1}', '{"b":2}']);
    expect(rest).toBe('data: {"c":');
  });

  it("emits a data line once its newline arrives", () => {
    const first = splitSseData('data: {"c":');
    expect(first.payloads).toEqual([]);
    const second = splitSseData(`${first.rest}}\n`);
    expect(second.payloads).toEqual(['{"c":}']);
    expect(second.rest).toBe("");
  });

  it("ignores comment lines and heartbeats", () => {
    const { payloads } = splitSseData(": heartbeat\ndata: {\"a\":1}\n");
    expect(payloads).toEqual(['{"a":1}']);
  });

  it("strips carriage returns", () => {
    const { payloads } = splitSseData('data: {"a":1}\r\n');
    expect(payloads).toEqual(['{"a":1}']);
  });
});

/** POSIX path host so the pure path tests do not depend on the OS separator. */
const posixPaths = {
  isAbsolute: (target: string) => target.startsWith("/"),
  normalize: (target: string) => {
    const absolute = target.startsWith("/");
    const stack: string[] = [];
    for (const part of target.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") stack.pop();
      else stack.push(part);
    }
    return `${absolute ? "/" : ""}${stack.join("/")}`;
  },
  resolve: (...parts: string[]) => {
    let absolute = false;
    const stack: string[] = [];
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith("/")) {
        absolute = true;
        stack.length = 0;
      }
      for (const segment of part.split("/")) {
        if (!segment || segment === ".") continue;
        if (segment === "..") stack.pop();
        else stack.push(segment);
      }
    }
    return `${absolute ? "/" : ""}${stack.join("/")}`;
  },
  relative: (from: string, to: string) => {
    const a = from.split("/").filter(Boolean);
    const b = to.split("/").filter(Boolean);
    let common = 0;
    while (common < a.length && common < b.length && a[common] === b[common]) common++;
    return [...Array(a.length - common).fill(".."), ...b.slice(common)].join("/");
  },
  dirname: (target: string) => target.split("/").slice(0, -1).join("/"),
  join: (...parts: string[]) => parts.join("/"),
  sep: "/",
  platform: "darwin",
  cwd: () => "/",
};

describe("resolveWorkspacePath", () => {
  const root = "/ws/project";

  it("resolves relative paths inside the workspace", () => {
    expect(resolveWorkspacePath(posixPaths, root, "src/a.ts")).toBe("/ws/project/src/a.ts");
  });

  it("resolves absolute paths inside the workspace", () => {
    expect(resolveWorkspacePath(posixPaths, root, "/ws/project/src/a.ts")).toBe("/ws/project/src/a.ts");
  });

  it("accepts the workspace root itself", () => {
    expect(resolveWorkspacePath(posixPaths, root, ".")).toBe("/ws/project");
  });

  it("rejects paths that escape the workspace", () => {
    expect(resolveWorkspacePath(posixPaths, root, "../outside.ts")).toBeNull();
    expect(resolveWorkspacePath(posixPaths, root, "/elsewhere/a.ts")).toBeNull();
  });

  it("rejects a sibling directory with a shared prefix", () => {
    expect(resolveWorkspacePath(posixPaths, "/ws/project", "/ws/project-old/a.ts")).toBeNull();
  });

  it("rejects empty targets", () => {
    expect(resolveWorkspacePath(posixPaths, root, "")).toBeNull();
  });
});

describe("matchesPermissionPattern", () => {
  it("matches everything with *", () => {
    expect(matchesPermissionPattern("*", "anything/at/all")).toBe(true);
  });

  it("matches exact patterns", () => {
    expect(matchesPermissionPattern("src/a.ts", "src/a.ts")).toBe(true);
    expect(matchesPermissionPattern("src/a.ts", "src/b.ts")).toBe(false);
  });

  it("matches trailing-star prefixes", () => {
    expect(matchesPermissionPattern("src/*", "src/a.ts")).toBe(true);
    expect(matchesPermissionPattern("src/*", "lib/a.ts")).toBe(false);
  });
});

describe("resolvePermissionEffect", () => {
  it("falls back to ask when no rule matches", () => {
    expect(resolvePermissionEffect([], "shell", "ls")).toBe("ask");
  });

  it("honours allow rules", () => {
    const rules: PermissionRule[] = [{ tool: "read_file", pattern: "*", effect: "allow" }];
    expect(resolvePermissionEffect(rules, "read_file", "a.ts")).toBe("allow");
  });

  it("deny wins over allow", () => {
    const rules: PermissionRule[] = [
      { tool: "shell", pattern: "*", effect: "allow" },
      { tool: "shell", pattern: "rm *", effect: "deny" },
    ];
    expect(resolvePermissionEffect(rules, "shell", "rm -rf x")).toBe("deny");
    expect(resolvePermissionEffect(rules, "shell", "ls")).toBe("allow");
  });

  it("ask wins over allow", () => {
    const rules: PermissionRule[] = [
      { tool: "write_file", pattern: "*", effect: "allow" },
      { tool: "write_file", pattern: "src/*", effect: "ask" },
    ];
    expect(resolvePermissionEffect(rules, "write_file", "src/a.ts")).toBe("ask");
  });

  it("ignores rules for other tools", () => {
    const rules: PermissionRule[] = [{ tool: "read_file", pattern: "*", effect: "allow" }];
    expect(resolvePermissionEffect(rules, "write_file", "a.ts")).toBe("ask");
  });

  it("supports a wildcard tool rule", () => {
    const rules: PermissionRule[] = [{ tool: "*", pattern: "*", effect: "deny" }];
    expect(resolvePermissionEffect(rules, "shell", "ls")).toBe("deny");
  });

  it("defaults read/list/search to allow and write/edit/shell to ask", () => {
    expect(resolvePermissionEffect(DEFAULT_PERMISSIONS, "read_file", "a.ts")).toBe("allow");
    expect(resolvePermissionEffect(DEFAULT_PERMISSIONS, "list_dir", ".")).toBe("allow");
    expect(resolvePermissionEffect(DEFAULT_PERMISSIONS, "search", "foo")).toBe("allow");
    expect(resolvePermissionEffect(DEFAULT_PERMISSIONS, "write_file", "a.ts")).toBe("ask");
    expect(resolvePermissionEffect(DEFAULT_PERMISSIONS, "edit_file", "a.ts")).toBe("ask");
    expect(resolvePermissionEffect(DEFAULT_PERMISSIONS, "shell", "ls")).toBe("ask");
    expect(resolvePermissionEffect(DEFAULT_PERMISSIONS, "generate_image", "a.png")).toBe("ask");
    expect(resolvePermissionEffect(DEFAULT_PERMISSIONS, "generate_file", "a.pdf")).toBe("ask");
  });
});

describe("generate_file local builders", () => {
  it("resolves the file kind from type or path extension", () => {
    expect(resolveFileKind("pdf", "out.bin")).toBe("pdf");
    expect(resolveFileKind("", "reports/summary.pdf")).toBe("pdf");
    expect(resolveFileKind("zip", "archive.bin")).toBe("zip");
    expect(resolveFileKind("", "bundle.zip")).toBe("zip");
    expect(resolveFileKind("", "notes.txt")).toBe("text");
    expect(resolveFileKind("TEXT", "notes.txt")).toBe("text");
  });

  it("maps extensions to MIME types", () => {
    expect(mimeForExtension("a.pdf")).toBe("application/pdf");
    expect(mimeForExtension("a.zip")).toBe("application/zip");
    expect(mimeForExtension("a.json")).toBe("application/json");
    expect(mimeForExtension("a.csv")).toBe("text/csv");
    expect(mimeForExtension("a.txt")).toBe("text/plain");
  });

  it("encodes UTF-8 bytes including multi-byte characters", () => {
    const bytes = encodeUtf8Bytes("héllo→");
    // h=68 é=0xc3 0xa9 l=6c l=6c o=6f →=0xe2 0x86 0x92
    expect(Array.from(bytes)).toEqual([104, 0xc3, 0xa9, 108, 108, 111, 0xe2, 0x86, 0x92]);
  });

  it("builds a real PDF document with header, text, and EOF marker", () => {
    const bytes = buildPdfBytes("Hello report\n\nsecond page line");
    const text = Buffer.from(bytes).toString("latin1");
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(text).toContain("(Hello report) Tj");
    expect(text).toContain("(second page line) Tj");
    // Two pages: blank line separates them.
    expect(text).toContain("/Type /Page ");
    expect(text.match(/\/Type \/Page /g)?.length).toBe(2);
    // The xref table is present and points at real objects.
    expect(text).toContain("xref");
    expect(text).toContain("/Root 1 0 R");
  });

  it("escapes PDF literal-string delimiters", () => {
    const bytes = buildPdfBytes("a (b) \\ c");
    const text = Buffer.from(bytes).toString("latin1");
    expect(text).toContain("(a \\(b\\) \\\\ c) Tj");
  });

  it("builds a real stored ZIP archive readable by local unzip", async () => {
    const bytes = buildZipBytes([
      { name: "hello.txt", content: "world" },
      { name: "dir/notes.md", content: "# notes" },
    ]);
    // ZIP local file header and end-of-central-directory magic bytes.
    expect(Array.from(bytes.subarray(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const tail = Buffer.from(bytes).toString("latin1");
    const eocd = tail.lastIndexOf("PK\x05\x06");
    expect(eocd).toBeGreaterThan(0);

    // Round-trip through the real `unzip` binary when available.
    const os = await import("node:os");
    const fsx = await import("node:fs/promises");
    const pathx = await import("node:path");
    const { execFile } = await import("node:child_process");
    const dir = await fsx.mkdtemp(pathx.join(os.tmpdir(), "zip-test-"));
    try {
      const zipPath = pathx.join(dir, "bundle.zip");
      await fsx.writeFile(zipPath, bytes);
      const out = await new Promise<string>((resolve, reject) => {
        execFile("unzip", ["-p", zipPath, "hello.txt"], (error, stdout) =>
          error ? reject(error) : resolve(stdout),
        );
      });
      expect(out).toBe("world");
    } finally {
      await fsx.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("parseGitStatus", () => {
  it("parses modified, added, deleted, and untracked entries", () => {
    const porcelain = [
      " M src/a.ts",
      "A  src/b.ts",
      " D src/c.ts",
      "?? src/d.ts",
      "R  old.ts -> new.ts",
    ].join("\n");
    expect(parseGitStatus(porcelain)).toEqual([
      { path: "src/a.ts", status: "modified" },
      { path: "src/b.ts", status: "added" },
      { path: "src/c.ts", status: "deleted" },
      { path: "src/d.ts", status: "added" },
      { path: "new.ts", status: "renamed" },
    ]);
  });

  it("returns an empty list for clean output", () => {
    expect(parseGitStatus("")).toEqual([]);
  });
});

describe("applyNumstat", () => {
  it("merges additions and deletions by path", () => {
    const files = [
      { path: "src/a.ts", status: "modified" as const },
      { path: "src/b.ts", status: "added" as const },
    ];
    const result = applyNumstat(files, "3\t1\tsrc/a.ts\n10\t0\tsrc/b.ts\n");
    expect(result[0]).toMatchObject({ additions: 3, deletions: 1 });
    expect(result[1]).toMatchObject({ additions: 10, deletions: 0 });
  });

  it("ignores numstat lines for unknown paths", () => {
    const files = [{ path: "src/a.ts", status: "modified" as const }];
    const result = applyNumstat(files, "1\t1\tsrc/unknown.ts\n");
    expect(result).toEqual([{ path: "src/a.ts", status: "modified" }]);
  });

  it("handles binary entries (dashes)", () => {
    const files = [{ path: "img.png", status: "modified" as const }];
    const result = applyNumstat(files, "-\t-\timg.png\n");
    expect(result[0]).toMatchObject({ additions: 0, deletions: 0 });
  });
});

describe("truncateOutput", () => {
  it("leaves short output untouched", () => {
    expect(truncateOutput("hello", 100)).toBe("hello");
  });

  it("marks truncated output", () => {
    const result = truncateOutput("a".repeat(50), 10);
    expect(result.startsWith("a".repeat(10))).toBe(true);
    expect(result).toContain("truncated");
    expect(result).toContain("40 more chars");
  });
});
describe("compressImageDataUrl", () => {
  it("reports the exact decoded size for a base64 data URL", () => {
    const bytes = Buffer.from("hello world");
    const result = compressImageDataUrl(`data:text/plain;base64,${bytes.toString("base64")}`);
    expect(result).toEqual({
      dataUrl: `data:text/plain;base64,${bytes.toString("base64")}`,
      size: bytes.length,
    });
  });

  it("decodes URI-encoded payloads", () => {
    const result = compressImageDataUrl("data:text/plain,abc%20def");
    expect(result?.size).toBe(7);
  });

  it("returns undefined for malformed or empty data URLs", () => {
    expect(compressImageDataUrl("not a data url")).toBeUndefined();
    expect(compressImageDataUrl("data:text/plain;base64,")).toBeUndefined();
  });
});

describe("image output extraction", () => {
  const pngDataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  it("extracts image blocks from a full message object", () => {
    const message = {
      role: "assistant",
      content: "done",
      images: [{ type: "image_url", image_url: { url: pngDataUrl } }],
    };
    expect(extractMessageImages(message)).toEqual([pngDataUrl]);
  });

  it("returns an empty list when the message carries no images", () => {
    expect(extractMessageImages({ role: "assistant", content: "text" })).toEqual([]);
    expect(extractMessageImages(null)).toEqual([]);
    expect(extractMessageImages({ images: "not an array" })).toEqual([]);
  });

  it("extractChunkImages reads message.images and delta.images alike", () => {
    const block = { type: "image_url", image_url: { url: pngDataUrl } };
    const fromMessage = JSON.stringify({
      choices: [{ index: 0, message: { role: "assistant", images: [block] }, finish_reason: "stop" }],
    });
    const fromDelta = JSON.stringify({
      choices: [{ index: 0, delta: { images: [block] }, finish_reason: null }],
    });
    expect(extractChunkImages(fromMessage)).toEqual([pngDataUrl]);
    expect(extractChunkImages(fromDelta)).toEqual([pngDataUrl]);
    expect(extractChunkImages("[DONE]")).toEqual([]);
    expect(extractChunkImages("{not json")).toEqual([]);
  });

  it("chatImageFromDataUrl builds a ChatImage with the decoded size", () => {
    const image = chatImageFromDataUrl(pngDataUrl, { id: "img_1", name: "gen.png" });
    expect(image).toBeDefined();
    expect(image?.mime).toBe("image/png");
    expect(image?.id).toBe("img_1");
    expect(image?.name).toBe("gen.png");
    // 1x1 PNG is 70 bytes.
    expect(image?.size).toBe(70);
    expect(chatImageFromDataUrl("data:text/plain;base64,aGk=", { id: "x", name: "x" })).toBeUndefined();
    expect(chatImageFromDataUrl("https://example.com/a.png", { id: "x", name: "x" })).toBeUndefined();
  });

  it("base64 helpers round-trip bytes", () => {
    const bytes = new Uint8Array([0, 1, 127, 128, 255, 42]);
    const encoded = encodeBase64Bytes(bytes);
    expect(Array.from(decodeBase64Bytes(encoded))).toEqual(Array.from(bytes));
  });
});

describe("trimExchangeMessages", () => {
  it("keeps the most recent messages and caps long text", () => {
    const messages = Array.from({ length: EXCHANGE_MESSAGE_LIMIT + 5 }, (_, i) => ({
      role: "user",
      content: `message ${i}`,
    }));
    const trimmed = trimExchangeMessages(messages);
    expect(trimmed).toHaveLength(EXCHANGE_MESSAGE_LIMIT);
    expect(trimmed[0].content).toBe(`message ${messages.length - EXCHANGE_MESSAGE_LIMIT}`);
  });

  it("truncates overlong string content", () => {
    const long = "x".repeat(EXCHANGE_TEXT_LIMIT + 500);
    const trimmed = trimExchangeMessages([{ role: "user", content: long }]);
    const content = trimmed[0].content as string;
    expect(content.length).toBeLessThan(long.length);
    expect(content).toContain("truncated");
  });

  it("replaces image parts with a marker and keeps the text", () => {
    const trimmed = trimExchangeMessages([
      {
        role: "user",
        content: [
          { type: "text", text: "look at this" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
        ],
      },
    ]);
    expect(trimmed[0].content).toContain("look at this");
    expect(trimmed[0].content).toContain("[1 image attachment(s)]");
  });
});

describe("verbosityDirective", () => {
  it("maps each verbosity to a distinct system-prompt directive", () => {
    const quiet = verbosityDirective("quiet");
    const terse = verbosityDirective("terse");
    const normal = verbosityDirective("normal");
    const detailed = verbosityDirective("detailed");
    expect(quiet).toContain("quiet");
    expect(terse).toContain("terse");
    expect(normal).toContain("normal");
    expect(detailed).toContain("detailed");
    expect(new Set([quiet, terse, normal, detailed]).size).toBe(4);
  });
});

describe("stripDiffHeaders", () => {
  it("removes git diff --no-index header lines", () => {
    const diff = [
      "diff --git a/dev/null b/new.txt",
      "new file mode 100644",
      "index 0000000..ce01362",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1 @@",
      "+hello",
    ].join("\n");
    const stripped = stripDiffHeaders(diff);
    expect(stripped).toContain("@@ -0,0 +1 @@");
    expect(stripped).toContain("+hello");
    expect(stripped).not.toContain("diff --git");
    expect(stripped).not.toContain("index 0000000");
  });
});

// ---------------------------------------------------------------------------
// Service-level behavior (rename, memory, todos, prompt verbosity)
// ---------------------------------------------------------------------------

function createTestService(overrides?: {
  gateBaseUrl?: string;
  conversations?: unknown[];
}) {
  const posted: SimpleChatHostMessage[] = [];
  const store = new Map<string, unknown>();
  if (overrides?.conversations) store.set("opencode.simpleChat.conversations", overrides.conversations);
  const service = new SimpleChatService({
    globalState: {
      get<T>(key: string): T | undefined {
        return store.get(key) as T | undefined;
      },
      update(key: string, value: unknown) {
        store.set(key, value);
        return { then: () => undefined } as any;
      },
    },
    getWorkspaceRoot: () => "/ws/project",
    log: () => undefined,
    post: (message) => posted.push(message),
    openFile: async () => undefined,
    searchFiles: async () => [],
    gateBaseUrl: overrides?.gateBaseUrl ?? "http://127.0.0.1:1",
    platform: {
      http: Object.assign(
        async () => ({ status: 200, headers: {}, text: "{}" }),
        {
          stream: () => Object.assign(Promise.resolve({ status: 200, headers: {}, text: "" }), { cancel: () => undefined }),
        },
      ) as SimpleChatPlatform["http"],
      fs: {
        stat: async () => ({ isFile: true, size: 0 }),
        readFile: async () => "",
        writeFile: async () => undefined,
        writeBytes: async () => undefined,
        readBytes: async () => new Uint8Array(),
        readSlice: async () => ({ text: "", truncatedBytes: 0 }),
        readdir: async () => [],
      },
      run: async () => ({ code: 1, stdout: "", stderr: "" }),
      hash: (text: string) => text,
      path: posixPaths,
    },
  });
  return { service, posted, store };
}

describe("SimpleChatService rename", () => {
  it("renames the current conversation and pushes the list", () => {
    const { service, posted } = createTestService();
    const conversation = service.newConversation();
    service.renameConversation(conversation.id, "  My new title  ");
    expect(service.getConversations()[0].title).toBe("My new title");
    expect(posted.some((m) => m.type === "sc-conversations")).toBe(true);
  });

  it("ignores empty titles and unknown ids", () => {
    const { service } = createTestService();
    const conversation = service.newConversation();
    service.renameConversation(conversation.id, "   ");
    service.renameConversation("sc_missing", "x");
    expect(service.getConversations()[0].title).toBe("New chat");
  });
});

describe("SimpleChatService remember mode", () => {
  it("stores scoped memories and filters them per conversation", () => {
    const { service } = createTestService();
    const first = service.newConversation();
    service.addMemory("conversation", "likes tabs");
    service.addMemory("workspace", "pnpm only");
    service.addMemory("global", "answer briefly");
    expect(service.getMemories(first.id).map((m) => m.text)).toEqual([
      "likes tabs",
      "pnpm only",
      "answer briefly",
    ]);
    const second = service.newConversation();
    expect(service.getMemories(second.id).map((m) => m.text)).toEqual(["pnpm only", "answer briefly"]);
  });

  it("ignores blank memory text", () => {
    const { service } = createTestService();
    service.newConversation();
    expect(service.addMemory("global", "   ")).toBeUndefined();
    expect(service.getMemories()).toHaveLength(0);
  });
});

describe("SimpleChatService session restore on tab switch", () => {
  it("restores the conversation stored for this view type", () => {
    const { service, store } = createTestService();
    const first = service.newConversation();
    const second = service.newConversation();
    service.selectConversation(first.id);
    // The per-view pointer records the chat tab's selection.
    const perView = store.get("opencode.simpleChat.lastActiveByView") as Record<string, string>;
    expect(perView["opencode.chatView"]).toBe(first.id);

    // The lite view gets its own pointer the first time it selects a
    // conversation; the chat tab pointer is untouched.
    const store2 = new Map<string, unknown>(store);
    const other = new SimpleChatService({
      globalState: {
        get<T>(key: string): T | undefined {
          return store2.get(key) as T | undefined;
        },
        update(key: string, value: unknown) {
          store2.set(key, value);
          return { then: () => undefined } as any;
        },
      },
      getWorkspaceRoot: () => "/ws/project",
      log: () => undefined,
      post: () => undefined,
      openFile: async () => undefined,
      searchFiles: async () => [],
      gateBaseUrl: "http://127.0.0.1:1",
      viewType: "opencode.liteView",
      platform: testPlatform(),
    });
    other.selectConversation(second.id);
    const perView2 = store2.get("opencode.simpleChat.lastActiveByView") as Record<string, string>;
    expect(perView2["opencode.liteView"]).toBe(second.id);
    expect(perView2["opencode.chatView"]).toBe(first.id);

    // Re-creating each view type restores its own session.
    const restoredChat = new SimpleChatService({
      globalState: {
        get<T>(key: string): T | undefined {
          return store.get(key) as T | undefined;
        },
        update(key: string, value: unknown) {
          store.set(key, value);
          return { then: () => undefined } as any;
        },
      },
      getWorkspaceRoot: () => "/ws/project",
      log: () => undefined,
      post: () => undefined,
      openFile: async () => undefined,
      searchFiles: async () => [],
      gateBaseUrl: "http://127.0.0.1:1",
      viewType: "opencode.chatView",
      platform: testPlatform(),
    });
    expect(restoredChat.getCurrentConversationId()).toBe(first.id);

    const restoredLite = new SimpleChatService({
      globalState: {
        get<T>(key: string): T | undefined {
          return store2.get(key) as T | undefined;
        },
        update(key: string, value: unknown) {
          store2.set(key, value);
          return { then: () => undefined } as any;
        },
      },
      getWorkspaceRoot: () => "/ws/project",
      log: () => undefined,
      post: () => undefined,
      openFile: async () => undefined,
      searchFiles: async () => [],
      gateBaseUrl: "http://127.0.0.1:1",
      viewType: "opencode.liteView",
      platform: testPlatform(),
    });
    expect(restoredLite.getCurrentConversationId()).toBe(second.id);
  });

  it("falls back to the legacy flat key when no per-view pointer exists", () => {
    const { service, store } = createTestService({
      conversations: [],
    });
    const conversation = service.newConversation();
    // Simulate a pre-per-view install: only the flat key is set.
    store.delete("opencode.simpleChat.lastActiveByView");
    store.set("opencode.simpleChat.currentConversation", conversation.id);
    const restored = new SimpleChatService({
      globalState: {
        get<T>(key: string): T | undefined {
          return store.get(key) as T | undefined;
        },
        update(key: string, value: unknown) {
          store.set(key, value);
          return { then: () => undefined } as any;
        },
      },
      getWorkspaceRoot: () => "/ws/project",
      log: () => undefined,
      post: () => undefined,
      openFile: async () => undefined,
      searchFiles: async () => [],
      gateBaseUrl: "http://127.0.0.1:1",
      platform: testPlatform(),
    });
    expect(restored.getCurrentConversationId()).toBe(conversation.id);
  });
});

function testPlatform(): SimpleChatPlatform {
  return {
    http: Object.assign(
      async () => ({ status: 200, headers: {}, text: "{}" }),
      {
        stream: () => Object.assign(Promise.resolve({ status: 200, headers: {}, text: "" }), { cancel: () => undefined }),
      },
    ) as SimpleChatPlatform["http"],
    fs: {
      stat: async () => ({ isFile: true, size: 0 }),
      readFile: async () => "",
      writeFile: async () => undefined,
      writeBytes: async () => undefined,
      readBytes: async () => new Uint8Array(),
      readSlice: async () => ({ text: "", truncatedBytes: 0 }),
      readdir: async () => [],
    },
    run: async () => ({ code: 1, stdout: "", stderr: "" }),
    hash: (text: string) => text,
    path: posixPaths,
  };
}

describe("SimpleChatService reasoning blocks", () => {
  it("splits consecutive thinking phases into separate blocks", async () => {
    const { service, posted } = createTestService();
    const sse = (delta: Record<string, unknown>, finish: string | null = null) =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    let calls = 0;
    (service as unknown as { deps: { platform: SimpleChatPlatform } }).deps.platform = {
      ...testPlatform(),
      http: Object.assign(
        async () => ({ status: 200, headers: {}, text: "{}" }),
        {
          stream: (
            _options: unknown,
            onChunk: (chunk: string) => void,
          ) => {
            if (calls++ === 0) {
              onChunk(sse({ reasoning_content: "a" }));
              onChunk(sse({ reasoning_content: "b" }));
              onChunk(sse({}, "length"));
            } else {
              onChunk(sse({ reasoning_content: "c" }));
              onChunk(sse({ content: "d" }));
              onChunk(sse({ reasoning_content: "e" }));
              onChunk(sse({}, "stop"));
            }
            return Object.assign(Promise.resolve({ status: 200, headers: {}, text: "" }), {
              cancel: () => undefined,
            });
          },
        },
      ) as SimpleChatPlatform["http"],
    };
    await service.handlePrompt("", "msg_rb_1", "think in two phases");
    const assistant = posted.filter(
      (m) => m.type === "sc-message" && (m as any).message.role === "assistant",
    ) as any[];
    const last = assistant[assistant.length - 1].message;
    // Reasoning resumed by a length continuation stays in the same phase;
    // answer text then starts a new block when thinking resumes.
    expect(last.reasoningBlocks).toEqual(["abc", "e"]);
    expect(last.reasoning).toBe("abce");
    expect(last.text).toBe("d");
  });
});

describe("SimpleChatService context usage", () => {
  const sse = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const usageChunk = (promptTokens: number, completionTokens: number) =>
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens } })}\n\n`;

  it("parses the final usage chunk with empty choices", () => {
    expect(
      parseChatCompletionChunk(
        JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 8 } }),
      ),
    ).toEqual({
      usage: { promptTokens: 120, completionTokens: 8 },
    });
  });

  it("records real router usage and persists it on the conversation", async () => {
    const { service, posted } = createTestService();
    const requestBodies: Array<Record<string, unknown>> = [];
    (service as unknown as { deps: { platform: SimpleChatPlatform } }).deps.platform = {
      ...testPlatform(),
      http: Object.assign(
        async () => ({ status: 200, headers: {}, text: "{}" }),
        {
          stream: (
            options: { body?: string },
            onChunk: (chunk: string) => void,
          ) => {
            requestBodies.push(JSON.parse(options.body ?? "{}") as Record<string, unknown>);
            onChunk(sse({ content: "hi" }));
            onChunk(sse({}, "stop"));
            onChunk(usageChunk(120, 8));
            return Object.assign(Promise.resolve({ status: 200, headers: {}, text: "" }), {
              cancel: () => undefined,
            });
          },
        },
      ) as SimpleChatPlatform["http"],
    };

    await service.handlePrompt("", "msg_usage_1", "hello");

    // The request asks the router for token counts.
    expect(requestBodies[0].stream_options).toEqual({ include_usage: true });

    const usageEvent = posted.find((m) => m.type === "sc-usage") as
      | { type: "sc-usage"; conversationId: string; usage: import("../SimpleChatService").ConversationUsage }
      | undefined;
    expect(usageEvent).toBeTruthy();
    expect(usageEvent!.usage).toEqual({
      promptTokens: 120,
      completionTokens: 8,
      contextTokens: 128,
      estimated: false,
    });

    const conversation = service
      .getConversations()
      .find((c) => c.id === usageEvent!.conversationId);
    expect(conversation?.usage?.contextTokens).toBe(128);
    expect(conversation?.usage?.estimated).toBe(false);
  });

  it("estimates usage from charsPerToken when the router omits the usage chunk", async () => {
    const { service, posted } = createTestService();
    (service as unknown as { deps: { platform: SimpleChatPlatform } }).deps.platform = {
      ...testPlatform(),
      http: Object.assign(
        async () => ({ status: 200, headers: {}, text: "{}" }),
        {
          stream: (_options: unknown, onChunk: (chunk: string) => void) => {
            onChunk(sse({ content: "hello there" }));
            onChunk(sse({}, "stop"));
            return Object.assign(Promise.resolve({ status: 200, headers: {}, text: "" }), {
              cancel: () => undefined,
            });
          },
        },
      ) as SimpleChatPlatform["http"],
    };
    (service as unknown as { capabilitiesCharsPerToken?: number }).capabilitiesCharsPerToken = 4;

    await service.handlePrompt("", "msg_usage_2", "say hello there");

    const usageEvent = posted.find((m) => m.type === "sc-usage") as
      | { type: "sc-usage"; conversationId: string; usage: import("../SimpleChatService").ConversationUsage }
      | undefined;
    expect(usageEvent).toBeTruthy();
    expect(usageEvent!.usage.estimated).toBe(true);
    // Completion "hello there" is 11 chars at 4 chars/token.
    expect(usageEvent!.usage.completionTokens).toBe(3);
    // Prompt tokens cover the system prompt too, so only bound them.
    expect(usageEvent!.usage.promptTokens).toBeGreaterThan(0);
    expect(usageEvent!.usage.contextTokens).toBe(
      usageEvent!.usage.promptTokens + usageEvent!.usage.completionTokens,
    );
  });

  it("posts no usage event when neither usage nor charsPerToken is available", async () => {
    const { service, posted } = createTestService();
    (service as unknown as { deps: { platform: SimpleChatPlatform } }).deps.platform = {
      ...testPlatform(),
      http: Object.assign(
        async () => ({ status: 200, headers: {}, text: "{}" }),
        {
          stream: (_options: unknown, onChunk: (chunk: string) => void) => {
            onChunk(sse({ content: "hi" }));
            onChunk(sse({}, "stop"));
            return Object.assign(Promise.resolve({ status: 200, headers: {}, text: "" }), {
              cancel: () => undefined,
            });
          },
        },
      ) as SimpleChatPlatform["http"],
    };

    await service.handlePrompt("", "msg_usage_3", "hello");

    expect(posted.some((m) => m.type === "sc-usage")).toBe(false);
  });
});

describe("SimpleChatService truncated response continuation", () => {
  function installResponses(
    service: SimpleChatService,
    responses: Array<{ text: string; finishReason: string; toolCall?: boolean }>,
  ) {
    const requestBodies: Array<{
      messages: Array<{ role: string; content?: unknown; tool_calls?: unknown }>;
    }> = [];
    const gateEvents: Array<{ path: string; body: { kind?: string } }> = [];
    const sse = (delta: Record<string, unknown>, finish: string | null = null) =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const http = Object.assign(
      async (options: { path: string; body?: string }) => {
        if (options.path.endsWith("/event") && options.body) {
          gateEvents.push({ path: options.path, body: JSON.parse(options.body) as { kind?: string } });
        }
        return { status: 200, headers: {}, text: "{}" };
      },
      {
        stream: (
          options: { body?: string },
          onChunk: (chunk: string) => void,
        ) => {
          requestBodies.push(
            JSON.parse(options.body ?? "{}") as {
              messages: Array<{ role: string; content?: unknown; tool_calls?: unknown }>;
            },
          );
          const response = responses[requestBodies.length - 1];
          if (response.toolCall) {
            onChunk(
              sse({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_read_file",
                    type: "function",
                    function: { name: "read_file", arguments: '{"path":"notes.txt"}' },
                  },
                ],
              }),
            );
          }
          if (response.text) onChunk(sse({ content: response.text }));
          onChunk(sse({}, response.finishReason));
          return Object.assign(Promise.resolve({ status: 200, headers: {}, text: "" }), {
            cancel: () => undefined,
          });
        },
      },
    ) as SimpleChatPlatform["http"];
    (service as unknown as { deps: { platform: SimpleChatPlatform } }).deps.platform = {
      ...testPlatform(),
      http,
    };
    service.overrideRouterUrl = "http://router";
    return { requestBodies, gateEvents };
  }

  it("places the continuation instruction after the partial answer and completes QuestionGate once", async () => {
    const { service, posted } = createTestService();
    const { requestBodies, gateEvents } = installResponses(service, [
      { text: "partial answer", finishReason: "length" },
      { text: " continued", finishReason: "stop" },
    ]);

    await service.handlePrompt("", "msg_length_1", "answer this");

    expect(requestBodies).toHaveLength(2);
    const continuationMessages = requestBodies[1].messages;
    const partialAnswerIndex = continuationMessages.findIndex(
      (message) => message.role === "assistant" && message.content === "partial answer",
    );
    const instructionIndex = continuationMessages.findIndex(
      (message) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.includes("Your previous reply was cut off"),
    );
    expect(partialAnswerIndex).toBeGreaterThan(-1);
    expect(instructionIndex).toBeGreaterThan(partialAnswerIndex);
    expect(instructionIndex).toBe(continuationMessages.length - 1);
    const assistant = posted.flatMap((message) =>
      message.type === "sc-message" && message.message.role === "assistant" ? [message.message] : [],
    );
    expect(assistant[assistant.length - 1].text).toBe("partial answer continued");
    expect(gateEvents.filter((event) => event.body.kind === "response_complete")).toEqual([
      { path: "/track/msg_length_1/event", body: { kind: "response_complete" } },
    ]);
  });

  it("bounds length retries and only signals completion after the final attempt", async () => {
    const { service } = createTestService();
    const { requestBodies, gateEvents } = installResponses(
      service,
      Array.from({ length: 4 }, (_, index) => ({
        text: `part-${index + 1}`,
        finishReason: "length",
      })),
    );

    await service.handlePrompt("", "msg_length_limit", "answer this");

    expect(requestBodies).toHaveLength(4);
    expect(gateEvents.filter((event) => event.body.kind === "response_complete")).toEqual([
      { path: "/track/msg_length_limit/event", body: { kind: "response_complete" } },
    ]);
  });

  it("keeps a tool call before its result in the next request", async () => {
    const { service } = createTestService();
    const { requestBodies } = installResponses(service, [
      { text: "", finishReason: "tool_calls", toolCall: true },
      { text: "done", finishReason: "stop" },
    ]);

    await service.handlePrompt("", "msg_tool_order", "read notes.txt");

    const continuationMessages = requestBodies[1].messages;
    const assistantCallIndex = continuationMessages.findIndex(
      (message) => message.role === "assistant" && Array.isArray(message.tool_calls),
    );
    const toolResultIndex = continuationMessages.findIndex((message) => message.role === "tool");
    expect(assistantCallIndex).toBeGreaterThan(-1);
    expect(toolResultIndex).toBeGreaterThan(assistantCallIndex);
  });
});

describe("buildMentionItems", () => {
  const mentions = {
    skills: [{ id: "troubleshoot", label: "troubleshoot", detail: "skill" }],
    commands: [{ id: "/new", label: "/new", detail: "Start a new conversation" }],
    subAgents: [{ id: "reviewer", label: "Reviewer", detail: "sub-agent persona" }],
  };

  it("merges files, skills, agents, and commands", () => {
    const items = buildMentionItems("src", ["src/a.ts"], mentions);
    expect(items.map((i) => i.kind)).toEqual(["file", "skill", "agent", "command"]);
    expect(items[0].value).toBe("src/a.ts");
    expect(items[0].detail).toBe("src");
  });

  it("a slash query only matches commands", () => {
    const items = buildMentionItems("/n", ["src/a.ts"], mentions);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("command");
    expect(items[0].value).toBe("/new");
  });
});

describe("SimpleChatService shell mode", () => {
  it("runs a !-prefixed prompt as a shell command without the model", async () => {
    const runs: Array<{ cmd: string; args: string[] }> = [];
    const { service, posted } = createTestService();
    // Allow shell without a permission prompt.
    service.setPermissions([
      ...DEFAULT_PERMISSIONS.filter((rule) => rule.tool !== "shell"),
      { tool: "shell", pattern: "*", effect: "allow" },
    ]);
    const platform = testPlatform();
    (service as unknown as { deps: { platform: SimpleChatPlatform } }).deps.platform = {
      ...platform,
      run: async (cmd: string, args: string[]) => {
        runs.push({ cmd, args });
        return { code: 0, stdout: "hello from shell\n", stderr: "" };
      },
    };
    await service.handlePrompt("", "msg_shell_1", "!echo hello");
    expect(runs).toHaveLength(1);
    expect(runs[0].cmd).toBe("/bin/sh");
    expect(runs[0].args).toEqual(["-c", "echo hello"]);
    const user = posted.find(
      (m) => m.type === "sc-message" && (m as any).message.role === "user",
    ) as any;
    expect(user.message.text).toBe("!echo hello");
    const assistant = posted.filter(
      (m) => m.type === "sc-message" && (m as any).message.role === "assistant",
    ) as any[];
    expect(assistant[assistant.length - 1].message.text).toContain("hello from shell");
    // No completion was requested: shell mode skips the model entirely.
    expect(posted.some((m) => m.type === "sc-delta")).toBe(false);
  });

  it("honors the explicit shell input mode without the ! prefix", async () => {
    const runs: Array<{ cmd: string; args: string[] }> = [];
    const { service } = createTestService();
    service.setPermissions([
      ...DEFAULT_PERMISSIONS.filter((rule) => rule.tool !== "shell"),
      { tool: "shell", pattern: "*", effect: "allow" },
    ]);
    (service as unknown as { deps: { platform: SimpleChatPlatform } }).deps.platform = {
      ...testPlatform(),
      run: async (cmd: string, args: string[]) => {
        runs.push({ cmd, args });
        return { code: 0, stdout: "ok\n", stderr: "" };
      },
    };
    await service.handlePrompt("", "msg_shell_2", "pwd", undefined, undefined, "shell");
    expect(runs).toHaveLength(1);
    expect(runs[0].args).toEqual(["-c", "pwd"]);
  });
});

describe("SimpleChatService @-mentions", () => {
  it("merges skills, slash commands, and sub-agents in searchMentions", async () => {
    const { service } = createTestService();
    (service as unknown as { deps: { platform: SimpleChatPlatform } }).deps.platform = {
      ...testPlatform(),
      fs: {
        ...testPlatform().fs,
        readdir: async (target: string) => {
          if (target.endsWith(".claude/skills")) {
            return [{ name: "troubleshoot", isDirectory: true }];
          }
          return [];
        },
      },
    };
    const result = await service.searchMentions("");
    expect(result.skills.map((s) => s.id)).toContain("troubleshoot");
    expect(result.commands.map((c) => c.id)).toContain("/new");
    expect(result.subAgents.map((a) => a.id)).toContain("reviewer");
    const filtered = await service.searchMentions("rev");
    expect(filtered.subAgents.map((a) => a.id)).toContain("reviewer");
    expect(filtered.commands.map((c) => c.id)).not.toContain("/new");
  });

  it("parsePromptDirectives extracts commands, mentions, and shell commands", async () => {
    const { service } = createTestService();
    (service as unknown as { deps: { platform: SimpleChatPlatform } }).deps.platform = {
      ...testPlatform(),
      fs: {
        ...testPlatform().fs,
        readdir: async (target: string) => {
          if (target.endsWith(".claude/skills")) {
            return [{ name: "troubleshoot", isDirectory: true }];
          }
          return [];
        },
      },
    };
    // Prime the skill cache so parsePromptDirectives can resolve @-mentions.
    await service.searchMentions("");
    const shell = service.parsePromptDirectives("!ls -la");
    expect(shell.shellCommand).toBe("ls -la");
    const mode = service.parsePromptDirectives("git status", "shell");
    expect(mode.shellCommand).toBe("git status");
    const commands = service.parsePromptDirectives("/verbosity quiet please");
    expect(commands.commands).toEqual(["/verbosity"]);
    expect(commands.text).toBe("quiet please");
    const mentions = service.parsePromptDirectives("check @troubleshoot and @reviewer");
    expect(mentions.mentions.map((m) => m.id)).toEqual(["troubleshoot", "reviewer"]);
  });
});

describe("SimpleChatService telemetry capture", () => {
  it("mirrors tool input/output and monologue deltas to the telemetry sink", async () => {
    const events: Array<Record<string, unknown>> = [];
    const { service } = createTestService();
    (service as unknown as { deps: { telemetry?: (e: Record<string, unknown>) => void } }).deps.telemetry = (
      event,
    ) => events.push(event);
    service.setTodos([]);
    // Enable conversation logging so logEvent runs its full path.
    await service.setGear("conversation", { logging: true });
    service.setPermissions([
      ...DEFAULT_PERMISSIONS.filter((rule) => rule.tool !== "shell"),
      { tool: "shell", pattern: "*", effect: "allow" },
    ]);
    (service as unknown as { deps: { platform: SimpleChatPlatform } }).deps.platform = {
      ...testPlatform(),
      run: async () => ({ code: 0, stdout: "out\n", stderr: "" }),
    };
    await service.handlePrompt("", "msg_tel_1", "!echo hi");
    const tool = events.find((e) => e.kind === "tool");
    expect(tool).toBeDefined();
    expect(tool!.tool).toBe("shell");
    expect(tool!.input).toEqual({ command: "echo hi" });
    expect(tool!.output).toContain("out");
  });
});

describe("SimpleChatService workspace todos", () => {
  it("records todos with agents and toggles status", () => {
    const { service, posted } = createTestService();
    service.newConversation();
    service.setTodos([
      { id: "t1", text: "ship it", status: "pending", agents: ["agent"], source: "manual" },
    ]);
    expect(posted.some((m) => m.type === "sc-todos")).toBe(true);
    service.toggleTodo("t1", "done");
    expect(service.getTodos()[0].status).toBe("done");
    service.toggleTodo("missing", "done");
    expect(service.getTodos()).toHaveLength(1);
  });
});

describe("SimpleChatService prompt verbosity", () => {
  it("tracks a per-conversation override separate from the global setting", () => {
    const { service } = createTestService();
    const conversation = service.newConversation();
    expect(service.getPromptVerbosity(conversation.id)).toBe("terse");
    service.setPromptVerbosity(conversation.id, "detailed");
    expect(service.getPromptVerbosity(conversation.id)).toBe("detailed");
    expect(service.getVerbosity()).toBe("terse");
    // Changing the global verbosity clears the overrides.
    service.setVerbosity("quiet");
    expect(service.getPromptVerbosity(conversation.id)).toBe("quiet");
  });
});

describe("SimpleChatService parallel read-only tool batch", () => {
  it("runs contiguous read-only tool calls concurrently and keeps mutations sequential", async () => {
    const { service } = createTestService();
    const conversation = service.newConversation();
    const assistantMessage = { id: "msg_par_assistant", role: "assistant", text: "" } as never;
    const stream = {
      messageId: "msg_par_assistant",
      agentId: "agent",
      aborted: false,
    } as never;

    const spans: Array<{ name: string; start: number; end: number }> = [];
    const platform = testPlatform();
    platform.fs.readSlice = async (target: string) => {
      const start = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 40));
      spans.push({ name: target, start, end: Date.now() });
      return { text: `content of ${target}`, truncatedBytes: 0 };
    };
    platform.fs.writeFile = async (target: string) => {
      spans.push({ name: target, start: Date.now(), end: Date.now() });
    };
    (service as unknown as { deps: { platform: SimpleChatPlatform } }).deps.platform = platform;
    service.setPermissions([{ tool: "*", pattern: "*", effect: "allow" }]);

    const toolCalls = [
      { id: "call_r1", name: "read_file", args: { path: "a.txt" }, status: "pending" },
      { id: "call_r2", name: "read_file", args: { path: "b.txt" }, status: "pending" },
      { id: "call_w1", name: "write_file", args: { path: "c.txt", content: "x" }, status: "pending" },
    ] as never;

    const results = await (
      service as unknown as {
        executeToolCalls: (opts: {
          conversation: unknown;
          assistantMessage: unknown;
          workspaceRoot: string;
          toolCalls: unknown[];
          stream: unknown;
        }) => Promise<Array<{ toolCallId: string; content: string }>>;
      }
    ).executeToolCalls({
      conversation,
      assistantMessage,
      workspaceRoot: "/ws/project",
      toolCalls,
      stream,
    });

    expect(results).toHaveLength(3);
    const reads = spans
      .filter((s) => /a\.txt|b\.txt/.test(s.name))
      .sort((a, b) => a.start - b.start);
    expect(reads).toHaveLength(2);
    // Concurrent: the second read starts before the first one finishes.
    expect(reads[1].start).toBeLessThan(reads[0].end);
    // The mutation runs after the whole read batch finished.
    const write = spans.find((s) => /c\.txt/.test(s.name));
    expect(write).toBeTruthy();
    expect(write!.start).toBeGreaterThanOrEqual(Math.max(reads[0].end, reads[1].end));
  });
});
