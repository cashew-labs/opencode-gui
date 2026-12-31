import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { getLogger } from "./extension";
import type { HostMessage } from "./shared/messages";
import type { GateTodoItem, TodoItemStatus, TodoerState } from "./types";
import {
  CHECK_IN_STALE_MS,
  appendTodoLog,
  normalizeTodoItem,
  openTodoerSession,
} from "./todoer";

// Webview -> extension messages used by the Todoer view.
type TodoerViewMessage =
  | { type: "ready" }
  | { type: "refresh" }
  | { type: "open-session"; sessionID: string }
  | { type: "open-log"; dir: string; itemId: string }
  | { type: "open-delta"; folder: string; sha: string };

export type TodoerViewWorkerStatus = "running" | "idle" | "hung" | "dead";

export interface TodoerViewWorker {
  sessionID: string;
  status: TodoerViewWorkerStatus;
  reason: string;
  attempt: number;
}

export interface TodoerViewItemRow {
  id: string;
  title: string;
  status: TodoItemStatus;
  details: string;
  dependsOnTitles: string[];
  updatedAt: number;
  worker?: TodoerViewWorker;
  /**
   * SHA of the newest git commit in the item's workspace whose subject
   * references this item id — present only when the workspace git log has
   * one, which is what enables the "Open Delta" jump button.
   */
  deltaSha?: string;
}

export interface TodoerViewWorkspaceRow {
  /** ~/.myTodoItems/<hash> directory holding items.json, logs/, checkins/. */
  dir: string;
  /** Absolute workspace path from items.json (fallback: the hash dir). */
  workspacePath: string;
  /** Basename of the workspace path — the display name. */
  name: string;
  isCurrent: boolean;
  error?: string;
  counts: { open: number; inProgress: number; done: number; total: number };
  items: TodoerViewItemRow[];
}

export interface TodoerViewDeps {
  /** Push a message into the chat webview (select-session jumps). */
  sendHostMessage(message: HostMessage): void;
  /**
   * Classified state (worker running/dead/hung/idle via session lookup) for
   * a workspace directory tracked by TodoerManager, when available. Workspaces
   * without tracked state fall back to check-in freshness classification.
   */
  getTrackedState?(directory: string): TodoerState | undefined;
  /**
   * Todo references found in a workspace's git log (todo id -> newest
   * commit sha referencing it). Drives the per-item "Open Delta" button.
   */
  getTodoRefIndex?(workspacePath: string): Promise<Map<string, string>>;
  /** Focus the Delta view/panel and select a commit (Open Delta jump). */
  openDelta?(target: { folder: string; sha: string }): Promise<void> | void;
}

const RESCAN_INTERVAL_MS = 5000;

/** Display order for item rows: active work first, terminal states last. */
const STATUS_PRIORITY: Record<TodoItemStatus, number> = {
  inProgress: 0,
  open: 1,
  blocked: 2,
  done: 3,
  canceled: 4,
  obsolete: 5,
};

