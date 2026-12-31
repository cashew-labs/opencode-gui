import { test as base, expect, type Page } from "@playwright/test";
import * as http from "http";
import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

/**
 * Fixtures for the lean SimpleChat tab.
 *
 * The tab reaches the Splash router over plain HTTP, so the harness runs a
 * fake OpenAI-compatible router (models + chat completions) and a fake
 * QuestionGate daemon, then loads the built webview bundle against them.
 *
 * The page is served from a synthetic origin whose only real request is
 * `/harness.html`; the bundle and stylesheet are inlined so the test exercises
 * the shipped code without a dev server.
 */

export interface RecordedRequest {
  url: string;
  body: any;
  headers: http.IncomingHttpHeaders;
}

export interface FakeServer {
  routerUrl: string;
  gateUrl: string;
  /** Loopback server the page uses for file/process delegation. */
  bridgeUrl: string;
  /** Replace the chunks the next /v1/chat/completions call emits. */
  setCompletion(chunks: string[]): void;
  /**
   * Hold every completion's stream open (after writing its chunks) until
   * `release()` is called, so a test can interact mid-turn. Each call arms a
   * fresh hold; only requests arriving while it is armed wait, and they end
   * as soon as `release()` runs.
   */
  holdStreams(): { release(): void; __pending: Array<() => void> };
  /** Queue per-call scripts; the last `setCompletion` script is the fallback. */
  queueCompletions(scripts: string[][]): void;
  /** Queue scripts keyed by the `message_id` they should answer. */
  queueCompletionsFor(messageId: string, scripts: string[][]): void;
  /** Make completions for `messageId` fail with this status/body. */
  failCompletionsFor(messageId: string, status: number, body: string): void;
  /**
   * Delay each chunk of every completion by `ms` before writing it. The
   * default is 0 (all chunks written at once), which lets a whole turn finish
   * before a test can interact mid-stream; queue tests use this to hold the
   * stream open long enough to queue messages.
   */
  setChunkDelay(ms: number): void;
  /** Every request seen by either fake server, oldest first. */
  requests(): RecordedRequest[];
  /** Only the router's /v1/chat/completions bodies. */
  completions(): Array<Record<string, any>>;
  close(): Promise<void>;
}

function sse(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** A plain text answer, streamed one delta per part. */
export function textCompletion(...parts: string[]): string[] {
  const chunks = [
    sse({ choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }),
  ];
  for (const part of parts) {
    chunks.push(sse({ choices: [{ index: 0, delta: { content: part }, finish_reason: null }] }));
  }
  chunks.push(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
  chunks.push("data: [DONE]\n\n");
  return chunks;
}

/** A single tool call, streamed the way Splash streams incremental arguments. */
export function toolCallCompletion(call: {
  id: string;
  name: string;
  args: Record<string, unknown>;
}): string[] {
  const serialized = JSON.stringify(call.args);
  const half = Math.ceil(serialized.length / 2);
  return [
    sse({
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            content: "",
            tool_calls: [
              { index: 0, id: call.id, type: "function", function: { name: call.name, arguments: "" } },
            ],
          },
          finish_reason: null,
        },
      ],
    }),
    sse({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: serialized.slice(0, half) } }] },
          finish_reason: null,
        },
      ],
    }),
    sse({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: serialized.slice(half) } }] },
          finish_reason: null,
        },
      ],
    }),
    sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
    "data: [DONE]\n\n",
  ];
}

/**
 * A completion whose final chunk carries image output: the OpenAI-style
 * `message.images` block list a router/engine uses when a request asks for
 * image output.
 */
export function imageOutputCompletion(dataUrls: string[], ...textParts: string[]): string[] {
  const chunks = [
    sse({ choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }),
  ];
  for (const part of textParts) {
    chunks.push(sse({ choices: [{ index: 0, delta: { content: part }, finish_reason: null }] }));
  }
  chunks.push(
    sse({
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: textParts.join(""),
            images: dataUrls.map((url) => ({ type: "image_url", image_url: { url } })),
          },
          finish_reason: "stop",
        },
      ],
    }),
  );
  chunks.push("data: [DONE]\n\n");
  return chunks;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
  });
}

function safeJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return text;
  }
}

