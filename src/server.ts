import { createOpencodeClient } from "@opencode-ai/sdk/v2";
import { spawnSync, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import spawn from "cross-spawn";

const MAX_OUTPUT_CHARS = 16 * 1024;
const READY_LINE_PREFIXES = ["opencode server listening", "server listening"];

export interface ServerOptions {
  hostname?: string;
  port?: number;
  timeout?: number;
  signal?: AbortSignal;
  cwd?: string;
  config?: {
    logLevel?: string;
    [key: string]: unknown;
  };
}

export interface OpencodeServer {
  url: string;
  close(): void;
}

/**
 * Returns true for drive-qualified (`C:\...`) or UNC (`\\host\share`) paths,
 * rejecting empty, relative (`.`, `.\bin`), and drive-relative (`\bin`) entries.
 */
function isAbsoluteWindowsPath(entry: string): boolean {
  const cleaned = entry.trim().replace(/^"+|"+$/g, "");
  return /^[a-zA-Z]:[\\/]/.test(cleaned) || /^\\\\[^\\]/.test(cleaned);
}

/**
 * Builds a child-process environment without mutating `process.env`.
 * On Windows, strips relative PATH segments and sets
 * `NoDefaultCurrentDirectoryInExePath=1` so `cwd` cannot shadow CLI binaries.
 */
export function buildSafeChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...extraEnv };

  if (platform === "win32") {
    let rawPath = "";
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path") {
        if (!rawPath && typeof env[key] === "string") {
          rawPath = env[key] as string;
        }
        delete env[key];
      }
    }

    const safePath = rawPath
      .split(path.win32.delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && isAbsoluteWindowsPath(entry))
      .join(path.win32.delimiter);

    env.PATH = safePath;
    env.NoDefaultCurrentDirectoryInExePath = "1";
  }

  return env;
}

function stopProcess(proc: ChildProcess): void {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }

  if (process.platform === "win32" && proc.pid) {
    const result = spawnSync(
      "taskkill",
      ["/pid", String(proc.pid), "/T", "/F"],
      { windowsHide: true },
    );
    if (!result.error && result.status === 0) {
      return;
    }
  }

  if (proc.pid) {
    try {
      proc.kill();
    } catch {
      // Process may already have exited between exitCode check and kill.
    }
  }
}

function parseReadyLine(line: string): { matched: boolean; url?: string } {
  const trimmed = line.replace(/\r$/, "");
  const isReadyLine = READY_LINE_PREFIXES.some((prefix) =>
    trimmed.startsWith(prefix),
  );
  if (!isReadyLine) {
    return { matched: false };
  }

  const match = trimmed.match(/on\s+(https?:\/\/\S+)/);
  return { matched: true, url: match?.[1] };
}

export async function createOpencodeServer(
  options?: ServerOptions,
): Promise<OpencodeServer> {
  const hostname = options?.hostname ?? "127.0.0.1";
  const port = options?.port ?? 4096;
  const timeout = options?.timeout ?? 5000;
  const signal = options?.signal;
  const config = options?.config;

  if (signal?.aborted) {
    throw new Error("Aborted");
  }

  const args = [
    "serve",
    `--hostname=${hostname}`,
    `--port=${port}`,
  ];
  if (config?.logLevel) {
    args.push(`--log-level=${config.logLevel}`);
  }

  const proc = spawn("opencode", args, {
    cwd: options?.cwd,
    windowsHide: true,
    env: buildSafeChildEnv(process.env, {
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config ?? {}),
    }),
  });

  const url = await new Promise<string>((resolve, reject) => {
    let settled = false;
    let output = "";
    let lineBuffer = "";

    const appendOutput = (text: string) => {
      if (settled) return;
      output += text;
      if (output.length > MAX_OUTPUT_CHARS) {
        output = output.slice(-MAX_OUTPUT_CHARS);
      }
    };

    const cleanup = () => {
      clearTimeout(timeoutId);
      signal?.removeEventListener("abort", onAbort);
      proc.stdout?.off("data", onStdoutData);
      proc.stdout?.off("end", onStdoutEnd);
      proc.stderr?.off("data", onStderrData);
      // Keep pipes draining so a long-lived server never blocks on a full stdout/stderr buffer.
      proc.stdout?.resume();
      proc.stderr?.resume();
      proc.off("exit", onExit);
      proc.off("error", onError);
    };

    const fail = (error: Error, killChild: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (killChild) {
        stopProcess(proc);
      }
      reject(error);
    };

    const succeed = (serverUrl: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(serverUrl);
    };

    const inspectLine = (line: string): boolean => {
      const parsed = parseReadyLine(line);
      if (!parsed.matched) {
        return false;
      }
      if (!parsed.url) {
        fail(
          new Error(`Failed to parse server url from output: ${line.trim()}`),
          true,
        );
        return true;
      }
      succeed(parsed.url);
      return true;
    };

    const onStdoutData = (chunk: Buffer) => {
      const text = chunk.toString();
      appendOutput(text);
      lineBuffer += text;

      let newlineIndex: number;
      while ((newlineIndex = lineBuffer.indexOf("\n")) !== -1) {
        const line = lineBuffer.slice(0, newlineIndex);
        lineBuffer = lineBuffer.slice(newlineIndex + 1);
        if (inspectLine(line)) {
          return;
        }
      }
    };

    const onStdoutEnd = () => {
      if (lineBuffer.length > 0) {
        const remaining = lineBuffer;
        lineBuffer = "";
        inspectLine(remaining);
      }
    };

    const onStderrData = (chunk: Buffer) => {
      appendOutput(chunk.toString());
    };

    const onExit = (code: number | null, exitSignal: NodeJS.Signals | null) => {
      const reason = code !== null ? `code ${code}` : `signal ${exitSignal}`;
      let msg = `Server exited with ${reason}`;
      if (output.trim()) {
        msg += `\nServer output:\n${output}`;
      }
      fail(new Error(msg), false);
    };

    const onError = (error: Error) => {
      fail(error, true);
    };

    const onAbort = () => {
      fail(new Error("Aborted"), true);
    };

    const timeoutId = setTimeout(() => {
      fail(
        new Error(
          `Timeout waiting for server to start after ${timeout}ms`,
        ),
        true,
      );
    }, timeout);

    signal?.addEventListener("abort", onAbort, { once: true });
    proc.stdout?.on("data", onStdoutData);
    proc.stdout?.on("end", onStdoutEnd);
    proc.stderr?.on("data", onStderrData);
    proc.on("exit", onExit);
    proc.on("error", onError);
  });

  return {
    url,
    close() {
      stopProcess(proc);
    },
  };
}

export async function createOpencode(options?: ServerOptions) {
  const server = await createOpencodeServer(options);
  try {
    const client = createOpencodeClient({ baseUrl: server.url });
    return { client, server };
  } catch (error) {
    server.close();
    throw error;
  }
}
