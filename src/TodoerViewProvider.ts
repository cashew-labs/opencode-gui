import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as cp from "child_process";
import { getLogger } from "./extension";
import type { HostMessage } from "./shared/messages";
import type { GateTodoItem, TodoItemStatus, TodoerState } from "./types";
import {
  CHECK_IN_STALE_MS,
  appendTodoLog,
  normalizeTodoItem,
  openTodoerSession,
  readTodoLogTail,
} from "./todoer";
import { LOG_FIELD_SEP, extractTodoRefs } from "./delta";

// Webview -> extension messages used by the Todoer view.
type TodoerViewMessage =
  | { type: "ready" }
  | { type: "refresh" }
  | { type: "open-session"; sessionID: string }
  | { type: "open-log"; dir: string; itemId: string }
  | { type: "open-delta"; folder: string; sha: string }
  | { type: "open-url"; url: string };

export type TodoerViewWorkerStatus = "running" | "idle" | "hung" | "dead";

export interface TodoerViewWorker {
  sessionID: string;
  status: TodoerViewWorkerStatus;
  reason: string;
  attempt: number;
}

/**
 * Visual status bucket driving the row's colorful inline-SVG icon. The six
 * buckets fold the raw TodoItemStatus: done/canceled/obsolete -> completed,
 * blocked (or an in-progress item whose worker is idle/never checked in) ->
 * paused, stale/dead/hung workers -> hung, running workers -> underway, and
 * open items split into queuedIndependent vs queuedWaitingOnDependent by
 * whether their dependencies are finished.
 */
export type TodoerStatusIcon =
  | "completed"
  | "paused"
  | "hung"
  | "underway"
  | "queuedIndependent"
  | "queuedWaitingOnDependent";

