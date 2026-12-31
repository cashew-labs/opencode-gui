import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

interface Fixture {
  home: string;
  root: string;
  wsA: string;
  wsB: string;
  dirA: string;
  dirB: string;
}

function item(id: string, title: string, status: string, at: number) {
  return { id, title, status, details: "", dependsOn: [], references: [], createdAt: at, updatedAt: at };
}

function hashDir(workspacePath: string): string {
  return crypto.createHash("sha256").update(path.resolve(workspacePath)).digest("hex").slice(0, 16);
}

/**
 * Two fake workspaces under a temp home: proj-a is the current workspace
 * (one open + one done item), proj-b has three in-progress items whose
 * workers cover the freshness states — fresh check-in (running), stale
 * check-in (hung), and no check-in yet (idle).
 */
function makeFixture(): Fixture {
  const home = mkdtempSync(path.join(os.tmpdir(), "todoer-view-"));
  const root = path.join(home, ".myTodoItems");
  const wsA = path.join(home, "proj-a");
  const wsB = path.join(home, "proj-b");
  const dirA = path.join(root, hashDir(wsA));
  const dirB = path.join(root, hashDir(wsB));
  mkdirSync(path.join(dirA, "logs"), { recursive: true });
  mkdirSync(path.join(dirB, "logs"), { recursive: true });
  mkdirSync(path.join(dirB, "checkins"), { recursive: true });
  const now = Date.now();
  writeFileSync(
    path.join(dirA, "items.json"),
    JSON.stringify({
      version: 1,
      workspace: wsA,
      items: [item("a1", "Alpha open", "open", now), item("a2", "Alpha done", "done", now)],
    }),
  );
  writeFileSync(
    path.join(dirB, "items.json"),
    JSON.stringify({
      version: 1,
      workspace: wsB,
      items: [
        { ...item("b1", "Beta running", "inProgress", now), workerSessionID: "ses_b1", workerStartedAt: now - 60000 },
        { ...item("b2", "Beta hung", "inProgress", now), workerSessionID: "ses_b2", workerStartedAt: now - 10 * 60000 },
        { ...item("b3", "Beta idle", "inProgress", now), workerSessionID: "ses_b3", workerStartedAt: now - 30000 },
      ],
    }),
  );
  writeFileSync(
    path.join(dirB, "checkins", "b1.json"),
    JSON.stringify({ sessionID: "ses_b1", at: now - 30000, message: "halfway" }),
  );
  writeFileSync(
    path.join(dirB, "checkins", "b2.json"),
    JSON.stringify({ sessionID: "ses_b2", at: now - 8 * 60000 }),
  );
  return { home, root, wsA, wsB, dirA, dirB };
}

function transpile(file: string): string {
  return ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
}

function setup(
  fixture: Fixture,
  options: {
    getTrackedState?: (directory: string) => import("../types").TodoerState | undefined;
    getTodoRefIndex?: (workspacePath: string) => Promise<Map<string, string>>;
    openDelta?: (target: { folder: string; sha: string }) => Promise<void> | void;
  } = {},
) {
  const nodeOs = { ...os, homedir: () => fixture.home };
  const vscode = {
    Uri: { joinPath: vi.fn(), file: (p: string) => ({ fsPath: p, toString: () => "file://" + p }) },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: fixture.wsA } }],
      openTextDocument: vi.fn().mockResolvedValue({}),
    },
    window: { showTextDocument: vi.fn().mockResolvedValue(undefined) },
    commands: { executeCommand: vi.fn().mockResolvedValue(undefined) },
  };
  const nodeRequire = (id: string) => {
    if (id === "crypto") return crypto;
    if (id === "fs") return fs;
    if (id === "os") return nodeOs;
    if (id === "path") return path;
    throw new Error(id);
  };
  const todoerModule = { exports: {} as Record<string, unknown> };
  runInNewContext(transpile("src/todoer.ts"), {
    module: todoerModule,
    exports: todoerModule.exports,
    require: nodeRequire,
  });

  let onMessage: ((data: unknown) => void) | undefined;
  const view = {
    webview: {
      options: {},
      html: "",
      postMessage: vi.fn(),
      onDidReceiveMessage: vi.fn((fn: (data: unknown) => void) => {
        onMessage = fn;
      }),
    },
    onDidDispose: vi.fn(),
    badge: undefined as { value: number; tooltip: string } | undefined,
  };
  const sendHostMessage = vi.fn();
  const providerModule = { exports: {} as Record<string, unknown> };
  runInNewContext(transpile("src/TodoerViewProvider.ts"), {
    module: providerModule,
    exports: providerModule.exports,
    require: (id: string) => {
      if (id === "vscode") return vscode;
      if (id === "fs") return fs;
      if (id === "os") return nodeOs;
      if (id === "path") return path;
      if (id === "./todoer") return todoerModule.exports;
      if (id === "./extension") return { getLogger: () => ({ info: vi.fn(), warn: vi.fn() }) };
      throw new Error(id);
    },
    setInterval,
    clearInterval,
  });
  const Provider = providerModule.exports.TodoerViewProvider as typeof import("../TodoerViewProvider").TodoerViewProvider;
  const provider = new Provider({} as never, {
    sendHostMessage: (message) => sendHostMessage(message),
    getTrackedState: options.getTrackedState,
    getTodoRefIndex: options.getTodoRefIndex,
    openDelta: options.openDelta,
  });
  return { provider, view, vscode, sendHostMessage, getMessage: () => onMessage };
}

