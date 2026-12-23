import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import { OpenCodeService } from "./OpenCodeService";
import { OpenCodeViewProvider } from "./OpenCodeViewProvider";
import { QuestionViewProvider } from "./QuestionViewProvider";
import type { HostMessage } from "./shared/messages";
import { registerPlugin, deregisterPlugin } from "./plugin-install";
import { searchWorkItems, createWorkItem, WorkItem } from "./workitems";
import { prepareWorkItemWorktree } from "./worktree";
import {
  addTodoItem,
  addTodoReference,
  appendTodoLog,
  assignTodoWorker,
  CHECK_IN_STALE_MS,
  classifyWorkers,
  linkTodoWorkItem,
  nextReadyTodo,
  openTodoerCommand,
  prepareTodoer,
  readTodoLogTail,
  readTodoerReport,
  readTodoerState,
  recordTodoerRunAttempt,
  todoerRunAlreadyAttempted,
  todoerWorkSignature,
  updateTodoStatus,
  TodoerWorkspace,
  WorkerSessionLookup,
} from "./todoer";
import type { TodoerState, GateQuestion, OcQuestionInfo } from "./types";

let logger: vscode.LogOutputChannel;

export function getLogger(): vscode.LogOutputChannel {
  return logger;
}

export async function activate(context: vscode.ExtensionContext) {
  // Create log channel - VSCode manages file location and timestamps automatically
  logger = vscode.window.createOutputChannel("OpenCode", { log: true });
  context.subscriptions.push(logger);

  logger.info("OpenCode extension activated", {
    timestamp: new Date().toISOString(),
    workspaceFolder: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    extensionPath: context.extensionPath,
  });

  // Create OpenCode service
  const openCodeService = new OpenCodeService();

  // Initialize OpenCode with workspace root
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  try {
    await openCodeService.initialize(workspaceRoot);
    logger.info("OpenCode service initialized successfully");
  } catch (error) {
    logger.error("Failed to initialize OpenCode service", error);
  }

  const provider = new OpenCodeViewProvider(
    context.extensionUri,
    openCodeService,
    context.globalState,
    context.globalStorageUri.fsPath
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      OpenCodeViewProvider.viewType,
      provider
    )
  );

  // Questions sidebar view — dropdown of pending questions across
  // conversations with state icons, last-update times, and a
  // current-conversation filter. The chat webview forwards its question
  // state (and current session) through the sink below.
  const questionProvider = new QuestionViewProvider(context.extensionUri, openCodeService);
  provider.setQuestionSink(questionProvider);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(QuestionViewProvider.viewType, questionProvider),
    questionProvider
  );

  const addSelectionDisposable = vscode.commands.registerCommand(
    "opencode.addSelectionToPrompt",
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showInformationMessage("OpenCode: No active editor selection.");
        return;
      }

      const document = editor.document;
      const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
      const filePath = workspaceFolder
        ? vscode.workspace.asRelativePath(document.uri)
        : document.uri.fsPath;
      const fileUrl = document.uri.toString();

      const selection = editor.selection;
      const message: HostMessage = {
        type: "editor-selection",
        filePath,
        fileUrl,
        selection: selection.isEmpty
          ? undefined
          : {
              startLine: selection.start.line + 1,
              endLine: selection.end.line + 1,
            },
      };

      await vscode.commands.executeCommand("workbench.view.extension.opencode");
      provider.sendHostMessage(message);
    }
  );

  context.subscriptions.push(addSelectionDisposable);

  // Register the MCP server definition provider so Copilot and other
  // extension-host MCP clients can discover the opencode_ask tool.
  if (vscode.lm?.registerMcpServerDefinitionProvider && vscode.McpStdioServerDefinition) {
    context.subscriptions.push(
      vscode.lm.registerMcpServerDefinitionProvider("opencode.mcp", {
        provideMcpServerDefinitions: () => [
          new vscode.McpStdioServerDefinition(
            "OpenCode",
            process.execPath,
            [path.join(context.extensionPath, "dist", "mcp-server.js")],
            { ELECTRON_RUN_AS_NODE: "1" },
            "1"
          )
        ]
      })
    );
    logger.info("MCP server definition provider registered");
  }

  // Poll the copilot-bridge filesystem for pending MCP questions and push
  // them to the chat webview (inline questions) and the Questions sidebar
  // view (dropdown). Always sends — including empty arrays — so resolved
  // questions disappear from both surfaces.
  const bridgeTimer = setInterval(() => {
    try {
      const dir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!dir) return;
      const { readCopilotRequests } = require("./copilot-bridge");
      const staleAfterMs = vscode.workspace.getConfiguration("opencode").get<number>("staleAfterMs", 600000);
      const result = readCopilotRequests(dir, staleAfterMs);
      provider.sendHostMessage({
        type: "mcp-questions",
        questions: result.questions,
      } as HostMessage);
      questionProvider.setCopilotQuestions(result.questions, result.sessions);
    } catch {
      // Non-fatal: bridge directory may not exist yet.
    }
  }, 1500);
  bridgeTimer.unref();
  context.subscriptions.push(new vscode.Disposable(() => clearInterval(bridgeTimer)));

  // Cleanup on deactivation
  context.subscriptions.push(openCodeService);

  // --- Todoer system ---
  const todoer = new TodoerManager(context, openCodeService);
  context.subscriptions.push(todoer);

  logger.info("OpenCode webview provider registered");
}

