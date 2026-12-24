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

  private view?: vscode.WebviewView;
  private service: SimpleChatService;

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _globalState: vscode.Memento,
  ) {
    this.service = new SimpleChatService({
      globalState: this._globalState,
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

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "out")],
    };
    webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (data: unknown) => {
      if (typeof data !== "object" || data === null) return;
      const msg = data as SimpleChatWebviewMessage & Record<string, unknown>;
      try {
        await this._handleMessage(msg);
      } catch (error) {
        logger.error("[SimpleChat] Message handler failed", { type: msg.type, error });
        this._post({ type: "sc-error", message: String((error as Error)?.message ?? error) });
      }
    });

    // Prime the model list in the background.
    void this.service.refreshModels();

    logger.info("[SimpleChat] Webview resolved");
  }

  private async _handleMessage(msg: SimpleChatWebviewMessage) {
    switch (msg.type) {
      case "ready":
        this._post({
          type: "sc-init",
          conversations: this.service.getConversations(),
          currentConversationId: this.service.getCurrentConversationId(),
          mode: this.service.getMode(),
          model: this.service.getModel(),
          models: null,
          permissions: this.service.getPermissions(),
          workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null,
        });
        break;
      case "sc-prompt":
        await this.service.handlePrompt(msg.conversationId, msg.messageId, msg.text, msg.images);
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
      case "sc-open-file":
        await this.service.openFile(msg.path, msg.startLine, msg.endLine);
        break;
      case "sc-search-files": {
        const files = await this.service.searchFiles(msg.query);
        this._post({ type: "sc-search-files-result", files });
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
              { cwd: msg.cwd, maxBuffer: 10 * 1024 * 1024, timeout: msg.timeoutMs },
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

  private _post(message: SimpleChatHostMessage) {
    if (!this.view) return;
    this.view.webview.postMessage(message);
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
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:* ${webview.cspSource};">
        <link href="${styleUri}" rel="stylesheet">
        <title>OpenCode</title>
      </head>
      <body>
        <div id="root"></div>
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