function safeTodoId(itemId: string): string {
  return itemId.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** True when two todo-ref indexes differ (order-insensitive). */
function sameRefIndex(
  a: Map<string, string> | undefined,
  b: Map<string, string>,
): boolean {
  if (!a) return false;
  if (a.size !== b.size) return false;
  for (const [key, sha] of b) {
    if (a.get(key) !== sha) return false;
  }
  return true;
}

/**
 * Sidebar view (opencode.todoerView) showing a high-level dashboard of todo
 * items across ALL workspaces tracked under ~/.myTodoItems — not just the
 * current one. Every workspace gets a section (name, open/in-progress/done
 * counts) with per-item rows: title, status chip, worker state, and updated
 * time. The current workspace sorts first.
 *
 * Data comes from scanning each ~/.myTodoItems/<hash>/items.json on a 5s
 * interval, on fs.watch events for those files, on TodoerManager state
 * changes (wired in extension.ts), and on explicit "refresh" messages.
 * Worker states use TodoerManager's session-lookup classification for
 * tracked workspaces and check-in freshness otherwise.
 */
export class TodoerViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = "opencode.todoerView";

  private view?: vscode.WebviewView;
  private webviewReady = false;
  private scanTimer?: NodeJS.Timeout;
  private watchers = new Map<string, fs.FSWatcher>();
  private lastKey = "";
  private disposed = false;
  /** Item id waiting for an "open-item" jump; replayed once the view is ready. */
  private pendingOpenItem?: string;
  /** workspace path -> (todo id -> newest commit sha) from the git log. */
  private deltaLinksByWorkspace = new Map<string, Map<string, string>>();
  /** Workspaces with a delta-link fetch in flight (dedupe concurrent scans). */
  private deltaLinksInFlight = new Set<string>();

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _deps: TodoerViewDeps,
  ) {}

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ) {
    const logger = getLogger();
    this.view = webviewView;
    this.webviewReady = false;
    this.lastKey = "";

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "out")],
    };
    webviewView.webview.html = this.getHtml();
    this.refresh();

    webviewView.webview.onDidReceiveMessage(async (data: unknown) => {
      if (typeof data !== "object" || data === null) return;
      const msg = data as TodoerViewMessage & Record<string, unknown>;
      switch (msg.type) {
        case "ready":
          this.webviewReady = true;
          this.refresh();
          if (this.pendingOpenItem) {
            const itemId = this.pendingOpenItem;
            this.pendingOpenItem = undefined;
            void this.view?.webview.postMessage({ type: "open-item", itemId });
          }
          break;
        case "refresh":
          this.refresh();
          break;
        case "open-session":
          if (typeof msg.sessionID === "string" && msg.sessionID) {
            // Jump-to-session: focus the chat view and push the selection to
            // its webview so the conversation actually switches.
            await openTodoerSession(msg.sessionID, {
              focusChatView: async () => {
                await vscode.commands.executeCommand("opencode.chatView.focus");
              },
              sendSelectSession: (sessionId) =>
                this._deps.sendHostMessage({ type: "select-session", sessionId }),
            });
          }
          break;
        case "open-log":
          if (typeof msg.dir === "string" && typeof msg.itemId === "string") {
            await this.openLog(msg.dir, msg.itemId);
          }
          break;
        case "open-delta":
          if (typeof msg.folder === "string" && typeof msg.sha === "string") {
            await this._deps.openDelta?.({ folder: msg.folder, sha: msg.sha });
          }
          break;
      }
    });

    // Live updates: re-scan every workspace on a fixed cadence; fs.watch on
    // each items.json (synced per scan) pushes changes the moment they land.
    this.scanTimer = setInterval(() => this.refresh(), RESCAN_INTERVAL_MS);
    this.scanTimer.unref();

    webviewView.onDidDispose(() => {
      this.view = undefined;
      this.webviewReady = false;
      if (this.scanTimer) clearInterval(this.scanTimer);
      this.scanTimer = undefined;
      for (const watcher of this.watchers.values()) watcher.close();
      this.watchers.clear();
    });

    logger.info("Todoer view resolved");
  }

  /**
   * Re-scan every workspace's items.json, update the badge, and push the
   * dashboard to the webview when its content changed. Called by the poll
   * timer, the file watchers, TodoerManager state changes, and "refresh"
   * messages.
   */
  refresh() {
    if (this.disposed) return;
    const workspaces = this.scan();
    this.syncWatchers(workspaces);
    const active = workspaces.reduce(
      (sum, workspace) => sum + workspace.counts.open + workspace.counts.inProgress,
      0,
    );
    if (this.view) {
      this.view.badge = active
        ? { value: active, tooltip: `${active} active todo item${active === 1 ? "" : "s"}` }
        : undefined;
    }
    if (!this.view || !this.webviewReady) return;
    const key = JSON.stringify(workspaces);
    if (key === this.lastKey) return;
    this.lastKey = key;
    void this.view.webview.postMessage({ type: "todoer-data", workspaces, now: Date.now() });
    // Delta links (Open Delta buttons) need a git log pass per workspace;
    // it lands asynchronously and re-postes when something changed.
    void this.syncDeltaLinks(workspaces);
  }

  /**
   * Expand + scroll to a todo item in the webview (Delta -> Todoer jump).
   * When the view is not ready yet the request is replayed on "ready".
   */
  openItem(itemId: string) {
    if (!itemId) return;
    this.pendingOpenItem = itemId;
    if (this.view && this.webviewReady) {
      void this.view.webview.postMessage({ type: "open-item", itemId });
    }
  }

  /**
   * Fetch each workspace's todo-ref index (git log scan, cached upstream)
   * and re-render when an item gained or lost its "Open Delta" link.
   */
  private async syncDeltaLinks(workspaces: TodoerViewWorkspaceRow[]) {
    const getTodoRefIndex = this._deps.getTodoRefIndex;
    if (!getTodoRefIndex) return;
    for (const workspace of workspaces) {
      if (workspace.error || this.deltaLinksInFlight.has(workspace.dir)) continue;
      this.deltaLinksInFlight.add(workspace.dir);
      try {
        const refs = await getTodoRefIndex(workspace.workspacePath);
        const previous = this.deltaLinksByWorkspace.get(workspace.workspacePath);
        this.deltaLinksByWorkspace.set(workspace.workspacePath, refs);
        if (!sameRefIndex(previous, refs) && this.view && this.webviewReady) {
          this.refresh();
        }
      } catch {
        /* git failures degrade to no delta links */
      } finally {
        this.deltaLinksInFlight.delete(workspace.dir);
      }
    }
  }

  dispose() {
    this.disposed = true;
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.scanTimer = undefined;
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }

  // ------------------------------------------------------------------
  // Scanning
  // ------------------------------------------------------------------

  private todoRoot(): string {
    return path.join(os.homedir(), ".myTodoItems");
  }

  /** Scan every ~/.myTodoItems/<hash>/items.json, current workspace first. */
  private scan(): TodoerViewWorkspaceRow[] {
    const root = this.todoRoot();
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(root);
    } catch {
      return [];
    }
    const currentDirs = new Set(
      (vscode.workspace.workspaceFolders ?? []).map((folder) => path.resolve(folder.uri.fsPath)),
    );
    const rows: TodoerViewWorkspaceRow[] = [];
    for (const entry of entries) {
      const dir = path.join(root, entry);
      try {
        if (!fs.statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      const itemsFile = path.join(dir, "items.json");
      if (!fs.existsSync(itemsFile)) continue;
      rows.push(this.readWorkspace(dir, itemsFile, currentDirs));
    }
    rows.sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return rows;
  }

  private readWorkspace(
    dir: string,
    itemsFile: string,
    currentDirs: Set<string>,
  ): TodoerViewWorkspaceRow {
    const fallbackName = path.basename(dir);
    try {
      const parsed = JSON.parse(fs.readFileSync(itemsFile, "utf8")) as {
        workspace?: unknown;
        items?: unknown;
      };
      const workspacePath =
        typeof parsed.workspace === "string" && parsed.workspace.trim()
          ? path.resolve(parsed.workspace)
          : dir;
      const items = (Array.isArray(parsed.items) ? parsed.items : []).map(normalizeTodoItem);
      const tracked = this._deps.getTrackedState?.(workspacePath);
      const now = Date.now();
      const itemById = new Map(items.map((item) => [item.id, item]));
      const deltaRefs = this.deltaLinksByWorkspace.get(workspacePath);
      const rows = items.map((item) =>
        this.itemRow(dir, item, itemById, tracked, now, deltaRefs),
      );
      rows.sort(
        (a, b) =>
          STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status] || b.updatedAt - a.updatedAt,
      );
      return {
        dir,
        workspacePath,
        name: path.basename(workspacePath) || fallbackName,
        isCurrent: currentDirs.has(path.resolve(workspacePath)),
        counts: {
          open: items.filter((item) => item.status === "open").length,
          inProgress: items.filter((item) => item.status === "inProgress").length,
          done: items.filter((item) => item.status === "done").length,
          total: items.length,
        },
        items: rows,
      };
    } catch (e: unknown) {
      return {
        dir,
        workspacePath: dir,
        name: fallbackName,
        isCurrent: currentDirs.has(path.resolve(dir)),
        error: e instanceof Error ? e.message : String(e),
        counts: { open: 0, inProgress: 0, done: 0, total: 0 },
        items: [],
      };
    }
  }

  private itemRow(
    dir: string,
    item: GateTodoItem,
    itemById: Map<string, GateTodoItem>,
    tracked: TodoerState | undefined,
    now: number,
    deltaRefs: Map<string, string> | undefined,
  ): TodoerViewItemRow {
    const worker = this.workerFor(dir, item, tracked, now);
    const deltaSha = deltaRefs?.get(item.id);
    return {
      id: item.id,
      title: item.title,
      status: item.status,
      details: item.details,
      dependsOnTitles: item.dependsOn.map((id) => itemById.get(id)?.title ?? id),
      updatedAt: item.updatedAt,
      ...(worker ? { worker } : {}),
      ...(deltaSha ? { deltaSha } : {}),
    };
  }

  /**
   * Worker state for an in-progress item: TodoerManager's session-lookup
   * classification when the workspace is tracked, otherwise last check-in
   * freshness (stale -> hung, recent check-in -> running, none yet -> idle).
   */
  private workerFor(
    dir: string,
    item: GateTodoItem,
    tracked: TodoerState | undefined,
    now: number,
  ): TodoerViewWorker | undefined {
    if (item.status !== "inProgress" || !item.workerSessionID) return undefined;
    const sessionID = item.workerSessionID;
    const attempt = item.workerAttempt ?? 1;
    const trackedWorker = tracked?.workers.find(
      (worker) => worker.itemID === item.id && worker.sessionID === sessionID,
    );
    if (trackedWorker) {
      return {
        sessionID,
        status: trackedWorker.status,
        reason: trackedWorker.reason,
        attempt,
      };
    }
    const checkIn = this.readCheckIn(dir, item);
    const startedAt = item.workerStartedAt ?? item.updatedAt;
    const lastActivity = checkIn?.at ?? startedAt;
    const ageMs = now - lastActivity;
    if (ageMs >= CHECK_IN_STALE_MS) {
      return {
        sessionID,
        status: "hung",
        reason: `No check-in for ${Math.max(1, Math.round(ageMs / 60000))}m`,
        attempt,
      };
    }
    if (checkIn) {
      return {
        sessionID,
        status: "running",
        reason: checkIn.message ? `Check-in: ${checkIn.message}` : "Recent check-in",
        attempt,
      };
    }
    return {
      sessionID,
      status: "idle",
      reason: "Waiting for the worker's first check-in",
      attempt,
    };
  }

  private readCheckIn(
    dir: string,
    item: GateTodoItem,
  ): { at: number; message?: string } | undefined {
    const file = path.join(dir, "checkins", `${safeTodoId(item.id)}.json`);
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      if (data.sessionID !== item.workerSessionID) return undefined;
      if (typeof data.at !== "number" || !Number.isFinite(data.at)) return undefined;
      return {
        at: data.at,
        ...(typeof data.message === "string" ? { message: data.message } : {}),
      };
    } catch {
      return undefined;
    }
  }

  // ------------------------------------------------------------------
  // Watchers + actions
  // ------------------------------------------------------------------

  /** Watch every scanned items.json; drop watchers for removed files. */
  private syncWatchers(workspaces: TodoerViewWorkspaceRow[]) {
    const wanted = new Set<string>();
    for (const workspace of workspaces) {
      const itemsFile = path.join(workspace.dir, "items.json");
      wanted.add(itemsFile);
      if (this.watchers.has(itemsFile)) continue;
      try {
        const watcher = fs.watch(itemsFile, () => this.refresh());
        watcher.on("error", () => {
          /* file may vanish mid-write; the poll timer re-syncs watchers */
        });
        watcher.unref();
        this.watchers.set(itemsFile, watcher);
      } catch {
        /* unreadable file; the poll timer covers it */
      }
    }
    for (const [file, watcher] of this.watchers) {
      if (wanted.has(file)) continue;
      watcher.close();
      this.watchers.delete(file);
    }
  }

  /** Open an item's logs/<id>.jsonl, creating it when missing. */
  private async openLog(dir: string, itemId: string) {
    const root = this.todoRoot();
    const resolved = path.resolve(dir);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) return;
    const logsDirectory = path.join(resolved, "logs");
    const logFile = path.join(logsDirectory, `${safeTodoId(itemId)}.jsonl`);
    if (!fs.existsSync(logFile)) {
      appendTodoLog(
        {
          directory: resolved,
          itemsFile: path.join(resolved, "items.json"),
          agentFile: "",
          logsDirectory,
          autoRunFile: "",
        },
        itemId,
        { type: "log-created", at: Date.now() },
      );
    }
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(logFile));
    await vscode.window.showTextDocument(document, { preview: false });
  }

  // ------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------

  private getHtml(): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  body {
    margin: 0;
    padding: 0;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background);
  }
  .tv-container { display: flex; flex-direction: column; gap: 8px; padding: 8px; }
  .tv-head { display: flex; align-items: center; gap: 6px; }
  .tv-title { font-weight: 700; text-transform: uppercase; font-size: 11px; letter-spacing: 0.5px; }
  .tv-summary { flex: 1; min-width: 0; font-size: 11px; color: var(--vscode-descriptionForeground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tv-btn {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    border: none; border-radius: 2px; padding: 2px 8px; cursor: pointer;
    font-size: var(--vscode-font-size); flex-shrink: 0;
  }
  .tv-btn:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .tv-empty { padding: 12px 8px; color: var(--vscode-descriptionForeground); font-style: italic; }
  .tv-ws { border: 1px solid var(--vscode-panel-border); border-radius: 4px; background: var(--vscode-editor-background); }
  .tv-ws-head { display: flex; align-items: center; gap: 6px; padding: 6px 8px; cursor: pointer; user-select: none; }
  .tv-ws-head:hover { background: var(--vscode-list-hoverBackground); }
  .tv-ws-toggle { flex-shrink: 0; font-size: 10px; transition: transform 0.15s; }
  .tv-ws--collapsed .tv-ws-toggle { transform: rotate(-90deg); }
  .tv-ws--collapsed .tv-ws-body { display: none; }
  .tv-ws-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tv-ws-current {
    flex-shrink: 0; font-size: 10px; text-transform: uppercase; letter-spacing: 0.4px;
    color: var(--vscode-charts-green, var(--vscode-terminal-ansiGreen));
    border: 1px solid var(--vscode-panel-border); border-radius: 3px; padding: 0 4px;
  }
  .tv-ws-counts { margin-left: auto; flex-shrink: 0; font-size: 11px; color: var(--vscode-descriptionForeground); white-space: nowrap; }
  .tv-ws-error { padding: 4px 8px 6px; font-size: 11px; color: var(--vscode-errorForeground); }
  .tv-item { border-top: 1px solid var(--vscode-panel-border); }
  .tv-item-row { display: flex; align-items: center; gap: 6px; padding: 5px 8px; cursor: pointer; }
  .tv-item-row:hover { background: var(--vscode-list-hoverBackground); }
  .tv-item--done .tv-item-row { opacity: 0.6; }
  .tv-chip {
    flex-shrink: 0; font-size: 10px; font-weight: 700; text-transform: uppercase;
    padding: 1px 5px; border-radius: 8px; border: 1px solid var(--vscode-panel-border);
  }
  .tv-chip--inProgress { color: var(--vscode-charts-blue, var(--vscode-button-background)); border-color: var(--vscode-charts-blue, var(--vscode-button-background)); }
  .tv-chip--done { color: var(--vscode-charts-green, var(--vscode-terminal-ansiGreen)); }
  .tv-chip--blocked { color: var(--vscode-editorWarning-foreground, #b58900); border-color: var(--vscode-editorWarning-foreground, #b58900); }
  .tv-chip--canceled, .tv-chip--obsolete { opacity: 0.6; }
  .tv-item-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tv-worker { flex-shrink: 0; font-size: 10px; white-space: nowrap; display: inline-flex; align-items: center; gap: 3px; }
  .tv-worker__dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; }
  .tv-worker--running { color: var(--vscode-charts-green, var(--vscode-terminal-ansiGreen)); }
  .tv-worker--running .tv-worker__dot { background: var(--vscode-charts-green, var(--vscode-terminal-ansiGreen)); }
  .tv-worker--idle { color: var(--vscode-descriptionForeground); }
  .tv-worker--idle .tv-worker__dot { background: var(--vscode-descriptionForeground); }
  .tv-worker--hung { color: var(--vscode-editorWarning-foreground, #b58900); }
  .tv-worker--hung .tv-worker__dot { background: var(--vscode-editorWarning-foreground, #b58900); }
  .tv-worker--dead { color: var(--vscode-editorError-foreground, #f14c4c); }
  .tv-worker--dead .tv-worker__dot { background: var(--vscode-editorError-foreground, #f14c4c); }
  .tv-time { flex-shrink: 0; font-size: 10px; color: var(--vscode-descriptionForeground); white-space: nowrap; }
  .tv-item-body { padding: 2px 8px 8px 8px; display: flex; flex-direction: column; gap: 5px; }
  .tv-details { margin: 0; white-space: pre-wrap; font-size: 11px; }
  .tv-meta { margin: 0; font-size: 11px; color: var(--vscode-descriptionForeground); }
  .tv-meta code { font-family: var(--vscode-editor-font-family); }
  .tv-actions { display: flex; gap: 6px; }
  .tv-item--flash .tv-item-row { outline: 1px solid var(--vscode-focusBorder, #3794ff); }
</style>
</head>
<body>
<div class="tv-container">
  <div class="tv-head">
    <span class="tv-title">Todoer</span>
    <span class="tv-summary" id="tv-summary"></span>
    <button class="tv-btn" id="tv-refresh" title="Re-scan all workspaces">&#x21bb;</button>
  </div>
  <div id="tv-list"></div>
</div>
<script>
  const vscode = acquireVsCodeApi();
  const listEl = document.getElementById("tv-list");
  const summaryEl = document.getElementById("tv-summary");
  let workspaces = [];
  let contentKey = "";
  // User toggles survive re-renders: workspace dirs collapsed, item ids expanded.
  const collapsedWs = new Set();
  const expandedItems = new Set();
  let initialised = false;

  document.getElementById("tv-refresh").addEventListener("click", () => {
    vscode.postMessage({ type: "refresh" });
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg) return;
    if (msg.type === "open-item") {
      if (msg.itemId) openItem(msg.itemId);
      return;
    }
    if (msg.type !== "todoer-data") return;
    workspaces = msg.workspaces || [];
    const key = JSON.stringify(workspaces);
    if (key === contentKey) return;
    contentKey = key;
    render();
  });

  function agoLabel(ts) {
    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return s + "s ago";
    const m = Math.floor(s / 60);
    if (m < 60) return m + "m ago";
    const h = Math.floor(m / 60);
    if (h < 24) return h + "h ago";
    return Math.floor(h / 24) + "d ago";
  }

  function render() {
    const scroll = document.scrollingElement ? document.scrollingElement.scrollTop : 0;
    listEl.innerHTML = "";
    let totalOpen = 0;
    let totalActive = 0;
    for (const ws of workspaces) {
      totalOpen += ws.counts.open;
      totalActive += ws.counts.open + ws.counts.inProgress;
    }
    summaryEl.textContent = workspaces.length
      ? totalActive + " active \u00b7 " + totalOpen + " open across " + workspaces.length + " workspace" + (workspaces.length === 1 ? "" : "s")
      : "";
    if (!workspaces.length) {
      const empty = document.createElement("div");
      empty.className = "tv-empty";
      empty.textContent = "No todo items in any workspace yet.";
      listEl.appendChild(empty);
      return;
    }
    // First paint: collapse everything except the current workspace so the
    // sidebar stays scannable; later paints keep the user's toggles.
    if (!initialised) {
      initialised = true;
      for (const ws of workspaces) if (!ws.isCurrent) collapsedWs.add(ws.dir);
    }
    for (const ws of workspaces) listEl.appendChild(renderWorkspace(ws));
    if (document.scrollingElement) document.scrollingElement.scrollTop = scroll;
  }

  function renderWorkspace(ws) {
    const section = document.createElement("section");
    section.className = "tv-ws" + (collapsedWs.has(ws.dir) ? " tv-ws--collapsed" : "");
    section.dataset.wsDir = ws.dir;

    const head = document.createElement("div");
    head.className = "tv-ws-head";
    const toggle = document.createElement("span");
    toggle.className = "tv-ws-toggle";
    toggle.textContent = "\\u25be";
    const name = document.createElement("span");
    name.className = "tv-ws-name";
    name.textContent = ws.name;
    name.title = ws.workspacePath;
    head.appendChild(toggle);
    head.appendChild(name);
    if (ws.isCurrent) {
      const current = document.createElement("span");
      current.className = "tv-ws-current";
      current.textContent = "current";
      head.appendChild(current);
    }
    const counts = document.createElement("span");
    counts.className = "tv-ws-counts";
    counts.textContent = ws.counts.open + " open \\u00b7 " + ws.counts.inProgress + " active \\u00b7 " + ws.counts.done + " done";
    head.appendChild(counts);
    head.addEventListener("click", () => {
      if (collapsedWs.has(ws.dir)) collapsedWs.delete(ws.dir);
      else collapsedWs.add(ws.dir);
      section.classList.toggle("tv-ws--collapsed");
    });
    section.appendChild(head);

    const body = document.createElement("div");
    body.className = "tv-ws-body";
    if (ws.error) {
      const error = document.createElement("div");
      error.className = "tv-ws-error";
      error.textContent = ws.error;
      body.appendChild(error);
    }
    for (const item of ws.items) body.appendChild(renderItem(ws, item));
    if (!ws.items.length && !ws.error) {
      const empty = document.createElement("div");
      empty.className = "tv-ws-error";
      empty.style.color = "var(--vscode-descriptionForeground)";
      empty.textContent = "No items.";
      body.appendChild(empty);
    }
    section.appendChild(body);
    return section;
  }

  function renderItem(ws, item) {
    const wrap = document.createElement("div");
    wrap.className = "tv-item tv-item--" + item.status;
    wrap.dataset.itemId = item.id;

    const row = document.createElement("div");
    row.className = "tv-item-row";
    const chip = document.createElement("span");
    chip.className = "tv-chip tv-chip--" + item.status;
    chip.textContent = item.status === "inProgress" ? "in progress" : item.status;
    const title = document.createElement("span");
    title.className = "tv-item-title";
    title.textContent = item.title;
    title.title = item.title;
    row.appendChild(chip);
    row.appendChild(title);
    if (item.worker) {
      const worker = document.createElement("span");
      worker.className = "tv-worker tv-worker--" + item.worker.status;
      worker.title = item.worker.reason + " (session " + item.worker.sessionID + ")";
      const dot = document.createElement("span");
      dot.className = "tv-worker__dot";
      worker.appendChild(dot);
      worker.appendChild(document.createTextNode(item.worker.status));
      row.appendChild(worker);
    }
    const time = document.createElement("span");
    time.className = "tv-time";
    time.dataset.ts = String(item.updatedAt);
    time.textContent = agoLabel(item.updatedAt);
    row.appendChild(time);
    row.addEventListener("click", () => {
      if (expandedItems.has(item.id)) expandedItems.delete(item.id);
      else expandedItems.add(item.id);
      body.hidden = !expandedItems.has(item.id);
    });
    wrap.appendChild(row);

    const body = document.createElement("div");
    body.className = "tv-item-body";
    body.hidden = !expandedItems.has(item.id);
    if (item.details) {
      const details = document.createElement("p");
      details.className = "tv-details";
      details.textContent = item.details;
      body.appendChild(details);
    }
    if (item.dependsOnTitles.length) {
      const deps = document.createElement("p");
      deps.className = "tv-meta";
      deps.textContent = "depends on: " + item.dependsOnTitles.join(", ");
      body.appendChild(deps);
    }
    if (item.worker) {
      const workerInfo = document.createElement("p");
      workerInfo.className = "tv-meta";
      workerInfo.textContent = "worker session " + item.worker.sessionID + " (attempt " + item.worker.attempt + ") \\u2014 " + item.worker.reason;
      body.appendChild(workerInfo);
    }
    const actions = document.createElement("div");
    actions.className = "tv-actions";
    if (item.worker) {
      const openSession = document.createElement("button");
      openSession.className = "tv-btn";
      openSession.textContent = "Open session";
      openSession.addEventListener("click", () => {
        vscode.postMessage({ type: "open-session", sessionID: item.worker.sessionID });
      });
      actions.appendChild(openSession);
    }
    const openLog = document.createElement("button");
    openLog.className = "tv-btn";
    openLog.textContent = "Open log";
    openLog.addEventListener("click", () => {
      vscode.postMessage({ type: "open-log", dir: ws.dir, itemId: item.id });
    });
    actions.appendChild(openLog);
    if (item.deltaSha) {
      const openDelta = document.createElement("button");
      openDelta.className = "tv-btn";
      openDelta.textContent = "Open Delta";
      openDelta.title = "Jump to the commit referencing this item in the Delta view";
      openDelta.addEventListener("click", () => {
        vscode.postMessage({ type: "open-delta", folder: ws.workspacePath, sha: item.deltaSha });
      });
      actions.appendChild(openDelta);
    }
    body.appendChild(actions);
    wrap.appendChild(body);
    return wrap;
  }

  // Delta -> Todoer jump: expand the item's workspace section and the item
  // itself, scroll it into view, and flash it briefly.
  function openItem(itemId) {
    const wrap = document.querySelector('.tv-item[data-item-id="' + itemId + '"]');
    if (!wrap) return;
    const wsSection = wrap.closest(".tv-ws");
    if (wsSection && wsSection.dataset.wsDir) {
      collapsedWs.delete(wsSection.dataset.wsDir);
      wsSection.classList.remove("tv-ws--collapsed");
    }
    expandedItems.add(itemId);
    const body = wrap.querySelector(".tv-item-body");
    if (body) body.hidden = false;
    wrap.classList.add("tv-item--flash");
    wrap.scrollIntoView({ block: "nearest" });
    setTimeout(() => wrap.classList.remove("tv-item--flash"), 2000);
  }

  // Keep relative time labels fresh without re-rendering.
  setInterval(() => {
    for (const el of document.querySelectorAll(".tv-time[data-ts]")) {
      el.textContent = agoLabel(Number(el.dataset.ts));
    }
  }, 30000);

  vscode.postMessage({ type: "ready" });
</script>
</body>
</html>`;
  }
}
