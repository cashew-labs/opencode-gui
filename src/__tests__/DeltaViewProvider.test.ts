import { readFileSync } from "node:fs";
import * as path from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { LOG_FIELD_SEP } from "../delta";

const WS = "/ws";

function transpile(file: string): string {
  return ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function logLine(sha: string, short: string, subject: string): string {
  return [sha, short, "Ada", "2026-12-31T10:00:00+01:00", subject].join(LOG_FIELD_SEP);
}

interface GitScenario {
  /** key: `${cwd} ${args.join(" ")}` -> stdout, or a rejection message. */
  responses: Map<string, string | Error>;
  calls: string[];
}

function makeGit(scenario: GitScenario) {
  return async (cwd: string, args: string[]): Promise<string> => {
    const key = `${cwd} ${args.join(" ")}`;
    scenario.calls.push(key);
    const response = scenario.responses.get(key);
    if (response === undefined) throw new Error(`unexpected git call: ${key}`);
    if (response instanceof Error) throw response;
    return response;
  };
}

function baseScenario(): GitScenario {
  const responses = new Map<string, string | Error>();
  // Branch main tracks origin/tracking; the live remote branch is origin/main.
  responses.set(`${WS} rev-parse --abbrev-ref HEAD`, "main\n");
  responses.set(`${WS} rev-parse --abbrev-ref @{u}`, "origin/tracking\n");
  responses.set(`${WS} symbolic-ref refs/remotes/origin/HEAD`, "refs/remotes/origin/main\n");
  responses.set(`${WS} rev-parse --verify --quiet refs/remotes/origin/main`, "deadbeef\n");
  responses.set(
    `${WS} log --format=%H${LOG_FIELD_SEP}%h${LOG_FIELD_SEP}%an${LOG_FIELD_SEP}%aI${LOG_FIELD_SEP}%s origin/tracking..HEAD`,
    logLine("aaaaaaa1", "aaaaaaa", "feat: add thing todo_0123456789abcdef") +
      "\n" +
      logLine("bbbbbbb2", "bbbbbbb", "no prefix note") +
      "\n",
  );
  responses.set(
    `${WS} log --format=%H${LOG_FIELD_SEP}%h${LOG_FIELD_SEP}%an${LOG_FIELD_SEP}%aI${LOG_FIELD_SEP}%s origin/main..HEAD`,
    logLine("aaaaaaa1", "aaaaaaa", "feat: add thing todo_0123456789abcdef") + "\n",
  );
  responses.set(
    `${WS} log --format=%H${LOG_FIELD_SEP}%h${LOG_FIELD_SEP}%an${LOG_FIELD_SEP}%aI${LOG_FIELD_SEP}%s HEAD`,
    logLine("ccccccc3", "ccccccc", "chore: never pushed") + "\n",
  );
  responses.set(
    `${WS} log --format=%H%x1f%s`,
    "aaaaaaa1" + LOG_FIELD_SEP + "feat: add thing todo_0123456789abcdef\n" +
      "ddddddd4" + LOG_FIELD_SEP + "fix: workitem:42 follow-up\n",
  );
  responses.set(
    `${WS} show --format= --name-status -M aaaaaaa1`,
    "A\tsrc/new.ts\nM\tsrc/mod.ts\n",
  );
  responses.set(`${WS} show --format= --numstat -M aaaaaaa1`, "4\t0\tsrc/new.ts\n1\t2\tsrc/mod.ts\n");
  responses.set(`${WS} show --format= --name-status -M bbbbbbb2`, "M\tsrc/mod.ts\n");
  responses.set(`${WS} show --format= --numstat -M bbbbbbb2`, "1\t1\tsrc/mod.ts\n");
  responses.set(`${WS} show --format= --name-status -M ccccccc3`, "");
  responses.set(`${WS} show --format= --numstat -M ccccccc3`, "");
  responses.set(
    `${WS} show --format= aaaaaaa1 -- src/new.ts`,
    "diff --git a/src/new.ts b/src/new.ts\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+line one\n+line two\n",
  );
  responses.set(`${WS} fetch --quiet`, "");
  return { responses, calls: [] };
}

function setup(options: { scenario?: GitScenario; workspaceFolders?: string[] } = {}) {
  const scenario = options.scenario ?? baseScenario();
  const vscode = {
    Uri: { joinPath: vi.fn(() => ({ fsPath: "/ext/out" })) },
    workspace: {
      workspaceFolders: (options.workspaceFolders ?? [WS]).map((fsPath) => ({ uri: { fsPath } })),
      onDidChangeWorkspaceFolders: vi.fn(() => ({ dispose: vi.fn() })),
    },
    commands: { executeCommand: vi.fn().mockResolvedValue(undefined) },
    window: { createWebviewPanel: vi.fn(), activeTextEditor: undefined },
    ViewColumn: { Beside: 2 },
  };
  const nodeRequire = (id: string) => {
    if (id === "vscode") return vscode;
    if (id === "child_process") return { execFile: vi.fn() };
    if (id === "path") return path;
    throw new Error(id);
  };
  const deltaModule = { exports: {} as Record<string, unknown> };
  runInNewContext(transpile("src/delta.ts"), {
    module: deltaModule,
    exports: deltaModule.exports,
    require: nodeRequire,
  });
  let onMessage: ((data: unknown) => Promise<void>) | undefined;
  const view = {
    webview: {
      options: {},
      html: "",
      postMessage: vi.fn(),
      onDidReceiveMessage: vi.fn((fn: (data: unknown) => Promise<void>) => {
        onMessage = fn;
      }),
    },
    onDidDispose: vi.fn(),
  };
  const panel = {
    webview: {
      options: {},
      html: "",
      postMessage: vi.fn(),
      onDidReceiveMessage: vi.fn(),
    },
    onDidDispose: vi.fn(),
    reveal: vi.fn(),
  };
  vscode.window.createWebviewPanel.mockReturnValue(panel);
  const openTodo = vi.fn();
  const providerModule = { exports: {} as Record<string, unknown> };
  runInNewContext(transpile("src/DeltaViewProvider.ts"), {
    module: providerModule,
    exports: providerModule.exports,
    require: (id: string) => {
      if (id === "vscode") return vscode;
      if (id === "child_process") return { execFile: vi.fn() };
      if (id === "path") return path;
      if (id === "./delta") return deltaModule.exports;
      if (id === "./extension") return { getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) };
      throw new Error(id);
    },
  });
  const Provider = providerModule.exports.DeltaViewProvider as new (
    uri: unknown,
    deps: { openTodo?(itemId: string): void },
    git: (cwd: string, args: string[]) => Promise<string>,
  ) => import("../DeltaViewProvider").DeltaViewProvider;
  const provider = new Provider({} as never, { openTodo }, makeGit(scenario));
  return { provider, view, panel, vscode, scenario, openTodo, getMessage: () => onMessage };
}

