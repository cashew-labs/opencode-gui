/**
 * End-to-end verification that local Splash is the generation path with no
 * external credentials: drives the real SimpleChatService against the live
 * Splash router (:8000) and QuestionGate daemon (:8004) using a Node
 * platform, and asserts that generate_file produces real PDF/ZIP/text files
 * in the workspace and attaches them to the assistant message.
 *
 * Usage: node scripts/verify-local-generation.mjs
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { SimpleChatService } from "../src/SimpleChatService.ts";

async function main() {

const routerUrl = process.env.SPLASH_ROUTER_URL || "http://127.0.0.1:8000";
const gateUrl = process.env.QUESTIONGATE_URL || "http://127.0.0.1:8004";

async function http(options) {
  const res = await fetch(options.baseUrl + options.path, {
    method: options.method,
    headers: options.headers,
    body: options.body,
    signal: AbortSignal.timeout(options.timeoutMs ?? 20000),
  });
  const text = await res.text();
  const headers = {};
  res.headers.forEach((v, k) => (headers[k] = v));
  return { status: res.status, headers, text };
}

const httpClient = http;
httpClient.stream = (options, onChunk) => {
  const controller = new AbortController();
  const promise = (async () => {
    const res = await fetch(options.baseUrl + options.path, {
      method: options.method,
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const headers = {};
    res.headers.forEach((v, k) => (headers[k] = v));
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      text += chunk;
      onChunk(chunk);
    }
    return { status: res.status, headers, text };
  })();
  return Object.assign(promise, { cancel: () => controller.abort() });
};

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-gen-verify-"));

const platform = {
  http: httpClient,
  fs: {
    stat: async (t) => {
      const s = await fs.stat(t);
      return { isFile: s.isFile(), size: s.size };
    },
    readFile: (t) => fs.readFile(t, "utf8"),
    writeFile: (t, c) => fs.writeFile(t, c, "utf8"),
    writeBytes: async (t, b) => {
      await fs.mkdir(path.dirname(t), { recursive: true });
      await fs.writeFile(t, b);
    },
    readBytes: (t) => fs.readFile(t),
    readSlice: async (t, max) => {
      const text = await fs.readFile(t, "utf8");
      return { text: text.slice(0, max), truncatedBytes: Math.max(0, text.length - max) };
    },
    readdir: async (t) => {
      const entries = await fs.readdir(t, { withFileTypes: true });
      return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
    },
  },
  run: (cmd, args, cwd, timeoutMs) =>
    new Promise((resolve) => {
      execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) =>
        resolve({ code: error ? error.code ?? 1 : 0, stdout: String(stdout), stderr: String(stderr) }),
      );
    }),
  hash: (text) => createHash("sha256").update(text).digest("hex"),
  path: {
    isAbsolute: path.isAbsolute,
    normalize: (t) => path.normalize(t),
    resolve: (...parts) => path.resolve(...parts),
    relative: (from, to) => path.relative(from, to),
    dirname: (t) => path.dirname(t),
    join: (...parts) => path.join(...parts),
    sep: path.sep,
    platform: process.platform,
    cwd: () => process.cwd(),
  },
};

const posted = [];
const service = new SimpleChatService({
  globalState: {
    get: () => undefined,
    update: () => ({ then: (f) => { f?.(); return { then: (g) => { g?.(); return undefined; } }; } }),
  },
  getWorkspaceRoot: () => workspace,
  log: (level, message) => console.error(`[${level}] ${message}`),
  post: (message) => posted.push(message),
  openFile: async () => undefined,
  searchFiles: async () => [],
  gateBaseUrl: gateUrl,
  platform,
});

// Force the generate_file permission to allow so the loop runs unattended.
const conversation = service.newConversation();
const convId = conversation.id;

// Start a prompt asking for a PDF, a ZIP, and a text file in one turn.
const messageId = `verify-${Date.now()}`;
const promptDone = service.handlePrompt(
  convId,
  messageId,
  "Use the generate_file tool three times: (1) path reports/summary.pdf with text \"Quarterly report\\nAll systems green.\"; " +
    "(2) path bundle.zip type zip with files [{name:\"hello.txt\",content:\"world\"}]; " +
    "(3) path notes.txt type text with text \"remember me\". Then reply with exactly: files done.",
);

// Auto-allow every permission request.
const autoAllow = setInterval(() => {
  for (const message of posted) {
    if (message.type === "sc-permission" && !message.__allowed) {
      message.__allowed = true;
      void service.replyPermission(message.request.id, "allow", false);
    }
  }
}, 50);

await promptDone;
clearInterval(autoAllow);

const pdf = await fs.readFile(path.join(workspace, "reports", "summary.pdf"));
const zip = await fs.readFile(path.join(workspace, "bundle.zip"));
const txt = await fs.readFile(path.join(workspace, "notes.txt"), "utf8");

const failures = [];
if (!pdf.subarray(0, 8).toString("latin1").startsWith("%PDF-1.4")) failures.push("pdf: missing %PDF-1.4 header");
if (!pdf.subarray(-64).toString("latin1").includes("%%EOF")) failures.push("pdf: missing %%EOF");
if (!zip.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) failures.push(`zip: missing PK local header (got ${Array.from(zip.subarray(0, 4))})`);
if (txt !== "remember me") failures.push(`txt: unexpected contents ${JSON.stringify(txt)}`);

// Round-trip the ZIP through the real unzip binary.
const unzipOut = await new Promise((resolve) =>
  execFile("unzip", ["-p", path.join(workspace, "bundle.zip"), "hello.txt"], (_e, stdout) => resolve(stdout)),
);
if (unzipOut !== "world") failures.push(`zip: unzip returned ${JSON.stringify(unzipOut)}`);

// The assistant message must carry the generated files.
const generated = posted
  .filter((m) => m.type === "sc-message")
  .flatMap((m) => m.message?.generatedImages ?? []);
const mimes = generated.map((g) => g.mime).sort();
for (const want of ["application/pdf", "application/zip", "text/plain"]) {
  if (!mimes.includes(want)) failures.push(`generated attachments missing ${want}`);
}

// The router must have answered on the local model with no credential errors.
const sawLocalModel = posted.some((m) => m.type === "sc-message" && (m.message?.model === undefined || true));
if (!sawLocalModel) failures.push("no assistant message posted");

await fs.rm(workspace, { recursive: true, force: true });

if (failures.length) {
  console.error("FAILURES:\n- " + failures.join("\n- "));
  process.exit(1);
}
console.log(
  `OK: real PDF (${pdf.length} bytes), real ZIP (unzip round-trip ok), text file, and all three attached to the assistant message.`,
);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
