import { readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

const flush = () => new Promise((resolve) => setImmediate(resolve));

function transpile(file: string): string {
  return ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
}

function postedTypes(webview: { postMessage: ReturnType<typeof vi.fn> }): string[] {
  return webview.postMessage.mock.calls.map((call) => (call[0] as { type: string }).type);
}

function makeWebview() {
  const webview = {
    options: {} as Record<string, unknown>,
    html: "",
    cspSource: "vscode-resource:",
    postMessage: vi.fn().mockResolvedValue(true),
    onDidReceiveMessage: vi.fn(),
    asWebviewUri: (uri: { toString(): string }) => ({
      toString: () => `https://webview/${uri.toString()}`,
    }),
  };
  let handler: ((data: unknown) => Promise<void>) | undefined;
  webview.onDidReceiveMessage.mockImplementation((fn: (data: unknown) => Promise<void>) => {
    handler = fn;
  });
  return { webview, getHandler: () => handler };
}

function makePanel(viewType: string, title: string, column: unknown, options: unknown) {
  const { webview, getHandler } = makeWebview();
  let disposeFn: (() => void) | undefined;
  return {
    viewType,
    title,
    viewColumn: column,
    options,
    webview,
    reveal: vi.fn(),
    onDidDispose: vi.fn((fn: () => void) => {
      disposeFn = fn;
    }),
    dispose: () => disposeFn?.(),
    getHandler,
  };
}

function makeView() {
  const { webview, getHandler } = makeWebview();
  let disposeFn: (() => void) | undefined;
  return {
    webview,
    onDidDispose: vi.fn((fn: () => void) => {
      disposeFn = fn;
    }),
    dispose: () => disposeFn?.(),
    getHandler,
  };
}

function setup() {
  const panels: Array<ReturnType<typeof makePanel>> = [];
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const vscode = {
    Uri: {
      joinPath: vi.fn((base: { fsPath?: string }, ...segments: string[]) => {
        const fsPath = [base?.fsPath ?? String(base), ...segments].join("/");
        return { fsPath, toString: () => `file://${fsPath}` };
      }),
      file: (p: string) => ({ fsPath: p, toString: () => `file://${p}` }),
      parse: (s: string) => ({ toString: () => s }),
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: "/ws" } }],
      getConfiguration: vi.fn(() => ({ get: vi.fn(() => false) })),
      onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
      openTextDocument: vi.fn(),
    },
    window: {
      createWebviewPanel: vi.fn(
        (viewType: string, title: string, column: unknown, options: unknown) => {
          const panel = makePanel(viewType, title, column, options);
          panels.push(panel);
          return panel;
        },
      ),
      activeTextEditor: undefined as { viewColumn: number } | undefined,
      showErrorMessage: vi.fn(),
      showInformationMessage: vi.fn(),
      showTextDocument: vi.fn(),
    },
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 },
    commands: { executeCommand: vi.fn().mockResolvedValue(undefined) },
    env: { openExternal: vi.fn() },
    Position: class {},
    Range: class {},
    Selection: class {},
    TextEditorRevealType: { InCenter: 2 },
  };
  const service = {
    isReady: vi.fn(() => true),
    getServerUrl: vi.fn(() => "http://127.0.0.1:4196"),
    getWorkspaceRoot: vi.fn(() => "/ws"),
    getCurrentSessionId: vi.fn(() => undefined),
    getCurrentSessionTitle: vi.fn(() => undefined),
    getMessages: vi.fn(async () => []),
    initialize: vi.fn(async () => undefined),
  };
  const globalState = {
    get: vi.fn(() => undefined),
    update: vi.fn(async () => undefined),
  };
  const nodeRequire = (id: string) => {
    if (id === "vscode") return vscode;
    if (id === "child_process") return { execFile: vi.fn() };
    if (id === "path") return path;
    if (id === "os") return os;
    if (id === "./extension") return { getLogger: () => logger };
    if (id === "./OpenCodeService") return { OpenCodeService: class {} };
    if (id === "./QuestionGateClient") {
      return {
        QuestionGateClient: class {
          track = async () => true;
          complete = async () => undefined;
          cachedEvents = async () => null;
          isAvailable = () => false;
        },
      };
    }
    if (id === "./ImageStore") {
      return {
        ImageStore: class {
          put = async (image: Record<string, unknown>) => ({
            ...image,
            id: "img1",
            file: "/store/img1.png",
            size: 10,
            storedAt: 1,
          });
          list = () => [];
          pathOf = () => undefined;
        },
        toWebviewImageUri: () => "data:image/png;base64,AA==",
      };
    }
    if (id === "./shared/messages") return { parseWebviewMessage: (data: unknown) => data };
    if (id === "./copilot-bridge") return { respondToCopilotRequest: () => undefined };
    if (id === "./shared/fileReferences") return { parseFileReferenceTarget: () => null };
    if (id === "./shared/opencodeServer") {
      return { getOpenCodeServerPassword: () => "localdev", opencodeAuthHeader: () => undefined };
    }
    if (id === "./shared/messageId") return { extractMessageIdFromBody: () => undefined };
    if (id === "./transport/SseClient") {
      return { SseClient: class { connect() {} close() {} } };
    }
    throw new Error(`unexpected require: ${id}`);
  };
  const providerModule = { exports: {} as Record<string, unknown> };
  runInNewContext(transpile("src/OpenCodeViewProvider.ts"), {
    module: providerModule,
    exports: providerModule.exports,
    require: nodeRequire,
    console,
    process,
  });
  const Provider = providerModule.exports.OpenCodeViewProvider as new (
    uri: unknown,
    service: unknown,
    globalState: unknown,
    storageRoot?: string,
  ) => import("../OpenCodeViewProvider").OpenCodeViewProvider;
  const provider = new Provider({ fsPath: "/ext" } as never, service as never, globalState as never, "/store");
  const view = makeView();
  return { provider, view, panels, vscode, service, globalState, logger };
}