/** Token counts for one agent session. */
export interface TodoerTokenCounts {
  input: number;
  output: number;
  reasoning: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/**
 * Session wall-clock marks from the OpenCode session record. The live server
 * reports `time: { created, updated, busy, idle }` with busy/idle as epoch-ms
 * transition timestamps; older shapes may use time_busy/time_idle (durations)
 * or omit them entirely — every field stays optional and missing marks are
 * simply not rendered.
 */
export interface TodoerSessionTime {
  created?: number;
  updated?: number;
  busy?: number;
  idle?: number;
}

/** Per-agent metrics for one session (the worker or one of its subagents). */
export interface TodoerSessionMetrics {
  sessionID: string;
  title?: string;
  agent?: string;
  model?: string;
  provider?: string;
  outcome?: string;
  lastError?: string;
  tokens?: TodoerTokenCounts;
  time?: TodoerSessionTime;
  /** Permission/question wait counts, only when the server reports them. */
  permissionWaits?: number;
  questionWaits?: number;
  /** Child (subagent) sessions forked from this one. */
  children?: TodoerSessionMetrics[];
}

/**
 * The slice of the OpenCode SDK client `fetchSessionMetrics` needs. Kept
 * structural (data as `unknown`) so the real OpencodeClient — whose session
 * records carry more fields than the generated types advertise — can be
 * passed without casts, and so tests can supply fakes.
 */
export interface TodoerSessionClient {
  session: {
    get(input: { sessionID: string }): Promise<{ data?: unknown } | undefined>;
    list(input?: { limit?: number }): Promise<{ data?: unknown } | undefined>;
    children?(input: { sessionID: string }): Promise<{ data?: unknown } | undefined>;
  };
}

/** Sum of +/- lines across the workspace commits referencing one todo id. */
export interface TodoerViewDiffStats {
  additions: number;
  deletions: number;
  commits: number;
}

/** Where an item originated: a parent todo reference or a linked work item. */
export interface TodoerViewSource {
  kind: "todo" | "work-item";
  /** Todo id when kind === "todo" (clickable jump target). */
  id?: string;
  label: string;
  /** External URL when the source is a linked work item. */
  url?: string;
}

/** The item's details as first observed — the "initial design" baseline. */
export interface TodoerViewDesignSnapshot {
  details: string;
  capturedAt: number;
}

/** Toggleable detail columns in the dashboard (opencode.todoerColumns). */
export const TODOER_COLUMN_IDS = [
  "worker",
  "retries",
  "diffStats",
  "timing",
  "design",
  "source",
] as const;

export type TodoerColumnId = (typeof TODOER_COLUMN_IDS)[number];

export interface TodoerViewItemRow {
  id: string;
  title: string;
  status: TodoItemStatus;
  /** Visual status bucket for the row's colorful icon (see TodoerStatusIcon). */
  statusIcon: TodoerStatusIcon;
  /** Human status text for the icon tooltip — states the real status even
   *  when the icon bucket folds it (e.g. "canceled" under completed). */
  statusLabel: string;
  details: string;
  dependsOnTitles: string[];
  createdAt: number;
  updatedAt: number;
  /** Worker retry counter from items.json (workerAttempt), when present. */
  workerAttempt?: number;
  /** When the current worker session was assigned, when present. */
  workerStartedAt?: number;
  /**
   * Queue wait before the worker started: workerStartedAt minus the later of
   * createdAt and the last dependency's completion — present only when the
   * item has a workerStartedAt.
   */
  dependencyWaitMs?: number;
  /** Last check-in timestamp for the item's worker session, when present. */
  lastCheckInAt?: number;
  worker?: TodoerViewWorker;
  /**
   * SHA of the newest git commit in the item's workspace whose subject
   * references this item id — present only when the workspace git log has
   * one, which is what enables the "Open Delta" jump button.
   */
  deltaSha?: string;
  /** Summed +/- stats from the workspace commits referencing this item. */
  diffStats?: TodoerViewDiffStats;
  /** Parent todo reference or linked external work item, when present. */
  source?: TodoerViewSource;
  /** Details snapshot captured the first time the item was observed. */
  initialDesign: TodoerViewDesignSnapshot;
  /** Last lines of logs/<id>.jsonl (raw JSONL), newest last, when present. */
  logTail?: string[];
  /**
   * Worker-session metrics (tokens, time marks, model, children) from the
   * getSessionMetrics dep — absent when the dep is missing, failed, or the
   * session is unknown; the popover and agents table then omit those lines.
   */
  sessionMetrics?: TodoerSessionMetrics;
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
  /**
   * Per-session metrics (tokens, wall-clock marks, model, child sessions) for
   * a worker session, wired from the OpenCode client in extension.ts. Absent
   * or null results make the hover popover and agents table omit the token
   * and timing lines; results are cached per session for a short TTL.
   */
  getSessionMetrics?(sessionID: string): Promise<TodoerSessionMetrics | null>;
}

const RESCAN_INTERVAL_MS = 5000;

/** How long a workspace's git diff-stats pass stays cached (ms). */
const DIFF_STATS_CACHE_MS = 15000;

/** How long a session's metrics stay cached before re-fetching (ms). */
const SESSION_METRICS_CACHE_MS = 15000;

/** Lines of logs/<id>.jsonl mirrored into the hover popover. */
const LOG_TAIL_LINES = 5;

/** Todo id shape used to spot parent-todo references in item references. */
const TODO_ID_PATTERN = /todo_[0-9a-f]{16}/;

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

/** True when two diff-stats maps differ (order-insensitive). */
function sameDiffStats(
  a: Map<string, TodoerViewDiffStats> | undefined,
  b: Map<string, TodoerViewDiffStats>,
): boolean {
  if (!a) return false;
  if (a.size !== b.size) return false;
  for (const [key, value] of b) {
    const other = a.get(key);
    if (
      !other ||
      other.additions !== value.additions ||
      other.deletions !== value.deletions ||
      other.commits !== value.commits
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Map an item's raw status + worker state + dependency readiness onto the
 * colorful icon bucket and the tooltip label. canceled/obsolete fold into
 * completed but the label keeps the real status; inProgress splits by worker
 * state (running -> underway, idle/never checked in -> paused, hung/dead ->
 * hung); open splits by whether every dependency is done.
 */
export function statusIconFor(
  status: TodoItemStatus,
  worker: TodoerViewWorker | undefined,
  depsAllDone: boolean,
): { icon: TodoerStatusIcon; label: string } {
  switch (status) {
    case "done":
      return { icon: "completed", label: "done" };
    case "canceled":
      return { icon: "completed", label: "canceled" };
    case "obsolete":
      return { icon: "completed", label: "obsolete" };
    case "blocked":
      return { icon: "paused", label: "blocked" };
    case "inProgress": {
      if (!worker) return { icon: "paused", label: "in progress — no worker session" };
      switch (worker.status) {
        case "running":
          return { icon: "underway", label: "in progress — worker running" };
        case "idle":
          return { icon: "paused", label: "in progress — worker idle (no check-in yet)" };
        case "hung":
          return { icon: "hung", label: "in progress — worker hung" };
        case "dead":
          return { icon: "hung", label: "in progress — worker dead" };
      }
      return { icon: "paused", label: "in progress" };
    }
    case "open":
      return depsAllDone
        ? { icon: "queuedIndependent", label: "open — queued, no unfinished dependencies" }
        : { icon: "queuedWaitingOnDependent", label: "open — waiting on unfinished dependencies" };
  }
  return { icon: "queuedIndependent", label: status };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readTokenCounts(value: unknown): TodoerTokenCounts | undefined {
  if (!isRecord(value)) return undefined;
  const input = finiteNumber(value.input);
  const output = finiteNumber(value.output);
  const reasoning = finiteNumber(value.reasoning);
  if (input === undefined && output === undefined && reasoning === undefined) return undefined;
  const cache = isRecord(value.cache) ? value.cache : undefined;
  const cacheRead = cache ? finiteNumber(cache.read) : undefined;
  const cacheWrite = cache ? finiteNumber(cache.write) : undefined;
  return {
    input: input ?? 0,
    output: output ?? 0,
    reasoning: reasoning ?? 0,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  };
}

/**
 * Read the session's wall-clock marks from either server shape: the live
 * `time: { created, updated, busy, idle }` object or flat time_created /
 * time_updated / time_busy / time_idle fields. All optional.
 */
function readSessionTime(record: Record<string, unknown>): TodoerSessionTime | undefined {
  const time = isRecord(record.time) ? record.time : {};
  const pick = (key: string): number | undefined =>
    finiteNumber(time[key]) ?? finiteNumber(record[key]) ?? finiteNumber(record[`time_${key}`]);
  const created = pick("created");
  const updated = pick("updated");
  const busy = pick("busy");
  const idle = pick("idle");
  if (
    created === undefined &&
    updated === undefined &&
    busy === undefined &&
    idle === undefined
  ) {
    return undefined;
  }
  return {
    ...(created !== undefined ? { created } : {}),
    ...(updated !== undefined ? { updated } : {}),
    ...(busy !== undefined ? { busy } : {}),
    ...(idle !== undefined ? { idle } : {}),
  };
}

function readModelError(record: Record<string, unknown>): { model?: string; provider?: string } {
  const model = record.model;
  if (typeof model === "string" && model) return { model };
  if (isRecord(model)) {
    const id = typeof model.id === "string" ? model.id : undefined;
    const providerID = typeof model.providerID === "string" ? model.providerID : undefined;
    return { ...(id ? { model: id } : {}), ...(providerID ? { provider: providerID } : {}) };
  }
  return {};
}

function readLastError(record: Record<string, unknown>): string | undefined {
  const direct = record.lastError;
  if (typeof direct === "string" && direct) return direct;
  const error = record.error;
  if (typeof error === "string" && error) return error;
  if (isRecord(error) && typeof error.message === "string" && error.message) return error.message;
  return undefined;
}

function readWaitCount(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = finiteNumber(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Build one agent's metrics from a raw OpenCode session record. */
function sessionMetricsFromRecord(record: Record<string, unknown>): TodoerSessionMetrics | null {
  if (typeof record.id !== "string" || !record.id) return null;
  const tokens = readTokenCounts(record.tokens);
  const time = readSessionTime(record);
  const model = readModelError(record);
  const outcome = typeof record.outcome === "string" ? record.outcome : undefined;
  const lastError = readLastError(record);
  const permissionWaits = readWaitCount(record, ["permissionWaits", "permissionAsks"]);
  const questionWaits = readWaitCount(record, ["questionWaits", "questionAsks"]);
  return {
    sessionID: record.id,
    ...(typeof record.title === "string" && record.title ? { title: record.title } : {}),
    ...(typeof record.agent === "string" && record.agent ? { agent: record.agent } : {}),
    ...(model.model ? { model: model.model } : {}),
    ...(model.provider ? { provider: model.provider } : {}),
    ...(outcome ? { outcome } : {}),
    ...(lastError ? { lastError } : {}),
    ...(tokens ? { tokens } : {}),
    ...(time ? { time } : {}),
    ...(permissionWaits !== undefined ? { permissionWaits } : {}),
    ...(questionWaits !== undefined ? { questionWaits } : {}),
  };
}

/**
 * Assemble the hover-popover / agents-table metrics from raw session
 * records: the worker session plus its child (subagent) sessions. Every
 * field is optional — records missing tokens/time/model simply omit those
 * lines. Returns null when the worker record itself is unusable.
 */
export function assembleSessionMetrics(
  sessionRecord: unknown,
  childRecords: unknown[] = [],
): TodoerSessionMetrics | null {
  if (!isRecord(sessionRecord)) return null;
  const metrics = sessionMetricsFromRecord(sessionRecord);
  if (!metrics) return null;
  const children = childRecords
    .filter(isRecord)
    .map(sessionMetricsFromRecord)
    .filter((child): child is TodoerSessionMetrics => child !== null);
  if (children.length) metrics.children = children;
  return metrics;
}

/**
 * Fetch one worker session's metrics through the OpenCode client: the session
 * record (tokens, time marks, model, outcome) plus its children. The children
 * endpoint is tried first; servers that 404 it fall back to scanning the
 * session list for records whose parentID matches. Any failure degrades to
 * null so the popover just omits the token lines.
 */
export async function fetchSessionMetrics(
  client: TodoerSessionClient | undefined,
  sessionID: string,
): Promise<TodoerSessionMetrics | null> {
  if (!client || !sessionID) return null;
  try {
    const sessionRes = await client.session.get({ sessionID });
    const session = sessionRes?.data;
    if (!isRecord(session)) return null;
    let childRecords: unknown[] = [];
    if (typeof client.session.children === "function") {
      try {
        const childrenRes = await client.session.children({ sessionID });
        if (Array.isArray(childrenRes?.data)) childRecords = childrenRes.data;
      } catch {
        /* server lacks the endpoint; fall back to the session list */
      }
    }
    if (!childRecords.length) {
      try {
        const listRes = await client.session.list({ limit: 500 });
        const data = listRes?.data;
        if (Array.isArray(data)) {
          childRecords = data.filter(
            (record): record is Record<string, unknown> =>
              isRecord(record) && record.parentID === sessionID,
          );
        }
      } catch {
        /* no children then */
      }
    }
    return assembleSessionMetrics(session, childRecords);
  } catch {
    return null;
  }
}

/**
 * Parse `git log --format=%H<US>%s --numstat` output into per-todo-id diff
 * stats: a commit header line (sha, unit separator, subject) followed by
 * `additions\tdeletions\tpath` lines. Every commit whose subject references
 * a todo id contributes its numstat totals to that id; binary files ("-"
 * counts) contribute zero lines.
 */
function parseDiffStats(output: string): Map<string, TodoerViewDiffStats> {
  const stats = new Map<string, TodoerViewDiffStats>();
  let currentRefs: string[] = [];
  for (const line of output.split("\n")) {
    const sep = line.indexOf(LOG_FIELD_SEP);
    if (sep >= 0) {
      currentRefs = extractTodoRefs(line.slice(sep + 1));
      for (const ref of currentRefs) {
        const entry = stats.get(ref);
        if (entry) entry.commits += 1;
        else stats.set(ref, { additions: 0, deletions: 0, commits: 1 });
      }
      continue;
    }
    if (!currentRefs.length) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const additions = parts[0] === "-" ? 0 : Number(parts[0]);
    const deletions = parts[1] === "-" ? 0 : Number(parts[1]);
    if (!Number.isFinite(additions) || !Number.isFinite(deletions)) continue;
    for (const ref of currentRefs) {
      const entry = stats.get(ref);
      if (!entry) continue;
      entry.additions += additions;
      entry.deletions += deletions;
    }
  }
  return stats;
}

/**
 * Sidebar view (opencode.todoerView) showing a high-level dashboard of todo
 * items across ALL workspaces tracked under ~/.myTodoItems — not just the
 * current one. Every workspace gets a section (name, open/in-progress/done
 * counts) with per-item rows. The collapsed one-liner is the primary
 * affordance: a colorful inline-SVG status icon (six buckets — completed,
 * paused, hung, underway, queuedIndependent, queuedWaitingOnDependent — with
 * canceled/obsolete folded into completed, the tooltip keeping the real
 * status), the title, and the relative time. Hovering a row opens a popover
 * with the detail view: the last lines of the agent log, status + details
 * excerpt, queued/processing times, the agent-vs-subagent token split, worker
 * attempts, check-in staleness, diff stats, model, and retry signals. The
 * caret expands the full body: detail columns, a per-agent metrics table
 * (worker + child sessions with durations, waits, tokens, shares, model,
 * errors), and the item's initial design snapshot so divergence from
 * question write-backs is visible. Items sort newest-first by created time
 * within each workspace; the current workspace sorts first and is the only
 * one shown by default (an "all workspaces" toggle reveals the rest).
 *
 * Data comes from scanning each ~/.myTodoItems/<hash>/items.json on a 5s
 * interval, on fs.watch events for those files, on TodoerManager state
 * changes (wired in extension.ts), and on explicit "refresh" messages.
 * Worker states use TodoerManager's session-lookup classification for
 * tracked workspaces and check-in freshness otherwise. Session metrics
 * (tokens, time marks, children) come from the optional getSessionMetrics
 * dep, cached per session for a short TTL.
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
  /** Item id -> details snapshot captured the first time the item is seen. */
  private designSnapshots = new Map<string, TodoerViewDesignSnapshot>();
  /** workspace path -> (todo id -> summed +/- stats) from the git log. */
  private diffStatsByWorkspace = new Map<string, Map<string, TodoerViewDiffStats>>();
  /** workspace path -> timestamp of the last diff-stats git pass. */
  private diffStatsFetchedAt = new Map<string, number>();
  /** Workspace dirs with a diff-stats pass in flight (dedupe concurrent scans). */
  private diffStatsInFlight = new Set<string>();
  /** session id -> metrics (or null on failure) with the fetch timestamp. */
  private sessionMetricsCache = new Map<string, { at: number; metrics: TodoerSessionMetrics | null }>();
  /** Sessions with a metrics fetch in flight (dedupe concurrent refreshes). */
  private sessionMetricsInFlight = new Set<string>();
  /** Session-metrics cache TTL; a field so tests can shrink it. */
  private sessionMetricsTtlMs = SESSION_METRICS_CACHE_MS;
  /** Re-posts the column config when opencode.todoerColumns changes. */
  private configListener?: vscode.Disposable;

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
          void this.view?.webview.postMessage({
            type: "todoer-config",
            columns: this.configuredColumns(),
          });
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
        case "open-url":
          if (typeof msg.url === "string" && msg.url) {
            await vscode.commands.executeCommand("vscode.open", vscode.Uri.parse(msg.url));
          }
          break;
      }
    });

    // Column config changes re-seed the webview's visible columns.
    this.configListener = vscode.workspace.onDidChangeConfiguration?.((event) => {
      if (event.affectsConfiguration("opencode.todoerColumns")) {
        void this.view?.webview.postMessage({
          type: "todoer-config",
          columns: this.configuredColumns(),
        });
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
    if (key !== this.lastKey) {
      this.lastKey = key;
      void this.view.webview.postMessage({ type: "todoer-data", workspaces, now: Date.now() });
    }
    // Delta links (Open Delta buttons) and diff stats need a git log pass per
    // workspace; they land asynchronously and re-post when something changed.
    // Run on every refresh — the per-workspace caches bound the git calls.
    void this.syncDeltaLinks(workspaces);
    void this.syncDiffStats(workspaces);
    // Worker-session metrics (tokens, time marks, children) fetch per session
    // id with a short TTL cache; they land asynchronously and re-post when
    // something changed.
    void this.syncSessionMetrics(workspaces);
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

  /**
   * Sum the +/- lines of every commit in a workspace's git log whose subject
   * references each todo id, cached per workspace for DIFF_STATS_CACHE_MS.
   * One `git log --numstat` pass per workspace per cache window; failures
   * degrade to no stats so the dashboard never breaks. Re-posts the dashboard
   * when an item's stats change.
   */
  private async syncDiffStats(workspaces: TodoerViewWorkspaceRow[]) {
    for (const workspace of workspaces) {
      if (workspace.error || !workspace.items.length) continue;
      const fetchedAt = this.diffStatsFetchedAt.get(workspace.workspacePath) ?? 0;
      if (Date.now() - fetchedAt < DIFF_STATS_CACHE_MS) continue;
      if (this.diffStatsInFlight.has(workspace.dir)) continue;
      this.diffStatsInFlight.add(workspace.dir);
      try {
        const output = await this.gitLogNumstat(workspace.workspacePath);
        const stats = parseDiffStats(output);
        const previous = this.diffStatsByWorkspace.get(workspace.workspacePath);
        this.diffStatsByWorkspace.set(workspace.workspacePath, stats);
        this.diffStatsFetchedAt.set(workspace.workspacePath, Date.now());
        if (!sameDiffStats(previous, stats) && this.view && this.webviewReady) {
          this.refresh();
        }
      } catch {
        // Not a repo / git missing: cache the miss so the poll timer does not
        // re-run git every few seconds.
        this.diffStatsFetchedAt.set(workspace.workspacePath, Date.now());
      } finally {
        this.diffStatsInFlight.delete(workspace.dir);
      }
    }
  }

  private gitLogNumstat(workspacePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      cp.execFile(
        "git",
        ["-C", workspacePath, "log", `--format=%H${LOG_FIELD_SEP}%s`, "--numstat", "--no-color"],
        { timeout: 10000, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout) => (error ? reject(error) : resolve(String(stdout ?? ""))),
      );
    });
  }

  /**
   * Fetch worker-session metrics for every in-progress item, one fetch per
   * session id, cached for SESSION_METRICS_CACHE_MS. Failures cache as null
   * so a broken server does not retry every poll. Re-posts the dashboard when
   * an item's metrics change; prunes cache entries for sessions no longer
   * referenced by any item.
   */
  private async syncSessionMetrics(workspaces: TodoerViewWorkspaceRow[]) {
    const getSessionMetrics = this._deps.getSessionMetrics;
    if (!getSessionMetrics) return;
    const now = Date.now();
    const seen = new Set<string>();
    const stale: string[] = [];
    for (const workspace of workspaces) {
      if (workspace.error) continue;
      for (const item of workspace.items) {
        const sessionID = item.worker?.sessionID;
        if (!sessionID || seen.has(sessionID)) continue;
        seen.add(sessionID);
        const cached = this.sessionMetricsCache.get(sessionID);
        if (cached && now - cached.at < this.sessionMetricsTtlMs) continue;
        if (this.sessionMetricsInFlight.has(sessionID)) continue;
        this.sessionMetricsInFlight.add(sessionID);
        stale.push(sessionID);
      }
    }
    for (const sessionID of this.sessionMetricsCache.keys()) {
      if (!seen.has(sessionID)) this.sessionMetricsCache.delete(sessionID);
    }
    if (!stale.length) return;
    let changed = false;
    await Promise.all(
      stale.map(async (sessionID) => {
        try {
          const metrics = (await getSessionMetrics(sessionID)) ?? null;
          const previous = this.sessionMetricsCache.get(sessionID)?.metrics ?? null;
          if (JSON.stringify(previous) !== JSON.stringify(metrics)) changed = true;
          this.sessionMetricsCache.set(sessionID, { at: Date.now(), metrics });
        } catch {
          this.sessionMetricsCache.set(sessionID, { at: Date.now(), metrics: null });
        } finally {
          this.sessionMetricsInFlight.delete(sessionID);
        }
      }),
    );
    if (changed && this.view && this.webviewReady) this.refresh();
  }

  /**
   * The visible detail columns seeded from opencode.todoerColumns. Invalid
   * entries are dropped; a non-array (or missing) value falls back to all
   * columns so a bad config cannot hide everything.
   */
  private configuredColumns(): TodoerColumnId[] {
    const raw = vscode.workspace.getConfiguration("opencode").get<unknown>("todoerColumns");
    if (!Array.isArray(raw)) return [...TODOER_COLUMN_IDS];
    return raw.filter(
      (id): id is TodoerColumnId =>
        typeof id === "string" && (TODOER_COLUMN_IDS as readonly string[]).includes(id),
    );
  }

  dispose() {
    this.disposed = true;
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.scanTimer = undefined;
    this.configListener?.dispose();
    this.configListener = undefined;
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
    // Drop design snapshots for items that no longer exist anywhere so the
    // in-memory map cannot grow without bound.
    const liveIds = new Set<string>();
    for (const row of rows) for (const item of row.items) liveIds.add(item.id);
    for (const id of this.designSnapshots.keys()) {
      if (!liveIds.has(id)) this.designSnapshots.delete(id);
    }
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
      const diffStats = this.diffStatsByWorkspace.get(workspacePath);
      const rows = items.map((item) =>
        this.itemRow(dir, item, itemById, tracked, now, deltaRefs, diffStats),
      );
      // Newest-first by created time; updated time breaks ties.
      rows.sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt);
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
    diffStats: Map<string, TodoerViewDiffStats> | undefined,
  ): TodoerViewItemRow {
    const worker = this.workerFor(dir, item, tracked, now);
    const deltaSha = deltaRefs?.get(item.id);
    const checkIn = item.workerSessionID ? this.readCheckIn(dir, item) : undefined;
    const source = this.sourceFor(item, itemById);
    const stats = diffStats?.get(item.id);
    const depsAllDone = item.dependsOn.every(
      (dependencyId) => itemById.get(dependencyId)?.status === "done",
    );
    const status = statusIconFor(item.status, worker, depsAllDone);
    const workerStartedAt =
      typeof item.workerStartedAt === "number" ? item.workerStartedAt : undefined;
    // Queue wait: workerStartedAt minus the later of createdAt and the last
    // dependency's completion — the time the item sat before a worker picked
    // it up. Undefined when no worker has started yet.
    let dependencyWaitMs: number | undefined;
    if (workerStartedAt !== undefined) {
      let lastDependencyDoneAt = 0;
      for (const dependencyId of item.dependsOn) {
        const dependency = itemById.get(dependencyId);
        if (dependency?.status === "done" && dependency.updatedAt > lastDependencyDoneAt) {
          lastDependencyDoneAt = dependency.updatedAt;
        }
      }
      dependencyWaitMs = Math.max(
        0,
        workerStartedAt - Math.max(item.createdAt, lastDependencyDoneAt),
      );
    }
    const logTail = this.readLogTail(dir, item.id);
    const cachedMetrics = worker ? this.sessionMetricsCache.get(worker.sessionID) : undefined;
    return {
      id: item.id,
      title: item.title,
      status: item.status,
      statusIcon: status.icon,
      statusLabel: status.label,
      details: item.details,
      dependsOnTitles: item.dependsOn.map((id) => itemById.get(id)?.title ?? id),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      ...(typeof item.workerAttempt === "number" ? { workerAttempt: item.workerAttempt } : {}),
      ...(workerStartedAt !== undefined ? { workerStartedAt } : {}),
      ...(dependencyWaitMs !== undefined ? { dependencyWaitMs } : {}),
      ...(checkIn ? { lastCheckInAt: checkIn.at } : {}),
      ...(worker ? { worker } : {}),
      ...(deltaSha ? { deltaSha } : {}),
      ...(stats ? { diffStats: stats } : {}),
      ...(source ? { source } : {}),
      initialDesign: this.designSnapshotFor(item.id, item.details, now),
      ...(logTail.length ? { logTail } : {}),
      ...(cachedMetrics?.metrics ? { sessionMetrics: cachedMetrics.metrics } : {}),
    };
  }

  /** Last LOG_TAIL_LINES raw JSONL lines of logs/<id>.jsonl, newest last. */
  private readLogTail(dir: string, itemId: string): string[] {
    try {
      return readTodoLogTail(
        {
          directory: dir,
          itemsFile: path.join(dir, "items.json"),
          agentFile: "",
          logsDirectory: path.join(dir, "logs"),
          autoRunFile: "",
        },
        itemId,
        LOG_TAIL_LINES,
      );
    } catch {
      return [];
    }
  }

  /**
   * The item's details the first time it was observed, kept in the provider's
   * in-memory map keyed by item id. Question write-backs update the live
   * details; the snapshot preserves the initial design for comparison.
   */
  private designSnapshotFor(
    itemId: string,
    details: string,
    now: number,
  ): TodoerViewDesignSnapshot {
    let snapshot = this.designSnapshots.get(itemId);
    if (!snapshot) {
      snapshot = { details, capturedAt: now };
      this.designSnapshots.set(itemId, snapshot);
    }
    return snapshot;
  }

  /**
   * Where an item originated: a parent todo reference when one is present (a
   * reference whose value points at another todo id), else the linked
   * external work item, else nothing — the webview renders an em dash.
   */
  private sourceFor(
    item: GateTodoItem,
    itemById: Map<string, GateTodoItem>,
  ): TodoerViewSource | undefined {
    for (const reference of item.references) {
      const match = reference.value.match(TODO_ID_PATTERN);
      if (!match) continue;
      const parent = itemById.get(match[0]);
      return {
        kind: "todo",
        id: match[0],
        label: parent ? `${parent.title} (${match[0]})` : match[0],
      };
    }
    if (item.workItem) {
      return {
        kind: "work-item",
        label: `#${item.workItem.id} ${item.workItem.title}`,
        url: item.workItem.url,
      };
    }
    return undefined;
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
  .tv-icon { flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 14px; }
  .tv-icon svg { width: 14px; height: 14px; display: block; }
  .tv-item-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tv-time { flex-shrink: 0; font-size: 10px; color: var(--vscode-descriptionForeground); white-space: nowrap; }
  .tv-item-body { padding: 2px 8px 8px 8px; display: flex; flex-direction: column; gap: 5px; }
  .tv-details { margin: 0; white-space: pre-wrap; font-size: 11px; }
  .tv-meta { margin: 0; font-size: 11px; color: var(--vscode-descriptionForeground); }
  .tv-meta code { font-family: var(--vscode-editor-font-family); }
  .tv-actions { display: flex; gap: 6px; }
  .tv-item--flash .tv-item-row { outline: 1px solid var(--vscode-focusBorder, #3794ff); }
  .tv-controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .tv-seg { display: inline-flex; border: 1px solid var(--vscode-panel-border); border-radius: 3px; overflow: hidden; flex-shrink: 0; }
  .tv-seg__btn { background: transparent; color: var(--vscode-foreground); border: none; padding: 2px 8px; cursor: pointer; font-size: 11px; }
  .tv-seg__btn--on { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .tv-search {
    flex: 1; min-width: 60px; font-size: 11px; padding: 2px 6px; border-radius: 2px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
  }
  .tv-col-toggles { display: inline-flex; gap: 4px; flex-wrap: wrap; }
  .tv-col-toggle {
    background: transparent; border: 1px solid var(--vscode-panel-border); border-radius: 8px;
    color: var(--vscode-descriptionForeground); padding: 1px 6px; cursor: pointer; font-size: 10px;
  }
  .tv-col-toggle--on {
    color: var(--vscode-foreground); border-color: var(--vscode-focusBorder, #3794ff);
    background: var(--vscode-list-hoverBackground);
  }
  .tv-caret {
    background: transparent; border: none; padding: 0 2px; flex-shrink: 0; cursor: pointer;
    color: var(--vscode-descriptionForeground); font-size: 10px; line-height: 1;
  }
  .tv-source-link { color: var(--vscode-textLink-foreground); cursor: pointer; text-decoration: underline; }
  .tv-design { border-left: 2px solid var(--vscode-panel-border); padding: 2px 0 2px 8px; display: flex; flex-direction: column; gap: 2px; }
  .tv-design__head { font-size: 10px; text-transform: uppercase; letter-spacing: 0.4px; color: var(--vscode-descriptionForeground); }
  .tv-design--changed { border-left-color: var(--vscode-editorWarning-foreground, #b58900); }
  .tv-design--changed .tv-design__head { color: var(--vscode-editorWarning-foreground, #b58900); }
  .tv-pop {
    position: fixed; z-index: 30; width: 340px; max-width: calc(100vw - 16px);
    background: var(--vscode-editor-background); color: var(--vscode-foreground);
    border: 1px solid var(--vscode-panel-border); border-radius: 4px;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35); padding: 8px;
    font-size: 11px; display: flex; flex-direction: column; gap: 6px;
  }
  .tv-pop__head { display: flex; align-items: center; gap: 6px; }
  .tv-pop__title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tv-pop__status { color: var(--vscode-descriptionForeground); }
  .tv-pop__section { display: flex; flex-direction: column; gap: 3px; border-top: 1px solid var(--vscode-panel-border); padding-top: 5px; }
  .tv-pop__label { text-transform: uppercase; font-size: 9px; letter-spacing: 0.4px; color: var(--vscode-descriptionForeground); }
  .tv-pop__row { display: flex; justify-content: space-between; gap: 8px; }
  .tv-pop__row > span:last-child { text-align: right; color: var(--vscode-descriptionForeground); }
  .tv-pop__log {
    font-family: var(--vscode-editor-font-family); font-size: 10px;
    display: flex; flex-direction: column; gap: 2px;
    background: var(--vscode-textCodeBlock-background, rgba(127, 127, 127, 0.12));
    border-radius: 3px; padding: 4px 6px;
  }
  .tv-pop__logline { white-space: pre-wrap; word-break: break-word; }
  .tv-pop__logtype { font-weight: 700; }
  .tv-pop__logtime { color: var(--vscode-descriptionForeground); }
  .tv-pop details { border: none; }
  .tv-pop summary { cursor: pointer; color: var(--vscode-textLink-foreground); font-size: 10px; }
  .tv-pop__excerpt { margin: 2px 0 0; white-space: pre-wrap; font-size: 10px; color: var(--vscode-descriptionForeground); }
  .tv-agents { border-top: 1px solid var(--vscode-panel-border); padding-top: 4px; display: flex; flex-direction: column; gap: 4px; }
  .tv-agents__head { display: flex; align-items: center; gap: 6px; font-size: 10px; text-transform: uppercase; letter-spacing: 0.4px; color: var(--vscode-descriptionForeground); }
  .tv-agent { border: 1px solid var(--vscode-panel-border); border-radius: 3px; padding: 4px 6px; display: flex; flex-direction: column; gap: 2px; }
  .tv-agent__head { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
  .tv-agent__role { font-size: 9px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; border-radius: 3px; padding: 0 4px; border: 1px solid var(--vscode-panel-border); flex-shrink: 0; }
  .tv-agent__role--worker { color: var(--vscode-charts-blue, #4493f8); border-color: var(--vscode-charts-blue, #4493f8); }
  .tv-agent__role--subagent { color: var(--vscode-charts-purple, #a371f7); border-color: var(--vscode-charts-purple, #a371f7); }
  .tv-agent__title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tv-agent__line { font-size: 10px; color: var(--vscode-descriptionForeground); }
  .tv-agent__line b { color: var(--vscode-foreground); font-weight: 600; }
</style>
</head>
<body>
<div class="tv-container">
  <div class="tv-head">
    <span class="tv-title">Todoer</span>
    <span class="tv-summary" id="tv-summary"></span>
    <button class="tv-btn" id="tv-refresh" title="Re-scan all workspaces">&#x21bb;</button>
  </div>
  <div class="tv-controls">
    <div class="tv-seg" id="tv-filter">
      <button class="tv-seg__btn tv-seg__btn--on" data-filter="all">All</button>
      <button class="tv-seg__btn" data-filter="open">Open</button>
      <button class="tv-seg__btn" data-filter="closed">Closed</button>
    </div>
    <input class="tv-search" id="tv-search" type="text" placeholder="Search titles and details" />
  </div>
  <div class="tv-controls">
    <button class="tv-btn" id="tv-ws-mode" title="Show items from every tracked workspace">All workspaces</button>
    <button class="tv-btn" id="tv-collapse-all" title="Collapse every item to a single line">Collapse all</button>
    <span class="tv-col-toggles" id="tv-columns"></span>
  </div>
  <div id="tv-list"></div>
</div>
<script>
  const vscode = acquireVsCodeApi();
  const listEl = document.getElementById("tv-list");
  const summaryEl = document.getElementById("tv-summary");
  const filterEl = document.getElementById("tv-filter");
  const searchEl = document.getElementById("tv-search");
  const wsModeEl = document.getElementById("tv-ws-mode");
  const collapseAllEl = document.getElementById("tv-collapse-all");
  const columnsEl = document.getElementById("tv-columns");
  let workspaces = [];
  let contentKey = "";
  // User toggles survive re-renders: workspace dirs collapsed, item ids
  // expanded, open/closed filter, text search, workspace scope, columns.
  const collapsedWs = new Set();
  const expandedItems = new Set();
  let initialised = false;
  const COLUMN_IDS = ["worker", "retries", "diffStats", "timing", "design", "source"];
  const COLUMN_LABELS = {
    worker: "worker",
    retries: "retries",
    diffStats: "diff stats",
    timing: "timing",
    design: "design",
    source: "source"
  };
  const OPEN_STATUSES = { open: true, inProgress: true, blocked: true };
  let filter = "all";
  let search = "";
  // Default scope: the current workspace only; "all workspaces" reveals rest.
  let showAllWorkspaces = false;
  let visibleColumns = new Set(COLUMN_IDS);
  // Per-item agents-table collapse toggles; survives re-renders like the
  // other user toggles.
  const agentsCollapsed = new Set();

  // Six colorful inline-SVG status icons (16x16 viewBox, rendered at 14px):
  // completed = green check circle, paused = amber pause bars, hung = red
  // hourglass, underway = blue pulse, queuedIndependent = cyan queue dot,
  // queuedWaitingOnDependent = purple branch. Fixed vivid colors read on
  // both light and dark themes.
  const STATUS_ICONS = {
    completed:
      '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="7" fill="#2da44e"/><path d="M4.7 8.3l2.2 2.2 4.4-4.6" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    paused:
      '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="7" fill="#d4a72c"/><rect x="5.1" y="4.7" width="2" height="6.6" rx="1" fill="#fff"/><rect x="8.9" y="4.7" width="2" height="6.6" rx="1" fill="#fff"/></svg>',
    hung:
      '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="7" fill="#e5484d"/><path d="M5.1 4.3h5.8M5.1 11.7h5.8M5.5 4.3c0 1.9 2.5 2.4 2.5 3.7s-2.5 1.8-2.5 3.7M10.5 4.3c0 1.9-2.5 2.4-2.5 3.7s2.5 1.8 2.5 3.7" fill="none" stroke="#fff" stroke-width="1.2" stroke-linecap="round"/></svg>',
    underway:
      '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="7" fill="#4493f8"/><path d="M3.2 8h2.1l1.3-3 2.2 6 1.3-3h2.7" fill="none" stroke="#fff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    queuedIndependent:
      '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="7" fill="#30c8d8"/><circle cx="8" cy="8" r="2.6" fill="#fff"/></svg>',
    queuedWaitingOnDependent:
      '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="7" fill="#a371f7"/><path d="M5.7 5.4v5.2" stroke="#fff" stroke-width="1.4" stroke-linecap="round" fill="none"/><circle cx="5.7" cy="4" r="1.5" fill="#a371f7" stroke="#fff" stroke-width="1.1"/><circle cx="5.7" cy="12" r="1.5" fill="#a371f7" stroke="#fff" stroke-width="1.1"/><path d="M5.7 9.4c0-2.3 1.5-3.7 4-4" stroke="#fff" stroke-width="1.2" fill="none" stroke-linecap="round"/><circle cx="10.6" cy="5.2" r="1.5" fill="#a371f7" stroke="#fff" stroke-width="1.1"/></svg>'
  };
  // Fallback buckets for payloads that predate statusIcon (never in practice;
  // keeps the one-liner rendering an icon for any status).
  const FALLBACK_ICON = {
    done: "completed",
    canceled: "completed",
    obsolete: "completed",
    blocked: "paused",
    inProgress: "underway",
    open: "queuedIndependent"
  };
  // Type-colored prefixes for the popover's agent-log tail.
  const LOG_TYPE_COLORS = {
    created: "#4493f8",
    status: "#8b949e",
    "worker-started": "#2da44e",
    "worker-failed": "#e5484d",
    checkin: "#d4a72c",
    "reference-added": "#a371f7",
    "work-item-linked": "#a371f7",
    "log-created": "#8b949e"
  };
  let popoverEl = null;

  document.getElementById("tv-refresh").addEventListener("click", () => {
    vscode.postMessage({ type: "refresh" });
  });

  for (const btn of filterEl.querySelectorAll(".tv-seg__btn")) {
    btn.addEventListener("click", () => {
      filter = btn.dataset.filter;
      for (const other of filterEl.querySelectorAll(".tv-seg__btn")) {
        other.classList.toggle("tv-seg__btn--on", other === btn);
      }
      render();
    });
  }

  searchEl.addEventListener("input", () => {
    search = searchEl.value.trim().toLowerCase();
    render();
  });

  wsModeEl.addEventListener("click", () => {
    showAllWorkspaces = !showAllWorkspaces;
    render();
  });

  collapseAllEl.addEventListener("click", () => {
    expandedItems.clear();
    render();
  });

  // Popover dismissal: Escape anywhere, or a click outside the popover.
  document.addEventListener("keydown", (event) => {
    if (event && event.key === "Escape") hidePopover();
  });
  document.addEventListener("click", (event) => {
    const target = event && event.target;
    if (popoverEl && !(target && popoverEl.contains(target))) hidePopover();
  });

  function renderColumnToggles() {
    columnsEl.innerHTML = "";
    for (const id of COLUMN_IDS) {
      const chip = document.createElement("button");
      chip.className = "tv-col-toggle" + (visibleColumns.has(id) ? " tv-col-toggle--on" : "");
      chip.textContent = COLUMN_LABELS[id];
      chip.title = "Show/hide the " + COLUMN_LABELS[id] + " column";
      chip.dataset.column = id;
      chip.addEventListener("click", () => {
        if (visibleColumns.has(id)) visibleColumns.delete(id);
        else visibleColumns.add(id);
        renderColumnToggles();
        render();
      });
      columnsEl.appendChild(chip);
    }
  }
  renderColumnToggles();

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg) return;
    if (msg.type === "open-item") {
      if (msg.itemId) openItem(msg.itemId);
      return;
    }
    if (msg.type === "todoer-config") {
      if (Array.isArray(msg.columns)) {
        visibleColumns = new Set(msg.columns.filter((id) => COLUMN_IDS.indexOf(id) >= 0));
        renderColumnToggles();
        render();
      }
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

  function durationLabel(ms) {
    const totalMin = Math.max(0, Math.round(ms / 60000));
    if (totalMin < 60) return totalMin + "m";
    const h = Math.floor(totalMin / 60);
    if (h < 24) return h + "h " + (totalMin % 60) + "m";
    const d = Math.floor(h / 24);
    return d + "d " + (h % 24) + "h";
  }

  function isTerminalStatus(status) {
    return status === "done" || status === "canceled" || status === "obsolete";
  }

  function iconKindFor(item) {
    return item.statusIcon || FALLBACK_ICON[item.status] || "queuedIndependent";
  }

  // ------------------------------------------------------------------
  // Session-metric helpers (tokens, busy/idle marks, wall-clock spans).
  // busy/idle marks are epoch-ms transition timestamps on the live server;
  // small values are durations. Every derivation omits itself when the
  // server does not report the underlying field.
  // ------------------------------------------------------------------

  function tokensLabel(tokens) {
    if (!tokens) return null;
    let text = "in " + tokens.input + " \\u00b7 out " + tokens.output + " \\u00b7 reasoning " + tokens.reasoning;
    if (typeof tokens.cacheRead === "number") text += " \\u00b7 cache read " + tokens.cacheRead;
    return text;
  }

  function sumTokens(metrics) {
    let total = 0;
    const all = [metrics].concat(metrics.children || []);
    for (const m of all) {
      if (m.tokens) total += m.tokens.input + m.tokens.output + m.tokens.reasoning;
    }
    return total;
  }

  function busyMsFor(metrics) {
    const time = (metrics && metrics.time) || {};
    const now = Date.now();
    if (typeof time.busy === "number") {
      if (time.busy >= 1e12) {
        // Timestamp: the busy stretch ended at the idle mark, or is ongoing.
        if (typeof time.idle === "number" && time.idle >= 1e12 && time.idle > time.busy) {
          return time.idle - time.busy;
        }
        return Math.max(0, now - time.busy);
      }
      return time.busy;
    }
    return undefined;
  }

  function idleMsFor(metrics) {
    const time = (metrics && metrics.time) || {};
    const now = Date.now();
    if (typeof time.idle === "number") {
      if (time.idle >= 1e12) {
        // Timestamp: the idle gap ended when work resumed, or is ongoing.
        if (typeof time.busy === "number" && time.busy >= 1e12 && time.busy > time.idle) {
          return time.busy - time.idle;
        }
        return Math.max(0, now - time.idle);
      }
      return time.idle;
    }
    return undefined;
  }

  function wallMsFor(metrics, endTs) {
    const time = (metrics && metrics.time) || {};
    if (typeof time.created !== "number") return undefined;
    const end = typeof endTs === "number"
      ? endTs
      : (typeof time.updated === "number" ? time.updated : Date.now());
    return Math.max(0, end - time.created);
  }

  function metricLine(label, value) {
    if (value === undefined || value === null || value === "") return null;
    const line = document.createElement("div");
    line.className = "tv-agent__line";
    const b = document.createElement("b");
    b.textContent = label + ": ";
    line.appendChild(b);
    line.appendChild(document.createTextNode(String(value)));
    return line;
  }

  function buildAgentBlock(item, metrics, role, sharePct) {
    const block = document.createElement("div");
    block.className = "tv-agent";
    block.dataset.agentRole = role;
    const head = document.createElement("div");
    head.className = "tv-agent__head";
    const roleEl = document.createElement("span");
    roleEl.className = "tv-agent__role tv-agent__role--" + role;
    roleEl.textContent = role;
    head.appendChild(roleEl);
    const title = document.createElement("span");
    title.className = "tv-agent__title";
    title.textContent = metrics.title || metrics.sessionID;
    title.title = metrics.sessionID;
    head.appendChild(title);
    block.appendChild(head);

    const busy = busyMsFor(metrics);
    const wall = wallMsFor(metrics);
    const duration = busy !== undefined
      ? durationLabel(busy) + " busy"
      : wall !== undefined ? durationLabel(wall) + " wall" : undefined;
    const wait = idleMsFor(metrics);
    let depWait;
    if (role === "worker") {
      // Queue wait: provider-computed (createdAt or last dependency
      // completion -> workerStartedAt).
      depWait = typeof item.dependencyWaitMs === "number" ? durationLabel(item.dependencyWaitMs) : undefined;
    } else {
      // Subagents waited from the parent's start until they started.
      const parentStart = item.sessionMetrics && item.sessionMetrics.time && item.sessionMetrics.time.created;
      const childStart = metrics.time && metrics.time.created;
      if (typeof parentStart === "number" && typeof childStart === "number") {
        depWait = durationLabel(Math.max(0, childStart - parentStart));
      }
    }
    const tokens = tokensLabel(metrics.tokens);
    const model = [metrics.provider, metrics.model].filter(Boolean).join("/") || undefined;
    const lastActive = metrics.time && typeof metrics.time.updated === "number"
      ? agoLabel(metrics.time.updated)
      : undefined;
    const notes = [];
    if (metrics.lastError) notes.push("error: " + metrics.lastError);
    else if (metrics.outcome) notes.push("outcome: " + metrics.outcome);
    if (role === "worker") {
      if (typeof item.lastCheckInAt === "number") notes.push("check-in " + agoLabel(item.lastCheckInAt));
      if (typeof item.workerAttempt === "number") {
        notes.push("attempt " + item.workerAttempt + (item.workerAttempt > 1 ? " (" + (item.workerAttempt - 1) + " retries)" : ""));
      }
    }
    if (typeof metrics.permissionWaits === "number") notes.push(metrics.permissionWaits + " permission waits");
    if (typeof metrics.questionWaits === "number") notes.push(metrics.questionWaits + " question waits");

    const lines = [
      metricLine("duration", duration),
      metricLine("wait", wait !== undefined ? durationLabel(wait) : undefined),
      metricLine("dep wait", depWait),
      metricLine("tokens", tokens),
      metricLine("share", sharePct !== undefined ? sharePct + "% of item tokens" : undefined),
      metricLine("model", model),
      metricLine("last active", lastActive),
      metricLine("notes", notes.length ? notes.join(" \\u00b7 ") : undefined)
    ];
    for (const line of lines) if (line) block.appendChild(line);
    return block;
  }

  function renderAgents(item) {
    const metrics = item.sessionMetrics;
    if (!metrics) return null;
    const section = document.createElement("div");
    section.className = "tv-agents";
    section.dataset.role = "agents";
    const children = metrics.children || [];
    const head = document.createElement("div");
    head.className = "tv-agents__head";
    const toggle = document.createElement("button");
    toggle.className = "tv-caret";
    toggle.dataset.role = "agents-toggle";
    const collapsed = agentsCollapsed.has(item.id);
    toggle.textContent = collapsed ? "\\u25b8" : "\\u25be";
    toggle.title = collapsed ? "Show per-agent metrics" : "Hide per-agent metrics";
    toggle.addEventListener("click", (event) => {
      event.stopPropagation();
      if (agentsCollapsed.has(item.id)) agentsCollapsed.delete(item.id);
      else agentsCollapsed.add(item.id);
      render();
    });
    head.appendChild(toggle);
    head.appendChild(document.createTextNode("agents (" + (1 + children.length) + ")"));
    section.appendChild(head);
    if (collapsed) return section;
    const total = sumTokens(metrics);
    section.appendChild(buildAgentBlock(item, metrics, "worker", undefined));
    for (const child of children) {
      const childTotal = child.tokens
        ? child.tokens.input + child.tokens.output + child.tokens.reasoning
        : 0;
      const share = total > 0 ? Math.round((childTotal / total) * 100) : undefined;
      section.appendChild(buildAgentBlock(item, child, "subagent", share));
    }
    return section;
  }

  // ------------------------------------------------------------------
  // Hover popover: the primary detail surface for a collapsed row.
  // ------------------------------------------------------------------

  function popSection(labelText) {
    const section = document.createElement("div");
    section.className = "tv-pop__section";
    if (labelText) {
      const label = document.createElement("div");
      label.className = "tv-pop__label";
      label.textContent = labelText;
      section.appendChild(label);
    }
    return section;
  }

  function popRow(label, value) {
    const row = document.createElement("div");
    row.className = "tv-pop__row";
    const l = document.createElement("span");
    l.textContent = label;
    const r = document.createElement("span");
    r.textContent = value;
    row.appendChild(l);
    row.appendChild(r);
    return row;
  }

  function logSummary(record) {
    if (typeof record.title === "string" && record.title) return record.title;
    if (typeof record.status === "string") return "status -> " + record.status;
    if (typeof record.reason === "string" && record.reason) return record.reason;
    if (typeof record.message === "string" && record.message) return record.message;
    if (typeof record.sessionID === "string") {
      return "session " + record.sessionID + (typeof record.attempt === "number" ? " (attempt " + record.attempt + ")" : "");
    }
    return "";
  }

  function logLineNode(line) {
    const row = document.createElement("div");
    row.className = "tv-pop__logline";
    let parsed = null;
    try {
      parsed = JSON.parse(line);
    } catch (e) {
      parsed = null;
    }
    if (parsed && typeof parsed === "object") {
      const type = typeof parsed.type === "string" && parsed.type ? parsed.type : "event";
      const typeEl = document.createElement("span");
      typeEl.className = "tv-pop__logtype";
      typeEl.style.color = LOG_TYPE_COLORS[type] || "var(--vscode-descriptionForeground)";
      typeEl.textContent = "[" + type + "] ";
      row.appendChild(typeEl);
      if (typeof parsed.at === "number") {
        const timeEl = document.createElement("span");
        timeEl.className = "tv-pop__logtime";
        timeEl.textContent = new Date(parsed.at).toLocaleTimeString() + " ";
        row.appendChild(timeEl);
      }
      const summary = logSummary(parsed);
      if (summary) row.appendChild(document.createTextNode(summary));
    } else {
      row.textContent = line;
    }
    return row;
  }

  function buildPopover(item) {
    const pop = document.createElement("div");
    pop.className = "tv-pop";
    pop.dataset.itemId = item.id;

    // Head: status icon + title + the real status text (tooltips and folded
    // buckets both state it).
    const head = document.createElement("div");
    head.className = "tv-pop__head";
    const icon = document.createElement("span");
    const iconKind = iconKindFor(item);
    icon.className = "tv-icon tv-icon--" + iconKind;
    icon.dataset.statusIcon = iconKind;
    icon.innerHTML = STATUS_ICONS[iconKind] || "";
    head.appendChild(icon);
    const title = document.createElement("span");
    title.className = "tv-pop__title";
    title.textContent = item.title;
    head.appendChild(title);
    pop.appendChild(head);
    const statusLine = document.createElement("div");
    statusLine.className = "tv-pop__status";
    statusLine.textContent = item.statusLabel || item.status;
    pop.appendChild(statusLine);

    // Details excerpt, collapsed behind a native <details>.
    if (item.details) {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "details";
      details.appendChild(summary);
      const excerpt = document.createElement("p");
      excerpt.className = "tv-pop__excerpt";
      excerpt.textContent = item.details.length > 500 ? item.details.slice(0, 500) + "\\u2026" : item.details;
      details.appendChild(excerpt);
      pop.appendChild(details);
    }

    // Agent log tail: last ~5 lines, monospace, type-colored prefixes.
    const tail = item.logTail || [];
    if (tail.length) {
      const section = popSection("agent log (last " + tail.length + ")");
      const log = document.createElement("div");
      log.className = "tv-pop__log";
      for (const line of tail) log.appendChild(logLineNode(line));
      section.appendChild(log);
      pop.appendChild(section);
    }

    // Timing: queued (created -> worker start), processing (worker start ->
    // completion or now), dependency wait.
    const timing = popSection("timing");
    const terminal = isTerminalStatus(item.status);
    if (typeof item.workerStartedAt === "number") {
      timing.appendChild(popRow("queued", durationLabel(item.workerStartedAt - item.createdAt)));
      const end = terminal ? item.updatedAt : Date.now();
      timing.appendChild(popRow("processing", durationLabel(Math.max(0, end - item.workerStartedAt)) + (terminal ? "" : " so far")));
    }
    if (typeof item.dependencyWaitMs === "number") {
      timing.appendChild(popRow("dep wait", durationLabel(item.dependencyWaitMs)));
    }
    timing.appendChild(popRow("created", agoLabel(item.createdAt)));
    pop.appendChild(timing);

    // Tokens: agent vs subagent split with processing time each.
    const metrics = item.sessionMetrics;
    if (metrics) {
      const section = popSection("tokens");
      const workerProcessing = typeof item.workerStartedAt === "number"
        ? durationLabel(Math.max(0, (terminal ? item.updatedAt : Date.now()) - item.workerStartedAt))
        : (wallMsFor(metrics) !== undefined ? durationLabel(wallMsFor(metrics)) : undefined);
      const agentTokens = tokensLabel(metrics.tokens);
      if (agentTokens) {
        section.appendChild(popRow("agent", agentTokens + (workerProcessing ? " \\u00b7 " + workerProcessing : "")));
      }
      const children = metrics.children || [];
      if (children.length) {
        let childIn = 0;
        let childOut = 0;
        let childRea = 0;
        for (const child of children) {
          if (!child.tokens) continue;
          childIn += child.tokens.input;
          childOut += child.tokens.output;
          childRea += child.tokens.reasoning;
        }
        section.appendChild(popRow("subagents (" + children.length + ")", tokensLabel({ input: childIn, output: childOut, reasoning: childRea })));
        for (const child of children) {
          const childTokens = tokensLabel(child.tokens) || "no tokens";
          const childProc = wallMsFor(child);
          section.appendChild(popRow(
            "subagent " + (child.title || child.sessionID),
            childTokens + (childProc !== undefined ? " \\u00b7 " + durationLabel(childProc) : "")
          ));
        }
      }
      const total = sumTokens(metrics);
      if (total > 0) section.appendChild(popRow("total", String(total)));
      pop.appendChild(section);
    }

    // Signals: attempts/retries, check-in staleness, diff stats, model,
    // last log event kind, worker state, dependencies.
    const signals = popSection("signals");
    const signalLines = [];
    if (typeof item.workerAttempt === "number") {
      signalLines.push("worker attempt " + item.workerAttempt + (item.workerAttempt > 1 ? " (" + (item.workerAttempt - 1) + " retries)" : ""));
    }
    if (typeof item.lastCheckInAt === "number") {
      const age = Date.now() - item.lastCheckInAt;
      signalLines.push("check-in " + agoLabel(item.lastCheckInAt) + (age >= 5 * 60 * 1000 ? " (stale)" : ""));
    }
    if (item.diffStats) {
      signalLines.push("diff +" + item.diffStats.additions + "/-" + item.diffStats.deletions + " \\u00b7 " + item.diffStats.commits + "c");
    }
    if (metrics) {
      const model = [metrics.provider, metrics.model].filter(Boolean).join("/");
      if (model) signalLines.push("model " + model);
      if (metrics.agent) signalLines.push("agent " + metrics.agent);
    }
    if (tail.length) {
      let lastType = null;
      try {
        const parsed = JSON.parse(tail[tail.length - 1]);
        if (parsed && typeof parsed.type === "string") lastType = parsed.type;
      } catch (e) {
        lastType = null;
      }
      if (lastType) signalLines.push("last log event " + lastType);
    }
    if (item.worker) {
      signalLines.push("worker " + item.worker.status + (item.worker.reason ? " \\u2014 " + item.worker.reason : ""));
    }
    if (item.dependsOnTitles && item.dependsOnTitles.length) {
      signalLines.push("depends on " + item.dependsOnTitles.join(", "));
    }
    for (const line of signalLines) {
      const el = document.createElement("div");
      el.className = "tv-pop__status";
      el.textContent = line;
      signals.appendChild(el);
    }
    pop.appendChild(signals);
    return pop;
  }

  function positionPopover(pop, rowEl) {
    if (typeof rowEl.getBoundingClientRect !== "function") return;
    const rect = rowEl.getBoundingClientRect();
    const vw = typeof window.innerWidth === "number" && window.innerWidth > 0 ? window.innerWidth : 400;
    const width = Math.min(340, vw - 16);
    pop.style.width = width + "px";
    pop.style.left = Math.max(8, Math.min(rect.left + 8, vw - width - 8)) + "px";
    pop.style.top = rect.bottom + 4 + "px";
  }

  function showPopover(item, rowEl) {
    hidePopover();
    const pop = buildPopover(item);
    popoverEl = pop;
    document.body.appendChild(pop);
    positionPopover(pop, rowEl);
    // Moving the mouse into the popover keeps it open; leaving it closes.
    pop.addEventListener("mouseleave", (event) => {
      const to = event && event.relatedTarget;
      if (to && rowEl.contains && rowEl.contains(to)) return;
      hidePopover();
    });
  }

  function hidePopover() {
    if (!popoverEl) return;
    const el = popoverEl;
    popoverEl = null;
    if (typeof el.remove === "function") el.remove();
    else if (el.parent) el.parent.children = el.parent.children.filter((c) => c !== el);
  }

  function itemMatches(item) {
    if (filter === "open" && !OPEN_STATUSES[item.status]) return false;
    if (filter === "closed" && OPEN_STATUSES[item.status]) return false;
    if (search) {
      const hay = (item.title + "\\n" + item.details).toLowerCase();
      if (hay.indexOf(search) < 0) return false;
    }
    return true;
  }

  function render() {
    const scroll = document.scrollingElement ? document.scrollingElement.scrollTop : 0;
    listEl.innerHTML = "";
    const currentWs = workspaces.find((ws) => ws.isCurrent);
    // Default scope: the current workspace's list; the toggle reveals the
    // rest. With no current workspace there is nothing to scope to, so show
    // everything rather than an empty panel.
    const visibleWorkspaces = showAllWorkspaces || !currentWs
      ? workspaces
      : workspaces.filter((ws) => ws.isCurrent);
    let totalOpen = 0;
    let totalActive = 0;
    let shown = 0;
    let total = 0;
    for (const ws of visibleWorkspaces) {
      totalOpen += ws.counts.open;
      totalActive += ws.counts.open + ws.counts.inProgress;
      for (const item of ws.items) {
        total += 1;
        if (itemMatches(item)) shown += 1;
      }
    }
    let summary = "";
    if (visibleWorkspaces.length) {
      summary =
        (currentWs && !showAllWorkspaces ? currentWs.name + ": " : "") +
        totalActive + " active \\u00b7 " + totalOpen + " open across " +
        visibleWorkspaces.length + " workspace" + (visibleWorkspaces.length === 1 ? "" : "s");
    }
    if (filter !== "all" || search) summary += " \\u00b7 " + shown + " of " + total + " shown";
    summaryEl.textContent = summary;
    wsModeEl.textContent = showAllWorkspaces ? "Current workspace" : "All workspaces";
    wsModeEl.title = showAllWorkspaces
      ? "Show only the current workspace's items"
      : "Show items from every tracked workspace";
    wsModeEl.style.display = currentWs ? "" : "none";
    if (!visibleWorkspaces.length) {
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
    const filtering = filter !== "all" || search !== "";
    let rendered = 0;
    for (const ws of visibleWorkspaces) {
      const items = filtering ? ws.items.filter(itemMatches) : ws.items;
      // While filtering, hide workspaces with no matches instead of showing
      // an empty section.
      if (filtering && !items.length) continue;
      listEl.appendChild(renderWorkspace(ws, items));
      rendered += 1;
    }
    if (!rendered) {
      const empty = document.createElement("div");
      empty.className = "tv-empty";
      empty.textContent = "No items match the current filter.";
      listEl.appendChild(empty);
    }
    if (document.scrollingElement) document.scrollingElement.scrollTop = scroll;
  }

  function renderWorkspace(ws, items) {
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
    for (const item of items) body.appendChild(renderItem(ws, item));
    if (!items.length && !ws.error) {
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
    const caret = document.createElement("button");
    caret.className = "tv-caret";
    caret.dataset.role = "caret";
    caret.textContent = expandedItems.has(item.id) ? "\\u25be" : "\\u25b8";
    caret.title = expandedItems.has(item.id) ? "Collapse to one line" : "Expand details";
    caret.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleItem(item.id);
    });
    row.appendChild(caret);
    const icon = document.createElement("span");
    const iconKind = iconKindFor(item);
    icon.className = "tv-icon tv-icon--" + iconKind;
    icon.dataset.statusIcon = iconKind;
    icon.innerHTML = STATUS_ICONS[iconKind] || "";
    icon.title = item.statusLabel || item.status;
    row.appendChild(icon);
    const title = document.createElement("span");
    title.className = "tv-item-title";
    title.textContent = item.title;
    title.title = item.title;
    row.appendChild(title);
    const time = document.createElement("span");
    time.className = "tv-time";
    time.dataset.ts = String(item.updatedAt);
    time.textContent = agoLabel(item.updatedAt);
    row.appendChild(time);
    // The collapsed one-liner (icon + title + relative time) is the primary
    // affordance: hover opens the detail popover, click/caret expands the
    // full body.
    row.title = "Hover for details \\u00b7 click to expand";
    row.addEventListener("mouseenter", () => showPopover(item, row));
    row.addEventListener("mouseleave", (event) => {
      const to = event && event.relatedTarget;
      if (to && popoverEl && popoverEl.contains(to)) return;
      hidePopover();
    });
    row.addEventListener("click", () => toggleItem(item.id));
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
    // Per-agent metrics (worker + child sessions) — present only when the
    // getSessionMetrics dep delivered metrics; collapses per item.
    const agents = renderAgents(item);
    if (agents) body.appendChild(agents);
    if (visibleColumns.has("source")) {
      const source = document.createElement("p");
      source.className = "tv-meta";
      if (item.source && item.source.kind === "todo") {
        source.textContent = "source: ";
        const link = document.createElement("span");
        link.className = "tv-source-link";
        link.textContent = item.source.label;
        link.title = "Jump to the parent todo item";
        link.addEventListener("click", (event) => {
          event.stopPropagation();
          if (item.source.id) openItem(item.source.id);
        });
        source.appendChild(link);
      } else if (item.source && item.source.url) {
        source.textContent = "source: ";
        const link = document.createElement("span");
        link.className = "tv-source-link";
        link.textContent = item.source.label;
        link.title = item.source.url;
        link.addEventListener("click", (event) => {
          event.stopPropagation();
          vscode.postMessage({ type: "open-url", url: item.source.url });
        });
        source.appendChild(link);
      } else {
        source.textContent = "source: \\u2014";
      }
      body.appendChild(source);
    }
    if (visibleColumns.has("timing")) {
      const timingInfo = document.createElement("p");
      timingInfo.className = "tv-meta";
      let timingText = "created " + agoLabel(item.createdAt) + " \\u00b7 updated " + agoLabel(item.updatedAt);
      if (isTerminalStatus(item.status)) {
        timingText += " \\u00b7 queued \\u2192 " + item.status + " in " + durationLabel(item.updatedAt - item.createdAt);
      }
      timingInfo.textContent = timingText;
      body.appendChild(timingInfo);
    }
    if (visibleColumns.has("worker") && item.worker) {
      const workerInfo = document.createElement("p");
      workerInfo.className = "tv-meta";
      workerInfo.textContent = "worker session " + item.worker.sessionID + " (" + item.worker.status + ", attempt " + item.worker.attempt + ") \\u2014 " + item.worker.reason;
      body.appendChild(workerInfo);
    }
    if (visibleColumns.has("retries")) {
      const parts = [];
      if (typeof item.workerAttempt === "number" && item.workerAttempt > 0) {
        parts.push("attempt " + item.workerAttempt + (item.workerAttempt > 1 ? " (" + (item.workerAttempt - 1) + " retries)" : ""));
      }
      if (typeof item.lastCheckInAt === "number") {
        const stale = Date.now() - item.lastCheckInAt >= 5 * 60 * 1000;
        parts.push("check-in " + agoLabel(item.lastCheckInAt) + (stale ? " (stale)" : ""));
      }
      if (parts.length) {
        const retriesInfo = document.createElement("p");
        retriesInfo.className = "tv-meta";
        retriesInfo.textContent = parts.join(" \\u00b7 ");
        body.appendChild(retriesInfo);
      }
    }
    if (visibleColumns.has("diffStats") && item.diffStats) {
      const diffInfo = document.createElement("p");
      diffInfo.className = "tv-meta";
      diffInfo.textContent = "+" + item.diffStats.additions + " \\u2212" + item.diffStats.deletions + " across " + item.diffStats.commits + " commit" + (item.diffStats.commits === 1 ? "" : "s") + " referencing this item";
      body.appendChild(diffInfo);
    }
    if (visibleColumns.has("design") && item.initialDesign) {
      const changed = item.initialDesign.details !== item.details;
      const design = document.createElement("div");
      design.className = "tv-design" + (changed ? " tv-design--changed" : "");
      const designHead = document.createElement("div");
      designHead.className = "tv-design__head";
      designHead.textContent = "initial design (captured " + agoLabel(item.initialDesign.capturedAt) + ")" + (changed ? " \\u2014 changed since capture" : " \\u2014 unchanged");
      const designBody = document.createElement("p");
      designBody.className = "tv-details";
      designBody.textContent = item.initialDesign.details || "(empty)";
      design.appendChild(designHead);
      design.appendChild(designBody);
      body.appendChild(design);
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

  // Per-item collapse toggle: shows/hides the detail body and keeps the
  // row's caret in sync. State lives in expandedItems, so it survives
  // data refreshes and re-renders.
  function toggleItem(itemId) {
    if (expandedItems.has(itemId)) expandedItems.delete(itemId);
    else expandedItems.add(itemId);
    const expanded = expandedItems.has(itemId);
    const wrap = document.querySelector('.tv-item[data-item-id="' + itemId + '"]');
    if (!wrap) return;
    const body = wrap.querySelector(".tv-item-body");
    if (body) body.hidden = !expanded;
    const caret = wrap.querySelector('[data-role="caret"]');
    if (caret) {
      caret.textContent = expanded ? "\\u25be" : "\\u25b8";
      caret.title = expanded ? "Collapse to one line" : "Expand details";
    }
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
    const caret = wrap.querySelector('[data-role="caret"]');
    if (caret) {
      caret.textContent = "\\u25be";
      caret.title = "Collapse to one line";
    }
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
