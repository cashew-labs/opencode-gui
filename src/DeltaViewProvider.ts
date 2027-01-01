import * as vscode from "vscode";
import * as path from "path";
import { execFile } from "child_process";
import { getLogger } from "./extension";
import {
  type BranchInfo,
  type DeltaCommit,
  type DeltaGroup,
  type DeltaMode,
  type LogEntry,
  LOG_FORMAT,
  buildFiles,
  buildTodoRefIndex,
  extractTodoRefs,
  groupByPrefix,
  parseLogOutput,
  parseLogRefs,
  pickBase,
} from "./delta";

/** Runs git in a directory and resolves stdout; rejects on failure. */
export type GitRunner = (cwd: string, args: string[]) => Promise<string>;

/** Extra deps wired in extension.ts (todo chip jumps). */
export interface DeltaViewDeps {
  /** Chip click: jump to a todo item in the Todoer view. */
  openTodo?(itemId: string): Promise<void> | void;
}

/** Per-folder git state + commits sent to the webview. */
export interface DeltaFolderData {
  folder: string;
  name: string;
  /** Git failure text (not a repo, bad base ref, ...). */
  error?: string;
  /** Non-fatal problem, e.g. a failed fetch in mode B. */
  warning?: string;
  branch?: string;
  upstream?: string;
  remoteDefault?: string;
  /** Range base ref, null when there is no base (all commits). */
  base: string | null;
  baseLabel: string;
  commits: DeltaCommit[];
  groups: DeltaGroup[];
}

/** Host -> webview payload. */
export interface DeltaDataMessage {
  type: "delta-data";
  mode: DeltaMode;
  grouper: boolean;
  folders: DeltaFolderData[];
  now: number;
}

/** Host -> webview unified diff for one commit/file. */
export interface DeltaFileMessage {
  type: "delta-file";
  folder: string;
  sha: string;
  path: string;
  diff: string;
  error?: string;
}

/** Host -> webview jump request (Todoer "Open Delta"). */
export interface DeltaSelectCommitMessage {
  type: "select-commit";
  folder: string;
  sha: string;
}

// Webview -> extension messages used by the Delta view.
type DeltaViewMessage =
  | { type: "ready" }
  | { type: "refresh" }
  | { type: "set-mode"; mode: DeltaMode }
  | { type: "set-grouper"; enabled: boolean }
  | { type: "select-file"; folder: string; sha: string; path: string }
  | { type: "open-todo"; todoId: string }
  | { type: "open-file"; folder: string; path: string; line: number };

/** How long a cached todo-ref index stays fresh (ms). */
const TODO_REF_INDEX_MAX_AGE_MS = 15000;
/** Per-commit git queries run with this many in flight. */
const COMMIT_QUERY_CONCURRENCY = 8;
/** Diff cache bound; sha+path diffs are immutable, old entries just evict. */
const DIFF_CACHE_MAX_ENTRIES = 500;

function defaultGitRunner(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr && stderr.trim()) || error.message));
      else resolve(stdout ?? "");
    });
  });
}

/** Run git, resolving null instead of throwing (for optional refs). */
async function tryGit(git: GitRunner, cwd: string, args: string[]): Promise<string | null> {
  try {
    return await git(cwd, args);
  } catch {
    return null;
  }
}

/** Map with bounded concurrency, preserving input order. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      results[current] = await fn(items[current]);
    }
  });
  await Promise.all(workers);
  return results;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Sidebar view (opencode.deltaView) + editor panel showing what changed in
 * each workspace folder's git history: commits since the last push (mode A)
 * or since the live remote after a fetch (mode B), grouped by subject
 * prefix, with per-commit file lists and per-file unified deltas.
 *
 * All git output parsing/grouping lives in ./delta (pure, unit-tested);
 * this class executes git via execFile and renders the raw-HTML webview.
 */
