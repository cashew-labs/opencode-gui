import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import { OpenCodeService } from "./OpenCodeService";
import { OpenCodeViewProvider } from "./OpenCodeViewProvider";
import { SimpleChatViewProvider } from "./SimpleChatViewProvider";
import { QuestionViewProvider } from "./QuestionViewProvider";
import { TodoerViewProvider } from "./TodoerViewProvider";
import { DeltaViewProvider } from "./DeltaViewProvider";
import { QuestionGateHealthStatus } from "./questionGateHealth";
import { readCopilotRequests } from "./copilot-bridge";
import type { HostMessage, Question } from "./shared/messages";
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
  openTodoerSession,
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
  context.subscriptions.push(new QuestionGateHealthStatus(logger));

  // Create OpenCode service
  const openCodeService = new OpenCodeService();

  // Initialize OpenCode with workspace root
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  try {
    await openCodeService.initialize(workspaceRoot);
    logger.info("OpenCode service initialized successfully");
    // Re-initialize when opencode.serverUrl changes at runtime.
    context.subscriptions.push(openCodeService.watchServerUrlSetting());
  } catch (error) {
    logger.error("Failed to initialize OpenCode service", error);
  }

  // The primary chat tab uses the OpenCode SDK for true back-and-forth
  // sessions. QuestionGate is the sidecar retry/messageId tracker; it does
  // not replace the OpenCode session or response protocol.
  const provider = new OpenCodeViewProvider(
    context.extensionUri,
    openCodeService,
    context.globalState,
    context.globalStorageUri.fsPath,
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      OpenCodeViewProvider.viewType,
      provider
    )
  );

  // OpenCode-lite: the streamlined activity. Same SolidJS chat UI as the
  // chat tab, but the service runs with the lite timeout profile so
  // QuestionGate track/complete/event calls fail fast and partial responses
  // surface sooner.
  const liteProvider = new SimpleChatViewProvider(
    context.extensionUri,
    context.globalState,
    SimpleChatViewProvider.liteViewType,
    context.globalStorageUri.fsPath,
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      SimpleChatViewProvider.liteViewType,
      liteProvider
    ),
    vscode.commands.registerCommand("opencode.openLiteWindow", () => liteProvider.openPanel(true)),
  );

  // Questions sidebar view — dropdown of pending questions across
  // conversations with state icons, last-update times, and a
  // current-conversation filter.
  const questionProvider = new QuestionViewProvider(context.extensionUri, openCodeService);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(QuestionViewProvider.viewType, questionProvider),
    questionProvider
  );
  provider.setQuestionSink(questionProvider);

  // Delta sidebar view — per-workspace git history since the last push (or
  // since the live remote after a fetch), grouped by subject prefix, with
  // per-file deltas and todo chips that jump back into the Todoer view.
  // The openTodo hop focuses the Todoer view and expands the item.
  let todoerViewProviderRef: TodoerViewProvider | undefined;
  const deltaViewProvider = new DeltaViewProvider(context.extensionUri, {
    openTodo: async (itemId) => {
      await vscode.commands.executeCommand("opencode.todoerView.focus");
      todoerViewProviderRef?.openItem(itemId);
    },
  });
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(DeltaViewProvider.viewType, deltaViewProvider),
    vscode.commands.registerCommand("opencode.openDeltaWindow", () => deltaViewProvider.openPanel(true)),
    deltaViewProvider,
  );

  // Todoer sidebar view — a high-level dashboard of todo items across EVERY
  // workspace tracked under ~/.myTodoItems (current workspace first), with
  // per-item status chips, worker states, and updated times.
  const todoerViewProvider = new TodoerViewProvider(context.extensionUri, {
    sendHostMessage: (message) => provider.sendHostMessage(message),
    getTrackedState: (directory) => todoer.getState(directory),
    getTodoRefIndex: (folder) => deltaViewProvider.getTodoRefIndex(folder),
    openDelta: ({ folder, sha }) => deltaViewProvider.selectCommit(folder, sha),
  });
  todoerViewProviderRef = todoerViewProvider;
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(TodoerViewProvider.viewType, todoerViewProvider),
    todoerViewProvider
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
      // The lean chat tab has no editor-selection inbox, so focus the view and
      // surface the selection in the notification bar for manual paste.
      void message;
      const label = selection.isEmpty
        ? filePath
        : `${filePath}:${selection.start.line + 1}-${selection.end.line + 1}`;
      void vscode.window.showInformationMessage(`OpenCode: selection ${label} — paste into the chat.`);
    }
  );

  context.subscriptions.push(addSelectionDisposable);

  // First-class "new conversation" action: focus the chat view and ask the
  // webview to reset the composer/queue/in-flight state up front and create
  // a fresh session. sendHostMessage buffers until the webview is ready, so
  // this works even when the view has not been resolved yet.
  const newConversationDisposable = vscode.commands.registerCommand(
    "opencode.newConversation",
    async () => {
      await vscode.commands.executeCommand("opencode.chatView.focus");
      provider.requestNewConversation();
    }
  );
  context.subscriptions.push(newConversationDisposable);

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
      if (!dir) {
        questionProvider.setCopilotQuestions([], []);
        provider.sendHostMessage({ type: "mcp-questions", questions: [] });
        return;
      }
      const staleAfterMs = vscode.workspace.getConfiguration("opencode").get<number>("staleAfterMs", 600000);
      const result = readCopilotRequests(dir, staleAfterMs);
      questionProvider.setCopilotQuestions(result.questions, result.sessions);
      // Forward to the chat webview so inline question cards (Questions
      // section disabled) can show and resolve copilot-bridge questions.
      provider.sendHostMessage({ type: "mcp-questions", questions: result.questions });
    } catch {
      // Non-fatal: bridge directory may not exist yet.
    }

    // Host-side poll of the OpenCode server for pending runtime questions
    // (the `question` tool): the Questions pane, badge, and notification
    // cover them even when no chat webview is forwarding SSE state. Merged
    // with whatever the webview forwarded so neither source loses entries.
    const client = openCodeService.getClient();
    if (client?.question?.list) {
      void client
        .question.list()
        .then((res) => {
          const list = Array.isArray(res?.data) ? res.data : [];
          const merged = new Map<string, Question>();
          for (const q of list) {
            merged.set(q.id, {
              id: q.id,
              sessionID: q.sessionID,
              questions: q.questions,
              tool: q.tool,
            });
          }
          for (const [id, q] of questionProvider.getOpenCodeQuestions()) {
            if (!merged.has(id)) merged.set(id, q);
          }
          questionProvider.setOpenCodeQuestions(merged);
        })
        .catch((error: unknown) => {
          logger.info(
            `[questions] runtime poll failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }
  }, 1500);
  bridgeTimer.unref();
  context.subscriptions.push(new vscode.Disposable(() => clearInterval(bridgeTimer)));

  // Cleanup on deactivation
  context.subscriptions.push(openCodeService);

  // --- Todoer system ---
  const todoer = new TodoerManager(context, openCodeService, provider);
  context.subscriptions.push(todoer);
  // Push Todoer view updates whenever the manager refreshes a workspace
  // state (items.json watcher, worker classification, status-bar refreshes).
  context.subscriptions.push(todoer.onTodoerStateChanged(() => todoerViewProvider.refresh()));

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
    /**
     * The chat view provider, used by the panel's "Open session" jump to
     * push a select-session HostMessage once the view is focused.
     */
    private chatProvider: { sendHostMessage(message: HostMessage): void },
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
      vscode.commands.registerCommand("opencode.addTodo", (args?: { title?: string; details?: string }) =>
        this.addTodo(args)),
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
      this.notifyTodoerStateChanged(directory);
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
      this.notifyTodoerStateChanged(directory);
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
      this.notifyTodoerStateChanged(directory);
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

  /**
   * Persist a todo item into the workspace's items.json through the same
   * write path the Todoer system uses (addTodoItem). Callers can pass
   * { title, details } directly (e.g. from a session via executeCommand);
   * without arguments the command prompts for them. This is the real
   * "record a todo" path — items recorded only in conversation text are
   * invisible to todo processing.
   */
  private async addTodo(args?: { title?: string; details?: string }) {
    const dir = this.boundDir;
    if (!dir) {
      void vscode.window.showWarningMessage("OpenCode: open a workspace folder first.");
      return;
    }
    this.initializeTodoer(dir);
    const workspace = this.todoerWorkspaces.get(dir);
    if (!workspace) return;
    try {
      const title =
        args?.title?.trim() ||
        (await vscode.window.showInputBox({
          prompt: "Todo title",
          placeHolder: "What needs doing?",
          ignoreFocusOut: true,
        }));
      if (!title) return;
      const details =
        args?.details?.trim() ||
        (await vscode.window.showInputBox({
          prompt: "Details (optional) — spec, root cause, references",
          ignoreFocusOut: true,
        })) ||
        "";
      const item = addTodoItem(workspace, dir, title, details);
      this.refreshTodoerState(dir, true);
      const open = "Open Todoer";
      void vscode.window
        .showInformationMessage(`Todoer: added "${item.title}" (${item.id})`, open)
        .then((choice) => {
          if (choice === open) this.openTodoerWindow();
        });
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      void vscode.window.showErrorMessage(`OpenCode: could not add todo — ${message}`);
    }
  }

  private openTodoerWindow() {
    const dir = this.boundDir;
    if (!dir) {
      void vscode.window.showWarningMessage("OpenCode: open a workspace folder first.");
      return;
    }
    this.initializeTodoer(dir);
    // Open a webview panel showing the todoer state as expandable cards.
    const panel = vscode.window.createWebviewPanel(
      "opencode.todoer",
      "OpenCode Todoer",
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    const push = () => {
      const state = this.todoerStates.get(dir);
      const workspace = this.todoerWorkspaces.get(dir);
      panel.webview.html = this.renderTodoerHtml(state, dir, workspace);
    };
    push();
    // Keep the panel live while its state changes (items.json watcher,
    // worker classification, status-bar refreshes).
    const refreshDisposable = this.onTodoerStateChanged((changedDir) => {
      if (changedDir === dir && panel.visible) push();
    });
    panel.webview.onDidReceiveMessage(async (message: { type?: string; sessionID?: string; itemId?: string }) => {
      if (message?.type === "open-session" && message.sessionID) {
        // Jump-to-session: focus the chat view and push the selection to its
        // webview so the conversation actually switches.
        await openTodoerSession(message.sessionID, {
          focusChatView: async () => {
            await vscode.commands.executeCommand("opencode.chatView.focus");
          },
          sendSelectSession: (sessionId) =>
            this.chatProvider.sendHostMessage({ type: "select-session", sessionId }),
        });
      } else if (message?.type === "open-log" && message.itemId) {
        const workspace = this.todoerWorkspaces.get(dir);
        if (!workspace) return;
        const safeId = message.itemId.replace(/[^a-zA-Z0-9_-]/g, "_");
        const logFile = path.join(workspace.logsDirectory, `${safeId}.jsonl`);
        if (!fs.existsSync(logFile)) {
          appendTodoLog(workspace, message.itemId, { type: "log-created", at: Date.now() });
        }
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(logFile));
        await vscode.window.showTextDocument(document, { preview: false });
      }
    });
    panel.onDidDispose(() => {
      refreshDisposable.dispose();
      // allow re-open
    });
  }

  /** Listeners notified whenever a workspace's todoer state is refreshed. */
  private todoerStateListeners = new Set<(directory: string) => void>();

  /** Subscribe to workspace todoer state changes (items, workers, errors). */
  onTodoerStateChanged(listener: (directory: string) => void): vscode.Disposable {
    this.todoerStateListeners.add(listener);
    return new vscode.Disposable(() => this.todoerStateListeners.delete(listener));
  }

  /**
   * Classified todoer state for a workspace directory, when the manager
   * tracks it (current workspace folders). Used by the Todoer sidebar view
   * to reuse session-lookup worker classification for tracked workspaces.
   */
  getState(directory: string): TodoerState | undefined {
    return this.todoerStates.get(path.resolve(directory));
  }

  private notifyTodoerStateChanged(directory: string) {
    for (const listener of this.todoerStateListeners) {
      try {
        listener(directory);
      } catch {
        /* listener errors must not break the refresh */
      }
    }
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  private renderTodoerHtml(
    state: TodoerState | undefined,
    directory: string,
    workspace?: TodoerWorkspace,
  ): string {
    const items = state?.items ?? [];
    const workers = state?.workers ?? [];
    const workerByItem = new Map(workers.map((w) => [w.itemID, w]));
    const itemById = new Map(items.map((i) => [i.id, i]));

    const statusClass = (status: string) =>
      status === "done" || status === "canceled" || status === "obsolete"
        ? "card--done"
        : status === "inProgress"
          ? "card--active"
          : status === "blocked"
            ? "card--blocked"
            : "card--open";

    const workerReason = (w: (typeof workers)[number]): string => {
      switch (w.status) {
        case "dead":
          return `worker dead — ${w.reason}`;
        case "hung":
          return `worker hung — ${w.reason}`;
        case "idle":
          return `worker idle — ${w.reason}`;
        default:
          return w.checkInStatus === "stale"
            ? `worker overdue (last check-in ${Math.round((state!.now - (w.lastCheckInAt ?? w.startedAt)) / 60000)}m ago)`
            : `worker running${w.checkInMessage ? ` — ${w.checkInMessage}` : ""}`;
      }
    };

    const renderCard = (item: (typeof items)[number], isDependent: boolean): string => {
      const worker = workerByItem.get(item.id);
      const depNames = item.dependsOn
        .map((id) => itemById.get(id)?.title ?? id)
        .join(", ");
      const blockedBy = item.dependsOn.filter(
        (id) => {
          const dep = itemById.get(id);
          return dep && dep.status !== "done";
        },
      );
      const idleReason =
        worker
          ? workerReason(worker)
          : blockedBy.length > 0
            ? `blocked by: ${blockedBy.map((id) => itemById.get(id)?.title ?? id).join(", ")}`
            : item.status === "done"
              ? "completed"
              : item.status === "canceled"
                ? "canceled"
                : item.status === "obsolete"
                  ? "obsolete"
                  : item.status === "open"
                    ? "waiting for a free worker slot"
                    : "";
      const logTail = workspace
        ? readTodoLogTail(workspace, item.id, 6)
            .map((line) => {
              try {
                const row = JSON.parse(line) as Record<string, unknown>;
                const at = typeof row.at === "number" ? new Date(row.at).toLocaleTimeString() : "";
                const text =
                  typeof row.text === "string"
                    ? row.text
                    : typeof row.status === "string"
                      ? `status → ${row.status}`
                      : typeof row.type === "string"
                        ? row.type
                        : line.slice(0, 120);
                return `<li><span class="log-time">${this.escapeHtml(at)}</span> ${this.escapeHtml(String(text))}</li>`;
              } catch {
                return `<li>${this.escapeHtml(line.slice(0, 160))}</li>`;
              }
            })
            .join("")
        : "";

      return `
      <div class="card ${statusClass(item.status)} ${isDependent ? "card--dependent" : ""}" data-item="${this.escapeHtml(item.id)}">
        <button class="card-header" onclick="toggleCard('${this.escapeHtml(item.id)}')">
          <span class="card-toggle">▸</span>
          <span class="card-status">${this.escapeHtml(item.status)}</span>
          <span class="card-title">${this.escapeHtml(item.title)}</span>
          <span class="card-id">${this.escapeHtml(item.id)}</span>
        </button>
        <div class="card-body" id="body-${this.escapeHtml(item.id)}" hidden>
          ${item.details ? `<p class="card-details">${this.escapeHtml(item.details)}</p>` : ""}
          ${depNames ? `<p class="card-meta">depends on: ${this.escapeHtml(depNames)}</p>` : ""}
          ${worker ? `<p class="card-meta">worker session: <code>${this.escapeHtml(worker.sessionID)}</code> (attempt ${worker.attempt})</p>` : ""}
          ${idleReason ? `<p class="card-reason">${this.escapeHtml(idleReason)}</p>` : ""}
          ${logTail ? `<ul class="card-log">${logTail}</ul>` : ""}
          <div class="card-actions">
            ${worker ? `<button onclick="openSession('${this.escapeHtml(worker.sessionID)}')">Open session</button>` : ""}
            <button onclick="openLog('${this.escapeHtml(item.id)}')">Open log</button>
          </div>
        </div>
      </div>`;
    };

    // Root cards first; dependents render as sibling child cards (indented,
    // outside the parent body) so per-card QuestionGate logs can stream in
    // near-realtime later without nesting inside the parent.
    const dependentIds = new Set<string>();
    for (const item of items) {
      for (const dep of item.dependsOn) {
        if (itemById.has(dep)) dependentIds.add(item.id);
      }
    }
    const roots = items.filter((i) => !dependentIds.has(i.id));
    const childrenOf = new Map<string, typeof items>();
    for (const item of items) {
      if (!dependentIds.has(item.id)) continue;
      for (const dep of item.dependsOn) {
        const list = childrenOf.get(dep) ?? [];
        list.push(item);
        childrenOf.set(dep, list);
      }
    }
    const renderedRoots = roots
      .map(
        (root) =>
          renderCard(root, false) +
          (childrenOf.get(root.id) ?? [])
            .map((child) => renderCard(child, true))
            .join(""),
      )
      .join("");
    // Items that are dependents of unknown ids still render as roots.
    const orphans = items.filter(
      (i) => dependentIds.has(i.id) && !roots.some((r) => childrenOf.get(r.id)?.includes(i)),
    );
    const orphanCards = orphans.map((i) => renderCard(i, true)).join("");

    const workerRows = workers
      .map(
        (w) =>
          `<tr><td>${this.escapeHtml(w.itemID)}</td><td><code>${this.escapeHtml(w.sessionID.slice(0, 12))}</code></td><td>${this.escapeHtml(w.status)}</td><td>${this.escapeHtml(w.reason)}</td></tr>`,
      )
      .join("\n");

    return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>Todoer</title>
<style>
body{font-family:var(--vscode-font-family);padding:1em;color:var(--vscode-foreground);background:var(--vscode-editor-background)}
h1{font-size:1.2em}
.card{border:1px solid var(--vscode-panel-border);border-radius:6px;margin:8px 0;background:var(--vscode-editor-background)}
.card--dependent{margin-left:28px;border-left:3px solid var(--vscode-button-background)}
.card--done{opacity:0.65}
.card--active{border-color:var(--vscode-charts-blue,var(--vscode-button-background))}
.card--blocked{border-color:var(--vscode-editorWarning-foreground,#b58900)}
.card-header{display:flex;align-items:center;gap:8px;width:100%;padding:8px 10px;background:transparent;border:none;color:inherit;font:inherit;cursor:pointer;text-align:left}
.card-header:hover{background:var(--vscode-list-hoverBackground)}
.card-toggle{flex-shrink:0;transition:transform 0.15s}
.card.open .card-toggle{transform:rotate(90deg)}
.card-status{flex-shrink:0;font-size:0.75em;font-weight:700;text-transform:uppercase;padding:2px 6px;border-radius:8px;border:1px solid var(--vscode-panel-border)}
.card--done .card-status{color:var(--vscode-charts-green,var(--vscode-terminal-ansiGreen))}
.card--active .card-status{color:var(--vscode-charts-blue,var(--vscode-button-background))}
.card--blocked .card-status{color:var(--vscode-editorWarning-foreground,#b58900)}
.card-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.card-id{flex-shrink:0;font-size:0.7em;opacity:0.5;font-family:var(--vscode-editor-font-family)}
.card-body{padding:4px 12px 10px 28px;border-top:1px solid var(--vscode-panel-border)}
.card-details{margin:6px 0;white-space:pre-wrap}
.card-meta{margin:4px 0;font-size:0.85em;opacity:0.8}
.card-reason{margin:4px 0;font-size:0.85em;color:var(--vscode-editorWarning-foreground,#b58900)}
.card-log{margin:6px 0;padding:6px 10px;list-style:none;background:var(--vscode-textCodeBlock-background);border-radius:4px;font-family:var(--vscode-editor-font-family);font-size:0.8em;max-height:160px;overflow-y:auto}
.card-log .log-time{opacity:0.6;margin-right:6px}
.card-actions{display:flex;gap:8px;margin-top:8px}
.card-actions button{padding:3px 10px;font:inherit;font-size:0.85em;cursor:pointer;border:1px solid var(--vscode-button-border,transparent);border-radius:4px;background:var(--vscode-button-secondaryBackground,var(--vscode-list-hoverBackground));color:var(--vscode-button-secondaryForeground,var(--vscode-foreground))}
.card-actions button:hover{background:var(--vscode-list-hoverBackground)}
table{border-collapse:collapse;width:100%;margin-top:8px}
th,td{border:1px solid var(--vscode-panel-border);padding:4px 8px;text-align:left}
th{background:var(--vscode-editor-background)}
h2{margin-top:1.5em;font-size:1em}
</style>
</head><body>
<h1>Todoer — ${this.escapeHtml(directory)}</h1>
${state?.error ? `<p style="color:var(--vscode-errorForeground)">${this.escapeHtml(state.error)}</p>` : ""}
<h2>Items (${items.length})</h2>
${renderedRoots || orphanCards || "<p>No items</p>"}
<h2>Workers (${workers.length})</h2>
<table><tr><th>Item</th><th>Session</th><th>Status</th><th>Reason</th></tr>${workerRows || "<tr><td colspan=4>No workers</td></tr>"}</table>
<script>
const vscodeApi = acquireVsCodeApi();
function toggleCard(id) {
  const card = document.querySelector('[data-item="' + CSS.escape(id) + '"]');
  const body = document.getElementById('body-' + id);
  if (!card || !body) return;
  const open = !body.hidden;
  body.hidden = open;
  card.classList.toggle('open', !open);
}
function openSession(sessionID) {
  vscodeApi.postMessage({ type: 'open-session', sessionID });
}
function openLog(itemId) {
  vscodeApi.postMessage({ type: 'open-log', itemId });
}
</script>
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