describe("OpenCodeViewProvider panel host", () => {
  it("openPanel creates the conversation panel with the shared webview wiring", () => {
    const { provider, vscode, panels } = setup();
    const panel = provider.openPanel(true);
    expect(panel).toBe(panels[0] as never);
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
      "opencode.chatPanel",
      "OpenCode",
      -1, // ViewColumn.Active: the active editor column
      { enableScripts: true, retainContextWhenHidden: true },
    );
    // Same webview HTML as the sidebar view.
    expect(panels[0].webview.html).toContain('<div id="root"></div>');
    expect((panels[0].webview.options as { enableScripts: boolean }).enableScripts).toBe(true);
    expect(panels[0].reveal).toHaveBeenCalled();
  });

  it("openPanel honours an explicit view column", () => {
    const { provider, vscode } = setup();
    provider.openPanel(true, 3 as never);
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
      "opencode.chatPanel",
      "OpenCode",
      3,
      { enableScripts: true, retainContextWhenHidden: true },
    );
  });

  it("openPanel reuses the open panel instead of stacking tabs", () => {
    const { provider, vscode, panels } = setup();
    const first = provider.openPanel(true);
    const second = provider.openPanel(true);
    expect(second).toBe(first);
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1);
    expect(panels[0].reveal).toHaveBeenCalledTimes(2);
  });

  it("recreates the panel after it was disposed", () => {
    const { provider, vscode, panels } = setup();
    provider.openPanel(true);
    panels[0].dispose();
    provider.openPanel(true);
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(2);
  });

  it("the ready handshake sends init and config to the surface", async () => {
    const { provider, view } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await view.getHandler()!({ type: "ready" });
    const types = postedTypes(view.webview);
    expect(types).toContain("init");
    expect(types).toContain("opencode-config");
  });

  it("sendHostMessage broadcasts to the view and the panel once both are ready", async () => {
    const { provider, view, panels } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await view.getHandler()!({ type: "ready" });
    const panel = provider.openPanel(true) as unknown as ReturnType<typeof makePanel>;
    await panel.getHandler()!({ type: "ready" });

    provider.sendHostMessage({ type: "new-session" });
    expect(postedTypes(view.webview)).toContain("new-session");
    expect(postedTypes(panels[0].webview)).toContain("new-session");
  });

  it("sendHostMessage buffers until a surface is ready", async () => {
    const { provider, view } = setup();
    provider.sendHostMessage({ type: "mcp-questions", questions: [] });
    // Nothing delivered yet — no surface exists.
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await view.getHandler()!({ type: "ready" });
    expect(postedTypes(view.webview)).toContain("mcp-questions");
  });

  it("buffers host messages for a surface that is not ready yet", async () => {
    const { provider, view, panels } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await view.getHandler()!({ type: "ready" });
    provider.openPanel(true); // panel surface exists but has not handshaked
    provider.sendHostMessage({ type: "select-session", sessionId: "ses_1" });
    // The ready view got it immediately; the panel has not.
    expect(postedTypes(view.webview)).toContain("select-session");
    expect(postedTypes(panels[0].webview)).not.toContain("select-session");
    await panels[0].getHandler()!({ type: "ready" });
    expect(postedTypes(panels[0].webview)).toContain("select-session");
  });

  it("handles messages from the panel like the view's", async () => {
    const { provider, panels, globalState } = setup();
    const panel = provider.openPanel(true) as unknown as ReturnType<typeof makePanel>;
    await panel.getHandler()!({ type: "ready" });
    await panel.getHandler()!({ type: "agent-changed", agent: "plan" });
    expect(globalState.update).toHaveBeenCalledWith("opencode.lastUsedAgent", "plan");
    await flush();
  });
});
