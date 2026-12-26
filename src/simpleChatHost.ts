/**
 * simpleChatHost — the Node-side plumbing for {@link SimpleChatService}.
 *
 * The service itself is platform agnostic: it takes an HTTP client, a
 * filesystem, a process runner, and a hashing function. Inside the extension
 * host those come from Node (this file); in the browser bundle they come from
 * `simpleChatWebHost`, which substitutes fetch-based equivalents. Keeping the
 * two apart is what lets the webview bundle import the service without Vite
 * externalizing `http`/`fs`/`child_process`.
 */

import * as http from "http";
import * as fs from "fs";
import * as path from "path";
import { execFile } from "child_process";
import * as crypto from "crypto";
import type {
  HttpClient,
  HttpOptions,
  HttpResult,
  FsHost,
  ProcessHost,
  HashHost,
  PathHost,
} from "./simpleChatPlatform";

/** HTTP over Node's http module, matching the service's request shape. */
export function createHttpClient(): HttpClient {
  const once = (options: HttpOptions) =>
    new Promise<HttpResult>((resolve) => {
      const target = new URL(options.path, options.baseUrl);
      const req = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: `${target.pathname}${target.search}`,
          method: options.method,
          headers: options.headers,
          timeout: options.timeoutMs,
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers as Record<string, string>,
              text,
            }),
          );
          res.on("error", () => resolve({ status: 0, headers: {}, text: "" }));
        },
      );
      req.on("error", () => resolve({ status: 0, headers: {}, text: "" }));
      req.on("timeout", () => {
        req.destroy();
        resolve({ status: 0, headers: {}, text: "" });
      });
      if (options.body !== undefined) req.write(options.body);
      req.end();
    });

  const stream: HttpClient["stream"] = (options, onChunk) => {
    const target = new URL(options.path, options.baseUrl);
    let settled = false;
    let req: http.ClientRequest | null = null;
    let resolve!: (result: HttpResult) => void;
    const finish = (result: HttpResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const promise = new Promise<HttpResult>((res) => {
      resolve = res;
      req = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: `${target.pathname}${target.search}`,
          method: options.method,
          headers: options.headers,
          timeout: options.timeoutMs,
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            text += chunk;
            onChunk(chunk);
          });
          res.on("end", () =>
            finish({
              status: res.statusCode ?? 0,
              headers: res.headers as Record<string, string>,
              text,
            }),
          );
          res.on("error", () => finish({ status: res.statusCode ?? 0, headers: {}, text }));
        },
      );
      req.on("error", () => finish({ status: 0, headers: {}, text: "" }));
      req.on("timeout", () => {
        req?.destroy();
        finish({ status: 0, headers: {}, text: "" });
      });
      if (options.body !== undefined) req.write(options.body);
      req.end();
    });

    const handle = promise as Promise<HttpResult> & { cancel(): void };
    handle.cancel = () => {
      req?.destroy();
      finish({ status: 0, headers: {}, text: "" });
    };
    return handle;
  };

  const client = once as HttpClient;
  client.stream = stream;
  return client;
}

/** Node filesystem, limited to what the tools need. */
export function createFsHost(): FsHost {
  return {
    async stat(target) {
      const stat = await fs.promises.stat(target);
      return { isFile: stat.isFile(), size: stat.size };
    },
    async readFile(target) {
      return fs.promises.readFile(target, "utf8");
    },
    async writeFile(target, content) {
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, content, "utf8");
    },
    async writeBytes(target, bytes) {
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, bytes);
    },
    async readBytes(target) {
      const buffer = await fs.promises.readFile(target);
      return new Uint8Array(buffer);
    },
    async readSlice(target, maxBytes) {
      const stat = await fs.promises.stat(target);
      const handle = await fs.promises.open(target, "r");
      try {
        const length = Math.min(stat.size, maxBytes);
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, 0);
        return { text: buffer.toString("utf8"), truncatedBytes: stat.size - length };
      } finally {
        await handle.close();
      }
    },
    async readdir(target) {
      const entries = await fs.promises.readdir(target, { withFileTypes: true });
      return entries.map((entry) => ({
        name: entry.name,
        isDirectory: entry.isDirectory(),
      }));
    },
  };
}

/** child_process wrapper. */
export function createProcessHost(): ProcessHost {
  return (cmd, args, cwd, timeoutMs) =>
    new Promise((resolve) => {
      execFile(
        cmd,
        args,
        // 64 MB: binary-producing tools (the SVG rasterizers) can write more
        // than the old 10 MB cap and would otherwise fail with ENOBUFS.
        { cwd, maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs },
        (error, stdout, stderr) => {
          const code =
            error && typeof (error as any).code === "number"
              ? (error as any).code
              : error
                ? 1
                : 0;
          resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
        },
      );
    });
}

export function createHashHost(): HashHost {
  return (text) => crypto.createHash("sha256").update(text).digest("hex");
}

export function createPathHost(): PathHost {
  return {
    isAbsolute: (target) => path.isAbsolute(target),
    normalize: (target) => path.normalize(target),
    resolve: (...parts) => path.resolve(...parts),
    relative: (from, to) => path.relative(from, to),
    dirname: (target) => path.dirname(target),
    join: (...parts) => path.join(...parts),
    sep: path.sep,
    platform: process.platform,
    cwd: () => process.cwd(),
  };
}