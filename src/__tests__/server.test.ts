import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";

const { mockSpawn, mockSpawnSync, mockCreateOpencodeClient } = vi.hoisted(
  () => ({
    mockSpawn: vi.fn(),
    mockSpawnSync: vi.fn(),
    mockCreateOpencodeClient: vi.fn(),
  }),
);

vi.mock("cross-spawn", () => ({
  default: mockSpawn,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: mockSpawnSync,
  };
});

vi.mock("@opencode-ai/sdk/v2", () => ({
  createOpencodeClient: mockCreateOpencodeClient,
}));

import {
  buildSafeChildEnv,
  createOpencode,
  createOpencodeServer,
} from "../server";

interface FakeChildProcess extends EventEmitter {
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn<[], boolean>>;
}

function createFakeProc(pid = 4242): FakeChildProcess {
  const emitter = new EventEmitter() as FakeChildProcess;
  emitter.pid = pid;
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.kill = vi.fn(() => {
    emitter.signalCode = "SIGTERM";
    return true;
  });
  return emitter;
}

describe("buildSafeChildEnv()", () => {
  it("strips relative/empty/drive-relative PATH entries and sets NoDefaultCurrentDirectoryInExePath on win32 without mutating input", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      Path: '.;.\\bin;\\relative-root;"C:\\Program Files\\nodejs";C:\\Users\\test\\AppData\\Roaming\\npm;relative\\dir;;',
      PATH: "should-be-deduped",
      EXISTING: "keep",
    };
    const snapshot = { ...baseEnv };

    const result = buildSafeChildEnv(
      baseEnv,
      { OPENCODE_CONFIG_CONTENT: "{}" },
      "win32",
    );

    expect(baseEnv).toEqual(snapshot);
    expect(result.Path).toBeUndefined();
    expect(result.PATH).toBe(
      '"C:\\Program Files\\nodejs";C:\\Users\\test\\AppData\\Roaming\\npm',
    );
    expect(result.NoDefaultCurrentDirectoryInExePath).toBe("1");
    expect(result.OPENCODE_CONFIG_CONTENT).toBe("{}");
    expect(result.EXISTING).toBe("keep");
  });

  it("preserves UNC paths on win32", () => {
    const result = buildSafeChildEnv(
      { PATH: "\\\\server\\share\\bin;." },
      undefined,
      "win32",
    );
    expect(result.PATH).toBe("\\\\server\\share\\bin");
  });

  it("preserves PATH and avoids Windows env flags on non-Windows platforms", () => {
    const result = buildSafeChildEnv(
      { PATH: "./local/bin:/usr/local/bin" },
      { OPENCODE_CONFIG_CONTENT: "{}" },
      "linux",
    );
    expect(result.PATH).toBe("./local/bin:/usr/local/bin");
    expect(result.NoDefaultCurrentDirectoryInExePath).toBeUndefined();
  });
});

