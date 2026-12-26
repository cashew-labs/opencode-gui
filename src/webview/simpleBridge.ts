/**
 * SimpleChatBridge — the webview's transport to the chat host.
 *
 * Inside VS Code the host is the extension (SimpleChatViewProvider) and
 * messages travel over `acquireVsCodeApi().postMessage`. In standalone mode
 * (the Playwright harness, or any page that sets `window.OPENCODE_CONFIG`)
 * there is no extension host, so the bridge runs the same
 * {@link SimpleChatService} in-page against the configured QuestionGate /
 * Splash URLs.
 *
 * Both paths speak the identical message union, so SimpleChat.tsx never has
 * to care which side it is on.
 */

import { vscode, hasVscodeApi } from "./utils/vscode";
import {
  SimpleChatService,
  encodeBase64Bytes,
  decodeBase64Bytes,
  type SimpleChatHostMessage,
  type SimpleChatWebviewMessage,
  type SimpleChatFsReply,
  type ChatImage,
} from "../SimpleChatService";
import { createWebPlatform } from "../simpleChatWebHost";
import type { FileBridge, ProcessResult } from "../simpleChatPlatform";

export interface StandaloneConfig {
  /** Splash router base URL (OpenAI-compatible /v1 endpoints). */
  routerUrl?: string;
  /** QuestionGate daemon base URL. */
  gateUrl?: string;
  /** Workspace root reported to the UI. */
  workspaceRoot?: string;
}

type Listener = (message: SimpleChatHostMessage) => void;

let service: SimpleChatService | null = null;
const listeners = new Set<Listener>();
/** Pending delegated file/process requests, keyed by request id. */
const pendingFs = new Map<
  string,
  { resolve: (reply: SimpleChatFsReply) => void; reject: (error: Error) => void }
>();
let fsCounter = 0;

function emit(message: SimpleChatHostMessage) {
  for (const listener of listeners) listener(message);
}

/**
 * Delegated file/process access.
 *
 * Inside VS Code the extension host answers these over the webview channel.
 * In standalone mode the harness installs `window.OPENCODE_FS` (a Node-backed
 * shim) so the same tools work against a real temporary workspace.
 */
function createBridge(): FileBridge | undefined {
  const shim = (window as { OPENCODE_FS?: Record<string, unknown> }).OPENCODE_FS;
  if (!hasVscodeApi && !shim) return undefined;

  const call = async (type: string, payload: Record<string, unknown>): Promise<SimpleChatFsReply> => {
    fsCounter += 1;
    const id = `fs_${Date.now().toString(36)}_${fsCounter}`;
    const message = { type, id, ...payload } as SimpleChatWebviewMessage;
    if (hasVscodeApi) {
      return await new Promise<SimpleChatFsReply>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingFs.delete(id);
          reject(new Error(`Timed out waiting for ${type}`));
        }, 30000);
        pendingFs.set(id, {
          resolve: (reply) => {
            clearTimeout(timer);
            resolve(reply);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        vscode.postMessage(message);
      });
    }
    const handler = shim?.[type.replace(/^sc-/, "")];
    if (typeof handler !== "function") {
      return { type: "sc-fs-result", id, ok: false, error: `No handler for ${type}` };
    }
    return (await (handler as (args: Record<string, unknown>) => Promise<unknown>)(payload)) as SimpleChatFsReply;
  };

  const expectText = async (type: string, payload: Record<string, unknown>) => {
    const reply = await call(type, payload);
    if (!reply.ok) throw new Error(reply.error);
    return reply.text ?? "";
  };

  return {
    readFile: (target) => expectText("sc-fs-read", { target }),
    writeFile: async (target, content) => {
      const reply = await call("sc-fs-write", { target, content });
      if (!reply.ok) throw new Error(reply.error);
    },
    writeBytes: async (target, bytes) => {
      const reply = await call("sc-fs-write-bytes", {
        target,
        base64: encodeBase64Bytes(bytes),
      });
      if (!reply.ok) throw new Error(reply.error);
    },
    readBytes: async (target) => {
      const reply = await call("sc-fs-read-bytes", { target });
      if (!reply.ok) throw new Error(reply.error);
      return decodeBase64Bytes(reply.text ?? "");
    },
    readSlice: async (target, maxBytes) => {
      const reply = await call("sc-fs-read-slice", { target, maxBytes });
      if (!reply.ok) throw new Error(reply.error);
      return { text: reply.text ?? "", truncatedBytes: reply.truncatedBytes ?? 0 };
    },
    stat: async (target) => {
      const reply = await call("sc-fs-stat", { target });
      if (!reply.ok) throw new Error(reply.error);
      return { isFile: reply.isFile === true, size: reply.size ?? 0 };
    },
    readdir: async (target) => {
      const reply = await call("sc-fs-readdir", { target });
      if (!reply.ok) throw new Error(reply.error);
      return reply.entries ?? [];
    },
    run: async (cmd, args, cwd, timeoutMs): Promise<ProcessResult> => {
      const reply = await call("sc-run", { cmd, args, cwd, timeoutMs });
      if (!reply.ok) throw new Error(reply.error);
      return { code: reply.code ?? 0, stdout: reply.text ?? "", stderr: reply.stderr ?? "" };
    },
  };
}

