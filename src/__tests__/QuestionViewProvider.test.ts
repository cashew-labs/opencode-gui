import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

function setup(notify = true) {
  const warning = vi.fn().mockResolvedValue("Open Questions");
  const execute = vi.fn().mockResolvedValue(undefined);
  const vscode = {
    Uri: { joinPath: vi.fn() },
    workspace: { getConfiguration: () => ({ get: () => notify }) },
    window: { showWarningMessage: warning },
    commands: { executeCommand: execute },
  };
  const module = { exports: {} as Record<string, unknown> };
  const source = readFileSync("src/QuestionViewProvider.ts", "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  runInNewContext(js, {
    module, exports: module.exports,
    require: (id: string) => {
      if (id === "vscode") return vscode;
      if (id === "./extension") return { getLogger: () => ({ info: vi.fn(), warn: vi.fn() }) };
      if (id === "./copilot-bridge") return {};
      throw new Error(id);
    },
    setInterval, clearInterval,
  });
  const Provider = module.exports.QuestionViewProvider as typeof import("../QuestionViewProvider").QuestionViewProvider;
  const provider = new Provider({} as never, {} as never);
  return { provider, warning, execute };
}

const question = {
  id: "one", sessionID: "session",
  questions: [{ header: "First", question: "Choose", options: [] }],
};

describe("question notifications and badge", () => {
  it("notifies once per pending question and badges before the webview is ready", async () => {
    const { provider, warning, execute } = setup();
    provider.setOpenCodeQuestions(new Map([[question.id, question]]));
    provider.setOpenCodeQuestions(new Map([[question.id, question]]));
    expect(warning).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledWith("opencode.questionView.focus"));

    const view = {
      webview: { options: {}, html: "", onDidReceiveMessage: vi.fn(), postMessage: vi.fn() },
      onDidDispose: vi.fn(),
      badge: undefined,
    };
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    expect(view.badge).toEqual({ value: 1, tooltip: "1 pending question" });
    provider.setOpenCodeQuestions(new Map());
    expect(view.badge).toBeUndefined();
    provider.setOpenCodeQuestions(new Map([[question.id, question]]));
    expect(warning).toHaveBeenCalledTimes(2);
    provider.dispose();
  });

  it("respects the notification setting without disabling the badge", () => {
    const { provider, warning } = setup(false);
    provider.setOpenCodeQuestions(new Map([[question.id, question]]));
    const view = {
      webview: { options: {}, html: "", onDidReceiveMessage: vi.fn() },
      onDidDispose: vi.fn(),
      badge: undefined,
    };
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    expect(warning).not.toHaveBeenCalled();
    expect(view.badge).toEqual({ value: 1, tooltip: "1 pending question" });
    provider.dispose();
  });

  it("counts and announces bridge questions alongside OpenCode questions", () => {
    const { provider, warning } = setup();
    const bridge = {
      request: { ...question, id: "mcp:one" }, status: "pending" as const,
      stale: false, firstSeenAt: Date.now(),
    };
    provider.setCopilotQuestions([bridge], []);
    provider.setCopilotQuestions([bridge], []);
    provider.setOpenCodeQuestions(new Map([[question.id, question]]));
    const view = {
      webview: { options: {}, html: "", onDidReceiveMessage: vi.fn() },
      onDidDispose: vi.fn(),
      badge: undefined,
    };
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    expect(warning).toHaveBeenCalledTimes(2);
    expect(view.badge).toEqual({ value: 2, tooltip: "2 pending questions" });
    provider.setCopilotQuestions([], []);
    expect(view.badge).toEqual({ value: 1, tooltip: "1 pending question" });
    provider.dispose();
  });
});
