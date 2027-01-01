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
  const openTextDocument = vi.fn(async (uri: unknown): Promise<{ lineCount: number }> => ({ lineCount: 1 }));
  const showTextDocument = vi.fn(
    async (doc: unknown): Promise<{ revealRange: (...args: unknown[]) => void; selection: unknown }> => ({
      revealRange: () => {},
      selection: undefined,
    }),
  );
  const showErrorMessage = vi.fn();
  const vscode = {
    Uri: {
      joinPath: vi.fn(() => ({ fsPath: "/ext/out" })),
      file: (p: string) => ({ fsPath: p, scheme: "file" }),
    },
    workspace: {
      workspaceFolders: (options.workspaceFolders ?? [WS]).map((fsPath) => ({ uri: { fsPath } })),
      onDidChangeWorkspaceFolders: vi.fn(() => ({ dispose: vi.fn() })),
      openTextDocument,
    },
    commands: { executeCommand: vi.fn().mockResolvedValue(undefined) },
    window: {
      createWebviewPanel: vi.fn(),
      activeTextEditor: undefined,
      showTextDocument,
      showErrorMessage,
    },
    ViewColumn: { Beside: 2 },
    Position: class {
      constructor(public line: number, public character: number) {}
    },
    Range: class {
      constructor(
        public start: { line: number; character: number },
        public end: { line: number; character: number },
      ) {}
    },
    Selection: class {
      constructor(
        public anchor: { line: number; character: number },
        public active: { line: number; character: number },
      ) {}
    },
    TextEditorRevealType: { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, Top: 3 },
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
    openTextDocument,
    showTextDocument,
    showErrorMessage,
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
// document/window/element behaviour for the render + selection + collapse +
// layout/splitter logic.
// ---------------------------------------------------------------------------

interface FakeEvent {
  stopPropagation: () => void;
  preventDefault: () => void;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  button?: number;
  key?: string;
  clientX?: number;
  clientY?: number;
  pointerId?: number;
}

type FakeListener = (event: FakeEvent) => void;

function fakeEvent(overrides: Partial<FakeEvent> = {}): FakeEvent {
  return {
    stopPropagation: () => {},
    preventDefault: () => {},
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    button: 0,
    ...overrides,
  };
}

function makeFakeStyle(): Record<string, string> & {
  setProperty: (name: string, value: string) => void;
  getPropertyValue: (name: string) => string;
} {
  const store: Record<string, string> = {};
  const style = store as Record<string, string> & {
    setProperty: (name: string, value: string) => void;
    getPropertyValue: (name: string) => string;
  };
  style.setProperty = (name, value) => {
    store[name] = value;
  };
  style.getPropertyValue = (name) => store[name] ?? "";
  return style;
}

class FakeEl {
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  text = "";
  className = "";
  id = "";
  title = "";
  type = "";
  checked = false;
  tabIndex = -1;
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  rect = { left: 0, top: 0, width: 0, height: 0 };
  style = makeFakeStyle();
  listeners = new Map<string, FakeListener[]>();
  classList = {
    add: (c: string) => {
      if (!FakeEl.classes(this).includes(c)) this.className = [...FakeEl.classes(this), c].join(" ");
    },
    remove: (c: string) => {
      this.className = FakeEl.classes(this).filter((x) => x !== c).join(" ");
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
  addEventListener(type: string, fn: FakeListener) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  getBoundingClientRect() {
    return {
      left: this.rect.left,
      top: this.rect.top,
      width: this.rect.width,
      height: this.rect.height,
      right: this.rect.left + this.rect.width,
      bottom: this.rect.top + this.rect.height,
    };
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
  click(overrides: Partial<FakeEvent> = {}) {
    for (const fn of this.listeners.get("click") ?? []) fn(fakeEvent(overrides));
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
  /** Backing store for acquireVsCodeApi getState/setState; reuse it across runs to simulate a panel reopen. */
  state: Record<string, unknown>;
  dispatch: (msg: Record<string, unknown>) => void;
  fireWindow: (type: string, event: Partial<FakeEvent>) => void;
}

/** Extract the webview <script> from the provider HTML and run it on the stub DOM. */
function runWebviewScript(
  html: string,
  options: { state?: Record<string, unknown>; navigatorPlatform?: string } = {},
): WebviewDom {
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
    "dv-main",
    "dv-splitter",
    "dv-layout",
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
  const layoutEl = byId.get("dv-layout")!;
  const rightBtn = new FakeEl("button");
  rightBtn.dataset.layout = "right";
  const belowBtn = new FakeEl("button");
  belowBtn.dataset.layout = "below";
  layoutEl.appendChild(rightBtn);
  layoutEl.appendChild(belowBtn);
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
  const state = options.state ?? {};
  let messageHandler: ((event: { data: unknown }) => void) | undefined;
  const windowListeners = new Map<string, FakeListener[]>();
  const window = {
    addEventListener: (type: string, fn: FakeListener) => {
      if (type === "message") {
        messageHandler = fn as unknown as (event: { data: unknown }) => void;
      }
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
  };
  runInNewContext(match[1], {
    document,
    window,
    navigator: { platform: options.navigatorPlatform ?? "Linux x86_64" },
    acquireVsCodeApi: () => ({
      postMessage: (msg: Record<string, unknown>) => posted.push(msg),
      getState: () => (Object.keys(state).length ? { ...state } : undefined),
      setState: (next: Record<string, unknown>) => {
        for (const key of Object.keys(state)) delete state[key];
        Object.assign(state, next);
      },
    }),
    console,
  });
  if (!messageHandler) throw new Error("webview script never registered a message handler");
  return {
    byId,
    posted,
    state,
    dispatch: (msg) => messageHandler!({ data: msg }),
    fireWindow: (type, event) => {
      const full = fakeEvent(event);
      for (const fn of windowListeners.get(type) ?? []) fn(full);
    },
  };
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
    const diffLines = pre[0].children;
    expect(diffLines.some((l) => FakeEl.classes(l).includes("dv-diff-line--add"))).toBe(true);
    expect(diffLines.some((l) => FakeEl.classes(l).includes("dv-diff-line--del"))).toBe(true);
    expect(diffLines.some((l) => FakeEl.classes(l).includes("dv-diff-line--hunk"))).toBe(true);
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
    hideCommits.listeners.get("change")![0](fakeEvent());
    expect(dom.byId.get("dv-commits-pane")!.className).toContain("dv-pane--hidden");
    expect(dom.byId.get("dv-delta-pane")!.className).not.toContain("dv-pane--hidden");
    const hideFiles = dom.byId.get("dv-hide-files")!;
    hideFiles.checked = true;
    hideFiles.listeners.get("change")![0](fakeEvent());
    expect(dom.byId.get("dv-files-pane")!.className).toContain("dv-pane--hidden");
    expect(dom.byId.get("dv-delta-pane")!.className).not.toContain("dv-pane--hidden");
    provider.dispose();
  });

  it("collapses groups, commits, the files list, and diffs, with counts that survive refreshes", async () => {
    const { provider, view, getMessage } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await getMessage()!({ type: "ready" });
    await flush();
    const payload = lastData(view);

    const dom = runWebviewScript(view.webview.html as string);
    dom.dispatch(payload as unknown as Record<string, unknown>);
    const commitsEl = dom.byId.get("dv-commits")!;
    const countCommits = () =>
      findAll(commitsEl, (el) => FakeEl.classes(el).includes("dv-commit")).length;
    const groupHeads = () =>
      findAll(commitsEl, (el) => FakeEl.classes(el).includes("dv-group-head"));
    expect(countCommits()).toBe(2);
    expect(groupHeads()).toHaveLength(2);

    // Group level: collapsing hides the group's commits but keeps the count.
    const featHead = groupHeads()[0];
    expect(featHead.textContent).toContain("feat");
    expect(featHead.textContent).toContain("1 commit");
    featHead.click();
    expect(countCommits()).toBe(1);
    expect(featHead.textContent).toContain("1 commit");
    // Collapse state survives a data refresh.
    dom.dispatch(payload as unknown as Record<string, unknown>);
    expect(countCommits()).toBe(1);
    expect(groupHeads()[0].textContent).toContain("1 commit");
    // Expanding again restores the commits.
    groupHeads()[0].click();
    expect(countCommits()).toBe(2);

    // Commit level: the twistie collapses the row to a compact header that
    // keeps the stats; author/date and todo chips hide.
    const rows = () =>
      findAll(commitsEl, (el) => FakeEl.classes(el).includes("dv-commit"));
    const featRow = rows()[0];
    expect(featRow.textContent).toContain("Ada");
    findAll(featRow, (el) => FakeEl.classes(el).includes("dv-twistie"))[0].click();
    const compact = rows()[0];
    expect(compact.textContent).toContain("add thing");
    expect(compact.textContent).toContain("+5");
    expect(compact.textContent).toContain("\u22122");
    expect(compact.textContent).not.toContain("Ada");
    expect(findAll(compact, (el) => FakeEl.classes(el).includes("dv-chip"))).toHaveLength(0);
    dom.dispatch(payload as unknown as Record<string, unknown>);
    expect(rows()[0].textContent).not.toContain("Ada");
    // Expand again.
    findAll(rows()[0], (el) => FakeEl.classes(el).includes("dv-twistie"))[0].click();
    expect(rows()[0].textContent).toContain("Ada");

    // Files level: the selected commit's file list collapses behind a count.
    rows()[0].click(); // select the feat commit -> files pane renders
    const filesEl = dom.byId.get("dv-files")!;
    const countFiles = () =>
      findAll(filesEl, (el) => FakeEl.classes(el).includes("dv-file")).length;
    expect(countFiles()).toBe(2);
    const filesHead = dom.byId.get("dv-files-head")!;
    expect(filesHead.textContent).toContain("2 files");
    findAll(filesHead, (el) => FakeEl.classes(el).includes("dv-twistie"))[0].click();
    expect(countFiles()).toBe(0);
    expect(filesHead.textContent).toContain("2 files");
    dom.dispatch(payload as unknown as Record<string, unknown>);
    expect(countFiles()).toBe(0);
    findAll(dom.byId.get("dv-files-head")!, (el) =>
      FakeEl.classes(el).includes("dv-twistie"),
    )[0].click();
    expect(countFiles()).toBe(2);

    // Diff level: the diff block collapses behind the path + counts.
    const newFileDiff =
      "diff --git a/src/new.ts b/src/new.ts\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+line one\n+line two\n";
    dom.dispatch({
      type: "delta-file",
      folder: WS,
      sha: "aaaaaaa1",
      path: "src/new.ts",
      diff: newFileDiff,
    });
    const deltaEl = dom.byId.get("dv-delta")!;
    const countPres = () =>
      findAll(deltaEl, (el) => FakeEl.classes(el).includes("dv-diff")).length;
    expect(countPres()).toBe(1);
    const deltaHead = dom.byId.get("dv-delta-head")!;
    expect(deltaHead.textContent).toContain("src/new.ts");
    expect(deltaHead.textContent).toContain("+2");
    expect(deltaHead.textContent).toContain("\u22120");
    findAll(deltaHead, (el) => FakeEl.classes(el).includes("dv-twistie"))[0].click();
    expect(countPres()).toBe(0);
    expect(deltaHead.textContent).toContain("+2");
    // Persistence across another diff delivery.
    dom.dispatch({
      type: "delta-file",
      folder: WS,
      sha: "aaaaaaa1",
      path: "src/new.ts",
      diff: newFileDiff,
    });
    expect(countPres()).toBe(0);
    expect(deltaHead.textContent).toContain("+2");
    provider.dispose();
  });

  it("ctrl+click on diff lines posts open-file with the resolved line", async () => {
    const { provider, view, getMessage } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await getMessage()!({ type: "ready" });
    await flush();
    const payload = lastData(view);

    const dom = runWebviewScript(view.webview.html as string);
    dom.dispatch(payload as unknown as Record<string, unknown>);
    const commitsEl = dom.byId.get("dv-commits")!;
    findAll(commitsEl, (el) => FakeEl.classes(el).includes("dv-commit"))[0].click();

    // Hunk at old 10 / new 12: context -> new side, removed -> old side,
    // added -> new side, hunk header -> hunk start.
    const diff = [
      "diff --git a/src/mod.ts b/src/mod.ts",
      "--- a/src/mod.ts",
      "+++ b/src/mod.ts",
      "@@ -10,4 +12,4 @@",
      " context ten",
      "-old eleven",
      "+new eleven",
      " context twelve",
    ].join("\n");
    dom.dispatch({ type: "delta-file", folder: WS, sha: "aaaaaaa1", path: "src/new.ts", diff });

    const deltaEl = dom.byId.get("dv-delta")!;
    const pre = findAll(deltaEl, (el) => FakeEl.classes(el).includes("dv-diff"))[0];
    const lines = pre.children;
    expect(lines).toHaveLength(8);
    const openFiles = () => dom.posted.filter((msg) => msg.type === "open-file");

    // Meta lines are not clickable.
    expect(lines[0].className).not.toContain("dv-diff-line--clickable");
    lines[0].click({ ctrlKey: true });
    expect(openFiles()).toHaveLength(0);

    lines[3].click({ ctrlKey: true }); // hunk header -> 12
    lines[4].click({ ctrlKey: true }); // context -> new side 12
    lines[5].click({ ctrlKey: true }); // removed -> old side 11
    lines[6].click({ ctrlKey: true }); // added -> new side 13
    lines[7].click({ ctrlKey: true }); // context -> new side 14
    expect(openFiles()).toEqual([
      { type: "open-file", folder: WS, path: "src/new.ts", line: 12 },
      { type: "open-file", folder: WS, path: "src/new.ts", line: 12 },
      { type: "open-file", folder: WS, path: "src/new.ts", line: 11 },
      { type: "open-file", folder: WS, path: "src/new.ts", line: 13 },
      { type: "open-file", folder: WS, path: "src/new.ts", line: 14 },
    ]);

    // Plain clicks and non-primary buttons do nothing.
    const before = openFiles().length;
    lines[4].click();
    lines[4].click({ ctrlKey: true, button: 2 });
    expect(openFiles()).toHaveLength(before);

    // Cmd+click (metaKey) works too; lines are visibly clickable.
    lines[6].click({ metaKey: true });
    expect(openFiles()).toHaveLength(before + 1);
    expect(openFiles()[before].line).toBe(13);
    expect(lines[3].className).toContain("dv-diff-line--clickable");
    expect(lines[3].title).toContain("click to open");
    expect(lines[3].title).toContain("line 12");
    expect(lines[6].title).toContain("line 13");
    provider.dispose();
  });

  it("open-file opens the working-tree file at the resolved line, clamped", async () => {
    const { provider, view, vscode, openTextDocument, showTextDocument, getMessage } = setup();
    const doc = { lineCount: 30 };
    openTextDocument.mockImplementation(async () => doc);
    const revealRange = vi.fn();
    const editor = { revealRange, selection: undefined as unknown };
    showTextDocument.mockImplementation(async () => editor);
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await getMessage()!({ type: "ready" });
    await flush();

    await getMessage()!({ type: "open-file", folder: WS, path: "src/new.ts", line: 12 });
    expect(vscode.workspace.openTextDocument).toHaveBeenCalledWith({
      fsPath: "/ws/src/new.ts",
      scheme: "file",
    });
    expect(showTextDocument).toHaveBeenCalledWith(doc);
    const range = revealRange.mock.calls[0][0] as { start: { line: number; character: number } };
    expect(range.start.line).toBe(11);
    expect(range.start.character).toBe(0);
    expect((editor.selection as { anchor: { line: number } }).anchor.line).toBe(11);

    // Removed-side lines and everything else clamp to the current file length.
    await getMessage()!({ type: "open-file", folder: WS, path: "src/new.ts", line: 999 });
    expect((revealRange.mock.calls[1][0] as { start: { line: number } }).start.line).toBe(29);
    await getMessage()!({ type: "open-file", folder: WS, path: "src/new.ts", line: 0 });
    expect((revealRange.mock.calls[2][0] as { start: { line: number } }).start.line).toBe(0);
    provider.dispose();
  });

  it("open-file degrades to an error message when the file cannot be opened", async () => {
    const { provider, view, vscode, openTextDocument, showTextDocument, getMessage } = setup();
    openTextDocument.mockImplementation(async () => {
      throw new Error("ENOENT: no such file or directory");
    });
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    await getMessage()!({ type: "ready" });
    await flush();

    await getMessage()!({ type: "open-file", folder: WS, path: "src/gone.ts", line: 3 });
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining("src/gone.ts"),
    );
    expect(showTextDocument).not.toHaveBeenCalled();
    provider.dispose();
  });

  it("layout control moves the diff pane below and persists across reopens", () => {
    const { provider, view } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    const html = view.webview.html as string;
    const state: Record<string, unknown> = {};
    const dom = runWebviewScript(html, { state });
    const mainEl = dom.byId.get("dv-main")!;
    const layoutEl = dom.byId.get("dv-layout")!;
    const rightBtn = layoutEl.querySelectorAll("button").find((b) => b.dataset.layout === "right")!;
    const belowBtn = layoutEl.querySelectorAll("button").find((b) => b.dataset.layout === "below")!;

    // Default: master-detail, diff pinned right.
    expect(mainEl.className).toContain("dv-main--right");
    expect(mainEl.className).not.toContain("dv-main--below");
    expect(rightBtn.className).toContain("dv-seg__btn--active");
    expect(dom.byId.get("dv-splitter")!.getAttribute("aria-orientation")).toBe("vertical");

    belowBtn.click();
    expect(mainEl.className).toContain("dv-main--below");
    expect(mainEl.className).not.toContain("dv-main--right");
    expect(belowBtn.className).toContain("dv-seg__btn--active");
    expect(rightBtn.className).not.toContain("dv-seg__btn--active");
    expect(dom.byId.get("dv-splitter")!.getAttribute("aria-orientation")).toBe("horizontal");
    expect(state.layout).toBe("below");

    // Panel reopen: a fresh webview run restores the saved layout.
    const reopened = runWebviewScript(html, { state });
    const main2 = reopened.byId.get("dv-main")!;
    expect(main2.className).toContain("dv-main--below");
    expect(main2.className).not.toContain("dv-main--right");
    const reopenedBelow = reopened.byId
      .get("dv-layout")!
      .querySelectorAll("button")
      .find((b) => b.dataset.layout === "below")!;
    expect(reopenedBelow.className).toContain("dv-seg__btn--active");
    provider.dispose();
  });

  it("splitter drags, keyboard-resizes, clamps, and persists the split", () => {
    const { provider, view } = setup();
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    const html = view.webview.html as string;
    const state: Record<string, unknown> = {};
    const dom = runWebviewScript(html, { state });
    const mainEl = dom.byId.get("dv-main")!;
    mainEl.rect = { left: 0, top: 0, width: 1000, height: 600 };
    const splitter = dom.byId.get("dv-splitter")!;
    const split = () => mainEl.style.getPropertyValue("--dv-split");

    // The initial split is applied as a CSS custom property on the body.
    expect(split()).toBe("40%");

    // Pointer drag: 70% of the width goes to the left section.
    splitter.listeners.get("pointerdown")![0](fakeEvent({ button: 0 }));
    dom.fireWindow("pointermove", { clientX: 700, clientY: 0 });
    expect(split()).toBe("70%");
    expect(splitter.className).toContain("dv-splitter--dragging");
    dom.fireWindow("pointerup", {});
    expect(state.splitRatio).toBeCloseTo(0.7);
    expect(splitter.className).not.toContain("dv-splitter--dragging");

    // Keyboard resize: arrows step by 2%, shift by 10%.
    splitter.listeners.get("keydown")![0](fakeEvent({ key: "ArrowLeft" }));
    expect(split()).toBe("68%");
    expect(state.splitRatio).toBeCloseTo(0.68);
    splitter.listeners.get("keydown")![0](fakeEvent({ key: "ArrowRight", shiftKey: true }));
    expect(split()).toBe("78%");

    // Clamped minimum/maximum.
    splitter.listeners.get("pointerdown")![0](fakeEvent({}));
    dom.fireWindow("pointermove", { clientX: 10, clientY: 0 });
    dom.fireWindow("pointerup", {});
    expect(split()).toBe("20%");
    expect(state.splitRatio).toBeCloseTo(0.2);
    splitter.listeners.get("pointerdown")![0](fakeEvent({}));
    dom.fireWindow("pointermove", { clientX: 990, clientY: 0 });
    dom.fireWindow("pointerup", {});
    expect(split()).toBe("80%");

    // Below layout resizes along the vertical axis.
    dom.byId
      .get("dv-layout")!
      .querySelectorAll("button")
      .find((b) => b.dataset.layout === "below")!
      .click();
    splitter.listeners.get("pointerdown")![0](fakeEvent({}));
    dom.fireWindow("pointermove", { clientX: 0, clientY: 450 });
    dom.fireWindow("pointerup", {});
    expect(split()).toBe("75%");

    // Panel reopen restores the saved layout + size.
    const reopened = runWebviewScript(html, { state });
    const main2 = reopened.byId.get("dv-main")!;
    expect(main2.className).toContain("dv-main--below");
    expect(main2.style.getPropertyValue("--dv-split")).toBe("75%");
    provider.dispose();
  });
});