// ---------------------------------------------------------------------------
// Todoer manager — workspace task tracking, worker sessions, status bar
// ---------------------------------------------------------------------------

class TodoerManager implements vscode.Disposable {
  private todoerWorkspaces = new Map<string, TodoerWorkspace>();
  private todoerStates = new Map<string, TodoerState>();
  private todoerWatchers = new Map<string, fs.FSWatcher>();
  private todoerStarting = new Set<string>();
  private todoerFailedStarts = new Map<string, { signature: string; retryAt: number }>();
  private todoerAgentWarnings = new Set<string>();
  private todoerAgentCheckAt = new Map<string, number>();
  private todoerMissingWorkItem = new Map<string, string>();
  private todoerWorkerAlerts = new Map<string, Set<string>>();
  private todoerClassifying = new Set<string>();
  private statusItem: vscode.StatusBarItem;
  private checkInTimer: NodeJS.Timeout | undefined;
  private disposed = false;

  constructor(
    private context: vscode.ExtensionContext,
    private openCodeService: OpenCodeService,
  ) {
    this.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -99);
    this.statusItem.command = "opencode.openTodoerWindow";
    this.statusItem.tooltip = "Todoer: click to open workspace tasks";
    this.statusItem.hide();
    context.subscriptions.push(this.statusItem);

    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      this.initializeTodoer(folder.uri.fsPath);
    }

    context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.onWorkspaceFoldersChanged()),
      vscode.commands.registerCommand("opencode.openTodoerWindow", () => this.openTodoerWindow()),
      vscode.commands.registerCommand("opencode.openTodoerChat", () => this.openTodoerChat()),
      vscode.commands.registerCommand("opencode.searchWorkItems", () => this.searchWorkItems()),
      vscode.commands.registerCommand("opencode.registerPlugin", () => this.runPluginAction(registerPlugin)),
      vscode.commands.registerCommand("opencode.deregisterPlugin", () => this.runPluginAction(deregisterPlugin)),
    );

    this.checkInTimer = setInterval(() => {
      for (const [directory, state] of this.todoerStates) {
        if (state.workers.length) {
          this.refreshTodoerState(directory);
        }
      }
    }, 30000);
    this.checkInTimer.unref();
  }

  private get boundDir(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  private initializeTodoer(directory: string) {
    try {
      const workspace = prepareTodoer(this.context.extensionPath, directory);
      this.todoerWorkspaces.set(directory, workspace);
      this.refreshTodoerState(directory);
      if (!this.todoerWatchers.has(directory)) {
        const watcher = fs.watch(workspace.itemsFile, () => {
          this.refreshTodoerState(directory, true);
        });
        this.todoerWatchers.set(directory, watcher);
      }
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      logger.warn(`Todoer could not prepare workspace: ${message}`);
    }
  }

  private onWorkspaceFoldersChanged() {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const currentDirectories = new Set(folders.map((f) => f.uri.fsPath));
    for (const [directory] of this.todoerWorkspaces) {
      if (currentDirectories.has(directory)) continue;
      this.todoerWorkspaces.delete(directory);
      this.todoerStates.delete(directory);
      this.todoerWatchers.get(directory)?.close();
      this.todoerWatchers.delete(directory);
    }
    for (const folder of folders) {
      this.initializeTodoer(folder.uri.fsPath);
    }
  }

  private refreshTodoerState(directory: string, notify = false) {
    const workspace = this.todoerWorkspaces.get(directory);
    if (!workspace) return;
    try {
      const previous = this.todoerStates.get(directory);
      const state = readTodoerState(workspace, directory);
      this.todoerStates.set(directory, state);
      if (directory === this.boundDir) {
        this.updateStatus(state);
      }
      const nextReady = nextReadyTodo(state);
      const previousReady = previous ? nextReadyTodo(previous) : undefined;
      if (notify && nextReady && nextReady.id !== previousReady?.id) {
        const open = "Open Todoer";
        void vscode.window
          .showInformationMessage(`Todoer: new work is ready — ${nextReady.title}`, open)
          .then((choice) => {
            if (choice === open) this.openTodoerWindow();
          });
      }
      void this.classifyTodoerWorkers(directory);
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      const previous = this.todoerStates.get(directory);
      const state: TodoerState = previous
        ? { ...previous, error: message, now: Date.now() }
        : { workspace: path.resolve(directory), items: [], workers: [], error: message, now: Date.now() };
      this.todoerStates.set(directory, state);
      if (directory === this.boundDir) {
        this.updateStatus(state);
      }
    }
  }

  private async classifyTodoerWorkers(directory: string) {
    if (this.todoerClassifying.has(directory)) return;
    const workspace = this.todoerWorkspaces.get(directory);
    const current = this.todoerStates.get(directory);
    if (!workspace || !current || current.workers.length === 0) return;
    this.todoerClassifying.add(directory);
    try {
      const classified = await classifyWorkers(current, this.workerSessionLookup(directory));
      const latest = this.todoerStates.get(directory);
      if (!latest || latest.now < current.now) return;
      const changed = classified.workers.some((worker, index) => {
        const before = latest.workers[index];
        return !before || before.status !== worker.status || before.reason !== worker.reason;
      });
      if (!changed) return;
      this.todoerStates.set(directory, classified);
      if (directory === this.boundDir) {
        this.updateStatus(classified);
      }
      await this.raiseWorkerAlerts(directory, latest, classified);
    } catch {
      /* classification is best-effort */
    } finally {
      this.todoerClassifying.delete(directory);
    }
  }

  private workerSessionLookup(directory: string): WorkerSessionLookup {
    return async (sessionID) => {
      try {
        const result = await this.openCodeService.getClient()?.session.get({ sessionID });
        if (!result?.data) return { exists: false, busy: false };
        return { exists: true, busy: false, title: result.data.title };
      } catch {
        return undefined;
      }
    };
  }

  private async raiseWorkerAlerts(directory: string, _previous: TodoerState, next: TodoerState) {
    let alerted = this.todoerWorkerAlerts.get(directory);
    if (!alerted) {
      alerted = new Set<string>();
      this.todoerWorkerAlerts.set(directory, alerted);
    }
    for (const worker of next.workers) {
      if (worker.status !== "dead" && worker.status !== "hung") continue;
      const key = `${worker.itemID}:${worker.sessionID}`;
      if (alerted.has(key)) continue;
      alerted.add(key);
      const item = next.items.find((c) => c.id === worker.itemID);
      if (!item) continue;
      void vscode.window.showWarningMessage(
        `Todoer worker for "${item.title}" is ${worker.status} — ${worker.reason}`
      );
    }
  }

  private updateStatus(state: TodoerState) {
    const open = state.items.filter((i) => i.status === "open").length;
    const active = state.workers.length;
    const failed = state.workers.filter((w) => w.status === "dead" || w.status === "hung").length;
    const stale = state.workers.filter((w) => w.checkInStatus === "stale").length;
    this.statusItem.text = state.error
      ? "$(warning) Todoer error"
      : failed > 0
        ? `$(warning) Todoer ${failed} worker${failed === 1 ? "" : "s"} failed`
        : stale > 0
          ? `$(warning) Todoer ${stale} overdue`
          : active > 0
            ? `$(checklist) Todoer ${active} worker${active === 1 ? "" : "s"} · ${open} open`
            : `$(checklist) Todoer idle · ${open} open`;
    this.statusItem.tooltip = state.error ?? "Todoer: click to open workspace tasks";
    this.statusItem.show();
  }

  private openTodoerWindow() {
    const dir = this.boundDir;
    if (!dir) {
      void vscode.window.showWarningMessage("OpenCode: open a workspace folder first.");
      return;
    }
    this.initializeTodoer(dir);
    // Open a simple webview panel showing the todoer state
    const panel = vscode.window.createWebviewPanel(
      "opencode.todoer",
      "OpenCode Todoer",
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    const state = this.todoerStates.get(dir);
    panel.webview.html = this.renderTodoerHtml(state, dir);
    panel.onDidDispose(() => {
      // allow re-open
    });
  }

  private renderTodoerHtml(state: TodoerState | undefined, directory: string): string {
    const items = state?.items ?? [];
    const workers = state?.workers ?? [];
    const rows = items
      .map(
        (item) =>
          `<tr><td>${item.id}</td><td>${item.title}</td><td>${item.status}</td><td>${item.dependsOn.join(", ")}</td></tr>`,
      )
      .join("\n");
    const workerRows = workers
      .map(
        (w) =>
          `<tr><td>${w.itemID}</td><td>${w.sessionID.slice(0, 12)}</td><td>${w.status}</td><td>${w.reason}</td></tr>`,
      )
      .join("\n");
    return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>Todoer</title>
<style>body{font-family:var(--vscode-font-family);padding:1em}table{border-collapse:collapse;width:100%}th,td{border:1px solid var(--vscode-panel-border);padding:4px 8px;text-align:left}th{background:var(--vscode-editor-background)}h2{margin-top:1.5em}</style>
</head><body>
<h1>Todoer — ${directory}</h1>
${state?.error ? `<p style="color:red">${state.error}</p>` : ""}
<h2>Items (${items.length})</h2>
<table><tr><th>ID</th><th>Title</th><th>Status</th><th>Depends On</th></tr>${rows || "<tr><td colspan=4>No items</td></tr>"}</table>
<h2>Workers (${workers.length})</h2>
<table><tr><th>Item</th><th>Session</th><th>Status</th><th>Reason</th></tr>${workerRows || "<tr><td colspan=4>No workers</td></tr>"}</table>
</body></html>`;
  }

  private openTodoerChat() {
    const dir = this.boundDir;
    if (!dir) {
      void vscode.window.showWarningMessage("OpenCode: open a workspace folder first.");
      return;
    }
    const terminal = vscode.window.createTerminal({
      name: `Todoer — ${path.basename(dir)}`,
      cwd: dir,
    });
    terminal.show();
    terminal.sendText(openTodoerCommand());
  }

  private async searchWorkItems() {
    try {
      const query = await vscode.window.showInputBox({ prompt: "Search Azure DevOps by title or work item ID" });
      if (query === undefined) return;
      const items = await searchWorkItems(query);
      const selected = await vscode.window.showQuickPick(
        items.map((item) => ({
          label: `#${item.id} ${item.title}`,
          description: `${item.type} · ${item.state}`,
          item,
        })),
        { placeHolder: items.length ? "Select a work item to open it" : "No work items found" },
      );
      if (selected) await vscode.env.openExternal(vscode.Uri.parse(selected.item.url));
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      void vscode.window.showErrorMessage(`Azure DevOps search failed: ${message}`);
    }
  }

  private runPluginAction(fn: (extensionPath: string) => { ok: boolean; message: string }) {
    const result = fn(this.context.extensionPath);
    if (result.ok) {
      void vscode.window.showInformationMessage(result.message);
    } else {
      void vscode.window.showWarningMessage(result.message);
    }
  }

  dispose() {
    this.disposed = true;
    if (this.checkInTimer) clearInterval(this.checkInTimer);
    for (const watcher of this.todoerWatchers.values()) watcher.close();
    this.todoerWatchers.clear();
    this.todoerWorkspaces.clear();
    this.todoerStates.clear();
  }
}

export async function deactivate() {
  logger?.info("OpenCode extension deactivated");
  // Stop the shared OpenCode server process if we own it.
  await OpenCodeService.stopServer();
}
