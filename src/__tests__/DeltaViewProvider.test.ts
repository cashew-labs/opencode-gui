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
  let panelOnMessage: ((data: unknown) => Promise<void>) | undefined;
  const panel = {
    webview: {
      options: {},
      html: "",
      postMessage: vi.fn(),
      onDidReceiveMessage: vi.fn((fn: (data: unknown) => Promise<void>) => {
        panelOnMessage = fn;
      }),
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
  return {
    provider,
    view,
    panel,
    vscode,
    scenario,
    openTodo,
    getMessage: () => onMessage,
    getPanelMessage: () => panelOnMessage,
  };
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

// ---------------------------------------------------------------------------
// Minimal DOM stub so the webview script can run inside a VM: enough of
// document/window/element behaviour for the render + selection logic.
// ---------------------------------------------------------------------------

class FakeEl {
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  text = "";
  className = "";
  id = "";
  title = "";
  type = "";
  checked = false;
  dataset: Record<string, string> = {};
  listeners = new Map<string, Array<(event: { stopPropagation(): void }) => void>>();
  classList = {
    add: (c: string) => {
      if (!FakeEl.classes(this).includes(c)) this.className = [...FakeEl.classes(this), c].join(" ");
    },
    toggle: (c: string, on: boolean) => {
      const set = new Set(FakeEl.classes(this));
      if (on) set.add(c);
      else set.delete(c);
      this.className = [...set].join(" ");
    },
    contains: (c: string) => FakeEl.classes(this).includes(c),
  };

  static classes(el: FakeEl): string[] {
    return el.className.split(" ").filter(Boolean);
  }

  constructor(public tagName: string) {}

  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }
  set innerHTML(value: string) {
    if (value === "") {
      this.children = [];
      this.text = "";
    }
  }

  appendChild(child: FakeEl): FakeEl {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  addEventListener(type: string, fn: (event: { stopPropagation(): void }) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  querySelectorAll(selector: string): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (el: FakeEl) => {
      for (const child of el.children) {
        if (selector === "button" && child.tagName === "button") out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  click() {
    for (const fn of this.listeners.get("click") ?? []) fn({ stopPropagation() {} });
  }
}

function findAll(root: FakeEl, predicate: (el: FakeEl) => boolean): FakeEl[] {
  const out: FakeEl[] = [];
  const walk = (el: FakeEl) => {
    for (const child of el.children) {
      if (predicate(child)) out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

interface WebviewDom {
  byId: Map<string, FakeEl>;
  posted: Array<Record<string, unknown>>;
  dispatch: (msg: Record<string, unknown>) => void;
}

/** Extract the webview <script> from the provider HTML and run it on the stub DOM. */
function runWebviewScript(html: string): WebviewDom {
  const match = html.match(/<script>([\s\S]*)<\/script>/);
  if (!match) throw new Error("no webview script found in HTML");
  const byId = new Map<string, FakeEl>();
  const register = (id: string) => {
    const el = new FakeEl("div");
    el.id = id;
    byId.set(id, el);
    return el;
  };
  for (const id of [
    "dv-commits",
    "dv-files",
    "dv-files-head",
    "dv-delta",
    "dv-delta-head",
    "dv-status",
    "dv-grouper",
    "dv-multiroot",
    "dv-hide-commits",
    "dv-hide-files",
    "dv-refresh",
    "dv-commits-pane",
    "dv-files-pane",
    "dv-delta-pane",
  ]) {
    register(id);
  }
  const modeEl = register("dv-mode");
  const localBtn = new FakeEl("button");
  localBtn.dataset.mode = "local";
  const fetchBtn = new FakeEl("button");
  fetchBtn.dataset.mode = "afterFetch";
  modeEl.appendChild(localBtn);
  modeEl.appendChild(fetchBtn);
  byId.get("dv-grouper")!.checked = true;

  const document = {
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => {
      const el = new FakeEl("#text");
      el.text = text;
      return el;
    },
  };
  const posted: Array<Record<string, unknown>> = [];
  let messageHandler: ((event: { data: unknown }) => void) | undefined;
  const window = {
    addEventListener: (type: string, fn: (event: { data: unknown }) => void) => {
      if (type === "message") messageHandler = fn;
    },
  };
  runInNewContext(match[1], {
    document,
    window,
    acquireVsCodeApi: () => ({ postMessage: (msg: Record<string, unknown>) => posted.push(msg) }),
    console,
  });
  if (!messageHandler) throw new Error("webview script never registered a message handler");
  return { byId, posted, dispatch: (msg) => messageHandler!({ data: msg }) };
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

  it("openPanel pins the panel to an explicit column when given one", () => {
    const { provider, panel, vscode } = setup();
    const opened = provider.openPanel(true, 5 as never);
    expect(opened).toBe(panel as never);
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
      "opencode.deltaPanel",
      "OpenCode Delta",
      5,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    provider.dispose();
  });

  it("openPanel reuses the open panel instead of stacking tabs", () => {
    const { provider, panel, vscode } = setup();
    const first = provider.openPanel(true);
    const second = provider.openPanel(true);
    expect(second).toBe(first);
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1);
    expect(panel.reveal).toHaveBeenCalledTimes(2);
    provider.dispose();
  });

  it("the panel completes the ready handshake and receives the data payload", async () => {
    const { provider, panel, getPanelMessage } = setup();
    provider.openPanel(false);
    await flush();
    await getPanelMessage()!({ type: "ready" });
    const calls = panel.webview.postMessage.mock.calls;
    const last = calls[calls.length - 1][0] as { type: string };
    expect(last.type).toBe("delta-data");
    provider.dispose();
  });

  it("renders the master-detail layout: commits + files left, diff right", () => {
    const { provider, view } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    const html = view.webview.html as string;
    const iToolbar = html.indexOf('class="dv-toolbar"');
    const iMain = html.indexOf('class="dv-main"');
    const iLeft = html.indexOf('class="dv-left"');
    const iCommitsPane = html.indexOf('id="dv-commits-pane"');
    const iFilesPane = html.indexOf('id="dv-files-pane"');
    const iRight = html.indexOf('class="dv-right"');
    const iDeltaPane = html.indexOf('id="dv-delta-pane"');
    // Header controls sit above the two-column body.
    expect(iToolbar).toBeGreaterThan(-1);
    expect(iMain).toBeGreaterThan(iToolbar);
    // Left column: commit list with the selected commit's files under it.
    expect(iLeft).toBeGreaterThan(iMain);
    expect(iCommitsPane).toBeGreaterThan(iLeft);
    expect(iFilesPane).toBeGreaterThan(iCommitsPane);
    // Right column: the diff pane, beside (not under) the left column.
    expect(iRight).toBeGreaterThan(iFilesPane);
    expect(iDeltaPane).toBeGreaterThan(iRight);
    // The diff column keeps a min-width and long lines scroll inside the
    // diff block only.
    expect(html).toMatch(/\.dv-right\s*\{[^}]*min-width:\s*330px/);
    expect(html).toMatch(/\.dv-diff\s*\{[^}]*overflow-x:\s*auto/);
    provider.dispose();
  });

  it("selection drives the right-hand diff pane", async () => {
    const { provider, view, getMessage } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await getMessage()!({ type: "ready" });
    await flush();
    const payload = lastData(view);

    const dom = runWebviewScript(view.webview.html as string);
    expect(dom.posted.some((msg) => msg.type === "ready")).toBe(true);

    // The host payload renders the commit list into the left column.
    dom.dispatch(payload as unknown as Record<string, unknown>);
    const commitsEl = dom.byId.get("dv-commits")!;
    const rows = findAll(commitsEl, (el) => FakeEl.classes(el).includes("dv-commit"));
    expect(rows).toHaveLength(2);

    // Clicking a commit selects it and auto-requests its first file's diff.
    rows[0].click();
    const selectedRows = findAll(commitsEl, (el) =>
      FakeEl.classes(el).includes("dv-commit--selected"),
    );
    expect(selectedRows).toHaveLength(1);
    expect(selectedRows[0].textContent).toContain("add thing");
    const selectFile = dom.posted.find((msg) => msg.type === "select-file");
    expect(selectFile).toMatchObject({ folder: WS, sha: "aaaaaaa1", path: "src/new.ts" });

    // The impacted-files list shows the selected commit's files with status.
    const fileRows = findAll(dom.byId.get("dv-files")!, (el) =>
      FakeEl.classes(el).includes("dv-file"),
    );
    expect(fileRows).toHaveLength(2);
    expect(fileRows[0].textContent).toContain("src/new.ts");
    expect(fileRows[0].textContent).toContain("A");

    // The host's diff lands in the right-hand delta pane with +/- coloring.
    dom.dispatch({
      type: "delta-file",
      folder: WS,
      sha: "aaaaaaa1",
      path: "src/new.ts",
      diff: "diff --git a/src/new.ts b/src/new.ts\n@@ -0,0 +1,2 @@\n+line one\n-line old\n context\n",
    });
    const deltaEl = dom.byId.get("dv-delta")!;
    const pre = findAll(deltaEl, (el) => FakeEl.classes(el).includes("dv-diff"));
    expect(pre).toHaveLength(1);
    const lineClasses = pre[0].children.map((line) => line.className);
    expect(lineClasses).toContain("dv-diff-line--add");
    expect(lineClasses).toContain("dv-diff-line--del");
    expect(lineClasses).toContain("dv-diff-line--hunk");
    expect(pre[0].textContent).toContain("line one");
    provider.dispose();
  });

  it("hide toggles hide the left column's sections without touching the diff pane", () => {
    const { provider, view, getMessage } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    const dom = runWebviewScript(view.webview.html as string);
    dom.dispatch({
      type: "delta-data",
      mode: "local",
      grouper: true,
      now: Date.now(),
      folders: [],
    });
    const hideCommits = dom.byId.get("dv-hide-commits")!;
    hideCommits.checked = true;
    hideCommits.listeners.get("change")![0]({ stopPropagation() {} });
    expect(dom.byId.get("dv-commits-pane")!.className).toContain("dv-pane--hidden");
    expect(dom.byId.get("dv-delta-pane")!.className).not.toContain("dv-pane--hidden");
    const hideFiles = dom.byId.get("dv-hide-files")!;
    hideFiles.checked = true;
    hideFiles.listeners.get("change")![0]({ stopPropagation() {} });
    expect(dom.byId.get("dv-files-pane")!.className).toContain("dv-pane--hidden");
    expect(dom.byId.get("dv-delta-pane")!.className).not.toContain("dv-pane--hidden");
    provider.dispose();
  });
});