describe("createOpencodeServer()", () => {
  let fakeProc: FakeChildProcess;

  beforeEach(() => {
    vi.clearAllMocks();
    fakeProc = createFakeProc(9876);
    mockSpawn.mockReturnValue(fakeProc as unknown as ChildProcess);
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes cwd, windowsHide:true, and sanitized env to cross-spawn", async () => {
    const promise = createOpencodeServer({
      hostname: "127.0.0.1",
      port: 0,
      timeout: 5000,
      cwd: "C:\\workspace\\project",
      config: { logLevel: "INFO" },
    });

    fakeProc.stdout.write("opencode server listening on http://127.0.0.1:4321\n");
    const server = await promise;

    expect(server.url).toBe("http://127.0.0.1:4321");
    expect(mockSpawn).toHaveBeenCalledWith(
      "opencode",
      ["serve", "--hostname=127.0.0.1", "--port=0", "--log-level=INFO"],
      expect.objectContaining({
        cwd: "C:\\workspace\\project",
        windowsHide: true,
        env: expect.objectContaining({
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ logLevel: "INFO" }),
        }),
      }),
    );
  });

  it("waits for complete newline-terminated lines when readiness output is fragmented", async () => {
    const promise = createOpencodeServer({ timeout: 5000 });

    fakeProc.stdout.write("Warning: OPENCODE_SERVER_PASSWORD is not set\n");
    fakeProc.stdout.write("opencode server listening on http://127.0.");
    await new Promise((r) => setTimeout(r, 20));
    fakeProc.stdout.write("0.1:51234\r\n");

    const server = await promise;
    expect(server.url).toBe("http://127.0.0.1:51234");
  });

  it("accepts readiness output at EOF without trailing newline and supports server listening prefix", async () => {
    const promise = createOpencodeServer({ timeout: 5000 });

    fakeProc.stdout.write("server listening on http://127.0.0.1:6123");
    fakeProc.stdout.end();

    const server = await promise;
    expect(server.url).toBe("http://127.0.0.1:6123");
  });

  it("rejects and stops process tree when readiness line has no valid URL", async () => {
    const promise = createOpencodeServer({ timeout: 5000 });
    fakeProc.stdout.write("opencode server listening on not-a-url\n");

    await expect(promise).rejects.toThrow(
      "Failed to parse server url from output",
    );
    if (process.platform === "win32") {
      expect(mockSpawnSync).toHaveBeenCalledWith(
        "taskkill",
        ["/pid", "9876", "/T", "/F"],
        { windowsHide: true },
      );
    } else {
      expect(fakeProc.kill).toHaveBeenCalled();
    }
  });

  it("rejects and stops process tree on startup timeout", async () => {
    vi.useFakeTimers();
    const promise = createOpencodeServer({ timeout: 100 });
    const assertion = expect(promise).rejects.toThrow(
      "Timeout waiting for server to start after 100ms",
    );

    await vi.advanceTimersByTimeAsync(100);
    await assertion;

    if (process.platform === "win32") {
      expect(mockSpawnSync).toHaveBeenCalledWith(
        "taskkill",
        ["/pid", "9876", "/T", "/F"],
        { windowsHide: true },
      );
    } else {
      expect(fakeProc.kill).toHaveBeenCalled();
    }
  });

  it("rejects with captured output when server exits before becoming ready", async () => {
    const promise = createOpencodeServer({ timeout: 5000 });
    fakeProc.stderr.write("fatal startup error\n");
    fakeProc.exitCode = 1;
    fakeProc.emit("exit", 1);

    await expect(promise).rejects.toThrow(
      "Server exited with code 1\nServer output:\nfatal startup error",
    );
  });

  it("rejects and cleans up on AbortSignal before or during startup", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      createOpencodeServer({ signal: preAborted.signal }),
    ).rejects.toThrow("Aborted");
    expect(mockSpawn).not.toHaveBeenCalled();

    const controller = new AbortController();
    const promise = createOpencodeServer({
      signal: controller.signal,
      timeout: 5000,
    });
    controller.abort();

    await expect(promise).rejects.toThrow("Aborted");
    if (process.platform === "win32") {
      expect(mockSpawnSync).toHaveBeenCalledWith(
        "taskkill",
        ["/pid", "9876", "/T", "/F"],
        { windowsHide: true },
      );
    } else {
      expect(fakeProc.kill).toHaveBeenCalled();
    }
  });

  it("stops the process tree on close() and falls back to proc.kill if taskkill fails on win32", async () => {
    const promise = createOpencodeServer({ timeout: 5000 });
    fakeProc.stdout.write("opencode server listening on http://127.0.0.1:4096\n");
    const server = await promise;

    mockSpawnSync.mockReturnValueOnce({ status: 1, error: undefined });
    server.close();

    if (process.platform === "win32") {
      expect(mockSpawnSync).toHaveBeenCalledWith(
        "taskkill",
        ["/pid", "9876", "/T", "/F"],
        { windowsHide: true },
      );
    }
    expect(fakeProc.kill).toHaveBeenCalled();
  });

  it("closes the server if createOpencodeClient throws", async () => {
    mockCreateOpencodeClient.mockImplementationOnce(() => {
      throw new Error("client init failed");
    });

    const promise = createOpencode({ timeout: 5000 });
    fakeProc.stdout.write("opencode server listening on http://127.0.0.1:4096\n");

    await expect(promise).rejects.toThrow("client init failed");
    if (process.platform === "win32") {
      expect(mockSpawnSync).toHaveBeenCalledWith(
        "taskkill",
        ["/pid", "9876", "/T", "/F"],
        { windowsHide: true },
      );
    } else {
      expect(fakeProc.kill).toHaveBeenCalled();
    }
  });
});