type Payload = {
  type: string;
  workspaces: Array<{
    dir: string;
    name: string;
    workspacePath: string;
    isCurrent: boolean;
    error?: string;
    counts: { open: number; inProgress: number; done: number; total: number };
    items: Array<{
      id: string;
      title: string;
      status: string;
      updatedAt: number;
      worker?: { sessionID: string; status: string; reason: string; attempt: number };
      deltaSha?: string;
    }>;
  }>;
};

function lastPayload(view: ReturnType<typeof setup>["view"]): Payload {
  const calls = view.webview.postMessage.mock.calls;
  return calls[calls.length - 1][0] as Payload;
}

describe("TodoerViewProvider", () => {
  it("groups by workspace with the current workspace first and classifies workers by check-in freshness", () => {
    const fixture = makeFixture();
    const { provider, view, getMessage } = setup(fixture);
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });

    const payload = lastPayload(view);
    expect(payload.type).toBe("todoer-data");
    expect(payload.workspaces.map((w) => w.name)).toEqual(["proj-a", "proj-b"]);
    expect(payload.workspaces[0].isCurrent).toBe(true);
    expect(payload.workspaces[0].workspacePath).toBe(fixture.wsA);
    expect(payload.workspaces[0].counts).toEqual({ open: 1, inProgress: 0, done: 1, total: 2 });
    expect(payload.workspaces[1].isCurrent).toBe(false);
    expect(payload.workspaces[1].counts).toEqual({ open: 0, inProgress: 3, done: 0, total: 3 });

    const byId = new Map(payload.workspaces[1].items.map((i) => [i.id, i]));
    expect(byId.get("b1")?.worker?.status).toBe("running");
    expect(byId.get("b1")?.worker?.reason).toContain("halfway");
    expect(byId.get("b2")?.worker?.status).toBe("hung");
    expect(byId.get("b3")?.worker?.status).toBe("idle");
    expect(payload.workspaces[0].items.every((i) => !i.worker)).toBe(true);

    // Badge counts open + in-progress across every workspace (1 + 3).
    expect(view.badge).toEqual({ value: 4, tooltip: "4 active todo items" });
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("prefers TodoerManager's classified worker state for tracked workspaces", () => {
    const fixture = makeFixture();
    const now = Date.now();
    const trackedState = {
      workspace: fixture.wsB,
      items: [],
      workers: [
        {
          sessionID: "ses_b1",
          itemID: "b1",
          startedAt: now,
          checkInStatus: "recent" as const,
          status: "dead" as const,
          reason: "OpenCode session ses_b1 no longer exists",
          attempt: 1,
        },
      ],
      now,
    };
    const { provider, view, getMessage } = setup(fixture, {
      getTrackedState: (directory) => (directory === fixture.wsB ? trackedState : undefined),
    });
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });

    const payload = lastPayload(view);
    const byId = new Map(payload.workspaces[1].items.map((i) => [i.id, i]));
    expect(byId.get("b1")?.worker?.status).toBe("dead");
    expect(byId.get("b1")?.worker?.reason).toContain("no longer exists");
    // Untracked workers still fall back to freshness classification.
    expect(byId.get("b2")?.worker?.status).toBe("hung");
    expect(byId.get("b3")?.worker?.status).toBe("idle");
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("re-scans on refresh and picks up newly written items", () => {
    const fixture = makeFixture();
    const { provider, view, getMessage } = setup(fixture);
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });
    expect(lastPayload(view).workspaces[1].counts.inProgress).toBe(3);

    const now = Date.now();
    writeFileSync(
      path.join(fixture.dirB, "items.json"),
      JSON.stringify({
        version: 1,
        workspace: fixture.wsB,
        items: [
          { ...item("b1", "Beta running", "inProgress", now), workerSessionID: "ses_b1", workerStartedAt: now },
          item("b4", "Beta fresh", "open", now),
        ],
      }),
    );
    getMessage()!({ type: "refresh" });
    const payload = lastPayload(view);
    expect(payload.workspaces[1].counts).toEqual({ open: 1, inProgress: 1, done: 0, total: 2 });
    expect(payload.workspaces[1].items.map((i) => i.id)).toEqual(["b1", "b4"]);
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("opens an item log from the view, creating it when missing", async () => {
    const fixture = makeFixture();
    const { provider, view, vscode, getMessage } = setup(fixture);
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    const logFile = path.join(fixture.dirB, "logs", "b1.jsonl");
    expect(existsSync(logFile)).toBe(false);

    await getMessage()!({ type: "open-log", dir: fixture.dirB, itemId: "b1" });
    expect(existsSync(logFile)).toBe(true);
    expect(readFileSync(logFile, "utf8")).toContain("log-created");
    expect(vscode.workspace.openTextDocument).toHaveBeenCalledTimes(1);
    const opened = vscode.workspace.openTextDocument.mock.calls[0][0] as { fsPath: string };
    expect(opened.fsPath).toBe(logFile);
    expect(vscode.window.showTextDocument).toHaveBeenCalledTimes(1);
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("jumps to a worker session through the chat view", async () => {
    const fixture = makeFixture();
    const { provider, view, vscode, sendHostMessage, getMessage } = setup(fixture);
    provider.resolveWebviewView(view as never, {} as never, {} as never);

    await getMessage()!({ type: "open-session", sessionID: "ses_x" });
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("opencode.chatView.focus");
    expect(sendHostMessage).toHaveBeenCalledWith({ type: "select-session", sessionId: "ses_x" });
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("ignores log requests outside the todo root", async () => {
    const fixture = makeFixture();
    const { provider, view, vscode, getMessage } = setup(fixture);
    provider.resolveWebviewView(view as never, {} as never, {} as never);

    await getMessage()!({ type: "open-log", dir: os.tmpdir(), itemId: "b1" });
    expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("marks items with deltaSha when the workspace git log references them", async () => {
    const fixture = makeFixture();
    const { provider, view, getMessage } = setup(fixture, {
      getTodoRefIndex: async (workspacePath) =>
        workspacePath === fixture.wsA
          ? new Map([["a1", "sha-a1"]])
          : new Map([["b1", "sha-b1"], ["b2", "sha-b2"]]),
    });
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });

    // First paint has no delta links yet; the async git-log index lands and
    // re-posts the dashboard with them.
    await new Promise((resolve) => setImmediate(resolve));
    const payload = lastPayload(view);
    const wsAItems = new Map(payload.workspaces[0].items.map((i) => [i.id, i]));
    const wsBItems = new Map(payload.workspaces[1].items.map((i) => [i.id, i]));
    expect(wsAItems.get("a1")?.deltaSha).toBe("sha-a1");
    expect(wsAItems.get("a2")?.deltaSha).toBeUndefined();
    expect(wsBItems.get("b1")?.deltaSha).toBe("sha-b1");
    expect(wsBItems.get("b2")?.deltaSha).toBe("sha-b2");
    expect(wsBItems.get("b3")?.deltaSha).toBeUndefined();
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("forwards open-delta clicks to the delta jump dep", async () => {
    const fixture = makeFixture();
    const openDelta = vi.fn();
    const { provider, view, getMessage } = setup(fixture, { openDelta });
    provider.resolveWebviewView(view as never, {} as never, {} as never);

    await getMessage()!({ type: "open-delta", folder: fixture.wsA, sha: "sha-a1" });
    expect(openDelta).toHaveBeenCalledWith({ folder: fixture.wsA, sha: "sha-a1" });
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("openItem expands an item, replaying the jump when the view is not ready", async () => {
    const fixture = makeFixture();
    const { provider, view, getMessage } = setup(fixture);

    // Jump requested before the view exists: stored and replayed on ready.
    provider.openItem("b1");
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });
    const calls = view.webview.postMessage.mock.calls;
    expect(calls.some((call) => (call[0] as { type: string }).type === "open-item" && (call[0] as { itemId: string }).itemId === "b1")).toBe(true);

    // Once ready, openItem posts immediately.
    provider.openItem("a1");
    const after = view.webview.postMessage.mock.calls;
    expect((after[after.length - 1][0] as { type: string; itemId: string })).toEqual({
      type: "open-item",
      itemId: "a1",
    });
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });
});