const MODELS_BODY = JSON.stringify({
  object: "list",
  data: [
    {
      id: "local/qwen-4-35b-a3b-splash",
      object: "model",
      created: 0,
      owned_by: "splash",
      vision: true,
      context_length: 500000,
      input_modalities: ["text", "image"],
      output_modalities: ["text", "image"],
    },
    {
      id: "kelvincht/Qwen4-35B-A3B-Unbound-oQ45-Splash",
      object: "model",
      created: 0,
      owned_by: "splash",
      vision: true,
      context_length: 500000,
    },
  ],
});

async function startFakeServers(): Promise<FakeServer> {
  let completionChunks: string[] = textCompletion("pong");
  /** Queued per-call scripts, consumed one per completion request. */
  const completionQueue: string[][] = [];
  /**
   * When true, a queued script is only consumed once the request carries the
   * message id it was queued for. The agent loop retries continuations under
   * derived ids, so a plain FIFO queue would hand the tool-call script to the
   * wrong request.
   */
  let matchByMessageId = false;
  const queuedByKey = new Map<string, string[][]>();
  const failures = new Map<string, { status: number; body: string }>();
  const attemptsByKey = new Map<string, number>();
  const requests: RecordedRequest[] = [];
  /** Per-chunk write delay for completions (0 = chunks written instantly). */
  let chunkDelayMs = 0;
  /**
   * When set, each completion stream stays open (chunks already written)
   * until its release callback runs, so tests can interact mid-turn.
   */
  let streamHold: { release(): void; __pending: Array<() => void> } | null = null;

  const router = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const parsed = safeJson(body);
    requests.push({ url: req.url ?? "", body: parsed, headers: req.headers });

    if (req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(MODELS_BODY);
      return;
    }

    if (req.url?.startsWith("/v1/chat/completions")) {
      const failureId =
        typeof (parsed as any)?.message_id === "string"
          ? (parsed as any).message_id
          : undefined;
      // Failures apply to the first attempt only, so the retry button can
      // recover against the same fake router.
      const failure = failureId ? failures.get(failureId) : undefined;
      const attempts = attemptsByKey.get(failureId ?? "") ?? 0;
      if (failure && attempts === 0) {
        attemptsByKey.set(failureId ?? "", 1);
        res.writeHead(failure.status, { "Content-Type": "application/json" });
        res.end(failure.body);
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      // Emit each queued script in order; once exhausted, fall back to a plain
      // "stop" answer so a multi-step agent loop terminates instead of
      // spinning to the iteration cap.
      const messageId =
        typeof (parsed as any)?.message_id === "string" ? (parsed as any).message_id : undefined;
      let chunks: string[] | undefined;
      if (matchByMessageId && messageId) {
        const bucket = queuedByKey.get(messageId);
        if (bucket && bucket.length > 0) chunks = bucket.shift()!;
      }
      if (!chunks && completionQueue.length > 0) chunks = completionQueue.shift()!;
      if (!chunks) chunks = completionChunks;
      for (const chunk of chunks) {
        res.write(chunk);
        if (chunkDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, chunkDelayMs));
        }
      }
      // With a hold active, keep the response open so the client sees the
      // turn as still streaming until the test releases it.
      const hold = streamHold;
      if (process.env.SIMPLECHAT_DEBUG) console.log("[fake-router] completions seen, hold?", !!hold);
      if (hold) {
        await new Promise<void>((resolve) => {
          // Short self-timer: a held response must still end on its own so a
          // forgotten release cannot block router.close() at teardown.
          const timer = setTimeout(resolve, 1500);
          hold.__pending.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      res.end();
      if (process.env.SIMPLECHAT_DEBUG) console.log("[fake-router] response ended");
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });

  const gate = http.createServer(async (req, res) => {
    const body = await readBody(req);
    requests.push({ url: `gate${req.url ?? ""}`, body: safeJson(body), headers: req.headers });

    if (req.url?.startsWith("/connections")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          routerUrl: `http://127.0.0.1:${(router.address() as any).port}`,
          capabilities: {
            ok: true,
            model: "local/qwen-4-35b-a3b-splash",
            contextLimit: 1000000,
            maxOutputTokens: 32768,
            maxActive: 1,
            queueMax: 8,
            queueTimeoutMs: 240000,
          },
          health: { ok: true },
        }),
      );
      return;
    }

    // /track, /track/:id/complete, /track/:id/event and everything else the
    // daemon exposes are accepted unconditionally.
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  // File/process bridge for the page: the harness cannot `require` from a
  // plain <script>, so the page posts to this loopback server instead.
  const bridge = http.createServer(async (req, res) => {
    const body = await readBody(req);
    let parsed: { type: string; payload: Record<string, any> };
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "bad json" }));
      return;
    }
    const { type, payload } = parsed;
    try {
      let result: Record<string, unknown>;
      switch (type) {
        case "fs-read":
          result = { text: await fs.promises.readFile(payload.target, "utf8") };
          break;
        case "fs-read-slice": {
          const stat = await fs.promises.stat(payload.target);
          const handle = await fs.promises.open(payload.target, "r");
          try {
            const length = Math.min(stat.size, payload.maxBytes);
            const buffer = Buffer.alloc(length);
            await handle.read(buffer, 0, length, 0);
            result = { text: buffer.toString("utf8"), truncatedBytes: stat.size - length };
          } finally {
            await handle.close();
          }
          break;
        }
        case "fs-write":
          await fs.promises.mkdir(path.dirname(payload.target), { recursive: true });
          await fs.promises.writeFile(payload.target, payload.content, "utf8");
          result = {};
          break;
        case "fs-write-bytes":
          await fs.promises.mkdir(path.dirname(payload.target), { recursive: true });
          await fs.promises.writeFile(payload.target, Buffer.from(payload.base64, "base64"));
          result = {};
          break;
        case "fs-read-bytes": {
          const buffer = await fs.promises.readFile(payload.target);
          result = { text: buffer.toString("base64") };
          break;
        }
        case "fs-stat": {
          const stat = await fs.promises.stat(payload.target);
          result = { isFile: stat.isFile(), size: stat.size };
          break;
        }
        case "fs-readdir": {
          const entries = await fs.promises.readdir(payload.target, { withFileTypes: true });
          result = {
            entries: entries.map((entry) => ({
              name: entry.name,
              isDirectory: entry.isDirectory(),
            })),
          };
          break;
        }
        case "run":
          result = await new Promise((resolve) => {
            execFile(
              payload.cmd,
              payload.args,
              { cwd: payload.cwd, maxBuffer: 64 * 1024 * 1024, timeout: payload.timeoutMs },
              (error, stdout, stderr) => {
                const code =
                  error && typeof (error as any).code === "number"
                    ? (error as any).code
                    : error
                      ? 1
                      : 0;
                resolve({ code, text: stdout ?? "", stderr: stderr ?? "" });
              },
            );
          });
          break;
        default:
          result = { ok: false, error: `unknown bridge type ${type}` };
      }
      requests.push({ url: `bridge:${type}`, body: payload, headers: {} });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (error) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String((error as Error)?.message ?? error) }));
    }
  });

  const listen = (server: http.Server) =>
    new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve((server.address() as any).port));
    });

  const routerPort = await listen(router);
  const gatePort = await listen(gate);
  const bridgePort = await listen(bridge);

  return {
    routerUrl: `http://127.0.0.1:${routerPort}`,
    gateUrl: `http://127.0.0.1:${gatePort}`,
    setCompletion(chunks) {
      completionChunks = chunks;
      completionQueue.length = 0;
    },
    queueCompletions(scripts) {
      completionQueue.push(...scripts);
    },
    queueCompletionsFor(messageId, scripts) {
      const bucket = queuedByKey.get(messageId) ?? [];
      bucket.push(...scripts);
      queuedByKey.set(messageId, bucket);
      matchByMessageId = true;
    },
    failCompletionsFor(messageId, status, body) {
      failures.set(messageId, { status, body });
    },
    setChunkDelay(ms) {
      chunkDelayMs = ms;
    },
    holdStreams() {
      const pending: Array<() => void> = [];
      const hold = {
        release() {
          const waiters = pending.splice(0);
          for (const done of waiters) done();
        },
        __pending: pending,
      };
      streamHold = hold;
      return hold;
    },
    requests: () => requests,
    completions: () =>
      requests
        .filter((r) => r.url.startsWith("/v1/chat/completions"))
        .map((r) => r.body as Record<string, any>),
    bridgeUrl: `http://127.0.0.1:${bridgePort}`,
    close: async () => {
      await new Promise((resolve) => router.close(() => resolve(null)));
      await new Promise((resolve) => gate.close(() => resolve(null)));
      await new Promise((resolve) => bridge.close(() => resolve(null)));
    },
  };
}

