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
    getSessionMetrics?: (
      sessionID: string,
    ) => Promise<import("../TodoerViewProvider").TodoerSessionMetrics | null>;
    /** Values for vscode.workspace.getConfiguration(section).get(key). */
    configuration?: Record<string, unknown>;
    /** Fake child_process.execFile (defaults to "git not available"). */
    execFile?: (
      cmd: string,
      args: string[],
      opts: unknown,
      cb: (error: Error | null, stdout: string, stderr: string) => void,
    ) => void;
  } = {},
) {
  const nodeOs = { ...os, homedir: () => fixture.home };
  const configValues = options.configuration ?? {};
  const execFileCalls: Array<{ cmd: string; args: string[] }> = [];
  const execFileImpl =
    options.execFile ??
    ((_cmd, _args, _opts, cb) => {
      setImmediate(() => cb(new Error("git not available"), "", ""));
    });
  const nodeChildProcess = {
    execFile: (
      cmd: string,
      args: string[],
      opts: unknown,
      cb: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      execFileCalls.push({ cmd, args });
      execFileImpl(cmd, args, opts, cb);
    },
  };
  const vscode = {
    Uri: {
      joinPath: vi.fn(),
      file: (p: string) => ({ fsPath: p, toString: () => "file://" + p }),
      parse: (u: string) => ({ fsPath: u, toString: () => u }),
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: fixture.wsA } }],
      openTextDocument: vi.fn().mockResolvedValue({}),
      getConfiguration: (section: string) => ({
        get: (key: string) => configValues[`${section}.${key}`],
      }),
      onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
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
  // delta.ts is pure (no imports): transpile it so the provider's
  // extractTodoRefs / LOG_FIELD_SEP imports resolve inside the vm.
  const deltaModule = { exports: {} as Record<string, unknown> };
  runInNewContext(transpile("src/delta.ts"), {
    module: deltaModule,
    exports: deltaModule.exports,
    require: (id: string) => {
      throw new Error(id);
    },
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
      if (id === "child_process") return nodeChildProcess;
      if (id === "./todoer") return todoerModule.exports;
      if (id === "./delta") return deltaModule.exports;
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
    getSessionMetrics: options.getSessionMetrics,
  });
  return {
    provider,
    view,
    vscode,
    sendHostMessage,
    getMessage: () => onMessage,
    execFileCalls,
    // The transpiled module's exports: pure helpers (statusIconFor,
    // assembleSessionMetrics, fetchSessionMetrics) for unit tests.
    exports: providerModule.exports as typeof import("../TodoerViewProvider"),
  };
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
      statusIcon?: string;
      statusLabel?: string;
      details: string;
      dependsOnTitles: string[];
      createdAt: number;
      updatedAt: number;
      workerAttempt?: number;
      workerStartedAt?: number;
      dependencyWaitMs?: number;
      lastCheckInAt?: number;
      worker?: { sessionID: string; status: string; reason: string; attempt: number };
      deltaSha?: string;
      diffStats?: { additions: number; deletions: number; commits: number };
      source?: { kind: string; id?: string; label: string; url?: string };
      initialDesign?: { details: string; capturedAt: number };
      logTail?: string[];
      sessionMetrics?: {
        sessionID: string;
        title?: string;
        agent?: string;
        model?: string;
        provider?: string;
        outcome?: string;
        lastError?: string;
        tokens?: { input: number; output: number; reasoning: number; cacheRead?: number; cacheWrite?: number };
        time?: { created?: number; updated?: number; busy?: number; idle?: number };
        permissionWaits?: number;
        questionWaits?: number;
        children?: Array<Record<string, unknown>>;
      };
    }>;
  }>;
};

function lastPayload(view: ReturnType<typeof setup>["view"]): Payload {
  const calls = view.webview.postMessage.mock.calls;
  // The ready handler also posts a todoer-config message; find the newest
  // todoer-data payload regardless.
  for (let i = calls.length - 1; i >= 0; i--) {
    const msg = calls[i][0] as { type: string };
    if (msg.type === "todoer-data") return msg as Payload;
  }
  throw new Error("no todoer-data message posted");
}

// ---------------------------------------------------------------------------
// Minimal DOM shim: runs the webview's inline script outside a browser so
// the header controls (filter, search, workspace scope, column toggles,
// collapse controls) can be driven and asserted like the real UI.
// ---------------------------------------------------------------------------

class FakeElement {
  tagName: string;
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  className = "";
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  hidden = false;
  title = "";
  value = "";
  /** Raw innerHTML assignments (the shim does not parse markup). */
  rawHTML = "";
  private text = "";
  listeners: Record<string, Array<(event: Record<string, unknown>) => void>> = {};

  constructor(tag: string) {
    this.tagName = tag;
  }

