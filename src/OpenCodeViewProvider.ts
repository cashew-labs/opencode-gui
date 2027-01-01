import * as vscode from "vscode";
import * as path from "path";
import { execFile } from "child_process";
import { OpenCodeService } from "./OpenCodeService";
import { getLogger } from "./extension";
import { QuestionGateClient } from "./QuestionGateClient";
import { ImageStore, toWebviewImageUri, type StoredImage } from "./ImageStore";
import type { QuestionViewProvider } from "./QuestionViewProvider";
import type {
  HostMessage,
  WebviewMessage,
  IncomingMessage,
} from "./shared/messages";
import { parseWebviewMessage } from "./shared/messages";
import { respondToCopilotRequest } from "./copilot-bridge";
import { parseFileReferenceTarget } from "./shared/fileReferences";
import { getOpenCodeServerPassword, opencodeAuthHeader } from "./shared/opencodeServer";
import { extractMessageIdFromBody } from "./shared/messageId";
import {
  SseClient,
  SseConnectionState,
  SseEvent,
  SseLogger,
} from "./transport/SseClient";

const LAST_AGENT_KEY = "opencode.lastUsedAgent";
const SESSION_AGENTS_KEY = "opencode.sessionAgents";
const DRAFTS_KEY = "opencode.chatDrafts";
const LAST_SESSION_KEY_PREFIX = "opencode.lastSessionId.";

function sessionKey(workspaceRoot: string | undefined): string {
  return workspaceRoot ? `${LAST_SESSION_KEY_PREFIX}${workspaceRoot}` : LAST_SESSION_KEY_PREFIX + "_global";
}

interface DevServerConfig {
  origin: string;
  port: number;
  viteClientUrl: string;
  mainEntryUrl: string;
  wsOrigin: string;
}

/**
 * One live chat webview surface: the sidebar view and the editor panel each
 * contribute one. Both share the same HTML, message handling, and host-message
 * broadcast; `ready` flips on the webview's ready handshake and `pending`
 * buffers messages sent while the surface was not ready yet.
 */
interface ChatSurface {
  webview: vscode.Webview;
  ready: boolean;
  pending: HostMessage[];
}

/** Shape of a stored image record as handed back to the webview. */
type StoredImageRecord = StoredImage;