type DataMessage = {
  type: string;
  mode: string;
  grouper: boolean;
  folders: Array<{
    folder: string;
    name: string;
    error?: string;
    warning?: string;
    branch?: string;
    upstream?: string;
    remoteDefault?: string;
    base: string | null;
    baseLabel: string;
    commits: Array<{
      sha: string;
      shortSha: string;
      subject: string;
      additions: number;
      deletions: number;
      todoRefs: string[];
      files: Array<{ path: string; status: string; additions: number; deletions: number; binary: boolean }>;
    }>;
    groups: Array<{ prefix: string; commits: unknown[] }>;
  }>;
};

function lastData(view: ReturnType<typeof setup>["view"]): DataMessage {
  const calls = view.webview.postMessage.mock.calls;
  for (let i = calls.length - 1; i >= 0; i--) {
    const message = calls[i][0] as DataMessage;
    if (message.type === "delta-data") return message;
  }
  throw new Error("no delta-data posted");
}

describe("DeltaViewProvider", () => {
  it("collects commits, files, and groups in mode A (local vs last push)", async () => {
    const { provider, view, scenario, getMessage } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await getMessage()!({ type: "ready" });
    await flush();

    const data = lastData(view);
    expect(data.mode).toBe("local");
    expect(data.grouper).toBe(true);
    expect(data.folders).toHaveLength(1);
    const folder = data.folders[0];
    expect(folder.folder).toBe(WS);
    expect(folder.name).toBe("ws");
    expect(folder.branch).toBe("main");
    expect(folder.upstream).toBe("origin/tracking");
    expect(folder.remoteDefault).toBe("origin/main");
    expect(folder.base).toBe("origin/tracking");
    expect(folder.baseLabel).toBe("upstream origin/tracking");
    expect(scenario.calls).toContain(`${WS} log --format=%H${LOG_FIELD_SEP}%h${LOG_FIELD_SEP}%an${LOG_FIELD_SEP}%aI${LOG_FIELD_SEP}%s origin/tracking..HEAD`);
    expect(folder.commits).toHaveLength(2);
    expect(folder.commits[0].todoRefs).toEqual(["todo_0123456789abcdef"]);
    expect(folder.commits[0].files).toEqual([
      { path: "src/new.ts", status: "A", additions: 4, deletions: 0, binary: false },
      { path: "src/mod.ts", status: "M", additions: 1, deletions: 2, binary: false },
    ]);
    expect(folder.commits[0].additions).toBe(5);
    expect(folder.commits[0].deletions).toBe(2);
    expect(folder.groups.map((g) => g.prefix)).toEqual(["feat", "(no prefix)"]);
    expect(folder.groups[0].commits).toHaveLength(1);

    // "ready" handshake re-posts the payload to the surface.
    await getMessage()!({ type: "ready" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "delta-data", mode: "local" }),
    );
    provider.dispose();
  });

  it("mode B fetches first and uses the live remote branch", async () => {
    const { provider, view, scenario, getMessage } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await getMessage()!({ type: "ready" });
    await flush();
    expect(lastData(view).folders[0].base).toBe("origin/tracking");

    await getMessage()!({ type: "set-mode", mode: "afterFetch" });
    await flush();

    expect(scenario.calls).toContain(`${WS} fetch --quiet`);
    const data = lastData(view);
    expect(data.mode).toBe("afterFetch");
    expect(data.folders[0].base).toBe("origin/main");
    expect(data.folders[0].baseLabel).toBe("live remote origin/main");
    expect(scenario.calls).toContain(
      `${WS} log --format=%H${LOG_FIELD_SEP}%h${LOG_FIELD_SEP}%an${LOG_FIELD_SEP}%aI${LOG_FIELD_SEP}%s origin/main..HEAD`,
    );
    provider.dispose();
  });

  it("never-pushed branches fall back to all commits", async () => {
    const scenario = baseScenario();
    for (const key of [
      `${WS} rev-parse --abbrev-ref @{u}`,
      `${WS} symbolic-ref refs/remotes/origin/HEAD`,
      `${WS} rev-parse --verify --quiet refs/remotes/origin/main`,
      `${WS} rev-parse --verify --quiet refs/remotes/origin/master`,
    ]) {
      scenario.responses.set(key, new Error("fatal: no such ref"));
    }
    const { provider, view, scenario: used, getMessage } = setup({ scenario });
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await getMessage()!({ type: "ready" });
    await flush();

    const folder = lastData(view).folders[0];
    expect(folder.base).toBeNull();
    expect(folder.baseLabel).toBe("never pushed — showing all commits");
    expect(used.calls).toContain(
      `${WS} log --format=%H${LOG_FIELD_SEP}%h${LOG_FIELD_SEP}%an${LOG_FIELD_SEP}%aI${LOG_FIELD_SEP}%s HEAD`,
    );
    expect(folder.commits[0].subject).toBe("chore: never pushed");
    await getMessage()!({ type: "ready" });
    provider.dispose();
  });

  it("grouper toggle flattens groups without re-running git", async () => {
    const { provider, view, scenario, getMessage } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await getMessage()!({ type: "ready" });
    await flush();
    const callsBefore = scenario.calls.length;

    await getMessage()!({ type: "set-grouper", enabled: false });
    const data = lastData(view);
    expect(data.grouper).toBe(false);
    expect(data.folders[0].groups).toHaveLength(1);
    expect(data.folders[0].groups[0].prefix).toBe("");
    expect(data.folders[0].groups[0].commits).toHaveLength(2);
    expect(scenario.calls.length).toBe(callsBefore);
    provider.dispose();
  });

  it("select-file posts the unified diff and caches it", async () => {
    const { provider, view, scenario, getMessage } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await getMessage()!({ type: "ready" });
    await flush();

    await getMessage()!({ type: "select-file", folder: WS, sha: "aaaaaaa1", path: "src/new.ts" });
    const calls = view.webview.postMessage.mock.calls;
    const diffMessage = calls[calls.length - 1][0] as { type: string; diff: string; error?: string };
    expect(diffMessage.type).toBe("delta-file");
    expect(diffMessage.diff).toContain("@@ -0,0 +1,2 @@");
    expect(diffMessage.error).toBeUndefined();
    const showCalls = scenario.calls.filter((call) => call.includes("show --format= aaaaaaa1 -- src/new.ts"));
    expect(showCalls).toHaveLength(1);

    await getMessage()!({ type: "select-file", folder: WS, sha: "aaaaaaa1", path: "src/new.ts" });
    const cached = view.webview.postMessage.mock.calls;
    expect((cached[cached.length - 1][0] as { diff: string }).diff).toContain("line one");
    expect(scenario.calls.filter((call) => call.includes("show --format= aaaaaaa1 -- src/new.ts"))).toHaveLength(1);
    provider.dispose();
  });

  it("open-todo jumps through the dep", async () => {
    const { provider, view, openTodo, getMessage } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await flush();

    await getMessage()!({ type: "open-todo", todoId: "todo_0123456789abcdef" });
    expect(openTodo).toHaveBeenCalledWith("todo_0123456789abcdef");
    provider.dispose();
  });

  it("git failures degrade to a per-folder error, never a crash", async () => {
    const scenario = baseScenario();
    scenario.responses.set(`${WS} rev-parse --abbrev-ref HEAD`, new Error("fatal: not a git repository"));
    const { provider, view, getMessage } = setup({ scenario });
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await getMessage()!({ type: "ready" });
    await flush();

    const data = lastData(view);
    expect(data.folders[0].error).toContain("not a git repository");
    expect(data.folders[0].commits).toEqual([]);
    await getMessage()!({ type: "ready" });
    provider.dispose();
  });

  it("indexes todo refs from the full log and caches per folder", async () => {
    const { provider, scenario } = setup();
    const first = await provider.getTodoRefIndex(WS);
    expect(first.get("todo_0123456789abcdef")).toBe("aaaaaaa1");
    expect(first.get("workitem:42")).toBe("ddddddd4");
    const logCalls = scenario.calls.filter((call) => call.endsWith("log --format=%H%x1f%s"));
    expect(logCalls).toHaveLength(1);

    const second = await provider.getTodoRefIndex(WS);
    expect(second).toBe(first);
    expect(scenario.calls.filter((call) => call.endsWith("log --format=%H%x1f%s"))).toHaveLength(1);
    provider.dispose();
  });

  it("selectCommit focuses the delta view and pushes the selection", async () => {
    const { provider, view, vscode, getMessage } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await flush();
    await getMessage()!({ type: "ready" });

    await provider.selectCommit(WS, "bbbbbbb2");
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("opencode.deltaView.focus");
    const calls = view.webview.postMessage.mock.calls;
    const jump = calls[calls.length - 1][0] as { type: string; folder: string; sha: string };
    expect(jump).toEqual({ type: "select-commit", folder: WS, sha: "bbbbbbb2" });
    provider.dispose();
  });

  it("replays a jump requested before the view was ready", async () => {
    const { provider, view, vscode, getMessage } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await flush();

    // No "ready" yet: the jump is stored and replayed when the view handshake lands.
    await provider.selectCommit(WS, "bbbbbbb2");
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("opencode.deltaView.focus");
    await getMessage()!({ type: "ready" });
    const calls = view.webview.postMessage.mock.calls;
    const jump = calls[calls.length - 1][0] as { type: string; folder: string; sha: string };
    expect(jump).toEqual({ type: "select-commit", folder: WS, sha: "bbbbbbb2" });
    provider.dispose();
  });

  it("openPanel creates the Delta panel beside the editor", async () => {
    const { provider, panel, vscode } = setup();
    const opened = provider.openPanel(true);
    expect(opened).toBe(panel as never);
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
      "opencode.deltaPanel",
      "OpenCode Delta",
      2,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    expect(panel.reveal).toHaveBeenCalled();
    provider.dispose();
  });
});