  get textContent(): string {
    return this.children.length ? this.children.map((c) => c.textContent).join("") : this.text;
  }
  set textContent(value: string) {
    this.children = [];
    this.text = value;
  }
  get innerHTML(): string {
    return this.rawHTML;
  }
  set innerHTML(value: string) {
    this.rawHTML = value;
    if (value === "") {
      this.children = [];
      this.text = "";
    }
  }
  appendChild(child: FakeElement): FakeElement {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  remove(): void {
    if (this.parent) {
      this.parent.children = this.parent.children.filter((c) => c !== this);
      this.parent = null;
    }
  }
  contains(other: FakeElement | null): boolean {
    let node: FakeElement | null = other;
    while (node) {
      if (node === this) return true;
      node = node.parent;
    }
    return false;
  }
  addEventListener(type: string, fn: (event: Record<string, unknown>) => void) {
    (this.listeners[type] ||= []).push(fn);
  }
  dispatch(type: string, event: Record<string, unknown> = {}) {
    for (const fn of [...(this.listeners[type] || [])]) fn({ stopPropagation() {}, ...event });
  }
  get classList() {
    const el = this;
    const names = () => el.className.split(/\s+/).filter(Boolean);
    const set = (next: string[]) => {
      el.className = next.join(" ");
    };
    return {
      add: (...extra: string[]) =>
        set([...names(), ...extra.filter((n) => !names().includes(n))]),
      remove: (...extra: string[]) => set(names().filter((n) => !extra.includes(n))),
      contains: (name: string) => names().includes(name),
      toggle: (name: string, force?: boolean) => {
        const has = names().includes(name);
        const want = force === undefined ? !has : force;
        if (want && !has) set([...names(), name]);
        if (!want && has) set(names().filter((n) => n !== name));
        return want;
      },
    };
  }
  closest(selector: string): FakeElement | null {
    let node: FakeElement | null = this;
    while (node) {
      if (matchesSelector(node, selector)) return node;
      node = node.parent;
    }
    return null;
  }
  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      if (matchesSelector(child, selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        if (matchesSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  scrollIntoView() {}
}

/** Supports the selector forms the webview script uses: .class, [attr],
 *  [attr="value"], and their concatenation (.tv-time[data-ts]). */
function matchesSelector(el: FakeElement, selector: string): boolean {
  const classMatch = selector.match(/^\.([\w-]+)/);
  if (classMatch && !el.className.split(/\s+/).includes(classMatch[1])) return false;
  const attrMatch = selector.match(/\[([\w-]+)(?:="([^"]*)")?\]\s*$/);
  if (attrMatch) {
    const key = attrMatch[1]
      .replace(/^data-/, "")
      .replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    const value = attrMatch[2];
    if (value === undefined) {
      if (!(key in el.dataset)) return false;
    } else if (el.dataset[key] !== value) {
      return false;
    }
  }
  return true;
}

interface MountedWebview {
  listEl: FakeElement;
  summaryEl: FakeElement;
  filterEl: FakeElement;
  searchEl: FakeElement;
  wsModeEl: FakeElement;
  collapseAllEl: FakeElement;
  columnsEl: FakeElement;
  /** document.body stand-in: the hover popover is appended there. */
  body: FakeElement;
  posted: Array<Record<string, unknown>>;
  dispatchMessage: (msg: unknown) => void;
  /** Fire a document-level event (keydown for Escape, click for click-away). */
  dispatchDocument: (type: string, event?: Record<string, unknown>) => void;
}

function mountWebview(html: string): MountedWebview {
  const script = html.slice(html.indexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
  const byId = new Map<string, FakeElement>();
  const register = (id: string, el: FakeElement) => {
    byId.set(id, el);
    return el;
  };
  const listEl = register("tv-list", new FakeElement("div"));
  const summaryEl = register("tv-summary", new FakeElement("span"));
  const filterEl = register("tv-filter", new FakeElement("div"));
  for (const f of ["all", "open", "closed"]) {
    const btn = new FakeElement("button");
    btn.className = "tv-seg__btn" + (f === "all" ? " tv-seg__btn--on" : "");
    btn.dataset.filter = f;
    filterEl.appendChild(btn);
  }
  const searchEl = register("tv-search", new FakeElement("input"));
  const wsModeEl = register("tv-ws-mode", new FakeElement("button"));
  const collapseAllEl = register("tv-collapse-all", new FakeElement("button"));
  const columnsEl = register("tv-columns", new FakeElement("span"));
  register("tv-refresh", new FakeElement("button"));

  let onWindowMessage: ((event: { data: unknown }) => void) | undefined;
  const posted: Array<Record<string, unknown>> = [];
  const bodyEl = new FakeElement("body");
  const docListeners: Record<string, Array<(event: Record<string, unknown>) => void>> = {};
  runInNewContext(script, {
    document: {
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: (tag: string) => new FakeElement(tag),
      createTextNode: (text: string) => {
        const el = new FakeElement("#text");
        el.textContent = text;
        return el;
      },
      querySelector: (sel: string) => listEl.querySelector(sel),
      querySelectorAll: (sel: string) => listEl.querySelectorAll(sel),
      scrollingElement: { scrollTop: 0 },
      body: bodyEl,
      addEventListener: (type: string, fn: (event: Record<string, unknown>) => void) => {
        (docListeners[type] ||= []).push(fn);
      },
      removeEventListener: (type: string, fn: (event: Record<string, unknown>) => void) => {
        docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn);
      },
    },
    window: {
      addEventListener: (type: string, fn: (event: { data: unknown }) => void) => {
        if (type === "message") onWindowMessage = fn;
      },
    },
    acquireVsCodeApi: () => ({
      postMessage: (msg: unknown) => posted.push(msg as Record<string, unknown>),
    }),
    setTimeout: () => 0,
    setInterval: () => 0,
    console,
  });
  return {
    listEl,
    summaryEl,
    filterEl,
    searchEl,
    wsModeEl,
    collapseAllEl,
    columnsEl,
    body: bodyEl,
    posted,
    dispatchMessage: (msg) => onWindowMessage?.({ data: msg }),
    dispatchDocument: (type, event = {}) => {
      for (const fn of [...(docListeners[type] || [])]) fn({ stopPropagation() {}, ...event });
    },
  };
}

function renderedItemIds(listEl: FakeElement): string[] {
  const out: string[] = [];
  const walk = (el: FakeElement) => {
    if (el.dataset.itemId) out.push(el.dataset.itemId);
    for (const c of el.children) walk(c);
  };
  walk(listEl);
  return out;
}

function itemWrap(listEl: FakeElement, itemId: string): FakeElement | null {
  return listEl.querySelector('.tv-item[data-item-id="' + itemId + '"]');
}

function itemBody(listEl: FakeElement, itemId: string): FakeElement | null {
  return itemWrap(listEl, itemId)?.querySelector(".tv-item-body") ?? null;
}

function filterButton(filterEl: FakeElement, filter: string): FakeElement {
  const btn = filterEl
    .querySelectorAll(".tv-seg__btn")
    .find((b) => b.dataset.filter === filter);
  if (!btn) throw new Error("no filter button " + filter);
  return btn;
}

function columnChip(columnsEl: FakeElement, column: string): FakeElement {
  const chip = columnsEl
    .querySelectorAll(".tv-col-toggle")
    .find((c) => c.dataset.column === column);
  if (!chip) throw new Error("no column chip " + column);
  return chip;
}

/** Two-workspace payload for the webview-shim tests (proj-a is current). */
function webviewPayload(now: number): Payload {
  return {
    type: "todoer-data",
    workspaces: [
      {
        dir: "/home/.myTodoItems/aaa",
        name: "proj-a",
        workspacePath: "/home/proj-a",
        isCurrent: true,
        counts: { open: 1, inProgress: 0, done: 1, total: 2 },
        items: [
          {
            id: "a1",
            title: "Alpha open",
            status: "open",
            createdAt: now - 5000,
            updatedAt: now - 1000,
            details: "alpha details",
            dependsOnTitles: [],
            initialDesign: { details: "alpha details", capturedAt: now - 5000 },
          },
          {
            id: "a2",
            title: "Alpha done",
            status: "done",
            createdAt: now - 90000,
            updatedAt: now - 60000,
            details: "",
            dependsOnTitles: [],
            initialDesign: { details: "", capturedAt: now - 90000 },
          },
        ],
      },
      {
        dir: "/home/.myTodoItems/bbb",
        name: "proj-b",
        workspacePath: "/home/proj-b",
        isCurrent: false,
        counts: { open: 0, inProgress: 1, done: 0, total: 1 },
        items: [
          {
            id: "b1",
            title: "Beta running",
            status: "inProgress",
            createdAt: now - 20000,
            updatedAt: now - 5000,
            details: "beta details",
            dependsOnTitles: [],
            worker: { sessionID: "ses_b1", status: "running", reason: "check-in", attempt: 1 },
            initialDesign: { details: "beta details", capturedAt: now - 20000 },
          },
        ],
      },
    ],
  };
}

/** Resolve after the provider's async git passes have had their ticks. */
async function settleAsync() {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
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

  it("sorts items newest-first by created time within each workspace", () => {
    const fixture = makeFixture();
    const now = Date.now();
    // Created order is b-new > b-mid > b-old; updated order is deliberately
    // reversed so the sort can only be explained by createdAt.
    writeFileSync(
      path.join(fixture.dirB, "items.json"),
      JSON.stringify({
        version: 1,
        workspace: fixture.wsB,
        items: [
          { ...item("b-old", "Old created", "open", now), createdAt: now - 90000, updatedAt: now - 1000 },
          { ...item("b-new", "New created", "done", now), createdAt: now - 10000, updatedAt: now - 80000 },
          { ...item("b-mid", "Mid created", "open", now), createdAt: now - 50000, updatedAt: now - 2000 },
        ],
      }),
    );
    const { provider, view, getMessage } = setup(fixture);
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });

    const payload = lastPayload(view);
    expect(payload.workspaces[1].items.map((i) => i.id)).toEqual(["b-new", "b-mid", "b-old"]);
    expect(payload.workspaces[1].items[0].createdAt).toBe(now - 10000);
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("snapshots the initial design on first sight and keeps it across detail write-backs", () => {
    const fixture = makeFixture();
    const { provider, view, getMessage } = setup(fixture);
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });

    // First scan seeds the snapshot from the current (empty) details.
    const first = lastPayload(view);
    const a1First = first.workspaces[0].items.find((i) => i.id === "a1");
    expect(a1First?.initialDesign).toEqual({ details: "", capturedAt: expect.any(Number) });
    const capturedAt = a1First?.initialDesign?.capturedAt;

    // A question write-back changes the live details; the snapshot must not move.
    const now = Date.now();
    writeFileSync(
      path.join(fixture.dirA, "items.json"),
      JSON.stringify({
        version: 1,
        workspace: fixture.wsA,
        items: [
          { ...item("a1", "Alpha open", "open", now), details: "v2 design after question write-back" },
          item("a2", "Alpha done", "done", now),
        ],
      }),
    );
    getMessage()!({ type: "refresh" });
    const second = lastPayload(view);
    const a1Second = second.workspaces[0].items.find((i) => i.id === "a1");
    expect(a1Second?.details).toBe("v2 design after question write-back");
    expect(a1Second?.initialDesign).toEqual({ details: "", capturedAt });

    // Another refresh keeps the same snapshot (no re-capture).
    getMessage()!({ type: "refresh" });
    const third = lastPayload(view);
    expect(third.workspaces[0].items.find((i) => i.id === "a1")?.initialDesign).toEqual({
      details: "",
      capturedAt,
    });
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("resolves the source link: parent todo reference first, then work item", () => {
    const fixture = makeFixture();
    const now = Date.now();
    writeFileSync(
      path.join(fixture.dirA, "items.json"),
      JSON.stringify({
        version: 1,
        workspace: fixture.wsA,
        items: [
          { ...item("todo_0123456789abcdef", "Parent task", "done", now), references: [] },
          {
            ...item("a1", "Alpha open", "open", now),
            references: [{ type: "url", value: "split from todo_0123456789abcdef" }],
          },
          {
            ...item("a2", "Alpha done", "done", now),
            workItem: {
              id: 42,
              title: "Work thing",
              state: "New",
              type: "Bug",
              url: "https://dev.azure.com/x/42",
            },
          },
        ],
      }),
    );
    const { provider, view, getMessage } = setup(fixture);
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });

    const payload = lastPayload(view);
    const byId = new Map(payload.workspaces[0].items.map((i) => [i.id, i]));
    expect(byId.get("a1")?.source).toEqual({
      kind: "todo",
      id: "todo_0123456789abcdef",
      label: "Parent task (todo_0123456789abcdef)",
    });
    expect(byId.get("a2")?.source).toEqual({
      kind: "work-item",
      label: "#42 Work thing",
      url: "https://dev.azure.com/x/42",
    });
    expect(byId.get("todo_0123456789abcdef")?.source).toBeUndefined();
    expect(payload.workspaces[1].items.every((i) => i.source === undefined)).toBe(true);
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("sums diff stats from workspace commits referencing an item and caches the git pass", async () => {
    const fixture = makeFixture();
    // Commit subjects reference todo ids in the `todo_<16 hex>` shape, so
    // give workspace A items matching ids.
    const idA = "todo_1111111111111111";
    const idB = "todo_2222222222222222";
    const now = Date.now();
    writeFileSync(
      path.join(fixture.dirA, "items.json"),
      JSON.stringify({
        version: 1,
        workspace: fixture.wsA,
        items: [item(idA, "Alpha open", "open", now), item(idB, "Alpha done", "done", now)],
      }),
    );
    const gitOutput =
      "sha1\x1ffeat: alpha work " + idA + "\n" +
      "10\t2\tsrc/a.ts\n" +
      "\n" +
      "sha2\x1ffix: more alpha " + idA + "\n" +
      "3\t0\tsrc/b.ts\n" +
      "\n" +
      "sha3\x1fchore: unrelated\n" +
      "1\t1\tsrc/c.ts\n";
    const { provider, view, getMessage, execFileCalls } = setup(fixture, {
      execFile: (_cmd, _args, _opts, cb) => setImmediate(() => cb(null, gitOutput, "")),
    });
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });
    await settleAsync();

    const payload = lastPayload(view);
    const wsAItems = new Map(payload.workspaces[0].items.map((i) => [i.id, i]));
    const wsBItems = new Map(payload.workspaces[1].items.map((i) => [i.id, i]));
    expect(wsAItems.get(idA)?.diffStats).toEqual({ additions: 13, deletions: 2, commits: 2 });
    // The unrelated commit references no todo id, so nothing else gains stats.
    expect(wsAItems.get(idB)?.diffStats).toBeUndefined();
    expect(wsBItems.get("b1")?.diffStats).toBeUndefined();
    expect(wsBItems.get("b2")?.diffStats).toBeUndefined();

    // Cached for ~15s: further refreshes must not re-run the git pass.
    getMessage()!({ type: "refresh" });
    getMessage()!({ type: "refresh" });
    const wsACalls = execFileCalls.filter((c) => c.args.includes(fixture.wsA));
    expect(wsACalls).toHaveLength(1);
    expect(wsACalls[0].args.slice(0, 3)).toEqual(["-C", fixture.wsA, "log"]);
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("exposes workerAttempt and lastCheckInAt on item rows", () => {
    const fixture = makeFixture();
    const now = Date.now();
    writeFileSync(
      path.join(fixture.dirB, "items.json"),
      JSON.stringify({
        version: 1,
        workspace: fixture.wsB,
        items: [
          {
            ...item("b1", "Beta running", "inProgress", now),
            workerSessionID: "ses_b1",
            workerStartedAt: now - 60000,
            workerAttempt: 2,
          },
        ],
      }),
    );
    const { provider, view, getMessage } = setup(fixture);
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });

    const payload = lastPayload(view);
    const b1 = payload.workspaces[1].items.find((i) => i.id === "b1");
    expect(b1?.workerAttempt).toBe(2);
    // The fixture's check-in for ses_b1 landed at fixture time - 30s.
    const checkIn = JSON.parse(
      readFileSync(path.join(fixture.dirB, "checkins", "b1.json"), "utf8"),
    ) as { at: number };
    expect(b1?.lastCheckInAt).toBe(checkIn.at);
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("seeds webview columns from opencode.todoerColumns and forwards open-url clicks", async () => {
    const fixture = makeFixture();
    const { provider, view, vscode, getMessage } = setup(fixture, {
      configuration: { "opencode.todoerColumns": ["worker", "design", "bogus"] },
    });
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });

    const config = view.webview.postMessage.mock.calls
      .map((call) => call[0])
      .find((msg) => (msg as { type: string }).type === "todoer-config");
    expect(config).toEqual({ type: "todoer-config", columns: ["worker", "design"] });

    await getMessage()!({ type: "open-url", url: "https://dev.azure.com/x/42" });
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      "vscode.open",
      expect.objectContaining({ fsPath: "https://dev.azure.com/x/42" }),
    );
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("defaults the column config to every column when unset or malformed", () => {
    const fixture = makeFixture();
    const all = ["worker", "retries", "diffStats", "timing", "design", "source"];
    for (const configuration of [undefined, { "opencode.todoerColumns": "worker" }] as const) {
      const { provider, view, getMessage } = setup(fixture, {
        configuration: configuration as Record<string, unknown> | undefined,
      });
      provider.resolveWebviewView(view as never, {} as never, {} as never);
      getMessage()!({ type: "ready" });
      const config = view.webview.postMessage.mock.calls
        .map((call) => call[0])
        .find((msg) => (msg as { type: string }).type === "todoer-config");
      expect(config).toEqual({ type: "todoer-config", columns: all });
      provider.dispose();
    }
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("maps item status onto the colorful icon buckets, folding canceled/obsolete into completed", () => {
    const fixture = makeFixture();
    const now = Date.now();
    mkdirSync(path.join(fixture.dirA, "checkins"), { recursive: true });
    writeFileSync(
      path.join(fixture.dirA, "items.json"),
      JSON.stringify({
        version: 1,
        workspace: fixture.wsA,
        items: [
          item("s-done", "Done item", "done", now),
          item("s-canceled", "Canceled item", "canceled", now),
          item("s-obsolete", "Obsolete item", "obsolete", now),
          item("s-blocked", "Blocked item", "blocked", now),
          item("s-open-free", "Open free", "open", now),
          { ...item("s-open-dep-done", "Open dep done", "open", now), dependsOn: ["s-done"] },
          { ...item("s-open-dep-open", "Open dep open", "open", now), dependsOn: ["s-open-free"] },
          { ...item("s-ip-running", "IP running", "inProgress", now), workerSessionID: "ses_run", workerStartedAt: now - 60000 },
          { ...item("s-ip-idle", "IP idle", "inProgress", now), workerSessionID: "ses_idle", workerStartedAt: now - 30000 },
          { ...item("s-ip-hung", "IP hung", "inProgress", now), workerSessionID: "ses_hung", workerStartedAt: now - 10 * 60000 },
          { ...item("s-ip-dead", "IP dead", "inProgress", now), workerSessionID: "ses_dead", workerStartedAt: now - 60000 },
        ],
      }),
    );
    // Fresh check-in -> running; stale check-in -> hung; none -> idle.
    writeFileSync(
      path.join(fixture.dirA, "checkins", "s-ip-running.json"),
      JSON.stringify({ sessionID: "ses_run", at: now - 30000 }),
    );
    writeFileSync(
      path.join(fixture.dirA, "checkins", "s-ip-hung.json"),
      JSON.stringify({ sessionID: "ses_hung", at: now - 8 * 60000 }),
    );
    const { provider, view, getMessage } = setup(fixture, {
      getTrackedState: (directory) =>
        directory === fixture.wsA
          ? {
              workspace: fixture.wsA,
              items: [],
              workers: [
                {
                  sessionID: "ses_dead",
                  itemID: "s-ip-dead",
                  startedAt: now,
                  checkInStatus: "recent" as const,
                  status: "dead" as const,
                  reason: "OpenCode session ses_dead no longer exists",
                  attempt: 1,
                },
              ],
              now,
            }
          : undefined,
    });
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });

    const payload = lastPayload(view);
    const byId = new Map(payload.workspaces[0].items.map((i) => [i.id, i]));
    const expected: Array<[string, string, string]> = [
      ["s-done", "completed", "done"],
      // canceled/obsolete fold into the completed bucket but the tooltip
      // keeps the real status.
      ["s-canceled", "completed", "canceled"],
      ["s-obsolete", "completed", "obsolete"],
      ["s-blocked", "paused", "blocked"],
      ["s-open-free", "queuedIndependent", "open — queued, no unfinished dependencies"],
      ["s-open-dep-done", "queuedIndependent", "open — queued, no unfinished dependencies"],
      ["s-open-dep-open", "queuedWaitingOnDependent", "open — waiting on unfinished dependencies"],
      ["s-ip-running", "underway", "in progress — worker running"],
      ["s-ip-idle", "paused", "in progress — worker idle (no check-in yet)"],
      ["s-ip-hung", "hung", "in progress — worker hung"],
      ["s-ip-dead", "hung", "in progress — worker dead"],
    ];
    for (const [id, icon, label] of expected) {
      expect(byId.get(id)?.statusIcon, id).toBe(icon);
      expect(byId.get(id)?.statusLabel, id).toBe(label);
    }
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("computes dependencyWaitMs from the last dependency completion or createdAt", () => {
    const fixture = makeFixture();
    const now = Date.now();
    writeFileSync(
      path.join(fixture.dirA, "items.json"),
      JSON.stringify({
        version: 1,
        workspace: fixture.wsA,
        items: [
          // Dependency completed at now - 40s; worker started at now - 15s ->
          // the queue wait runs from the dependency completion: 25s.
          item("dep-done", "Dep done", "done", now - 40000),
          {
            ...item("w-dep", "Worker with dep", "inProgress", now - 60000),
            dependsOn: ["dep-done"],
            workerSessionID: "ses_wd",
            workerStartedAt: now - 15000,
          },
          // No dependencies: the queue wait runs from createdAt: 50s.
          {
            ...item("w-free", "Worker free", "inProgress", now - 60000),
            workerSessionID: "ses_wf",
            workerStartedAt: now - 10000,
          },
          // No worker yet: no dependency wait.
          item("w-none", "No worker", "open", now),
        ],
      }),
    );
    const { provider, view, getMessage } = setup(fixture);
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });

    const payload = lastPayload(view);
    const byId = new Map(payload.workspaces[0].items.map((i) => [i.id, i]));
    expect(byId.get("w-dep")?.workerStartedAt).toBe(now - 15000);
    expect(byId.get("w-dep")?.dependencyWaitMs).toBe(25000);
    expect(byId.get("w-free")?.dependencyWaitMs).toBe(50000);
    expect(byId.get("w-none")?.dependencyWaitMs).toBeUndefined();
    expect(byId.get("w-none")?.workerStartedAt).toBeUndefined();
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("mirrors the last five log lines into the payload", () => {
    const fixture = makeFixture();
    const lines = Array.from(
      { length: 7 },
      (_, i) => JSON.stringify({ type: "checkin", at: 1000 + i, message: "line " + i }),
    );
    writeFileSync(path.join(fixture.dirB, "logs", "b1.jsonl"), lines.join("\n") + "\n");
    const { provider, view, getMessage } = setup(fixture);
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });

    const payload = lastPayload(view);
    const b1 = payload.workspaces[1].items.find((i) => i.id === "b1");
    expect(b1?.logTail).toEqual(lines.slice(2));
    // Items without a log file carry no tail.
    const b2 = payload.workspaces[1].items.find((i) => i.id === "b2");
    expect(b2?.logTail).toBeUndefined();
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("caches session metrics per session and re-fetches only after the TTL expires", async () => {
    const fixture = makeFixture();
    const getSessionMetrics = vi.fn(async (sessionID: string) => ({
      sessionID,
      tokens: { input: 5, output: 6, reasoning: 7 },
    }));
    const { provider, view, getMessage } = setup(fixture, { getSessionMetrics });
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });
    await settleAsync();

    let payload = lastPayload(view);
    const b1 = payload.workspaces[1].items.find((i) => i.id === "b1");
    expect(b1?.sessionMetrics?.tokens).toEqual({ input: 5, output: 6, reasoning: 7 });
    expect(b1?.sessionMetrics?.sessionID).toBe("ses_b1");

    // One fetch per worker session (b1, b2, b3); cached refreshes do not
    // re-fetch within the TTL.
    const callsAfterFirst = getSessionMetrics.mock.calls.length;
    expect(callsAfterFirst).toBe(3);
    getMessage()!({ type: "refresh" });
    await settleAsync();
    expect(getSessionMetrics.mock.calls.length).toBe(callsAfterFirst);

    // Expired TTL re-fetches every session again.
    (provider as unknown as { sessionMetricsTtlMs: number }).sessionMetricsTtlMs = -1;
    getMessage()!({ type: "refresh" });
    await settleAsync();
    expect(getSessionMetrics.mock.calls.length).toBe(callsAfterFirst * 2);
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("omits sessionMetrics from the payload when the metrics dep returns null", async () => {
    const fixture = makeFixture();
    const { provider, view, getMessage } = setup(fixture, {
      getSessionMetrics: async () => null,
    });
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    getMessage()!({ type: "ready" });
    await settleAsync();

    const payload = lastPayload(view);
    expect(payload.workspaces[1].items.every((i) => i.sessionMetrics === undefined)).toBe(true);
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("assembles session metrics from raw session records, omitting missing fields", () => {
    const fixture = makeFixture();
    const { exports, provider } = setup(fixture);
    const full = {
      id: "ses_x",
      title: "Worker",
      agent: "todoer",
      model: { id: "m1", providerID: "p1" },
      outcome: "succeeded",
      tokens: { input: 100, output: 50, reasoning: 20, cache: { read: 7, write: 3 } },
      time: { created: 1000, updated: 2000, busy: 1500, idle: 1800 },
      permissionWaits: 2,
      questionWaits: 1,
    };
    const child = {
      id: "ses_c",
      title: "Child",
      tokens: { input: 10, output: 5, reasoning: 1 },
      time: { created: 1200, updated: 1900 },
    };
    const bare = { id: "ses_bare" };
    const metrics = exports.assembleSessionMetrics(full, [child, bare, "junk", { noId: true }]);
    expect(metrics).not.toBeNull();
    expect(metrics!.sessionID).toBe("ses_x");
    expect(metrics!.title).toBe("Worker");
    expect(metrics!.agent).toBe("todoer");
    expect(metrics!.model).toBe("m1");
    expect(metrics!.provider).toBe("p1");
    expect(metrics!.outcome).toBe("succeeded");
    expect(metrics!.tokens).toEqual({ input: 100, output: 50, reasoning: 20, cacheRead: 7, cacheWrite: 3 });
    expect(metrics!.time).toEqual({ created: 1000, updated: 2000, busy: 1500, idle: 1800 });
    expect(metrics!.permissionWaits).toBe(2);
    expect(metrics!.questionWaits).toBe(1);
    // Junk and id-less child records are dropped; the bare child keeps only
    // its id — missing tokens/time are omitted, not faked.
    expect(metrics!.children).toHaveLength(2);
    expect(metrics!.children![0].sessionID).toBe("ses_c");
    expect(metrics!.children![0].tokens).toEqual({ input: 10, output: 5, reasoning: 1 });
    expect(metrics!.children![1].sessionID).toBe("ses_bare");
    expect(metrics!.children![1].tokens).toBeUndefined();
    expect(metrics!.children![1].time).toBeUndefined();
    // Unusable worker records degrade to null.
    expect(exports.assembleSessionMetrics(undefined)).toBeNull();
    expect(exports.assembleSessionMetrics({ tokens: {} })).toBeNull();
    // The flat time_busy/time_idle shape is read too.
    const flat = exports.assembleSessionMetrics({ id: "ses_f", time_created: 5, time_busy: 6, time_idle: 7 });
    expect(flat!.time).toEqual({ created: 5, busy: 6, idle: 7 });
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("fetches session metrics through the client, falling back to the session list when children 404s", async () => {
    const fixture = makeFixture();
    const { exports, provider } = setup(fixture);
    const workerRecord = { id: "ses_w", title: "W", tokens: { input: 1, output: 2, reasoning: 3 } };
    const childRecord = { id: "ses_c", parentID: "ses_w", tokens: { input: 4, output: 5, reasoning: 6 } };
    const otherRecord = { id: "ses_o", parentID: "ses_other" };
    const calls: string[] = [];
    const client = {
      session: {
        get: async (input: { sessionID: string }) => {
          calls.push("get:" + input.sessionID);
          return { data: workerRecord };
        },
        children: async () => {
          calls.push("children");
          return { data: undefined };
        },
        list: async () => {
          calls.push("list");
          return { data: [childRecord, otherRecord] };
        },
      },
    };
    const metrics = await exports.fetchSessionMetrics(client, "ses_w");
    expect(calls).toEqual(["get:ses_w", "children", "list"]);
    expect(metrics!.sessionID).toBe("ses_w");
    // Only the record whose parentID matches becomes a child.
    expect(metrics!.children).toHaveLength(1);
    expect(metrics!.children![0].sessionID).toBe("ses_c");

    // A working children endpoint skips the list pass entirely.
    const client2 = {
      session: {
        get: async () => ({ data: workerRecord }),
        children: async () => ({ data: [childRecord] }),
        list: async () => {
          calls.push("list2");
          return { data: [] };
        },
      },
    };
    const metrics2 = await exports.fetchSessionMetrics(client2, "ses_w");
    expect(metrics2!.children).toHaveLength(1);
    expect(calls).not.toContain("list2");

    // No client, or a throwing get, degrades to null.
    expect(await exports.fetchSessionMetrics(undefined, "ses_w")).toBeNull();
    const badClient = {
      session: {
        get: async () => {
          throw new Error("boom");
        },
        list: async () => ({ data: [] }),
      },
    };
    expect(await exports.fetchSessionMetrics(badClient, "ses_w")).toBeNull();
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });
});

describe("TodoerViewProvider webview controls", () => {
  /** Resolve the view once to capture its HTML, then mount the script in the DOM shim. */
  function mountTodoerWebview(): { mounted: MountedWebview; provider: import("../TodoerViewProvider").TodoerViewProvider; fixture: Fixture } {
    const fixture = makeFixture();
    const { provider, view } = setup(fixture);
    provider.resolveWebviewView(view as never, {} as never, {} as never);
    const mounted = mountWebview(view.webview.html as string);
    return { mounted, provider, fixture };
  }

  it("defaults to the current workspace list and toggles to all workspaces", () => {
    const { mounted, provider, fixture } = mountTodoerWebview();
    const now = Date.now();
    mounted.dispatchMessage(webviewPayload(now));

    // Current workspace only by default.
    expect(renderedItemIds(mounted.listEl)).toEqual(["a1", "a2"]);
    expect(mounted.wsModeEl.textContent).toBe("All workspaces");
    expect(mounted.summaryEl.textContent).toContain("proj-a");

    // Toggle reveals the other workspaces' items.
    mounted.wsModeEl.dispatch("click");
    expect(renderedItemIds(mounted.listEl)).toEqual(["a1", "a2", "b1"]);
    expect(mounted.wsModeEl.textContent).toBe("Current workspace");

    // Toggle back scopes to the current workspace again.
    mounted.wsModeEl.dispatch("click");
    expect(renderedItemIds(mounted.listEl)).toEqual(["a1", "a2"]);
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("filters open vs closed items", () => {
    const { mounted, provider, fixture } = mountTodoerWebview();
    mounted.dispatchMessage(webviewPayload(Date.now()));
    mounted.wsModeEl.dispatch("click"); // all workspaces so b1 is in scope

    filterButton(mounted.filterEl, "open").dispatch("click");
    expect(renderedItemIds(mounted.listEl)).toEqual(["a1", "b1"]);

    filterButton(mounted.filterEl, "closed").dispatch("click");
    expect(renderedItemIds(mounted.listEl)).toEqual(["a2"]);

    filterButton(mounted.filterEl, "all").dispatch("click");
    expect(renderedItemIds(mounted.listEl)).toEqual(["a1", "a2", "b1"]);
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("searches titles and details", () => {
    const { mounted, provider, fixture } = mountTodoerWebview();
    mounted.dispatchMessage(webviewPayload(Date.now()));
    mounted.wsModeEl.dispatch("click"); // all workspaces so b1 is in scope

    // Title match.
    mounted.searchEl.value = "beta";
    mounted.searchEl.dispatch("input");
    expect(renderedItemIds(mounted.listEl)).toEqual(["b1"]);

    // Details match (a1's details, not its title).
    mounted.searchEl.value = "alpha details";
    mounted.searchEl.dispatch("input");
    expect(renderedItemIds(mounted.listEl)).toEqual(["a1"]);

    // No match: empty state, no sections.
    mounted.searchEl.value = "zzz-nothing";
    mounted.searchEl.dispatch("input");
    expect(renderedItemIds(mounted.listEl)).toEqual([]);
    expect(mounted.listEl.textContent).toContain("No items match");

    // Clearing the search restores the list.
    mounted.searchEl.value = "";
    mounted.searchEl.dispatch("input");
    expect(renderedItemIds(mounted.listEl)).toEqual(["a1", "a2", "b1"]);
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("toggles detail columns on and off", () => {
    const { mounted, provider, fixture } = mountTodoerWebview();
    mounted.dispatchMessage(webviewPayload(Date.now()));

    // All six column chips render, all on.
    const chips = mounted.columnsEl.querySelectorAll(".tv-col-toggle");
    expect(chips.map((c) => c.dataset.column)).toEqual([
      "worker",
      "retries",
      "diffStats",
      "timing",
      "design",
      "source",
    ]);
    expect(chips.every((c) => c.classList.contains("tv-col-toggle--on"))).toBe(true);

    // Expand a1: the body shows the initial design block and the source row.
    const a1 = itemWrap(mounted.listEl, "a1");
    expect(a1).not.toBeNull();
    a1!.querySelector('[data-role="caret"]')!.dispatch("click");
    let body = itemBody(mounted.listEl, "a1");
    expect(body!.hidden).toBe(false);
    expect(body!.querySelector(".tv-design")).not.toBeNull();
    expect(body!.textContent).toContain("initial design");
    expect(body!.textContent).toContain("source:");

    // Turning the design column off removes the design block on re-render.
    columnChip(mounted.columnsEl, "design").dispatch("click");
    body = itemBody(mounted.listEl, "a1");
    expect(body!.hidden).toBe(false); // expansion state survives re-render
    expect(body!.querySelector(".tv-design")).toBeNull();
    expect(body!.textContent).not.toContain("initial design");

    // Turning it back on restores the block.
    columnChip(mounted.columnsEl, "design").dispatch("click");
    body = itemBody(mounted.listEl, "a1");
    expect(body!.querySelector(".tv-design")).not.toBeNull();

    // The worker column gates the expanded body's worker block (b1 has one).
    mounted.wsModeEl.dispatch("click"); // all workspaces
    itemWrap(mounted.listEl, "b1")!.querySelector('[data-role="caret"]')!.dispatch("click");
    expect(itemBody(mounted.listEl, "b1")!.textContent).toContain("worker session ses_b1");
    columnChip(mounted.columnsEl, "worker").dispatch("click");
    expect(itemBody(mounted.listEl, "b1")!.textContent).not.toContain("worker session ses_b1");
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("collapses items to a single line per-item and via collapse-all, surviving refreshes", () => {
    const { mounted, provider, fixture } = mountTodoerWebview();
    mounted.dispatchMessage(webviewPayload(Date.now()));

    // Rows start collapsed: single-line rows with hidden bodies.
    const a1Body = itemBody(mounted.listEl, "a1");
    expect(a1Body!.hidden).toBe(true);
    expect(itemWrap(mounted.listEl, "a1")!.querySelector('[data-role="caret"]')!.textContent).toBe("\u25b8");

    // The collapsed one-liner is icon + title + relative time only — the
    // detail columns live in the popover and the expanded body.
    const a1Row = itemWrap(mounted.listEl, "a1")!.querySelector(".tv-item-row")!;
    expect(a1Row.querySelector(".tv-icon")).not.toBeNull();
    expect(a1Row.querySelector(".tv-item-title")!.textContent).toBe("Alpha open");
    expect(a1Row.querySelector(".tv-time")).not.toBeNull();
    expect(a1Row.querySelector(".tv-worker")).toBeNull();
    expect(a1Row.querySelector(".tv-retries")).toBeNull();
    expect(a1Row.querySelector(".tv-diffstats")).toBeNull();
    expect(a1Row.querySelector(".tv-timing")).toBeNull();

    // Per-item caret expands; the caret flips and the body shows.
    const caret = itemWrap(mounted.listEl, "a1")!.querySelector('[data-role="caret"]')!;
    caret.dispatch("click");
    expect(itemBody(mounted.listEl, "a1")!.hidden).toBe(false);
    expect(caret.textContent).toBe("\u25be");

    // A data refresh re-renders but keeps the expansion state.
    const refreshed = webviewPayload(Date.now());
    refreshed.workspaces[0].items[0].title = "Alpha open v2";
    mounted.dispatchMessage(refreshed);
    expect(itemWrap(mounted.listEl, "a1")!.querySelector(".tv-item-title")!.textContent).toBe("Alpha open v2");
    expect(itemBody(mounted.listEl, "a1")!.hidden).toBe(false);

    // Collapse-all clears every expanded body back to one line.
    mounted.wsModeEl.dispatch("click"); // all workspaces
    itemWrap(mounted.listEl, "b1")!.querySelector('[data-role="caret"]')!.dispatch("click");
    expect(itemBody(mounted.listEl, "b1")!.hidden).toBe(false);
    mounted.collapseAllEl.dispatch("click");
    expect(renderedItemIds(mounted.listEl)).toEqual(["a1", "a2", "b1"]);
    for (const id of ["a1", "a2", "b1"]) {
      expect(itemBody(mounted.listEl, id)!.hidden).toBe(true);
      expect(itemWrap(mounted.listEl, id)!.querySelector('[data-role="caret"]')!.textContent).toBe("\u25b8");
    }
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("renders a distinct colorful SVG icon for every status bucket", () => {
    const { mounted, provider, fixture } = mountTodoerWebview();
    const now = Date.now();
    const kinds = [
      "completed",
      "paused",
      "hung",
      "underway",
      "queuedIndependent",
      "queuedWaitingOnDependent",
    ] as const;
    const labels: Record<string, string> = {
      completed: "canceled",
      paused: "blocked",
      hung: "in progress — worker hung",
      underway: "in progress — worker running",
      queuedIndependent: "open — queued, no unfinished dependencies",
      queuedWaitingOnDependent: "open — waiting on unfinished dependencies",
    };
    const payload = webviewPayload(now);
    // Six items in the current workspace, one per bucket.
    payload.workspaces[0].items = kinds.map((kind, i) => ({
      id: "k" + i,
      title: "Bucket " + kind,
      status: "open",
      statusIcon: kind,
      statusLabel: labels[kind],
      createdAt: now - i * 1000,
      updatedAt: now,
      details: "",
      dependsOnTitles: [],
      initialDesign: { details: "", capturedAt: now },
    }));
    payload.workspaces[0].counts = { open: 6, inProgress: 0, done: 0, total: 6 };
    mounted.dispatchMessage(payload);

    const svgs = new Set<string>();
    for (const [i, kind] of kinds.entries()) {
      const icon = itemWrap(mounted.listEl, "k" + i)!.querySelector(".tv-icon")!;
      expect(icon.dataset.statusIcon).toBe(kind);
      expect(icon.rawHTML).toContain("<svg");
      expect(icon.rawHTML).toContain("fill=");
      // The tooltip states the real status, even for folded buckets.
      expect(icon.title).toBe(labels[kind]);
      svgs.add(icon.rawHTML);
    }
    // All six icons are distinct hand-crafted SVGs.
    expect(svgs.size).toBe(6);
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("hover popover shows the log tail, queued/processing times, and the token split", () => {
    const { mounted, provider, fixture } = mountTodoerWebview();
    const now = Date.now();
    const payload = webviewPayload(now);
    const b1 = payload.workspaces[1].items[0];
    b1.statusIcon = "underway";
    b1.statusLabel = "in progress — worker running";
    b1.createdAt = now - 700000;
    b1.workerStartedAt = now - 600000;
    b1.dependencyWaitMs = 90000;
    b1.workerAttempt = 2;
    b1.lastCheckInAt = now - 30000;
    b1.logTail = [
      JSON.stringify({ type: "created", at: now - 600000, title: "Beta running" }),
      "not-json",
      JSON.stringify({ type: "worker-started", at: now - 600000, sessionID: "ses_b1", attempt: 2 }),
      JSON.stringify({ type: "checkin", at: now - 30000, message: "halfway" }),
      JSON.stringify({ type: "status", at: now - 10000, status: "inProgress" }),
    ];
    b1.sessionMetrics = {
      sessionID: "ses_b1",
      title: "Beta worker",
      agent: "general",
      model: "m1",
      provider: "p1",
      outcome: "succeeded",
      tokens: { input: 1000, output: 500, reasoning: 200, cacheRead: 50 },
      time: { created: now - 600000, updated: now - 5000, busy: now - 300000, idle: now - 120000 },
      children: [
        {
          sessionID: "ses_b1c",
          title: "Beta child",
          tokens: { input: 100, output: 50, reasoning: 10 },
          time: { created: now - 400000, updated: now - 10000 },
        } as never,
      ],
    };
    mounted.dispatchMessage(payload);
    mounted.wsModeEl.dispatch("click"); // all workspaces so b1 renders

    const row = itemWrap(mounted.listEl, "b1")!.querySelector(".tv-item-row")!;
    row.dispatch("mouseenter");
    const pop = mounted.body.querySelector(".tv-pop")!;
    expect(pop).not.toBeNull();
    expect(pop.dataset.itemId).toBe("b1");
    const text = pop.textContent;

    // Log tail: type-colored prefixes, summaries, and the raw unparseable line.
    expect(pop.querySelector(".tv-pop__log")).not.toBeNull();
    expect(text).toContain("[created]");
    expect(text).toContain("[worker-started]");
    expect(text).toContain("[checkin]");
    expect(text).toContain("[status]");
    expect(text).toContain("not-json");
    expect(text).toContain("halfway");
    const typeEl = pop.querySelector(".tv-pop__logtype")!;
    expect(typeEl.style.color).toBeTruthy();

    // Status + details excerpt (collapsed behind <details>).
    expect(text).toContain("in progress — worker running");
    expect(pop.querySelector("details")).not.toBeNull();
    expect(text).toContain("beta details");

    // Timing: queued (created -> worker start), processing (worker start ->
    // now), and the dependency wait.
    expect(text).toContain("queued");
    expect(text).toContain("2m");
    expect(text).toContain("processing");
    expect(text).toContain("10m so far");
    expect(text).toContain("dep wait");

    // Token split: agent line, subagent aggregate + per-child line, total.
    expect(text).toContain("agent");
    expect(text).toContain("in 1000");
    expect(text).toContain("cache read 50");
    expect(text).toContain("subagents (1)");
    expect(text).toContain("subagent Beta child");
    expect(text).toContain("total");
    expect(text).toContain("1860");

    // Signals: attempts/retries, check-in, model, last log event kind.
    expect(text).toContain("worker attempt 2 (1 retries)");
    expect(text).toContain("check-in 30s ago");
    expect(text).toContain("model p1/m1");
    expect(text).toContain("agent general");
    expect(text).toContain("last log event status");

    // Dismissal: mouseleave without a related target closes the popover.
    row.dispatch("mouseleave", { relatedTarget: null });
    expect(mounted.body.querySelector(".tv-pop")).toBeNull();

    // Moving into the popover survives the row's mouseleave.
    row.dispatch("mouseenter");
    const pop2 = mounted.body.querySelector(".tv-pop")!;
    row.dispatch("mouseleave", { relatedTarget: pop2.querySelector(".tv-pop__head") });
    expect(mounted.body.querySelector(".tv-pop")).not.toBeNull();

    // The popover's own mouseleave closes it.
    pop2.dispatch("mouseleave", { relatedTarget: null });
    expect(mounted.body.querySelector(".tv-pop")).toBeNull();

    // Escape closes it.
    row.dispatch("mouseenter");
    expect(mounted.body.querySelector(".tv-pop")).not.toBeNull();
    mounted.dispatchDocument("keydown", { key: "Escape" });
    expect(mounted.body.querySelector(".tv-pop")).toBeNull();

    // A click away closes it; a click inside keeps it open.
    row.dispatch("mouseenter");
    mounted.dispatchDocument("click", { target: mounted.listEl });
    expect(mounted.body.querySelector(".tv-pop")).toBeNull();
    row.dispatch("mouseenter");
    const pop4 = mounted.body.querySelector(".tv-pop")!;
    mounted.dispatchDocument("click", { target: pop4.querySelector(".tv-pop__title") });
    expect(mounted.body.querySelector(".tv-pop")).not.toBeNull();
    row.dispatch("mouseleave", { relatedTarget: null });
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("omits token and agent lines when the metrics dep delivered nothing", () => {
    const { mounted, provider, fixture } = mountTodoerWebview();
    mounted.dispatchMessage(webviewPayload(Date.now()));
    mounted.wsModeEl.dispatch("click"); // all workspaces so b1 renders

    // b1 has a worker but no sessionMetrics: no agents section in the body.
    itemWrap(mounted.listEl, "b1")!.querySelector('[data-role="caret"]')!.dispatch("click");
    expect(itemBody(mounted.listEl, "b1")!.querySelector(".tv-agents")).toBeNull();

    // The popover omits the token section entirely.
    const row = itemWrap(mounted.listEl, "b1")!.querySelector(".tv-item-row")!;
    row.dispatch("mouseenter");
    const pop = mounted.body.querySelector(".tv-pop")!;
    expect(pop.textContent).not.toContain("tokens");
    expect(pop.textContent).not.toContain("subagents");
    expect(pop.textContent).not.toContain("total");
    row.dispatch("mouseleave", { relatedTarget: null });
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("renders per-agent metrics in the expanded body and collapses them per item across refreshes", () => {
    const { mounted, provider, fixture } = mountTodoerWebview();
    const now = Date.now();
    const payload = webviewPayload(now);
    const b1 = payload.workspaces[1].items[0];
    b1.workerStartedAt = now - 600000;
    b1.dependencyWaitMs = 120000;
    b1.workerAttempt = 2;
    b1.lastCheckInAt = now - 30000;
    b1.sessionMetrics = {
      sessionID: "ses_b1",
      title: "Beta worker",
      model: "m1",
      provider: "p1",
      outcome: "succeeded",
      tokens: { input: 1000, output: 500, reasoning: 200 },
      time: { created: now - 600000, updated: now - 5000, busy: now - 300000, idle: now - 120000 },
      children: [
        {
          sessionID: "ses_b1c",
          title: "Beta child",
          tokens: { input: 100, output: 50, reasoning: 10 },
          time: { created: now - 400000, updated: now - 10000 },
        } as never,
      ],
    };
    mounted.dispatchMessage(payload);
    mounted.wsModeEl.dispatch("click"); // all workspaces so b1 renders

    itemWrap(mounted.listEl, "b1")!.querySelector('[data-role="caret"]')!.dispatch("click");
    let body = itemBody(mounted.listEl, "b1")!;
    let agents = body.querySelector(".tv-agents")!;
    expect(agents).not.toBeNull();
    expect(agents.dataset.role).toBe("agents");
    expect(agents.textContent).toContain("agents (2)");

    // Worker block: role, title, busy duration, dep wait, tokens, model,
    // attempt/retries, check-in, outcome.
    const workerBlock = agents.querySelector('[data-agent-role="worker"]')!;
    expect(workerBlock).not.toBeNull();
    expect(workerBlock.textContent).toContain("worker");
    expect(workerBlock.textContent).toContain("Beta worker");
    expect(workerBlock.textContent).toContain("duration: 3m busy");
    expect(workerBlock.textContent).toContain("wait: 2m");
    expect(workerBlock.textContent).toContain("dep wait: 2m");
    expect(workerBlock.textContent).toContain("tokens: in 1000");
    expect(workerBlock.textContent).toContain("model: p1/m1");
    expect(workerBlock.textContent).toContain("attempt 2 (1 retries)");
    expect(workerBlock.textContent).toContain("check-in 30s ago");
    expect(workerBlock.textContent).toContain("outcome: succeeded");

    // Subagent block: role, title, wall duration, token share of the item
    // total (160 of 1860 -> 9%), and dep wait from parent start to child
    // start (200s -> 3m).
    const childBlock = agents.querySelector('[data-agent-role="subagent"]')!;
    expect(childBlock).not.toBeNull();
    expect(childBlock.textContent).toContain("subagent");
    expect(childBlock.textContent).toContain("Beta child");
    expect(childBlock.textContent).toContain("duration: 7m wall");
    expect(childBlock.textContent).toContain("tokens: in 100");
    expect(childBlock.textContent).toContain("share: 9% of item tokens");
    expect(childBlock.textContent).toContain("dep wait: 3m");

    // Collapsing the agents section hides the blocks but keeps the header.
    agents.querySelector('[data-role="agents-toggle"]')!.dispatch("click");
    body = itemBody(mounted.listEl, "b1")!;
    agents = body.querySelector(".tv-agents")!;
    expect(agents.textContent).toContain("agents (2)");
    expect(agents.querySelector(".tv-agent")).toBeNull();

    // The collapse state survives a data refresh.
    const refreshed = webviewPayload(Date.now());
    refreshed.workspaces[1].items[0].sessionMetrics = b1.sessionMetrics;
    refreshed.workspaces[1].items[0].workerStartedAt = b1.workerStartedAt;
    refreshed.workspaces[1].items[0].title = "Beta running v2";
    mounted.dispatchMessage(refreshed);
    expect(itemWrap(mounted.listEl, "b1")!.querySelector(".tv-item-title")!.textContent).toBe("Beta running v2");
    body = itemBody(mounted.listEl, "b1")!;
    expect(body.querySelector(".tv-agents")!.querySelector(".tv-agent")).toBeNull();

    // Toggling again restores the blocks.
    body.querySelector('[data-role="agents-toggle"]')!.dispatch("click");
    expect(itemBody(mounted.listEl, "b1")!.querySelector(".tv-agents")!.querySelector(".tv-agent")).not.toBeNull();
    provider.dispose();
    rmSync(fixture.home, { recursive: true, force: true });
  });
});
