import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { execFile } from "child_process";
import { getLogger } from "./extension";
import {
  SimpleChatService,
  type SimpleChatHostMessage,
  type SimpleChatWebviewMessage,
  type ChatMode,
} from "./SimpleChatService";
import {
  createHttpClient,
  createFsHost,
  createProcessHost,
  createHashHost,
  createPathHost,
} from "./simpleChatHost";
import { callMcpTool, listMcpServers, resolveMcpDefinition } from "./simpleChatMcp";

/**
 * Webview host for the lean Copilot-style chat tab (opencode.chatView).
 *
 * All logic lives in {@link SimpleChatService}; this class only wires the
 * webview, persistence, file access, and image handling.
 *
 * Standalone mode: when the webview is loaded outside VS Code (Playwright,
 * the standalone harness) it sets `window.OPENCODE_CONFIG = { routerUrl,
 * models }` and posts messages over `window.postMessage`. This provider is
 * only used inside VS Code; the standalone harness drives the service
 * directly through the same message shapes.
 */
export class SimpleChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "opencode.chatView";
  /**
   * The streamlined activity view: identical UI, but the service runs with
   * the "lite" timeout profile so QuestionGate calls fail fast and partial
   * responses surface sooner.
   */
  public static readonly liteViewType = "opencode.liteView";

  private view?: vscode.WebviewView;
  /**
   * The OpenCode-Light viewer panel. One reusable panel per provider: re-open
   * reveals the existing one instead of stacking tabs, mirroring QuestionGate's
   * Webviews.openPanel behavior.
   */
  private panel?: vscode.WebviewPanel;
  private panelGone = false;
  private service: SimpleChatService;

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _globalState: vscode.Memento,
    viewType: string = SimpleChatViewProvider.viewType,
    private readonly _globalStoragePath?: string,
  ) {
    this.service = new SimpleChatService({
      globalState: this._globalState,
      viewType,
      timeoutProfile: viewType === SimpleChatViewProvider.liteViewType ? "lite" : "standard",
      telemetry: (event) => this._telemetry(event),
      getWorkspaceRoot: () =>
        vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      log: (level, message) => {
        const logger = getLogger();
        if (level === "error") logger.error(`[SimpleChat] ${message}`);
        else logger.info(`[SimpleChat] ${message}`);
      },
      post: (message) => this._post(message),
      openFile: (target, startLine, endLine) => this._openFile(target, startLine, endLine),
      searchFiles: (query) => this._searchFiles(query),
      appendLog: (conversationId, line) => this._appendLog(conversationId, line),
      listMcpServers: async () => listMcpServers(),
      callMcp: async (server, tool, args) => {
        const definition = await resolveMcpDefinition(server);
        if (!definition) throw new Error(`Unknown MCP server: ${server}`);
        return callMcpTool(definition, tool, args);
      },
      platform: {
        http: createHttpClient(),
        fs: createFsHost(),
        run: createProcessHost(),
        hash: createHashHost(),
        path: createPathHost(),
      },
    });
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ) {
    const logger = getLogger();
    this.view = webviewView;
    this._wire(webviewView.webview);

    // Prime the model list in the background.
    void this.service.refreshModels();

    logger.info("[SimpleChat] Webview resolved");
  }

  /**
   * Open (or reveal) the OpenCode-Light viewer panel. The panel shares the
   * provider's service, so it shows the same live conversation as the sidebar
   * view. Returns the panel for callers that want to focus it.
   */
  openPanel(reveal: boolean): vscode.WebviewPanel | undefined {
    if (this.panel && !this.panelGone) {
      if (reveal) this.panel.reveal(undefined, true);
      return this.panel;
    }
    this.panelGone = false;
    const panel = vscode.window.createWebviewPanel(
      "opencode.litePanel",
      "OpenCode-Light",
      vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "out")],
    };
    panel.webview.html = this._getHtmlForWebview(panel.webview);
    panel.webview.onDidReceiveMessage(async (data: unknown) => {
      if (typeof data !== "object" || data === null) return;
      const msg = data as SimpleChatWebviewMessage & Record<string, unknown>;
      try {
        await this._handleMessage(msg);
      } catch (error) {
        getLogger().error("[SimpleChat] Panel message handler failed", { type: msg.type, error });
        this._post({ type: "sc-error", message: String((error as Error)?.message ?? error) });
      }
    });
    panel.onDidDispose(() => {
      if (this.panel === panel) {
        this.panel = undefined;
        this.panelGone = true;
      }
    });
    this.panel = panel;
    void this.service.refreshModels();
    if (reveal) panel.reveal(undefined, true);
    return panel;
  }

  /** Apply webview options, HTML, and message wiring to a webview surface. */
  private _wire(webview: vscode.Webview) {
    webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "out")],
    };
    webview.html = this._getHtmlForWebview(webview);

    webview.onDidReceiveMessage(async (data: unknown) => {
      if (typeof data !== "object" || data === null) return;
      const msg = data as SimpleChatWebviewMessage & Record<string, unknown>;
      try {
        await this._handleMessage(msg);
      } catch (error) {
        getLogger().error("[SimpleChat] Message handler failed", { type: msg.type, error });
        this._post({ type: "sc-error", message: String((error as Error)?.message ?? error) });
      }
    });
  }

  private async _handleMessage(msg: SimpleChatWebviewMessage) {
    // Log every webview message so a silent UI (no response after submit)
    // can be traced from the extension host log.
    getLogger().info("[SimpleChat] webview message", { type: msg.type });
    switch (msg.type) {
      case "ready":
        this._post({
          type: "sc-init",
          conversations: this.service.getConversations(),
          currentConversationId: this.service.getCurrentConversationId(),
          mode: this.service.getMode(),
          agentId: this.service.getAgentId(),
          model: this.service.getModel(),
          models: null,
          permissions: this.service.getPermissions(),
          workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null,
          verbosity: this.service.getVerbosity(),
          todos: this.service.getTodos(),
          memories: this.service.getCurrentConversationId()
            ? this.service.getMemories(this.service.getCurrentConversationId()!)
            : [],
        });
        break;
      case "sc-prompt":
        if (msg.steer) {
          const steered = this.service.steer(msg.conversationId, msg.messageId, msg.text, msg.images);
          if (!steered) {
            await this.service.handlePrompt(msg.conversationId, msg.messageId, msg.text, msg.images, msg.verbosity, msg.inputMode);
          }
          break;
        }
        await this.service.handlePrompt(msg.conversationId, msg.messageId, msg.text, msg.images, msg.verbosity, msg.inputMode);
        break;
      case "sc-new":
        this.service.newConversation();
        break;
      case "sc-select":
        this.service.selectConversation(msg.conversationId);
        break;
      case "sc-delete":
        this.service.deleteConversation(msg.conversationId);
        break;
      case "sc-cancel":
        this.service.cancel(msg.conversationId);
        break;
      case "sc-retry":
        await this.service.handleRetry(msg.conversationId, msg.messageId);
        break;
      case "sc-permission-reply":
        await this.service.replyPermission(msg.requestId, msg.effect, msg.remember);
        break;
      case "sc-model":
        this.service.setModel(msg.model);
        break;
      case "sc-mode":
        this.service.setMode(msg.mode as ChatMode);
        break;
      case "sc-agent":
        this.service.setAgent(msg.agentId);
        break;
      case "sc-verbosity":
        this.service.setVerbosity(msg.verbosity);
        break;
      case "sc-prompt-verbosity":
        this.service.setPromptVerbosity(msg.conversationId, msg.verbosity);
        break;
      case "sc-rename":
        this.service.renameConversation(msg.conversationId, msg.title);
        break;
      case "sc-remember":
        this.service.addMemory(msg.scope, msg.text);
        break;
      case "sc-todo-toggle":
        this.service.toggleTodo(msg.id, msg.status);
        break;
      case "sc-diff-request":
        await this.service.requestDiff(msg.conversationId, msg.path);
        break;
      case "sc-attachment-action":
        this.service.attachmentAction(
          msg.conversationId,
          msg.messageId,
          msg.imageId,
          msg.action,
        );
        break;
      case "sc-gear-set":
        await this.service.setGear(msg.scope, {
          logging: msg.logging,
          mcpServers: msg.mcpServers,
          agentIds: msg.agentIds,
        });
        break;
      case "sc-gear-open":
        await this.service.pushGear(msg.scope);
        break;
      case "sc-open-file":
        await this.service.openFile(msg.path, msg.startLine, msg.endLine);
        break;
      case "sc-search-files": {
        const files = await this.service.searchFiles(msg.query);
        this._post({ type: "sc-search-files-result", files });
        break;
      }
      case "sc-mention-search": {
        const mentions = await this.service.searchMentions(msg.query);
        this._post({ type: "sc-mentions", ...mentions });
        break;
      }
      case "sc-log": {
        const logger = getLogger();
        if (msg.level === "error") logger.error(`[SimpleChat webview] ${msg.message}`);
        else logger.info(`[SimpleChat webview] ${msg.message}`);
        break;
      }
      // Delegated file/process requests from the webview.
      case "sc-fs-read":
        this._postFs(msg.id, () => fs.promises.readFile(msg.target, "utf8").then((text) => ({ text })));
        break;
      case "sc-fs-read-slice":
        this._postFs(msg.id, () => this._readSlice(msg.target, msg.maxBytes));
        break;
      case "sc-fs-write":
        this._postFs(msg.id, async () => {
          await fs.promises.mkdir(path.dirname(msg.target), { recursive: true });
          await fs.promises.writeFile(msg.target, msg.content, "utf8");
          return {};
        });
        break;
      case "sc-fs-write-bytes":
        this._postFs(msg.id, async () => {
          await fs.promises.mkdir(path.dirname(msg.target), { recursive: true });
          await fs.promises.writeFile(msg.target, Buffer.from(msg.base64, "base64"));
          return {};
        });
        break;
      case "sc-fs-read-bytes":
        this._postFs(msg.id, async () => {
          const buffer = await fs.promises.readFile(msg.target);
          return { text: buffer.toString("base64") };
        });
        break;
      case "sc-fs-stat":
        this._postFs(msg.id, async () => {
          const stat = await fs.promises.stat(msg.target);
          return { isFile: stat.isFile(), size: stat.size };
        });
        break;
      case "sc-fs-readdir":
        this._postFs(msg.id, async () => {
          const entries = await fs.promises.readdir(msg.target, { withFileTypes: true });
          return {
            entries: entries.map((entry) => ({
              name: entry.name,
              isDirectory: entry.isDirectory(),
            })),
          };
        });
        break;
      case "sc-run":
        this._postFs(msg.id, () =>
          new Promise<{ code: number; text: string; stderr: string }>((resolve) => {
            execFile(
              msg.cmd,
              msg.args,
              { cwd: msg.cwd, maxBuffer: 64 * 1024 * 1024, timeout: msg.timeoutMs },
              (error, stdout, stderr) => {
                const code =
                  error && typeof (error as any).code === "number"
                    ? (error as any).code
                    : error
                      ? 1
                      : 0;
                resolve({ code, text: stdout ?? "", stderr: stderr ?? "" });
              },
            );
          }),
        );
        break;
    }
  }

  /** Run a delegated operation and post its sc-fs-result reply. */
  private async _postFs(
    id: string,
    fn: () => Promise<Record<string, unknown>>,
  ): Promise<void> {
    try {
      this._post({ type: "sc-fs-result", id, ok: true, ...(await fn()) });
    } catch (error) {
      this._post({
        type: "sc-fs-result",
        id,
        ok: false,
        error: String((error as Error)?.message ?? error),
      });
    }
  }

  private async _readSlice(target: string, maxBytes: number) {
    const stat = await fs.promises.stat(target);
    const handle = await fs.promises.open(target, "r");
    try {
      const length = Math.min(stat.size, maxBytes);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, 0);
      return { text: buffer.toString("utf8"), truncatedBytes: stat.size - length };
    } finally {
      await handle.close();
    }
  }

  /** Append one JSONL line to a conversation's log file. */
  private async _appendLog(conversationId: string, line: string): Promise<void> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const directory = root
      ? path.join(root, ".opencode-lite", "logs")
      : path.join(this._globalStoragePath ?? ".", "opencode-lite", "logs");
    await fs.promises.mkdir(directory, { recursive: true });
    const safe = conversationId.replace(/[^a-zA-Z0-9_.-]/g, "_");
    await fs.promises.appendFile(path.join(directory, `${safe}.jsonl`), line, "utf8");
  }

  /**
   * OTel-style telemetry sink: one JSON line per event under
   * `.opencode-lite/telemetry.jsonl` (globalStorage fallback). Tool events
   * carry the full input/output and monologue events carry per-token
   * reasoning, so oc-sentinel can audit the extension's turns without
   * depending on conversation logging being enabled.
   */
  private _telemetry(event: Record<string, unknown>): void {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const directory = root
      ? path.join(root, ".opencode-lite", "logs")
      : path.join(this._globalStoragePath ?? ".", "opencode-lite", "logs");
    const line = `${JSON.stringify(event)}\n`;
    void fs.promises
      .mkdir(directory, { recursive: true })
      .then(() => fs.promises.appendFile(path.join(directory, "telemetry.jsonl"), line, "utf8"))
      .catch((error) => getLogger().error("[SimpleChat] telemetry write failed", { error }));
  }

  private _post(message: SimpleChatHostMessage) {
    if (this.view) this.view.webview.postMessage(message);
    if (this.panel && !this.panelGone) this.panel.webview.postMessage(message);
  }

  private async _openFile(target: string, startLine?: number, endLine?: number) {
    try {
      const uri = vscode.Uri.file(target);
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document, { preview: true });
      if (startLine !== undefined) {
        const position = new vscode.Position(startLine, 0);
        const end = new vscode.Position(endLine ?? startLine, 0);
        editor.selection = new vscode.Selection(position, end);
        editor.revealRange(new vscode.Range(position, end), vscode.TextEditorRevealType.InCenter);
      }
    } catch (error) {
      getLogger().error("[SimpleChat] Failed to open file", { target, error });
    }
  }

  private async _searchFiles(query: string): Promise<string[]> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) return [];
    return new Promise((resolve) => {
      execFile(
        "git",
        ["ls-files", "--cached", "--others", "--exclude-standard"],
        { cwd: workspaceFolder.uri.fsPath, maxBuffer: 10 * 1024 * 1024 },
        (error, stdout) => {
          if (error) {
            resolve([]);
            return;
          }
          const lower = query.toLowerCase();
          resolve(
            stdout
              .split("\n")
              .map((l) => l.trim())
              .filter((l) => l.length > 0 && l.toLowerCase().includes(lower))
              .slice(0, 50),
          );
        },
      );
    });
  }

  private _getHtmlForWebview(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this._extensionUri, "out", "main.js"),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this._extensionUri, "out", "main.css"),
    );
    const nonce = getNonce();

    return `<!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:* ${webview.cspSource};">
        <link href="${styleUri}" rel="stylesheet">
        <title>OpenCode</title>
      </head>
      <body>
        <div id="root" data-chat="lite"></div>
        <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
      </body>
      </html>`;
  }
}

function getNonce() {
  let text = "";
  const possible =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}