/** Start the in-page service for standalone mode. Idempotent. */
export function startStandaloneBridge(config: StandaloneConfig): SimpleChatService {
  if (service) return service;
  service = new SimpleChatService({
    globalState: createMemoryState(),
    getWorkspaceRoot: () => config.workspaceRoot,
    log: (level, message) => {
      if (level === "error") console.error("[SimpleChat]", message);
      else console.info("[SimpleChat]", message);
    },
    post: (message) => emit(message),
    openFile: async () => {
      // No editor in standalone mode.
    },
    searchFiles: async () => [],
    gateBaseUrl: config.gateUrl,
    platform: createWebPlatform(createBridge()),
  });
  // Point the router at the configured URL so /v1 calls bypass discovery.
  if (config.routerUrl) {
    service.overrideRouterUrl = config.routerUrl;
  }
  // Expose the service so the harness can seed workspace todos and inspect
  // state without going through the message channel.
  (window as { __simpleChatService?: SimpleChatService }).__simpleChatService = service;
  void service.refreshModels();
  return service;
}

/**
 * Minimal in-memory Memento for standalone mode, backed by `window.name` so
 * conversations (and the per-view session-restore pointer) survive a page
 * reload — the standalone equivalent of the extension's globalState.
 */
function createMemoryState() {
  const store = new Map<string, unknown>();
  const READ_KEY = "__opencodeStandaloneState";
  try {
    const raw = window.name;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed[READ_KEY] && typeof parsed[READ_KEY] === "object") {
        for (const [key, value] of Object.entries(parsed[READ_KEY] as Record<string, unknown>)) {
          store.set(key, value);
        }
      }
    }
  } catch {
    // A malformed window.name simply starts empty.
  }
  const flush = () => {
    try {
      window.name = JSON.stringify({
        [READ_KEY]: Object.fromEntries(store.entries()),
      });
    } catch {
      // Storage quota or serialization failure: keep the in-memory copy.
    }
  };
  return {
    get<T>(key: string): T | undefined {
      return store.get(key) as T | undefined;
    },
    update(key: string, value: unknown): Promise<void> {
      store.set(key, value);
      flush();
      return Promise.resolve();
    },
  };
}

/** True when running outside the VS Code webview. */
export function isStandalone(): boolean {
  return !hasVscodeApi;
}

/** Read the standalone config injected by the harness. */
export function readStandaloneConfig(): StandaloneConfig {
  const config = (window as { OPENCODE_CONFIG?: StandaloneConfig }).OPENCODE_CONFIG;
  return config ?? {};
}

