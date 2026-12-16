/**
 * Windows-compatible wrapper around the opencode-ai SDK server launcher.
 *
 * The upstream SDK's createOpencodeServer has two issues on Windows:
 *
 * 1. spawn("opencode", ...) without shell:true fails with ENOENT because
 *    npm installs opencode as a .cmd shim on Windows, and Node's spawn()
 *    does not resolve .cmd files unless shell:true is set.
 *
 * 2. The server ready-detection waits for a line starting with
 *    "opencode server listening" but the actual CLI output is
 *    "server listening on http://..." (no "opencode" prefix).
 *
 * This wrapper patches both issues. It can be removed once the upstream
 * SDK is fixed (https://github.com/opencode-ai/opencode).
 */

import { spawn } from "node:child_process";
import { createOpencodeClient } from "@opencode-ai/sdk/v2";

interface ServerOptions {
  hostname?: string;
  port?: number;
  timeout?: number;
  signal?: AbortSignal;
  config?: {
    logLevel?: string;
    [key: string]: unknown;
  };
}

interface OpencodeServer {
  url: string;
  close(): void;
}

export async function createOpencodeServer(
  options?: ServerOptions,
): Promise<OpencodeServer> {
  const opts = Object.assign(
    {
      hostname: "127.0.0.1",
      port: 0,
      timeout: 15000,
    },
    options ?? {},
  );

  const args = [
    "serve",
    `--hostname=${opts.hostname}`,
    `--port=${opts.port}`,
  ];

  if (opts.config?.logLevel) {
    args.push(`--log-level=${opts.config.logLevel}`);
  }

  const proc = spawn("opencode", args, {
    signal: opts.signal,
    // Fix 1: use shell on Windows so Node resolves the .cmd shim installed
    // by npm instead of trying to execute the bare Unix shell script.
    shell: process.platform === "win32",
    env: {
      ...process.env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(opts.config ?? {}),
    },
  });

  const url = await new Promise<string>((resolve, reject) => {
    const id = setTimeout(() => {
      reject(
        new Error(
          `Timeout waiting for server to start after ${opts.timeout}ms`,
        ),
      );
    }, opts.timeout);

    let output = "";

    proc.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      for (const line of output.split("\n")) {
        // Fix 2: match both the legacy prefix ("opencode server listening")
        // and the current CLI output ("server listening on ...").
        if (
          line.startsWith("opencode server listening") ||
          line.startsWith("server listening")
        ) {
          const match = line.match(/on\s+(https?:\/\/[^\s]+)/);
          if (!match) {
            clearTimeout(id);
            reject(
              new Error(`Failed to parse server URL from output: ${line}`),
            );
            return;
          }
          clearTimeout(id);
          resolve(match[1]);
          return;
        }
      }
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });

    proc.on("exit", (code) => {
      clearTimeout(id);
      let msg = `OpenCode server exited with code ${code}`;
      if (output.trim()) {
        msg += `\nServer output:\n${output}`;
      }
      reject(new Error(msg));
    });

    proc.on("error", (error) => {
      clearTimeout(id);
      reject(error);
    });

    opts.signal?.addEventListener("abort", () => {
      clearTimeout(id);
      reject(new Error("Aborted"));
    });
  });

  return {
    url,
    close() {
      proc.kill();
    },
  };
}

export async function createOpencode(options?: ServerOptions) {
  const server = await createOpencodeServer(options);
  const client = createOpencodeClient({ baseUrl: server.url });
  return { client, server };
}
