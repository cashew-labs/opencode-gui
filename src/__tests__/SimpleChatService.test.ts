import { describe, it, expect } from "vitest";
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
    const normal = verbosityDirective("normal");
    const detailed = verbosityDirective("detailed");
    expect(quiet).toContain("quiet");
    expect(normal).toContain("normal");
    expect(detailed).toContain("detailed");
    expect(new Set([quiet, normal, detailed]).size).toBe(3);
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
    expect(service.getPromptVerbosity(conversation.id)).toBe("normal");
    service.setPromptVerbosity(conversation.id, "detailed");
    expect(service.getPromptVerbosity(conversation.id)).toBe("detailed");
    expect(service.getVerbosity()).toBe("normal");
    // Changing the global verbosity clears the overrides.
    service.setVerbosity("quiet");
    expect(service.getPromptVerbosity(conversation.id)).toBe("quiet");
  });
});