/** Send a webview -> host message. */
export function send(message: SimpleChatWebviewMessage) {
  if (hasVscodeApi) {
    vscode.postMessage(message);
    return;
  }
  // Standalone mode answers delegated file/process requests from the harness.
  if (message.type.startsWith("sc-fs-") || message.type === "sc-run") {
    void handleStandaloneFs(message);
    return;
  }
  // The standalone harness can stub the host so tests can drive message
  // handling without the in-page service (e.g. session restore across tabs).
  const host = (window as { __simpleChatHost?: (message: SimpleChatWebviewMessage) => void })
    .__simpleChatHost;
  if (host) {
    host(message);
    return;
  }
  const svc = service;
  if (!svc) return;
  void (async () => {
    switch (message.type) {
      case "ready":
        emit({
          type: "sc-init",
          conversations: svc.getConversations(),
          currentConversationId: svc.getCurrentConversationId(),
          mode: svc.getMode(),
          agentId: svc.getAgentId(),
          model: svc.getModel(),
          models: null,
          permissions: svc.getPermissions(),
          workspaceRoot: readStandaloneConfig().workspaceRoot ?? null,
          verbosity: svc.getVerbosity(),
          todos: svc.getTodos(),
          memories: svc.getCurrentConversationId() ? svc.getMemories(svc.getCurrentConversationId()!) : [],
        });
        break;
      case "sc-prompt":
        if (message.steer) {
          const steered = svc.steer(message.conversationId, message.messageId, message.text, message.images);
          if (!steered) {
            await svc.handlePrompt(message.conversationId, message.messageId, message.text, message.images, message.verbosity, message.inputMode);
          }
          break;
        }
        await svc.handlePrompt(message.conversationId, message.messageId, message.text, message.images, message.verbosity, message.inputMode);
        break;
      case "sc-new":
        svc.newConversation();
        break;
      case "sc-select":
        svc.selectConversation(message.conversationId);
        break;
      case "sc-delete":
        svc.deleteConversation(message.conversationId);
        break;
      case "sc-cancel":
        svc.cancel(message.conversationId);
        break;
      case "sc-retry":
        await svc.handleRetry(message.conversationId, message.messageId);
        break;
      case "sc-permission-reply":
        await svc.replyPermission(message.requestId, message.effect, message.remember);
        break;
      case "sc-model":
        svc.setModel(message.model);
        break;
      case "sc-mode":
        svc.setMode(message.mode);
        break;
      case "sc-agent":
        svc.setAgent(message.agentId);
        break;
      case "sc-verbosity":
        svc.setVerbosity(message.verbosity);
        break;
      case "sc-prompt-verbosity":
        svc.setPromptVerbosity(message.conversationId, message.verbosity);
        break;
      case "sc-rename":
        svc.renameConversation(message.conversationId, message.title);
        break;
      case "sc-remember":
        svc.addMemory(message.scope, message.text);
        break;
      case "sc-todo-toggle":
        svc.toggleTodo(message.id, message.status);
        break;
      case "sc-diff-request":
        await svc.requestDiff(message.conversationId, message.path);
        break;
      case "sc-attachment-action":
        svc.attachmentAction(
          message.conversationId,
          message.messageId,
          message.imageId,
          message.action,
        );
        break;
      case "sc-gear-set":
        await svc.setGear(message.scope, {
          logging: message.logging,
          mcpServers: message.mcpServers,
          agentIds: message.agentIds,
        });
        break;
      case "sc-gear-open":
        await svc.pushGear(message.scope);
        break;
      case "sc-open-file":
        await svc.openFile(message.path, message.startLine, message.endLine);
        break;
      case "sc-search-files": {
        const files = await svc.searchFiles(message.query);
        emit({ type: "sc-search-files-result", files });
        break;
      }
      case "sc-mention-search": {
        const mentions = await svc.searchMentions(message.query);
        emit({ type: "sc-mentions", ...mentions });
        break;
      }
      case "sc-log":
        if (message.level === "error") console.error("[SimpleChat webview]", message.message);
        break;
      default:
        break;
    }
  })();
}

/**
 * Resolve a delegated file/process reply. Called by the host-message path in
 * VS Code mode, where the extension answers on the same channel.
 */
export function resolveFsReply(reply: SimpleChatFsReply) {
  const pending = pendingFs.get(reply.id);
  if (!pending) return;
  pendingFs.delete(reply.id);
  pending.resolve(reply);
}

/** Standalone file/process delegation, backed by `window.OPENCODE_FS`. */
async function handleStandaloneFs(message: SimpleChatWebviewMessage) {
  const shim = (window as { OPENCODE_FS?: Record<string, unknown> }).OPENCODE_FS;
  const id = (message as { id?: string }).id ?? `fs_local_${Date.now()}`;
  const key = message.type.replace(/^sc-/, "");
  const handler = shim?.[key];
  if (typeof handler !== "function") {
    emit({ type: "sc-fs-result", id, ok: false, error: `No handler for ${message.type}` });
    return;
  }
  const { type: _type, id: _id, ...payload } = message as Record<string, unknown>;
  try {
    const result = await (handler as (args: Record<string, unknown>) => Promise<unknown>)(payload);
    emit(result as SimpleChatHostMessage);
  } catch (error) {
    emit({ type: "sc-fs-result", id, ok: false, error: String(error) });
  }
}

/** Subscribe to host -> webview messages. Returns an unsubscribe function. */
export function onHostMessage(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export type { ChatImage };