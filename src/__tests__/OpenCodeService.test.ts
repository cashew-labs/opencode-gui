import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockCreateOpencode,
  mockBuildSafeChildEnv,
  mockSpawnSync,
  mockShowErrorMessage,
  mockOpenExternal,
  mockLogger,
} = vi.hoisted(() => ({
  mockCreateOpencode: vi.fn(),
  mockBuildSafeChildEnv: vi.fn(() => ({ PATH: "C:\\safe", NoDefaultCurrentDirectoryInExePath: "1" })),
  mockSpawnSync: vi.fn(),
  mockShowErrorMessage: vi.fn(),
  mockOpenExternal: vi.fn(),
  mockLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("vscode", () => ({
  window: {
    showErrorMessage: mockShowErrorMessage,
  },
  env: {
    openExternal: mockOpenExternal,
  },
  Uri: {
    parse: (value: string) => ({ toString: () => value }),
  },
}));

vi.mock("../extension", () => ({
  getLogger: () => mockLogger,
}));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    spawnSync: mockSpawnSync,
  };
});

vi.mock("../server", () => ({
  createOpencode: mockCreateOpencode,
  buildSafeChildEnv: mockBuildSafeChildEnv,
}));

import { OpenCodeService } from "../OpenCodeService";

describe("OpenCodeService", () => {
  let service: OpenCodeService;
  let tempDirs: string[];

  beforeEach(() => {
    service = new OpenCodeService();
    tempDirs = [];
    vi.clearAllMocks();
    mockSpawnSync.mockReturnValue({
      status: 0,
      stdout: "C:\\Users\\test\\AppData\\Roaming\\npm\\opencode.cmd\r\n",
      stderr: "",
    });
  });

  afterEach(() => {
    service.dispose();
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("initialize() and dispose()", () => {
    it("passes cwd to createOpencode without mutating process.cwd() or process.env", async () => {
      const workspaceDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "opencode-ws-"),
      );
      tempDirs.push(workspaceDir);

      const chdirSpy = vi.spyOn(process, "chdir");
      const envSnapshot = { ...process.env };
      const close = vi.fn();

      mockCreateOpencode.mockResolvedValue({
        client: { session: { messages: vi.fn() } },
        server: { url: "http://127.0.0.1:51234", close },
      });

      try {
        await service.initialize(workspaceDir);

        expect(chdirSpy).not.toHaveBeenCalled();
        expect(process.env).toEqual(envSnapshot);
        expect(mockCreateOpencode).toHaveBeenCalledWith({
          hostname: "127.0.0.1",
          port: 0,
          timeout: 15000,
          cwd: workspaceDir,
        });
        expect(service.isReady()).toBe(true);
        expect(service.getWorkspaceRoot()).toBe(workspaceDir);
        expect(service.getServerUrl()).toBe("http://127.0.0.1:51234");

        service.dispose();
        expect(close).toHaveBeenCalledTimes(1);
        expect(service.isReady()).toBe(false);
        expect(service.getServerUrl()).toBeUndefined();
      } finally {
        chdirSpy.mockRestore();
      }
    });

    it("omits cwd when workspaceRoot does not exist", async () => {
      mockCreateOpencode.mockResolvedValue({
        client: { session: { messages: vi.fn() } },
        server: { url: "http://127.0.0.1:4096", close: vi.fn() },
      });

      await service.initialize(path.join(os.tmpdir(), "nonexistent-dir-12345"));

      expect(mockCreateOpencode).toHaveBeenCalledWith({
        hostname: "127.0.0.1",
        port: 0,
        timeout: 15000,
        cwd: undefined,
      });
    });

    it("checks CLI availability safely using sanitized env and windowsHide:true", async () => {
      mockSpawnSync.mockReturnValue({
        status: 1,
        stdout: "",
        stderr: "not found",
      });

      await expect(service.initialize()).rejects.toThrow(
        "OpenCode CLI was not found on PATH",
      );

      expect(mockSpawnSync).toHaveBeenCalledWith(
        process.platform === "win32" ? "where" : "which",
        [process.platform === "win32" ? "$PATH:opencode" : "opencode"],
        expect.objectContaining({
          encoding: "utf8",
          windowsHide: true,
        }),
      );
      expect(mockCreateOpencode).not.toHaveBeenCalled();
      expect(mockShowErrorMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe("getMessages()", () => {
    it("throws when called before initialize()", async () => {
      await expect(service.getMessages("s1")).rejects.toThrow(
        "OpenCode not initialized",
      );
    });

    it("returns SDK data or empty array", async () => {
      const messages = [{ id: "m1", role: "user" }];
      const mockMessages = vi.fn().mockResolvedValue({ data: messages });
      mockCreateOpencode.mockResolvedValue({
        client: { session: { messages: mockMessages } },
        server: { url: "http://127.0.0.1:4096", close: vi.fn() },
      });

      await service.initialize();
      await expect(service.getMessages("s1")).resolves.toEqual(messages);
      expect(mockMessages).toHaveBeenCalledWith({ sessionID: "s1" });

      mockMessages.mockResolvedValueOnce({ data: undefined });
      await expect(service.getMessages("s1")).resolves.toEqual([]);
    });

    it("throws when SDK returns an error", async () => {
      mockCreateOpencode.mockResolvedValue({
        client: {
          session: {
            messages: vi.fn().mockResolvedValue({ error: { message: "bad" } }),
          },
        },
        server: { url: "http://127.0.0.1:4096", close: vi.fn() },
      });

      await service.initialize();
      await expect(service.getMessages("s1")).rejects.toThrow(
        "Failed to get messages",
      );
    });
  });
});