/**
 * Build the harness page: the real bundle and stylesheet inlined into one
 * document, with `window.OPENCODE_CONFIG` pointing at the fake servers.
 */
/**
 * Node-side preload: installs `window.OPENCODE_FS` by posting to the loopback
 * bridge server. A plain `<script>` cannot `require`, so the page delegates.
 */
function preloadSource(bridgeUrl: string): string {
  return `
const respond = async (type, payload) => {
  const response = await fetch("${bridgeUrl}/fs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type, payload }),
  });
  return response.json();
};
window.OPENCODE_FS = {
  "fs-read": (payload) => respond("fs-read", payload),
  "fs-read-slice": (payload) => respond("fs-read-slice", payload),
  "fs-write": (payload) => respond("fs-write", payload),
  "fs-write-bytes": (payload) => respond("fs-write-bytes", payload),
  "fs-read-bytes": (payload) => respond("fs-read-bytes", payload),
  "fs-stat": (payload) => respond("fs-stat", payload),
  "fs-readdir": (payload) => respond("fs-readdir", payload),
  run: (payload) => respond("run", payload),
};
window.__openCodeFsReady();
`;
}

function buildHarnessHtml(servers: FakeServer, workspaceRoot: string): string {
  const preload = preloadSource(servers.bridgeUrl);
  const outDir = path.join(process.cwd(), "out");
  const js = fs.readFileSync(path.join(outDir, "main.js"), "utf8");
  const css = fs.existsSync(path.join(outDir, "main.css"))
    ? fs.readFileSync(path.join(outDir, "main.css"), "utf8")
    : "";
  const config = JSON.stringify({
    routerUrl: servers.routerUrl,
    gateUrl: servers.gateUrl,
    workspaceRoot,
  });

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>SimpleChat Standalone</title>
    <script>
      window.OPENCODE_CONFIG = ${config};
      // Populated by the Node-side preload script below, which stands in for
      // the extension host's file/process access so the tools run against a
      // real temporary workspace.
      window.OPENCODE_FS_READY = new Promise((resolve) => {
        window.__openCodeFsReady = resolve;
      });
    </script>
    <script type="module">
${preload}
    </script>
    <style>${css}</style>
  </head>
  <body>
    <div id="root" data-chat="lite"></div>
    <script type="module">
${js}
    </script>
  </body>
</html>`;
}

export interface SimpleChatFixtures {
  fakeServers: FakeServer;
  workspaceRoot: string;
  openSimpleChat: (options?: {
    completionChunks?: string[];
    /** Per-call scripts; the final `completionChunks` is the fallback. */
    completionScripts?: string[][];
    /** Scripts keyed by the prompt's message id, answered in order. */
    scriptsByMessageId?: Record<string, string[][]>;
    workspaceRoot?: string;
  }) => Promise<Page>;
}

export const test = base.extend<SimpleChatFixtures>({
  fakeServers: async ({}, use) => {
    const servers = await startFakeServers();
    await use(servers);
    await servers.close();
  },

  workspaceRoot: async ({}, use) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "simplechat-e2e-"));
    fs.writeFileSync(path.join(root, "notes.txt"), "first line\nsecond line\n");
    await use(root);
    fs.rmSync(root, { recursive: true, force: true });
  },

  openSimpleChat: async ({ page, fakeServers, workspaceRoot }, use) => {
    const open = async (options?: {
      completionChunks?: string[];
      completionScripts?: string[][];
      scriptsByMessageId?: Record<string, string[][]>;
      workspaceRoot?: string;
    }) => {
      if (options?.completionChunks) {
        fakeServers.setCompletion(options.completionChunks);
      }
      if (options?.completionScripts) {
        fakeServers.queueCompletions(options.completionScripts);
      }
      if (options?.scriptsByMessageId) {
        for (const [messageId, scripts] of Object.entries(options.scriptsByMessageId)) {
          fakeServers.queueCompletionsFor(messageId, scripts);
        }
      }
      const root = options?.workspaceRoot ?? workspaceRoot;
      const html = buildHarnessHtml(fakeServers, root);
      await page.route("**/harness.html", (route) =>
        route.fulfill({ body: html, headers: { "content-type": "text/html" } }),
      );
      page.on("console", (msg) => {
        if (process.env.SIMPLECHAT_DEBUG) console.log(`[page:${msg.type()}]`, msg.text());
      });
      page.on("pageerror", (err) => {
        if (process.env.SIMPLECHAT_DEBUG) console.log("[pageerror]", err.message);
      });
      await page.goto("http://127.0.0.1:5199/harness.html");
      await page.waitForSelector('[role="log"]', { timeout: 20000 });
      return page;
    };
    await use(open);
  },
});

export { expect };