export class OpenCodeViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "opencode.chatView";
  /** Live chat webview surfaces (sidebar view and/or editor panel). */
  private _surfaces = new Set<ChatSurface>();
  private _sseClients = new Map<string, SseClient>();
  private _proxyFetchControllers = new Map<string, AbortController>();
  /** Reusable editor panel (openPanel), lite-panel style: re-open reveals. */
  private _panel?: vscode.WebviewPanel;
  private _panelGone = false;
  /** Messages sent before any surface existed; flushed on the first ready. */
  private _pendingMessages: HostMessage[] = [];
  private _questionGate = new QuestionGateClient();
  private _imageStore: ImageStore;

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _openCodeService: OpenCodeService,
    private readonly _globalState: vscode.Memento,
    storageRoot?: string
  ) {
    this._imageStore = new ImageStore(path.join(storageRoot ?? _globalStateUriRoot(_globalState), "images"));
  }

  /** Optional sink for forwarding chat questions to the Questions sidebar. */
  private _questionSink?: QuestionViewProvider;
  private _configListener?: vscode.Disposable;

  /** Tell the webview whether the QuestionGate Questions section is enabled. */
  private _pushQuestionsSectionConfig() {
    const enabled = vscode.workspace
      .getConfiguration("opencode")
      .get<boolean>("questionsSection", false);
    this.sendHostMessage({ type: "opencode-config", questionsSection: enabled });
  }

  /** Same config push targeted at one surface (its ready handshake). */
  private _pushQuestionsSectionConfigTo(surface: ChatSurface) {
    const enabled = vscode.workspace
      .getConfiguration("opencode")
      .get<boolean>("questionsSection", false);
    this._sendMessageTo(surface, { type: "opencode-config", questionsSection: enabled });
  }

  public setQuestionSink(sink: QuestionViewProvider) {
    this._questionSink = sink;
  }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ) {
    const logger = getLogger();
    logger.info("resolveWebviewView called");

    const surface = this._wireSurface(webviewView.webview);

    // Push the QuestionGate-section config on changes so the webview knows
    // whether to render questions inline (section disabled) or defer to the
    // pane. Every surface also gets the config during its ready handshake.
    if (!this._configListener) {
      this._configListener = vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("opencode.questionsSection")) {
          this._pushQuestionsSectionConfig();
        }
      });
    }

    webviewView.onDidDispose(() => {
      this._surfaces.delete(surface);
    });
  }

  /**
   * Open (or reveal) the conversation panel beside the editor. The panel runs
   * the same webview HTML and message plumbing as the sidebar view through the
   * shared wiring controller, so both surfaces show the same live conversation.
   * Re-opening reveals the existing panel instead of stacking tabs (the old
   * lite-panel behavior). Returns the panel for callers that want to position
   * it (e.g. opencode.splitDeltaWithConversation).
   */
  public openPanel(reveal = true, viewColumn?: vscode.ViewColumn): vscode.WebviewPanel | undefined {
    if (this._panel && !this._panelGone) {
      if (reveal) this._panel.reveal(undefined, true);
      return this._panel;
    }
    this._panelGone = false;
    const panel = vscode.window.createWebviewPanel(
      "opencode.chatPanel",
      "OpenCode",
      viewColumn ?? vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    const surface = this._wireSurface(panel.webview);
    panel.onDidDispose(() => {
      this._surfaces.delete(surface);
      if (this._panel === panel) {
        this._panel = undefined;
        this._panelGone = true;
      }
    });
    this._panel = panel;
    if (reveal) panel.reveal(undefined, true);
    return panel;
  }

  /**
   * Apply webview options, HTML, and message wiring to one surface (sidebar
   * view or editor panel) and register it for host-message broadcast. Both
   * surfaces share this controller, so neither duplicates the plumbing.
   */
  private _wireSurface(webview: vscode.Webview): ChatSurface {
    const logger = getLogger();
    const devServerConfig = this._getDevServerConfig();
    if (devServerConfig) {
      logger.info("[ViewProvider] Using dev server for webview", {
        origin: devServerConfig.origin,
        port: devServerConfig.port,
        viteClientUrl: devServerConfig.viteClientUrl,
        mainEntryUrl: devServerConfig.mainEntryUrl,
      });
    }

    webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "out")],
      portMapping: devServerConfig
        ? [{ webviewPort: devServerConfig.port, extensionHostPort: devServerConfig.port }]
        : [],
    };

    const html = this._getHtmlForWebview(webview, devServerConfig);
    logger.info("Generated webview HTML length:", html.length);
    webview.html = html;

    const surface: ChatSurface = { webview, ready: false, pending: [] };
    this._surfaces.add(surface);

    webview.onDidReceiveMessage(async (data: unknown) => {
      await this._handleRawMessage(data, surface);
    });

    return surface;
  }

  /** Shared inbound-message pipeline for every surface. */
  private async _handleRawMessage(data: unknown, surface: ChatSurface) {
    const logger = getLogger();
    // Handle proxy messages directly (they don't go through parseWebviewMessage)
    if (typeof data === "object" && data !== null) {
      const msg = data as Record<string, unknown>;
      logger.info("[ViewProvider] received message from webview", { type: msg.type });

      // Handle log messages from webview
      if (msg.type === "log") {
        const level = msg.level as "debug" | "info" | "warn" | "error";
        const message = msg.message as string;
        const logData = msg.data;
        if (level === "error") {
          logger.error(`[Webview] ${message}`, logData);
        } else if (level === "warn") {
          logger.warn(`[Webview] ${message}`, logData);
        } else if (level === "info") {
          logger.info(`[Webview] ${message}`, logData);
        } else {
          logger.debug(`[Webview] ${message}`, logData);
        }
        return;
      }

      if (msg.type === "proxyFetch") {
        await this._handleProxyFetch(
          msg as {
            id: string;
            url: string;
            init?: {
              method?: string;
              headers?: Record<string, string>;
              body?: string;
            };
          },
        );
        return;
      }
      if (msg.type === "proxyFetchAbort") {
        this._handleProxyFetchAbort(msg.id as string);
        return;
      }
      if (msg.type === "sseSubscribe") {
        this._handleSSESubscribe(msg as { id: string; url: string });
        return;
      }
      if (msg.type === "sseClose") {
        this._handleSSEClose(msg.id as string);
        return;
      }
    }

    const message = parseWebviewMessage(data);
    if (!message) {
      console.warn(
        "[ViewProvider] Received invalid message from webview:",
        data,
      );
      return;
    }
    await this._handleWebviewMessage(message, surface);
  }

  private async _handleWebviewMessage(message: WebviewMessage, surface: ChatSurface) {
    switch (message.type) {
      case "ready":
        await this._handleReady(surface);
        break;
      case "agent-changed":
        await this._handleAgentChanged(message.agent, message.sessionId);
        break;
      case "session-changed":
        await this._handleSessionChanged(message.sessionId ?? null);
        break;
      case "open-file":
        await this._handleOpenFile(
          message.url,
          message.startLine,
          message.endLine,
        );
        break;
      case "search-files":
        await this._handleSearchFiles(message.query);
        break;
      case "questions-state":
        this._handleQuestionsState(message);
        break;
      case "mcp-question-resolve": {
        const dir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (dir) {
          try {
            respondToCopilotRequest(dir, message.requestId, message.decision, message.answers);
          } catch (e) {
            getLogger().warn(
              `[ViewProvider] mcp-question-resolve failed: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
        }
        break;
      }
      case "draft-request": {
        const record =
          this._globalState.get<Record<string, { text: string; content?: unknown }>>(DRAFTS_KEY) ?? {};
        const entry = record[message.key];
        this.sendHostMessage({
          type: "draft",
          key: message.key,
          text: entry?.text ?? "",
          content: entry?.content,
        });
        break;
      }
      case "draft-save": {
        const record =
          this._globalState.get<Record<string, { text: string; content?: unknown }>>(DRAFTS_KEY) ?? {};
        record[message.key] = { text: message.text, content: message.content };
        await this._globalState.update(DRAFTS_KEY, record);
        break;
      }
      case "draft-clear": {
        const record =
          this._globalState.get<Record<string, { text: string; content?: unknown }>>(DRAFTS_KEY) ?? {};
        delete record[message.key];
        await this._globalState.update(DRAFTS_KEY, record);
        break;
      }
      case "message-track":
        await this._handleMessageTrack(message);
        break;
      case "message-complete":
        await this._handleMessageComplete(message);
        break;
      case "message-retry":
        await this._handleMessageRetry(message);
        break;
      case "image-store":
        await this._handleImageStore(message);
        break;
      case "image-resolve":
        await this._handleImageResolve(message);
        break;
      case "image-open":
        await this._handleImageOpen(message);
        break;
    }
  }

  /**
   * Mirror an outgoing image into the QuestionGate image store and, when it
   * belongs to a messageId, keep it attached to that message so a retry can
   * resolve the same bytes.
   */
  private async _handleImageStore(message: WebviewMessage) {
    if (message.type !== "image-store") return;
    const logger = getLogger();
    try {
      const stored = await this._imageStore.put({
        ...message.image,
        messageId: message.messageId ?? message.image.messageID
      });
      logger.info("[ViewProvider] image stored", {
        id: stored.id,
        name: stored.name,
        mime: stored.mime,
        size: stored.size,
        messageId: stored.messageId
      });
      // Push the stored record back so the webview can render it from the
      // store rather than holding the data URL in memory.
      this._postImageResolved(message.messageId ?? message.image.messageID ?? "", [stored]);
    } catch (error) {
      logger.error("[ViewProvider] image store failed", {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  /** Resolve stored images for a message into webview-loadable URIs. */
  private async _handleImageResolve(message: WebviewMessage) {
    if (message.type !== "image-resolve") return;
    const images = this._imageStore
      .list(message.messageID)
      .filter((image) => message.imageIds.length === 0 || message.imageIds.includes(image.id));
    this._postImageResolved(message.messageID, images);
  }

  /**
   * Post an image-resolved message to every surface, computing the
   * webview-loadable URI per surface (asWebviewUri is per-webview).
   */
  private _postImageResolved(messageID: string, stored: StoredImageRecord[]) {
    for (const surface of this._surfaces) {
      this._sendMessageTo(surface, {
        type: "image-resolved",
        messageID,
        images: stored.map((image) => this._toWebviewImage(image, surface.webview))
      });
    }
  }

  /** Show a stored image at full size in the default viewer. */
  private async _handleImageOpen(message: WebviewMessage) {
    if (message.type !== "image-open") return;
    const file =
      message.image.messageID && this._imageStore.pathOf(message.image.messageID, message.image.id);
    if (file) {
      await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(file));
      return;
    }
    if (message.image.url.startsWith("data:")) {
      // Not stored yet: write it through the store, then open.
      const stored = await this._imageStore.put({ ...message.image });
      await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(stored.file));
      return;
    }
    await vscode.env.openExternal(vscode.Uri.parse(message.image.url));
  }

  private _toWebviewImage(stored: StoredImageRecord, webview: vscode.Webview) {
    const url = toWebviewImageUri(webview, stored.file, stored.mime);
    return {
      id: stored.id,
      name: stored.name,
      mime: stored.mime,
      url,
      size: stored.size,
      origin: stored.origin,
      messageID: stored.messageId
    };
  }

  /**
   * MessageId retry protocol: register the messageId with QuestionGate before
   * the prompt is sent. The daemon dedups by messageId, so a retry after a
   * timeout returns cached partial events instead of duplicating work. When
   * the daemon is unavailable this fails soft and the extension runs in
   * direct mode (router-level dedup only).
   */
  private async _handleMessageTrack(message: WebviewMessage) {
    if (message.type !== "message-track") return;
    const logger = getLogger();
    const workspaceRoot = this._openCodeService.getWorkspaceRoot();
    const tracked = await this._questionGate.track(message.messageId, {
      workspace: workspaceRoot,
      sessionID: message.sessionId ?? undefined
    });
    logger.info("[ViewProvider] messageId tracked with QuestionGate", {
      messageId: message.messageId,
      tracked,
      daemonAvailable: this._questionGate.isAvailable()
    });
  }

  private async _handleMessageComplete(message: WebviewMessage) {
    if (message.type !== "message-complete") return;
    await this._questionGate.complete(message.messageId, message.status, message.detail);
  }

  /**
   * Manual retry: fetch the cached partial events for a messageId and push
   * them to the webview so the user sees the activity that already happened.
   */
  private async _handleMessageRetry(message: WebviewMessage) {
    if (message.type !== "message-retry") return;
    const logger = getLogger();
    const cached = await this._questionGate.cachedEvents(message.messageId);
    if (!cached) {
      this._sendMessage({
        type: "splash-cache",
        messageId: message.messageId,
        ok: false,
        error: this._questionGate.isAvailable()
          ? "QuestionGate has no cached events for that messageId."
          : "QuestionGate daemon is unavailable; retrying directly against Splash."
      } as HostMessage);
      return;
    }
    logger.info("[ViewProvider] retry cache hit", {
      messageId: message.messageId,
      status: cached.status,
      events: cached.events.length
    });
    this._sendMessage({
      type: "splash-cache",
      messageId: message.messageId,
      ok: true,
      status: cached.status,
      events: cached.events
    } as HostMessage);
  }

  private _handleQuestionsState(message: WebviewMessage) {
    if (message.type !== "questions-state") return;
    if (!this._questionSink) return;
    const map = new Map(message.questions.map((q) => [q.id, q]));
    this._questionSink.setOpenCodeQuestions(map);
    this._questionSink.setCurrentSession(message.currentSessionId ?? null);
  }

  private async _handleOpenFile(
    url: string,
    startLine?: number,
    endLine?: number,
  ) {
    try {
      const parsedTarget = parseFileReferenceTarget(url);
      const targetUrl = parsedTarget?.url ?? url;
      const resolvedStartLine = startLine ?? parsedTarget?.startLine;
      const resolvedEndLine = endLine ?? parsedTarget?.endLine;

      const uri = vscode.Uri.parse(targetUrl);
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document, {
        preview: true,
      });
      if (resolvedStartLine !== undefined) {
        const start = new vscode.Position(Math.max(resolvedStartLine - 1, 0), 0);
        const end = new vscode.Position(
          Math.max((resolvedEndLine ?? resolvedStartLine) - 1, 0),
          0,
        );
        const range = new vscode.Range(start, end);
        editor.selection = new vscode.Selection(range.start, range.end);
        editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
      }
    } catch (error) {
      const logger = getLogger();
      logger.error("[ViewProvider] Failed to open file", { url, error });
      vscode.window.showErrorMessage("OpenCode: Failed to open file.");
    }
  }

  private async _handleSearchFiles(query: string) {
    try {
      const logger = getLogger();
      logger.info("[ViewProvider] Searching files", { query });

      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      if (!workspaceFolder) {
        this._sendMessage({ type: "search-files-result", files: [] });
        return;
      }

      const cwd = workspaceFolder.uri.fsPath;
      const lowerQuery = query.toLowerCase();

      const files = await new Promise<string[]>((resolve) => {
        execFile(
          "git",
          ["ls-files", "--cached", "--others", "--exclude-standard"],
          { cwd, maxBuffer: 10 * 1024 * 1024 },
          (error, stdout) => {
            if (error) {
              logger.error("[ViewProvider] git ls-files failed", { error });
              resolve([]);
              return;
            }
            const matches = stdout
              .split("\n")
              .filter((f) => f && f.toLowerCase().includes(lowerQuery))
              .slice(0, 50);
            resolve(matches);
          },
        );
      });

      logger.info("[ViewProvider] File search complete", {
        query,
        count: files.length,
      });

      this._sendMessage({
        type: "search-files-result",
        files,
      });
    } catch (error) {
      const logger = getLogger();
      logger.error("[ViewProvider] Failed to search files", { query, error });
      this._sendMessage({
        type: "search-files-result",
        files: [],
      });
    }
  }

  private async _handleReady(surface: ChatSurface) {
    const logger = getLogger();
    logger.info("[ViewProvider] _handleReady called", {
      serviceReady: this._openCodeService.isReady(),
      serviceUrl: this._openCodeService.getServerUrl(),
      workspaceRoot: this._openCodeService.getWorkspaceRoot(),
    });
    surface.ready = true;
    // If the service is not ready yet (e.g. the server is still starting or
    // the first initialize() failed), retry initialization before giving up
    // so a slow/crashed first start does not leave the chat tab dead.
    if (!this._openCodeService.isReady()) {
      logger.info("[ViewProvider] service not ready; attempting initialize() from _handleReady");
      try {
        await this._openCodeService.initialize(
          this._openCodeService.getWorkspaceRoot() ??
            vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
        );
      } catch (error) {
        logger.error("[ViewProvider] lazy initialize failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    try {
      const currentSessionId =
        this._openCodeService.getCurrentSessionId() ??
        this._globalState.get<string | undefined>(sessionKey(this._openCodeService.getWorkspaceRoot())) ??
        undefined;
      const currentSessionTitle =
        this._openCodeService.getCurrentSessionTitle();

      let messages: IncomingMessage[] | undefined;
      if (currentSessionId) {
        try {
          // getMessages already returns the IncomingMessage wire format.
          messages = await this._openCodeService.getMessages(currentSessionId);
        } catch (error) {
          console.error("Error loading session messages:", error);
          this._sendMessage({
            type: "error",
            message: `Failed to load session messages: ${(error as Error).message}`,
          });
        }
      }

      const initMsg: Extract<HostMessage, { type: "init" }> = {
        type: "init",
        ready: this._openCodeService.isReady(),
        workspaceRoot: this._openCodeService.getWorkspaceRoot(),
        serverUrl: this._openCodeService.getServerUrl(),
        currentSessionId,
        currentSessionTitle,
        currentSessionMessages: messages,
        defaultAgent: this._globalState.get<string>(LAST_AGENT_KEY),
        sessionAgents: this._globalState.get<Record<string, string>>(SESSION_AGENTS_KEY),
        serverPassword: getOpenCodeServerPassword(),
      };
      logger.info("[ViewProvider] sending init message", {
        ready: initMsg.ready,
        serverUrl: initMsg.serverUrl,
        workspaceRoot: initMsg.workspaceRoot,
        currentSessionId,
        hasMessages: !!messages,
        messageCount: messages?.length ?? 0,
      });
      this._sendMessageTo(surface, initMsg);
      this._pushQuestionsSectionConfigTo(surface);
      this._flushPendingMessages();
      this._flushSurfacePending(surface);
    } catch (error) {
      logger.error("[ViewProvider] _handleReady error", { error: String(error) });
      this._sendMessage({
        type: "error",
        message: `Failed to initialize: ${(error as Error).message}`,
      });
      this._sendMessageTo(surface, {
        type: "init",
        ready: this._openCodeService.isReady(),
        workspaceRoot: this._openCodeService.getWorkspaceRoot(),
        serverUrl: this._openCodeService.getServerUrl(),
        currentSessionId: undefined,
        serverPassword: getOpenCodeServerPassword(),
      });
      this._pushQuestionsSectionConfigTo(surface);
      this._flushPendingMessages();
      this._flushSurfacePending(surface);
    }
  }

  private async _handleAgentChanged(agent: string, sessionId?: string) {
    const logger = getLogger();
    if (sessionId) {
      // Per-session override: persisted so the session keeps the mode the
      // user picked across reloads instead of snapping back to the
      // server-side agent (e.g. stuck in Plan mode).
      const stored = this._globalState.get<Record<string, string>>(SESSION_AGENTS_KEY) ?? {};
      stored[sessionId] = agent;
      await this._globalState.update(SESSION_AGENTS_KEY, stored);
      logger.info("[ViewProvider] Session agent override persisted:", { sessionId, agent });
      return;
    }
    await this._globalState.update(LAST_AGENT_KEY, agent);
    logger.info("[ViewProvider] Agent selection persisted:", agent);
  }

  private async _handleSessionChanged(sessionId: string | null) {
    const logger = getLogger();
    const key = sessionKey(this._openCodeService.getWorkspaceRoot());
    if (sessionId) {
      await this._globalState.update(key, sessionId);
      logger.info("[ViewProvider] Current session persisted:", sessionId, "for workspace:", this._openCodeService.getWorkspaceRoot());
    } else {
      await this._globalState.update(key, undefined);
      logger.info("[ViewProvider] Current session cleared");
    }
  }

  // SSE Proxy handlers using resilient SseClient
  private _handleSSESubscribe(message: { id: string; url: string }) {
    const { id, url } = message;
    const logger = getLogger();

    if (typeof id !== "string" || typeof url !== "string") {
      logger.warn("[ViewProvider] Invalid sseSubscribe message", message);
      return;
    }

    const serverUrl = this._openCodeService.getServerUrl();
    if (!serverUrl) {
      this._sendMessage({
        type: "sseError",
        id,
        error: "OpenCode server URL not configured",
      } as HostMessage);
      return;
    }

    let target: URL;
    let allowed: URL;
    try {
      target = new URL(url);
      allowed = new URL(serverUrl);
    } catch {
      this._sendMessage({
        type: "sseError",
        id,
        error: "Invalid URL for SSE subscription",
      } as HostMessage);
      return;
    }

    if (target.origin !== allowed.origin) {
      this._sendMessage({
        type: "sseError",
        id,
        error: "SSE only allowed to OpenCode server origin",
      } as HostMessage);
      return;
    }

    // Close existing connection with this id
    this._handleSSEClose(id);

    let eventCount = 0;

    // Create logger adapter for SseClient
    const sseLogger: SseLogger = {
      info: (msg, ...args) => logger.info(msg, ...args),
      warn: (msg, ...args) => logger.warn(msg, ...args),
      error: (msg, ...args) => logger.error(msg, ...args),
    };

    // Build headers including x-opencode-directory and Basic auth for the
    // shared server QuestionGate owns.
    const headers: Record<string, string> = {};
    const auth = opencodeAuthHeader();
    if (auth) headers["Authorization"] = auth;
    const workspaceRoot = this._openCodeService.getWorkspaceRoot();
    if (workspaceRoot) {
      // Encode directory as per SDK client (percent-encode non-ASCII)
      headers["x-opencode-directory"] = encodeURIComponent(workspaceRoot);
    }

    const client = new SseClient(url, {
      onEvent: (event: SseEvent) => {
        eventCount++;
        if (eventCount <= 5 || eventCount % 50 === 0) {
          logger.info("[ViewProvider] SSE event forwarded", {
            id,
            eventCount,
            eventType: event.event,
            dataLen: event.data.length,
          });
        }
        this._sendMessage({
          type: "sseEvent",
          id,
          data: event.data,
        } as HostMessage);
      },
      onStateChange: (state: SseConnectionState) => {
        logger.info("[ViewProvider] SSE state change", { id, state });

        // Send status to webview for observability
        if (state.status === "connecting") {
          this._sendMessage({
            type: "sseStatus",
            id,
            status: "connecting",
          } as HostMessage);
        } else if (state.status === "connected") {
          this._sendMessage({
            type: "sseStatus",
            id,
            status: "connected",
          } as HostMessage);
        } else if (state.status === "reconnecting") {
          this._sendMessage({
            type: "sseStatus",
            id,
            status: "reconnecting",
            attempt: state.attempt,
            nextRetryMs: state.nextRetryMs,
          } as HostMessage);
        } else if (state.status === "closed") {
          this._sendMessage({
            type: "sseStatus",
            id,
            status: "closed",
            reason: state.reason,
          } as HostMessage);
          this._sendMessage({ type: "sseClosed", id } as HostMessage);
          this._sseClients.delete(id);
        }
      },
      onError: (error: Error) => {
        logger.error("[ViewProvider] SSE unrecoverable error", {
          id,
          error: error.message,
        });
        this._sendMessage({
          type: "sseError",
          id,
          error: error.message,
        } as HostMessage);
        this._sseClients.delete(id);
      },
      logger: sseLogger,
      headers,
    });

    this._sseClients.set(id, client);
    client.connect();
    logger.info(
      "[ViewProvider] SSE subscription started with resilient client:",
      id,
      { url },
    );
  }

  private _handleSSEClose(id: string) {
    const client = this._sseClients.get(id);
    if (client) {
      client.close();
      this._sseClients.delete(id);
    }
  }

  private _handleProxyFetchAbort(id: string) {
    const controller = this._proxyFetchControllers.get(id);
    if (controller) {
      controller.abort();
      this._proxyFetchControllers.delete(id);
    }
  }

  private async _handleProxyFetch(message: {
    id: string;
    url: string;
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    };
  }) {
    const { id, url, init } = message;
    const logger = getLogger();

    if (typeof id !== "string" || typeof url !== "string") {
      logger.warn("[ViewProvider] Invalid proxyFetch message", message);
      return;
    }

    const serverUrl = this._openCodeService.getServerUrl();

    if (!serverUrl) {
      this._sendMessage({
        type: "proxyFetchResult",
        id,
        ok: false,
        error: "Proxy fetch disabled: OpenCode server URL not configured",
      } as HostMessage);
      return;
    }

    let target: URL;
    let allowed: URL;
    try {
      target = new URL(url);
      allowed = new URL(serverUrl);
    } catch {
      this._sendMessage({
        type: "proxyFetchResult",
        id,
        ok: false,
        error: "Invalid URL for proxy fetch",
      } as HostMessage);
      return;
    }

    if (target.origin !== allowed.origin) {
      this._sendMessage({
        type: "proxyFetchResult",
        id,
        ok: false,
        error: "Proxy fetch only allowed to OpenCode server origin",
      } as HostMessage);
      return;
    }

    const controller = new AbortController();
    this._proxyFetchControllers.set(id, controller);

    const startedAt = Date.now();
    logger.info("[ViewProvider] proxyFetch started", {
      id,
      method: init?.method ?? "GET",
      url,
      bodyLen: init?.body?.length ?? 0,
    });

    try {
      const requestHeaders: Record<string, string> = {
        ...(init?.headers ?? {}),
      };
      // The webview serializes its Headers via forEach, which lowercases keys,
      // so a webview-attached Authorization arrives as "authorization". The
      // host then adds its own "Authorization". node/Electron fetch sends BOTH
      // and the OpenCode server rejects a request carrying two Authorization
      // headers (even with identical values) with 401. Strip any incoming
      // authorization header (any case) so exactly one survives.
      for (const key of Object.keys(requestHeaders)) {
        if (key.toLowerCase() === "authorization") delete requestHeaders[key];
      }
      const auth = opencodeAuthHeader();
      if (auth) requestHeaders["Authorization"] = auth;
      // MessageId retry protocol: when the request body carries a message_id
      // (the SDK prompt body includes the client-generated messageID), mirror
      // it as x-request-id so the Splash router dedups retries of the same
      // logical message at the HTTP level too.
      const messageId = extractMessageIdFromBody(init?.body);
      if (messageId && !requestHeaders["x-request-id"]) {
        requestHeaders["x-request-id"] = messageId;
      }
      const res = await fetch(url, {
        method: init?.method,
        headers: requestHeaders,
        body: init?.body,
        signal: controller.signal,
      });

      const bodyText = await res.text();

      const headers: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        headers[key] = value;
      });

      logger.info("[ViewProvider] proxyFetch completed", {
        id,
        method: init?.method ?? "GET",
        url,
        status: res.status,
        durationMs: Date.now() - startedAt,
        bodyLen: bodyText.length,
      });

      this._sendMessage({
        type: "proxyFetchResult",
        id,
        ok: true,
        status: res.status,
        statusText: res.statusText,
        headers,
        bodyText,
      } as HostMessage);
    } catch (error) {
      if ((error as Error).name === "AbortError") {
        logger.info("[ViewProvider] Proxy fetch aborted", { url, id });
        this._sendMessage({
          type: "proxyFetchResult",
          id,
          ok: false,
          error: "Aborted",
        } as HostMessage);
      } else {
        logger.error("[ViewProvider] Proxy fetch failed", { url, error });
        this._sendMessage({
          type: "proxyFetchResult",
          id,
          ok: false,
          error: String((error as Error)?.message ?? error),
        } as HostMessage);
      }
    } finally {
      this._proxyFetchControllers.delete(id);
    }
  }

  /** Broadcast a message to every live surface, ready or not. */
  private _sendMessage(message: HostMessage) {
    const msgType = (message as Record<string, unknown>).type;
    if (msgType === "init" || msgType === "error") {
      getLogger().info("[ViewProvider] _sendMessage", { type: msgType, surfaces: this._surfaces.size });
    }
    if (this._surfaces.size === 0) {
      getLogger().warn("[ViewProvider] _sendMessage dropped — no surfaces", { type: msgType });
      return;
    }
    for (const surface of this._surfaces) this._sendMessageTo(surface, message);
  }

  /** Post a message to one surface. */
  private _sendMessageTo(surface: ChatSurface, message: HostMessage) {
    void surface.webview.postMessage(message);
  }

  /**
   * External sink (extension.ts commands, Todoer jumps): deliver to every
   * ready surface now; buffer per surface until its ready handshake lands;
   * when no surface exists at all, buffer globally until the first one does.
   */
  public sendHostMessage(message: HostMessage) {
    let delivered = false;
    for (const surface of this._surfaces) {
      if (surface.ready) {
        this._sendMessageTo(surface, message);
        delivered = true;
      } else {
        surface.pending.push(message);
      }
    }
    if (!delivered && this._surfaces.size === 0) {
      this._pendingMessages.push(message);
    }
  }

  /**
   * Start a brand-new conversation in the chat view (command palette
   * "OpenCode: New Conversation"). Buffers until the webview is ready.
   */
  public requestNewConversation() {
    this.sendHostMessage({ type: "new-session" });
  }

  private _flushPendingMessages() {
    if (this._pendingMessages.length === 0) return;
    const pending = this._pendingMessages;
    this._pendingMessages = [];
    for (const message of pending) {
      this._sendMessage(message);
    }
  }

  /** Deliver the messages buffered while one surface was not ready yet. */
  private _flushSurfacePending(surface: ChatSurface) {
    if (surface.pending.length === 0) return;
    const pending = surface.pending;
    surface.pending = [];
    for (const message of pending) {
      this._sendMessageTo(surface, message);
    }
  }

  private _getDevServerConfig(): DevServerConfig | null {
    const raw = process.env.OPENCODE_DEV_SERVER_URL?.trim();
    if (!raw) return null;

    try {
      const parsed = new URL(raw);
      const originRoot = `${parsed.origin}/`;
      const viteClientUrl = new URL("/@vite/client", originRoot).toString();
      const mainEntryUrl = new URL("/src/webview/main.tsx", originRoot).toString();

      const wsUrl = new URL(originRoot);
      wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";

      const port =
        parsed.port.length > 0
          ? Number(parsed.port)
          : parsed.protocol === "https:"
            ? 443
            : 80;

      return {
        origin: parsed.origin,
        port,
        viteClientUrl,
        mainEntryUrl,
        wsOrigin: wsUrl.origin,
      };
    } catch {
      getLogger().warn("[ViewProvider] Invalid OPENCODE_DEV_SERVER_URL; falling back to bundled webview");
      return null;
    }
  }

  private _getHtmlForWebview(webview: vscode.Webview, devServerConfig: DevServerConfig | null) {
    if (devServerConfig) {
      return `<!DOCTYPE html>
        <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${devServerConfig.origin}; script-src 'unsafe-inline' ${devServerConfig.origin}; connect-src ${devServerConfig.origin} ${devServerConfig.wsOrigin} http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:* ${webview.cspSource};">
          <title>OpenCode</title>
        </head>
        <body>
          <div id="root"></div>
          <script type="module" src="${devServerConfig.viteClientUrl}"></script>
          <script type="module" src="${devServerConfig.mainEntryUrl}"></script>
        </body>
        </html>`;
    }

    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this._extensionUri, "out", "main.js"),
    );
    // vite renames the webview stylesheet to out/main.css (see
    // vite.config.ts rollupOptions); out/App.css does not exist, so linking
    // it left the webview unstyled.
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

/**
 * Fallback storage root when the caller does not pass globalStorageUri:
 * derive a stable directory from the extension URI so images still persist.
 */
function _globalStateUriRoot(_globalState: vscode.Memento): string {
  return path.join(require("os").homedir(), ".opencode-vscode");
}