describe("real cross-spawn Windows .cmd integration", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it.skipIf(process.platform !== "win32")(
    "launches .cmd from absolute PATH, skips cwd and relative entries, and kills child process tree on close",
    async () => {
      const actualCrossSpawnModule = await vi.importActual<
        typeof import("cross-spawn") & {
          default?: typeof import("cross-spawn");
        }
      >("cross-spawn");
      const actualCrossSpawn =
        actualCrossSpawnModule.default ?? actualCrossSpawnModule;
      const actualCp = await vi.importActual<typeof import("node:child_process")>(
        "node:child_process",
      );

      const pathDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-real-path-"));
      const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-real-ws-"));
      tempDirs.push(pathDir, wsDir);

      fs.mkdirSync(path.join(wsDir, "bin"));
      fs.writeFileSync(
        path.join(wsDir, "opencode.cmd"),
        "@echo WRONG_CWD 1>&2\r\n@exit /b 99\r\n",
      );
      fs.writeFileSync(
        path.join(wsDir, "bin", "opencode.cmd"),
        "@echo WRONG_REL 1>&2\r\n@exit /b 98\r\n",
      );

      const childScript = path.join(pathDir, "fake-server.js");
      const pidFile = path.join(pathDir, "child.pid");
      fs.writeFileSync(
        childScript,
        [
          'const fs = require("fs");',
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
          'process.stdout.write("opencode server listening on http://127.0.");',
          'setTimeout(() => process.stdout.write("0.1:45678\\n"), 30);',
          "setInterval(() => {}, 1000);",
        ].join("\n"),
      );

      fs.writeFileSync(
        path.join(pathDir, "opencode.cmd"),
        `@echo off\r\n"${process.execPath}" "${childScript}" %*\r\n`,
      );

      const env = buildSafeChildEnv(
        {
          ...process.env,
          PATH: `.;.\\bin;${pathDir};${process.env.PATH ?? ""}`,
        },
        {},
        "win32",
      );

      const proc = actualCrossSpawn("opencode", ["serve", "--port=0"], {
        cwd: wsDir,
        windowsHide: true,
        env,
      });

      const url = await new Promise<string>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("timeout")), 5000);
        proc.stdout?.on("data", (chunk: Buffer) => {
          buf += chunk.toString();
          const idx = buf.indexOf("\n");
          if (idx !== -1) {
            clearTimeout(timer);
            resolve(buf.slice(0, idx).trim());
          }
        });
        proc.on("exit", (code: number | null) => {
          clearTimeout(timer);
          reject(new Error(`exited ${code}`));
        });
      });

      expect(url).toBe("opencode server listening on http://127.0.0.1:45678");
      const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(childPid).toBeGreaterThan(0);

      actualCp.spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], {
        windowsHide: true,
      });

      let alive = true;
      for (let i = 0; i < 20; i++) {
        try {
          process.kill(childPid, 0);
          await new Promise((r) => setTimeout(r, 50));
        } catch {
          alive = false;
          break;
        }
      }
      expect(alive).toBe(false);
    },
  );
});