export class DeltaViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = "opencode.deltaView";

  private view?: vscode.WebviewView;
  /** Reusable editor panel (opencode.openDeltaWindow), lite-panel style. */
  private panel?: vscode.WebviewPanel;
  private panelGone = false;
  private mode: DeltaMode = "local";
  private grouperEnabled = true;
  private folders: DeltaFolderData[] = [];
  private refreshing = false;
  private refreshPending = false;
  private readySurfaces = new Set<vscode.Webview>();
  private diffCache = new Map<string, string>();
  private todoRefIndexCache = new Map<string, { at: number; refs: Map<string, string> }>();
  /** Jump requested while no surface was ready yet; replayed on ready. */
  private pendingJump?: DeltaSelectCommitMessage;
  private foldersDisposable?: vscode.Disposable;
  private disposed = false;

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _deps: DeltaViewDeps = {},
    private readonly _git: GitRunner = defaultGitRunner,
  ) {
    // Multi-root changes change the folder list; re-collect on the fly.
    this.foldersDisposable = vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void this.refresh();
    });
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ) {
    const logger = getLogger();
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "out")],
    };
    webviewView.webview.html = this.getHtml();
    this.wireMessages(webviewView.webview);
    void this.refresh();

    webviewView.onDidDispose(() => {
      this.view = undefined;
      this.readySurfaces.delete(webviewView.webview);
    });

    logger.info("Delta view resolved");
  }

  /**
   * Open (or reveal) the Delta viewer panel beside the editor. The panel
   * shares the provider's data, mode, and toggles with the sidebar view.
   * `viewColumn` pins the panel to a specific column (the split command uses
   * it to place Delta next to the conversation panel); without it the panel
   * follows the active editor column or opens beside it.
   */
  openPanel(reveal: boolean, viewColumn?: vscode.ViewColumn): vscode.WebviewPanel | undefined {
    if (this.panel && !this.panelGone) {
      if (reveal) this.panel.reveal(undefined, true);
      return this.panel;
    }
    this.panelGone = false;
    const panel = vscode.window.createWebviewPanel(
      "opencode.deltaPanel",
      "OpenCode Delta",
      viewColumn ?? vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "out")],
    };
    panel.webview.html = this.getHtml();
    this.wireMessages(panel.webview);
    panel.onDidDispose(() => {
      if (this.panel === panel) {
        this.panel = undefined;
        this.panelGone = true;
        this.readySurfaces.delete(panel.webview);
      }
    });
    this.panel = panel;
    // Prime with cached data when we have it; the ready handshake refreshes.
    if (this.folders.length) this.postDataTo(panel.webview);
    void this.refresh();
    if (reveal) panel.reveal(undefined, true);
    return panel;
  }

  /** Focus the Delta surface (panel when open, sidebar view otherwise). */
  private async focusSurfaces(): Promise<void> {
    if (this.panel && !this.panelGone) {
      this.panel.reveal(undefined, true);
      return;
    }
    await vscode.commands.executeCommand("opencode.deltaView.focus");
  }

  /**
   * Focus the Delta view (or panel) and select a commit — the Todoer
   * "Open Delta" jump target. Refreshes first when the commit is not in the
   * current data; replays the selection on surfaces that become ready late.
   */
  async selectCommit(folder: string, sha: string): Promise<void> {
    const existing = this.folders.find((entry) => entry.folder === folder);
    if (!existing || !existing.commits.some((commit) => commit.sha === sha)) {
      await this.refresh();
    }
    const jump: DeltaSelectCommitMessage = { type: "select-commit", folder, sha };
    this.pendingJump = jump;
    await this.focusSurfaces();
    for (const webview of this.readySurfaces) void webview.postMessage(jump);
  }

  /**
   * Todo references found in a workspace's full git log: todo id -> sha of
   * the newest commit referencing it. Cached per folder for
   * {@link TODO_REF_INDEX_MAX_AGE_MS}; git failures degrade to an empty
   * index so the Todoer dashboard never breaks.
   */
  async getTodoRefIndex(folder: string, maxAgeMs = TODO_REF_INDEX_MAX_AGE_MS): Promise<Map<string, string>> {
    const cached = this.todoRefIndexCache.get(folder);
    if (cached && Date.now() - cached.at < maxAgeMs) return cached.refs;
    let refs = new Map<string, string>();
    try {
      const output = await this._git(folder, ["log", "--format=%H%x1f%s"]);
      refs = buildTodoRefIndex(parseLogRefs(output));
    } catch {
      /* not a repo / no commits: empty index, still cached briefly */
    }
    this.todoRefIndexCache.set(folder, { at: Date.now(), refs });
    return refs;
  }

  dispose() {
    this.disposed = true;
    this.foldersDisposable?.dispose();
    this.foldersDisposable = undefined;
    this.readySurfaces.clear();
  }

  // ------------------------------------------------------------------
  // Data collection
  // ------------------------------------------------------------------

  /** Re-collect every workspace folder and push the payload to surfaces. */
  async refresh(): Promise<void> {
    if (this.disposed) return;
    if (this.refreshing) {
      this.refreshPending = true;
      return;
    }
    this.refreshing = true;
    try {
      do {
        this.refreshPending = false;
        const folders = vscode.workspace.workspaceFolders ?? [];
        this.folders = await Promise.all(
          folders.map((folder) => this.collectFolder(folder.uri.fsPath, this.mode)),
        );
        this.postData();
      } while (this.refreshPending);
    } finally {
      this.refreshing = false;
    }
  }

  /** Collect one folder's branch info, base, commits, and groups. */
  private async collectFolder(folderPath: string, mode: DeltaMode): Promise<DeltaFolderData> {
    const base: DeltaFolderData = {
      folder: folderPath,
      name: path.basename(folderPath) || folderPath,
      base: null,
      baseLabel: "",
      commits: [],
      groups: [],
    };
    try {
      const branch = (await this._git(folderPath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      const upstreamOut = await tryGit(this._git, folderPath, ["rev-parse", "--abbrev-ref", "@{u}"]);
      const upstream = upstreamOut ? upstreamOut.trim() : undefined;

      let remoteDefaultOut = await tryGit(this._git, folderPath, [
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
      ]);
      let remoteDefault = remoteDefaultOut
        ? remoteDefaultOut.trim().replace(/^refs\/remotes\//, "")
        : undefined;
      if (!remoteDefault) {
        for (const candidate of ["origin/main", "origin/master"]) {
          const found = await tryGit(this._git, folderPath, [
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/remotes/${candidate}`,
          ]);
          if (found) {
            remoteDefault = candidate;
            break;
          }
        }
      }

      let warning: string | undefined;
      let liveRemoteBranch: string | undefined;
      if (mode === "afterFetch") {
        try {
          await this._git(folderPath, ["fetch", "--quiet"]);
        } catch (e: unknown) {
          warning = `fetch failed: ${errorMessage(e)}`;
        }
        const live = await tryGit(this._git, folderPath, [
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/remotes/origin/${branch}`,
        ]);
        if (live) liveRemoteBranch = `origin/${branch}`;
      }

      const branchInfo: BranchInfo = { branch, upstream, remoteDefault, liveRemoteBranch };
      const selection = pickBase(branchInfo, mode);
      const logArgs = selection.base
        ? ["log", LOG_FORMAT, `${selection.base}..HEAD`]
        : ["log", LOG_FORMAT, "HEAD"];
      const logOutput = await this._git(folderPath, logArgs);
      const entries = parseLogOutput(logOutput);
      const commits = await mapLimit(entries, COMMIT_QUERY_CONCURRENCY, (entry) =>
        this.buildCommit(folderPath, entry),
      );
      return {
        ...base,
        branch,
        ...(upstream ? { upstream } : {}),
        ...(remoteDefault ? { remoteDefault } : {}),
        ...(warning ? { warning } : {}),
        base: selection.base,
        baseLabel: selection.label,
        commits,
        groups: groupByPrefix(commits, this.grouperEnabled),
      };
    } catch (e: unknown) {
      return { ...base, error: errorMessage(e) };
    }
  }

  /** Per-commit file list + stats + todo refs (name-status and numstat). */
  private async buildCommit(cwd: string, entry: LogEntry): Promise<DeltaCommit> {
    const [nameStatus, numstat] = await Promise.all([
      tryGit(this._git, cwd, ["show", "--format=", "--name-status", "-M", entry.sha]),
      tryGit(this._git, cwd, ["show", "--format=", "--numstat", "-M", entry.sha]),
    ]);
    const files = buildFiles(nameStatus ?? "", numstat ?? "");
    const additions = files.reduce((sum, file) => sum + file.additions, 0);
    const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
    return {
      sha: entry.sha,
      shortSha: entry.shortSha,
      subject: entry.subject,
      author: entry.author,
      date: entry.date,
      files,
      additions,
      deletions,
      todoRefs: extractTodoRefs(entry.subject),
    };
  }

  // ------------------------------------------------------------------
  // Messaging
  // ------------------------------------------------------------------

  private wireMessages(webview: vscode.Webview) {
    webview.onDidReceiveMessage(async (data: unknown) => {
      if (typeof data !== "object" || data === null) return;
      const msg = data as DeltaViewMessage & Record<string, unknown>;
      try {
        await this.handleMessage(msg, webview);
      } catch (e: unknown) {
        getLogger().error("[Delta] message handler failed", { type: msg.type, error: e });
      }
    });
  }

  private async handleMessage(msg: DeltaViewMessage, webview: vscode.Webview) {
    switch (msg.type) {
      case "ready":
        this.readySurfaces.add(webview);
        this.postDataTo(webview);
        if (this.pendingJump) {
          void webview.postMessage(this.pendingJump);
          this.pendingJump = undefined;
        }
        break;
      case "refresh":
        await this.refresh();
        break;
      case "set-mode":
        if (msg.mode === "local" || msg.mode === "afterFetch") {
          this.mode = msg.mode;
          await this.refresh();
        }
        break;
      case "set-grouper":
        this.grouperEnabled = msg.enabled === true;
        // Re-group the cached commits; no git work needed.
        this.folders = this.folders.map((folder) => ({
          ...folder,
          groups: groupByPrefix(folder.commits, this.grouperEnabled),
        }));
        this.postData();
        break;
      case "select-file":
        if (
          typeof msg.folder === "string" &&
          typeof msg.sha === "string" &&
          typeof msg.path === "string"
        ) {
          await this.handleSelectFile(msg.folder, msg.sha, msg.path, webview);
        }
        break;
      case "open-todo":
        if (typeof msg.todoId === "string" && msg.todoId) {
          await this._deps.openTodo?.(msg.todoId);
        }
        break;
      case "open-file":
        if (
          typeof msg.folder === "string" &&
          typeof msg.path === "string" &&
          typeof msg.line === "number"
        ) {
          await this.handleOpenFile(msg.folder, msg.path, msg.line);
        }
        break;
    }
  }

  /**
   * Open the working-tree file behind a diff line (Ctrl/Cmd+click). The
   * webview resolves the closest real line (new-side for added/context,
   * old-side for removed, hunk start otherwise); here we clamp it to the
   * current file length and reveal+select it. Missing/unreadable files
   * degrade to a showErrorMessage, never a crash.
   */
  private async handleOpenFile(folder: string, filePath: string, line: number): Promise<void> {
    const absolute = path.isAbsolute(filePath) ? filePath : path.join(folder, filePath);
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absolute));
      const lastIndex = Math.max(0, doc.lineCount - 1);
      const lineIndex = Math.min(lastIndex, Math.max(0, Math.round(line) - 1));
      const editor = await vscode.window.showTextDocument(doc);
      const position = new vscode.Position(lineIndex, 0);
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.Default);
      editor.selection = new vscode.Selection(position, position);
    } catch (e: unknown) {
      vscode.window.showErrorMessage(`Delta: cannot open ${absolute} — ${errorMessage(e)}`);
    }
  }

  /** Run `git show --format= <sha> -- <path>` (cached) and post the diff. */
  private async handleSelectFile(
    folder: string,
    sha: string,
    filePath: string,
    webview: vscode.Webview,
  ) {
    const key = `${folder}|${sha}|${filePath}`;
    let diff = this.diffCache.get(key);
    let error: string | undefined;
    if (diff === undefined) {
      try {
        diff = await this._git(folder, ["show", "--format=", sha, "--", filePath]);
        if (this.diffCache.size >= DIFF_CACHE_MAX_ENTRIES) this.diffCache.clear();
        this.diffCache.set(key, diff);
      } catch (e: unknown) {
        diff = "";
        error = errorMessage(e);
      }
    }
    const message: DeltaFileMessage = { type: "delta-file", folder, sha, path: filePath, diff, ...(error ? { error } : {}) };
    void webview.postMessage(message);
  }

  private postData() {
    for (const webview of this.readySurfaces) this.postDataTo(webview);
  }

  private postDataTo(webview: vscode.Webview) {
    const message: DeltaDataMessage = {
      type: "delta-data",
      mode: this.mode,
      grouper: this.grouperEnabled,
      folders: this.folders,
      now: Date.now(),
    };
    void webview.postMessage(message);
  }

  // ------------------------------------------------------------------
  // Rendering (raw HTML webview, self-contained CSS on theme vars)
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
  .dv-container {
    display: flex; flex-direction: column; gap: 8px; padding: 8px;
    height: 100vh; box-sizing: border-box;
  }
  .dv-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; flex-shrink: 0; }
  .dv-seg { display: inline-flex; border: 1px solid var(--vscode-panel-border); border-radius: 3px; overflow: hidden; }
  .dv-seg__btn {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    border: none; padding: 2px 8px; cursor: pointer; font-size: 11px;
  }
  .dv-seg__btn--active { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .dv-check {
    display: inline-flex; align-items: center; gap: 3px; font-size: 11px;
    color: var(--vscode-descriptionForeground); cursor: pointer; user-select: none;
  }
  .dv-btn {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    border: none; border-radius: 2px; padding: 2px 8px; cursor: pointer;
    font-size: var(--vscode-font-size); flex-shrink: 0;
  }
  .dv-btn:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .dv-status { display: flex; flex-direction: column; gap: 2px; font-size: 11px; color: var(--vscode-descriptionForeground); flex-shrink: 0; }
  .dv-err { color: var(--vscode-errorForeground); }
  .dv-warn { color: var(--vscode-editorWarning-foreground, #b58900); }
  .dv-pane { border: 1px solid var(--vscode-panel-border); border-radius: 4px; background: var(--vscode-editor-background); }
  .dv-pane--hidden { display: none; }
  /* Master-detail body: commit + file list left, diff right, each scrolling
     independently. The diff column keeps a min-width so it stays readable at
     panel widths; long diff lines scroll inside the diff block only. The
     layout switch flips the body between row (diff right) and column (diff
     below); the splitter drag writes --dv-split (the fraction the left/top
     section takes) and the CSS min-widths act as the minimums. */
  .dv-main { display: flex; flex: 1; min-height: 0; gap: 8px; }
  .dv-left {
    display: flex; flex-direction: column; gap: 8px;
    flex: 2 1 0; min-width: 250px; min-height: 0; overflow-y: auto;
  }
  .dv-right {
    display: flex; flex-direction: column;
    flex: 3 1 0; min-width: 330px; min-height: 0; overflow: hidden;
  }
  .dv-main--right .dv-left { flex: 0 0 var(--dv-split, 40%); }
  .dv-main--right .dv-right { flex: 1 1 0; }
  .dv-main--below { flex-direction: column; }
  .dv-main--below .dv-left { flex: 0 0 var(--dv-split, 50%); min-height: 120px; }
  .dv-main--below .dv-right { flex: 1 1 0; min-height: 200px; }
  .dv-splitter {
    flex: 0 0 7px; width: 7px; align-self: stretch; flex-shrink: 0;
    cursor: col-resize; border-radius: 3px;
  }
  .dv-splitter:hover, .dv-splitter--dragging { background: var(--vscode-panel-border); }
  .dv-splitter:focus { outline: 1px solid var(--vscode-focusBorder, #3794ff); }
  .dv-main--below .dv-splitter { width: auto; cursor: row-resize; }
  .dv-right .dv-pane { flex: 1; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
  .dv-right .dv-pane-head { flex-shrink: 0; }
  #dv-delta { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; }
  /* Narrow surfaces (the sidebar): stack the columns instead of squashing,
     whatever the layout switch says; the splitter is meaningless there. */
  @media (max-width: 700px) {
    .dv-main { flex-direction: column; overflow-y: auto; }
    .dv-main .dv-left, .dv-main--right .dv-left, .dv-main--below .dv-left {
      overflow-y: visible; min-width: 0; min-height: 0; flex: 0 0 auto;
    }
    .dv-main .dv-right, .dv-main--right .dv-right, .dv-main--below .dv-right {
      min-width: 0; min-height: 320px; flex: 1 0 auto;
    }
    .dv-splitter { display: none; }
  }
  .dv-pane-head {
    padding: 5px 8px; font-weight: 700; text-transform: uppercase; font-size: 11px;
    letter-spacing: 0.5px; border-bottom: 1px solid var(--vscode-panel-border);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .dv-empty { padding: 10px 8px; color: var(--vscode-descriptionForeground); font-style: italic; font-size: 11px; }
  .dv-ws { border-bottom: 1px solid var(--vscode-panel-border); }
  .dv-ws:last-child { border-bottom: none; }
  .dv-ws-head { display: flex; align-items: baseline; gap: 6px; padding: 5px 8px; flex-wrap: wrap; }
  .dv-ws-name { font-weight: 600; }
  .dv-ws-meta { font-size: 11px; color: var(--vscode-descriptionForeground); }
  .dv-group-head {
    display: flex; align-items: center; gap: 6px; padding: 4px 8px;
    background: var(--vscode-editorHoverWidget-background, rgba(128, 128, 128, 0.08));
    font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.4px;
    border-top: 1px solid var(--vscode-panel-border); cursor: pointer;
  }
  .dv-group-count { color: var(--vscode-descriptionForeground); font-weight: 400; text-transform: none; }
  .dv-twistie {
    display: inline-block; flex-shrink: 0; width: 12px; text-align: center; font-size: 10px;
    color: var(--vscode-descriptionForeground); cursor: pointer; user-select: none;
  }
  .dv-head-count {
    flex-shrink: 0; font-size: 10px; font-weight: 400; text-transform: none;
    letter-spacing: 0; color: var(--vscode-descriptionForeground); white-space: nowrap;
  }
  .dv-commit { display: flex; align-items: center; gap: 6px; padding: 4px 8px 4px 14px; cursor: pointer; border-top: 1px solid var(--vscode-panel-border); }
  .dv-commit:hover { background: var(--vscode-list-hoverBackground); }
  .dv-commit--selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .dv-sha { font-family: var(--vscode-editor-font-family); font-size: 11px; flex-shrink: 0; }
  .dv-subject { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dv-commit-meta { flex-shrink: 0; font-size: 10px; color: var(--vscode-descriptionForeground); white-space: nowrap; display: inline-flex; gap: 6px; }
  .dv-add { color: var(--vscode-add-foreground, #3fb950); }
  .dv-del { color: var(--vscode-editorGutterDeletedForeground, #f14c4c); }
  .dv-chip {
    flex-shrink: 0; font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 8px;
    border: 1px solid var(--vscode-charts-blue, #3794ff); color: var(--vscode-charts-blue, #3794ff);
    background: transparent; cursor: pointer;
  }
  .dv-chip:hover { background: var(--vscode-list-hoverBackground); }
  .dv-folder-badge { flex-shrink: 0; font-size: 10px; border: 1px solid var(--vscode-panel-border); border-radius: 3px; padding: 0 4px; color: var(--vscode-descriptionForeground); }
  .dv-file { display: flex; align-items: center; gap: 6px; padding: 4px 8px; cursor: pointer; border-top: 1px solid var(--vscode-panel-border); }
  .dv-file:hover { background: var(--vscode-list-hoverBackground); }
  .dv-file--selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .dv-status-chip { flex-shrink: 0; width: 16px; text-align: center; font-size: 10px; font-weight: 700; border-radius: 3px; border: 1px solid var(--vscode-panel-border); }
  .dv-status-chip--A { color: var(--vscode-add-foreground, #3fb950); }
  .dv-status-chip--D { color: var(--vscode-editorGutterDeletedForeground, #f14c4c); }
  .dv-status-chip--M, .dv-status-chip--R, .dv-status-chip--C { color: var(--vscode-charts-blue, #3794ff); }
  .dv-path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--vscode-editor-font-family); font-size: 11px; }
  .dv-file-stats { flex-shrink: 0; font-size: 10px; white-space: nowrap; color: var(--vscode-descriptionForeground); }
  .dv-delta-head-path { font-family: var(--vscode-editor-font-family); font-weight: 400; text-transform: none; }
  .dv-diff { margin: 0; padding: 6px 8px; font-family: var(--vscode-editor-font-family); font-size: 11px; line-height: 1.45; overflow-x: auto; white-space: pre; }
  .dv-diff-line--add { background: var(--vscode-diffEditorInsertLineBackground, rgba(64, 200, 64, 0.15)); }
  .dv-diff-line--del { background: var(--vscode-diffEditorRemoveLineBackground, rgba(255, 80, 80, 0.15)); }
  .dv-diff-line--hunk { color: var(--vscode-terminal-ansiBlue, #3794ff); }
  .dv-diff-line--meta { color: var(--vscode-descriptionForeground); }
  .dv-diff-line--clickable { cursor: pointer; }
  .dv-diff-line--clickable:hover { background: var(--vscode-list-hoverBackground); }
</style>
</head>
<body>
<div class="dv-container">
  <div class="dv-toolbar">
    <div class="dv-seg" id="dv-mode">
      <button type="button" class="dv-seg__btn dv-seg__btn--active" data-mode="local">local vs last push</button>
      <button type="button" class="dv-seg__btn" data-mode="afterFetch">after fetch vs live remote</button>
    </div>
    <label class="dv-check"><input type="checkbox" id="dv-grouper" checked /> group</label>
    <label class="dv-check"><input type="checkbox" id="dv-multiroot" /> merged</label>
    <label class="dv-check"><input type="checkbox" id="dv-hide-commits" /> hide commits</label>
    <label class="dv-check"><input type="checkbox" id="dv-hide-files" /> hide files</label>
    <div class="dv-seg" id="dv-layout" title="Diff pane position">
      <button type="button" class="dv-seg__btn dv-seg__btn--active" data-layout="right">diff right</button>
      <button type="button" class="dv-seg__btn" data-layout="below">diff below</button>
    </div>
    <button class="dv-btn" id="dv-refresh" title="Re-run git">&#x21bb;</button>
  </div>
  <div class="dv-status" id="dv-status"></div>
  <div class="dv-main" id="dv-main">
    <div class="dv-left">
      <section class="dv-pane" id="dv-commits-pane">
        <div class="dv-pane-head">Commits</div>
        <div id="dv-commits"></div>
      </section>
      <section class="dv-pane" id="dv-files-pane">
        <div class="dv-pane-head" id="dv-files-head">Files</div>
        <div id="dv-files"></div>
      </section>
    </div>
    <div class="dv-splitter" id="dv-splitter" role="separator" tabindex="0" aria-orientation="vertical" title="Drag to resize the diff pane (arrow keys resize too)"></div>
    <div class="dv-right">
      <section class="dv-pane" id="dv-delta-pane">
        <div class="dv-pane-head" id="dv-delta-head">Delta</div>
        <div id="dv-delta"></div>
      </section>
    </div>
  </div>
</div>
<script>
  const vscode = acquireVsCodeApi();
  const commitsEl = document.getElementById("dv-commits");
  const filesEl = document.getElementById("dv-files");
  const filesHeadEl = document.getElementById("dv-files-head");
  const deltaEl = document.getElementById("dv-delta");
  const deltaHeadEl = document.getElementById("dv-delta-head");
  const statusEl = document.getElementById("dv-status");
  const modeEl = document.getElementById("dv-mode");
  const grouperEl = document.getElementById("dv-grouper");
  const multiRootEl = document.getElementById("dv-multiroot");
  const hideCommitsEl = document.getElementById("dv-hide-commits");
  const hideFilesEl = document.getElementById("dv-hide-files");
  const mainEl = document.getElementById("dv-main");
  const splitterEl = document.getElementById("dv-splitter");
  const layoutEl = document.getElementById("dv-layout");

  // Latest host payload plus UI state. Toggles and selection survive data
  // refreshes: selection is keyed by folder+sha and re-validated per paint.
  let payload = null;
  let mode = "local";
  let grouperOn = true;
  let multiRoot = false;
  let hideCommits = false;
  let hideFiles = false;
  let selected = null;
  let selectedFile = null;
  let diffMsg = null;
  let diffLoading = false;

  // Collapse state per level (commit groups, individual commits, the files
  // list, the diff block), keyed by folder+sha / folder+prefix / path so it
  // survives data refreshes like the toggles above.
  const collapsedGroups = new Set();
  const collapsedCommits = new Set();
  const collapsedFiles = new Set();
  const collapsedDiffs = new Set();

  // Diff-pane layout: "right" (master-detail) or "below" (stacked), plus the
  // split fraction the left/top section takes. Webview-local; restored from
  // the persisted webview state across refreshes and panel reopens.
  let layout = "right";
  let splitRatio = 0.4;
  let dragging = false;
  const modName =
    typeof navigator !== "undefined" && /mac|iphone|ipad|ipod/i.test((navigator && navigator.platform) || "")
      ? "Cmd"
      : "Ctrl";

  const savedView = (vscode.getState ? vscode.getState() : null) || null;
  if (savedView) {
    if (savedView.layout === "right" || savedView.layout === "below") layout = savedView.layout;
    if (typeof savedView.splitRatio === "number" && isFinite(savedView.splitRatio)) {
      splitRatio = Math.min(0.8, Math.max(0.2, savedView.splitRatio));
    }
  }
  function saveViewState() {
    if (vscode.setState) vscode.setState({ layout: layout, splitRatio: splitRatio });
  }

  document.getElementById("dv-refresh").addEventListener("click", () => {
    vscode.postMessage({ type: "refresh" });
  });
  for (const btn of modeEl.querySelectorAll("button")) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.mode;
      if (next !== "local" && next !== "afterFetch") return;
      mode = next;
      renderToolbar();
      vscode.postMessage({ type: "set-mode", mode: mode });
    });
  }
  for (const btn of layoutEl.querySelectorAll("button")) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.layout;
      if (next !== "right" && next !== "below") return;
      layout = next;
      applyLayout();
      saveViewState();
    });
  }

  // Layout + splitter: the layout switch flips .dv-main between row and
  // column; the splitter drag/keyboard writes --dv-split on .dv-main, which
  // the CSS flex rules turn into section sizes (min-widths are the floors).
  function applyLayout() {
    mainEl.classList.toggle("dv-main--right", layout === "right");
    mainEl.classList.toggle("dv-main--below", layout === "below");
    for (const btn of layoutEl.querySelectorAll("button")) {
      btn.classList.toggle("dv-seg__btn--active", btn.dataset.layout === layout);
    }
    splitterEl.setAttribute("aria-orientation", layout === "below" ? "horizontal" : "vertical");
    applySplit();
  }

  function applySplit() {
    mainEl.style.setProperty("--dv-split", Math.round(splitRatio * 100) + "%");
  }

  function setSplitRatio(ratio) {
    splitRatio = Math.min(0.8, Math.max(0.2, ratio));
    applySplit();
  }

  splitterEl.addEventListener("pointerdown", (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    dragging = true;
    splitterEl.classList.add("dv-splitter--dragging");
    if (event.preventDefault) event.preventDefault();
  });
  window.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    const rect = mainEl.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return;
    const ratio =
      layout === "below"
        ? (event.clientY - rect.top) / rect.height
        : (event.clientX - rect.left) / rect.width;
    setSplitRatio(ratio);
  });
  window.addEventListener("pointerup", () => {
    if (!dragging) return;
    dragging = false;
    splitterEl.classList.remove("dv-splitter--dragging");
    saveViewState();
  });
  splitterEl.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 0.1 : 0.02;
    let delta = 0;
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") delta = -step;
    else if (event.key === "ArrowRight" || event.key === "ArrowDown") delta = step;
    else return;
    if (event.preventDefault) event.preventDefault();
    setSplitRatio(splitRatio + delta);
    saveViewState();
  });
  grouperEl.addEventListener("change", () => {
    grouperOn = grouperEl.checked;
    vscode.postMessage({ type: "set-grouper", enabled: grouperOn });
    renderCommits();
  });
  multiRootEl.addEventListener("change", () => {
    multiRoot = multiRootEl.checked;
    renderCommits();
  });
  hideCommitsEl.addEventListener("change", () => {
    hideCommits = hideCommitsEl.checked;
    renderAll();
  });
  hideFilesEl.addEventListener("change", () => {
    hideFiles = hideFilesEl.checked;
    renderAll();
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg) return;
    if (msg.type === "delta-data") {
      payload = msg;
      mode = msg.mode;
      grouperOn = msg.grouper !== false;
      grouperEl.checked = grouperOn;
      if (selected && !findCommit(selected.folder, selected.sha)) selected = null;
      renderAll();
      if (selected) {
        const commit = findCommit(selected.folder, selected.sha);
        if (selectedFile && commit && commit.files.some((f) => f.path === selectedFile)) {
          requestFile(selectedFile);
        }
      }
    } else if (msg.type === "delta-file") {
      if (selected && msg.folder === selected.folder && msg.sha === selected.sha && msg.path === selectedFile) {
        diffMsg = msg;
        diffLoading = false;
        renderDelta();
      }
    } else if (msg.type === "select-commit") {
      selected = { folder: msg.folder, sha: msg.sha };
      selectedFile = null;
      diffMsg = null;
      diffLoading = false;
      renderAll();
      autoSelectFirstFile();
    }
  });

  function findCommit(folder, sha) {
    if (!payload) return null;
    for (const ws of payload.folders) {
      if (ws.folder !== folder) continue;
      for (const commit of ws.commits) if (commit.sha === sha) return commit;
    }
    return null;
  }

  function emptyDiv(text) {
    const div = document.createElement("div");
    div.className = "dv-empty";
    div.textContent = text;
    return div;
  }

  function toggleSet(set, key) {
    if (set.has(key)) set.delete(key);
    else set.add(key);
  }

  function twistie(collapsed, title) {
    const tw = document.createElement("span");
    tw.className = "dv-twistie";
    tw.textContent = collapsed ? "\\u25b8" : "\\u25be";
    tw.title = title;
    return tw;
  }

  function formatCommitDate(iso) {
    if (!iso || iso.length < 16) return iso || "";
    return iso.slice(0, 10) + " " + iso.slice(11, 16);
  }

  function renderToolbar() {
    for (const btn of modeEl.querySelectorAll("button")) {
      btn.classList.toggle("dv-seg__btn--active", btn.dataset.mode === mode);
    }
  }

  function renderAll() {
    renderStatus();
    renderCommits();
    renderFiles();
    renderDelta();
  }

  function renderStatus() {
    statusEl.innerHTML = "";
    const line = document.createElement("div");
    line.textContent = mode === "afterFetch"
      ? "Mode B: after fetch vs live remote"
      : "Mode A: local vs last push";
    statusEl.appendChild(line);
    if (!payload) return;
    for (const ws of payload.folders) {
      const row = document.createElement("div");
      if (ws.error) {
        row.className = "dv-err";
        row.textContent = ws.name + ": " + ws.error;
      } else {
        row.textContent = ws.name + ": " + (ws.branch || "?") + " vs " + (ws.baseLabel || "no base") +
          " \\u2014 " + ws.commits.length + " commit" + (ws.commits.length === 1 ? "" : "s");
      }
      statusEl.appendChild(row);
      if (ws.warning) {
        const warn = document.createElement("div");
        warn.className = "dv-warn";
        warn.textContent = ws.name + ": " + ws.warning;
        statusEl.appendChild(warn);
      }
    }
  }

  function renderCommits() {
    commitsEl.innerHTML = "";
    document.getElementById("dv-commits-pane").classList.toggle("dv-pane--hidden", hideCommits);
    if (hideCommits) return;
    if (!payload || !payload.folders.length) {
      commitsEl.appendChild(emptyDiv("No workspace folders."));
      return;
    }
    const visible = payload.folders.filter((ws) => !ws.error && ws.commits.length);
    if (!visible.length) {
      commitsEl.appendChild(emptyDiv(payload.folders.some((ws) => ws.error)
        ? "No git data (see errors above)."
        : "No commits in range."));
      return;
    }
    if (multiRoot) {
      commitsEl.appendChild(renderMergedCommits(visible));
    } else {
      for (const ws of visible) commitsEl.appendChild(renderFolderSection(ws));
    }
  }

  function renderFolderSection(ws) {
    const section = document.createElement("section");
    section.className = "dv-ws";
    const head = document.createElement("div");
    head.className = "dv-ws-head";
    const name = document.createElement("span");
    name.className = "dv-ws-name";
    name.textContent = ws.name;
    const meta = document.createElement("span");
    meta.className = "dv-ws-meta";
    meta.textContent = (ws.branch || "?") + " \\u2022 " + (ws.baseLabel || "no base") + " \\u2022 " + ws.commits.length + " commits";
    head.appendChild(name);
    head.appendChild(meta);
    section.appendChild(head);
    if (grouperOn) {
      for (const group of ws.groups) {
        const key = "g|" + ws.folder + "|" + group.prefix;
        section.appendChild(renderGroupHead(key, group.prefix, group.commits.length));
        if (collapsedGroups.has(key)) continue;
        for (const commit of group.commits) section.appendChild(commitRow(ws, commit, false));
      }
    } else {
      for (const commit of ws.commits) section.appendChild(commitRow(ws, commit, false));
    }
    return section;
  }

  function renderMergedCommits(folders) {
    const container = document.createElement("section");
    container.className = "dv-ws";
    if (grouperOn) {
      // Merge per-folder groups by prefix so merged mode keeps grouping.
      const merged = [];
      const byPrefix = new Map();
      for (const ws of folders) {
        for (const group of ws.groups) {
          let bucket = byPrefix.get(group.prefix);
          if (!bucket) {
            bucket = { prefix: group.prefix, entries: [] };
            byPrefix.set(group.prefix, bucket);
            merged.push(bucket);
          }
          for (const commit of group.commits) bucket.entries.push({ ws: ws, commit: commit });
        }
      }
      for (const group of merged) {
        const key = "g|merged|" + group.prefix;
        container.appendChild(renderGroupHead(key, group.prefix, group.entries.length));
        if (collapsedGroups.has(key)) continue;
        for (const entry of group.entries) container.appendChild(commitRow(entry.ws, entry.commit, true));
      }
    } else {
      for (const ws of folders) {
        for (const commit of ws.commits) container.appendChild(commitRow(ws, commit, true));
      }
    }
    return container;
  }

  function renderGroupHead(key, prefix, count) {
    const head = document.createElement("div");
    head.className = "dv-group-head";
    const collapsed = collapsedGroups.has(key);
    head.appendChild(twistie(collapsed, collapsed ? "Show commits in this group" : "Hide commits in this group"));
    const label = document.createElement("span");
    label.textContent = prefix;
    const countEl = document.createElement("span");
    countEl.className = "dv-group-count";
    countEl.textContent = count + (count === 1 ? " commit" : " commits");
    head.appendChild(label);
    head.appendChild(countEl);
    head.addEventListener("click", () => {
      toggleSet(collapsedGroups, key);
      renderCommits();
    });
    return head;
  }

  function commitStats(commit) {
    const stats = document.createElement("span");
    const add = document.createElement("span");
    add.className = "dv-add";
    add.textContent = "+" + commit.additions;
    const del = document.createElement("span");
    del.className = "dv-del";
    del.textContent = "\\u2212" + commit.deletions;
    stats.appendChild(add);
    stats.appendChild(document.createTextNode(" "));
    stats.appendChild(del);
    return stats;
  }

  function commitRow(ws, commit, showFolder) {
    const row = document.createElement("div");
    row.className = "dv-commit";
    if (selected && selected.folder === ws.folder && selected.sha === commit.sha) {
      row.classList.add("dv-commit--selected");
    }
    const key = "c|" + ws.folder + "|" + commit.sha;
    const collapsed = collapsedCommits.has(key);
    const tw = twistie(collapsed, collapsed ? "Show commit details" : "Collapse commit to a single line");
    tw.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleSet(collapsedCommits, key);
      renderCommits();
    });
    row.appendChild(tw);
    const sha = document.createElement("span");
    sha.className = "dv-sha";
    sha.textContent = commit.shortSha;
    const subject = document.createElement("span");
    subject.className = "dv-subject";
    subject.textContent = commit.subject;
    subject.title = commit.subject;
    row.appendChild(sha);
    row.appendChild(subject);
    if (collapsed) {
      // Compact header: the stats stay visible so nothing hides silently;
      // chips, folder badge, and author/date only ride along expanded.
      row.appendChild(commitStats(commit));
      row.addEventListener("click", () => selectCommitLocal(ws.folder, commit.sha));
      return row;
    }
    for (const ref of commit.todoRefs) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "dv-chip";
      chip.textContent = ref.indexOf("workitem:") === 0
        ? "workitem " + ref.slice("workitem:".length)
        : "todo " + ref;
      chip.title = "Jump to " + ref;
      chip.addEventListener("click", (event) => {
        event.stopPropagation();
        vscode.postMessage({ type: "open-todo", todoId: ref });
      });
      row.appendChild(chip);
    }
    if (showFolder) {
      const badge = document.createElement("span");
      badge.className = "dv-folder-badge";
      badge.textContent = ws.name;
      row.appendChild(badge);
    }
    const meta = document.createElement("span");
    meta.className = "dv-commit-meta";
    meta.appendChild(commitStats(commit));
    const authorDate = document.createElement("span");
    authorDate.textContent = commit.author + " \\u2022 " + formatCommitDate(commit.date);
    meta.appendChild(authorDate);
    row.appendChild(meta);
    row.addEventListener("click", () => selectCommitLocal(ws.folder, commit.sha));
    return row;
  }

  function selectCommitLocal(folder, sha) {
    selected = { folder: folder, sha: sha };
    selectedFile = null;
    diffMsg = null;
    diffLoading = false;
    renderCommits();
    renderFiles();
    renderDelta();
    autoSelectFirstFile();
  }

  function autoSelectFirstFile() {
    const commit = selected && findCommit(selected.folder, selected.sha);
    if (commit && commit.files.length) requestFile(commit.files[0].path);
  }

  function requestFile(filePath) {
    if (!selected) return;
    selectedFile = filePath;
    diffMsg = null;
    diffLoading = true;
    vscode.postMessage({
      type: "select-file",
      folder: selected.folder,
      sha: selected.sha,
      path: filePath,
    });
    renderFiles();
    renderDelta();
  }

  function renderFiles() {
    filesEl.innerHTML = "";
    document.getElementById("dv-files-pane").classList.toggle("dv-pane--hidden", hideFiles);
    filesHeadEl.innerHTML = "";
    if (hideFiles) return;
    const commit = selected && findCommit(selected.folder, selected.sha);
    if (!commit) {
      filesHeadEl.textContent = "Files";
      filesEl.appendChild(emptyDiv("Select a commit to see its files."));
      return;
    }
    // The files list is collapsible per selected commit; the header keeps the
    // file count so a collapsed list never hides silently.
    const key = "f|" + selected.folder + "|" + selected.sha;
    const collapsed = collapsedFiles.has(key);
    const tw = twistie(collapsed, collapsed ? "Show files" : "Hide files");
    tw.addEventListener("click", () => {
      toggleSet(collapsedFiles, key);
      renderFiles();
    });
    filesHeadEl.appendChild(tw);
    const label = document.createElement("span");
    label.textContent = "Files \\u2014 " + commit.shortSha + " " + commit.subject;
    filesHeadEl.appendChild(label);
    const count = document.createElement("span");
    count.className = "dv-head-count";
    count.textContent = commit.files.length + (commit.files.length === 1 ? " file" : " files");
    filesHeadEl.appendChild(count);
    if (collapsed) return;
    if (!commit.files.length) {
      filesEl.appendChild(emptyDiv("No file changes (merge or empty commit)."));
      return;
    }
    for (const file of commit.files) {
      const row = document.createElement("div");
      row.className = "dv-file";
      if (selectedFile === file.path) row.classList.add("dv-file--selected");
      const chip = document.createElement("span");
      const letter = file.status.charAt(0);
      chip.className = "dv-status-chip dv-status-chip--" + letter;
      chip.textContent = letter;
      chip.title = file.status;
      const label = document.createElement("span");
      label.className = "dv-path";
      label.textContent = file.oldPath ? file.oldPath + " => " + file.path : file.path;
      label.title = label.textContent;
      const stats = document.createElement("span");
      stats.className = "dv-file-stats";
      if (file.binary) {
        stats.textContent = "binary";
      } else {
        const add = document.createElement("span");
        add.className = "dv-add";
        add.textContent = "+" + file.additions;
        const del = document.createElement("span");
        del.className = "dv-del";
        del.textContent = "\\u2212" + file.deletions;
        stats.appendChild(add);
        stats.appendChild(document.createTextNode(" "));
        stats.appendChild(del);
      }
      row.appendChild(chip);
      row.appendChild(label);
      row.appendChild(stats);
      row.addEventListener("click", () => requestFile(file.path));
      filesEl.appendChild(row);
    }
  }

  function renderDelta() {
    deltaEl.innerHTML = "";
    deltaHeadEl.innerHTML = "";
    if (!selected || !selectedFile) {
      deltaHeadEl.textContent = "Delta";
      deltaEl.appendChild(emptyDiv("Select a file to see its delta."));
      return;
    }
    // The diff block is collapsible per file; the header keeps the path plus
    // the +/- counts so a collapsed block never hides silently.
    const key = "d|" + selected.folder + "|" + selected.sha + "|" + selectedFile;
    const collapsed = collapsedDiffs.has(key);
    const tw = twistie(collapsed, collapsed ? "Show diff" : "Hide diff");
    tw.addEventListener("click", () => {
      toggleSet(collapsedDiffs, key);
      renderDelta();
    });
    deltaHeadEl.appendChild(tw);
    const pathLabel = document.createElement("span");
    pathLabel.className = "dv-delta-head-path";
    pathLabel.textContent = selectedFile;
    deltaHeadEl.appendChild(pathLabel);
    if (diffLoading) {
      deltaEl.appendChild(emptyDiv("Loading delta..."));
      return;
    }
    if (!diffMsg || diffMsg.folder !== selected.folder || diffMsg.sha !== selected.sha || diffMsg.path !== selectedFile) {
      deltaEl.appendChild(emptyDiv("No delta loaded."));
      return;
    }
    if (diffMsg.error) {
      const err = emptyDiv(diffMsg.error);
      err.classList.add("dv-err");
      deltaEl.appendChild(err);
      return;
    }
    if (!diffMsg.diff) {
      deltaEl.appendChild(emptyDiv("No textual delta for this file."));
      return;
    }
    let adds = 0;
    let dels = 0;
    for (const line of diffMsg.diff.split("\\n")) {
      if (line.charAt(0) === "+" && line.indexOf("+++") !== 0) adds++;
      else if (line.charAt(0) === "-" && line.indexOf("---") !== 0) dels++;
    }
    const count = document.createElement("span");
    count.className = "dv-head-count";
    const cAdd = document.createElement("span");
    cAdd.className = "dv-add";
    cAdd.textContent = "+" + adds;
    const cDel = document.createElement("span");
    cDel.className = "dv-del";
    cDel.textContent = "\\u2212" + dels;
    count.appendChild(cAdd);
    count.appendChild(document.createTextNode(" "));
    count.appendChild(cDel);
    deltaHeadEl.appendChild(count);
    if (collapsed) return;
    const pre = document.createElement("pre");
    pre.className = "dv-diff";
    // Line resolution for Ctrl/Cmd+click: added/context lines jump to the
    // new-side number, removed lines to the old-side number (the host clamps
    // it to the current file length), hunk headers to the hunk start.
    const openFolder = selected.folder;
    const openPath = diffMsg.path;
    let oldLine = 0;
    let newLine = 0;
    for (const line of diffMsg.diff.split("\\n")) {
      const div = document.createElement("div");
      let jumpLine = null;
      if (line.indexOf("diff ") === 0 || line.indexOf("index ") === 0 || line.indexOf("--- ") === 0 ||
          line.indexOf("+++ ") === 0 || line.indexOf("new file") === 0 || line.indexOf("deleted file") === 0 ||
          line.indexOf("rename ") === 0 || line.indexOf("similarity ") === 0) {
        div.className = "dv-diff-line--meta";
      } else if (line.indexOf("@@") === 0) {
        div.className = "dv-diff-line--hunk";
        const match = line.match(/^@@ -(\\d+)(?:,\\d+)? \\+(\\d+)(?:,\\d+)? @@/);
        if (match) {
          const oldStart = parseInt(match[1], 10);
          const newStart = parseInt(match[2], 10);
          oldLine = oldStart - 1;
          newLine = newStart - 1;
          jumpLine = newStart > 0 ? newStart : oldStart;
        }
      } else if (line.charAt(0) === "+") {
        div.className = "dv-diff-line--add";
        newLine++;
        jumpLine = newLine;
      } else if (line.charAt(0) === "-") {
        div.className = "dv-diff-line--del";
        oldLine++;
        jumpLine = oldLine;
      } else if (line.charAt(0) === " ") {
        oldLine++;
        newLine++;
        jumpLine = newLine;
      }
      if (jumpLine !== null && jumpLine > 0) {
        div.classList.add("dv-diff-line--clickable");
        div.title = modName + "+click to open " + openPath + " at line " + jumpLine;
        const lineAt = jumpLine;
        div.addEventListener("click", (event) => {
          if (!event.ctrlKey && !event.metaKey) return;
          if (event.button !== undefined && event.button !== 0) return;
          vscode.postMessage({ type: "open-file", folder: openFolder, path: openPath, line: lineAt });
        });
      }
      div.textContent = line;
      pre.appendChild(div);
    }
    deltaEl.appendChild(pre);
  }

  renderToolbar();
  applyLayout();
  renderAll();
  vscode.postMessage({ type: "ready" });
</script>
</body>
</html>`;
  }
}
