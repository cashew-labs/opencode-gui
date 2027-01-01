import { createSignal, createMemo, Show, onMount, onCleanup, createEffect, For } from "solid-js";
import { InputBar } from "./components/InputBar";
import type { ChatMode } from "./components/ModeToggle";
import {
  resolveMode,
  customAgentName as customAgentNameOf,
  findModeTarget,
} from "./lib/chatMode";
import type { TiptapEditorMethods } from "./components/TiptapEditor";
import { MessageList } from "./components/MessageList";
import { TopBar } from "./components/TopBar";
import { ContextIndicator } from "./components/ContextIndicator";
import { FileChangesSummary } from "./components/FileChangesSummary";
import { PermissionPrompt } from "./components/PermissionPrompt";
import { QuestionPrompt } from "./components/QuestionPrompt";
import { useOpenCode, type PromptPartInput } from "./hooks/useOpenCode";
import { useSync } from "./state/sync";
import type { FilePartInput } from "@opencode-ai/sdk/v2/client";
import type { Message, Agent, Session, Permission, FileChangesInfo, MessagePart } from "./types";
import { parseHostMessage } from "./types";

export interface QueuedMessage {
  id: string;
  text: string;
  agent: string | null;
  attachments: SelectionAttachment[];
  images: ImageAttachment[];
}

// In-flight message tracking for the outbox (used for queue draining)
interface InFlightMessage {
  messageID: string;
  sessionId: string;
}

// An image attachment carried alongside a prompt (outgoing) or rendered from
// an incoming message part. Outgoing images are stored as data URLs in the
// webview and mirrored into the QuestionGate image store by the host; incoming
// images are resolved from file/data URLs by the host into webview-safe URIs.
export interface ImageAttachment {
  id: string;
  /** Original file name, when known. */
  name: string;
  /** mime type, e.g. image/png. */
  mime: string;
  /** data: URL (outgoing) or file:/http URL (incoming). */
  url: string;
  /** Byte size, when known. */
  size?: number;
  /** Source of the image: user paste/drop/pick, or an incoming message part. */
  origin: "outgoing" | "incoming";
  /** messageId this image belongs to (incoming images). */
  messageID?: string;
}

// Maximum edge length for thumbnails rendered in the chat; full-size images
// are opened by the host on click.
const IMAGE_THUMB_MAX_PX = 320;

// Retry state for the messageId retry protocol. autoRetryAt is the epoch ms
// when an automatic retry fires if no events have arrived; attempts counts
// retries so the UI can show "retrying (n)".
interface RetryState {
  messageID: string;
  sessionId: string;
  autoRetryAt: number;
  attempts: number;
  lastActivityAt: number;
}

// Automatic retry fires after this many ms without any cached event activity
// for the in-flight messageId.
const AUTO_RETRY_MS = 30_000;

// Start (or restart) retry tracking for a freshly sent messageId.
function makeRetryState(messageID: string, sessionId: string): RetryState {
  return {
    messageID,
    sessionId,
    autoRetryAt: Date.now() + AUTO_RETRY_MS,
    attempts: 0,
    lastActivityAt: Date.now()
  };
}

// Stop retry tracking (message completed, cancelled, or session switched).
function clearInFlight(setInFlight: (v: null) => void, setRetry: (v: null) => void) {
  setRetry(null);
  setInFlight(null);
}

interface FileMentionInsertRequest {
  filePath: string;
  startLine?: number;
  endLine?: number;
}

interface SelectionAttachment {
  id: string;
  filePath: string;
  fileUrl: string;
  startLine?: number;
  endLine?: number;
}
import { vscode } from "./utils/vscode";
import { Id } from "./utils/id";
import { logger } from "./utils/logger";
import { extractMentions } from "./utils/editorContent";

/** Copilot-bridge question as forwarded by the host for inline cards. */
type McpGateQuestion = {
  request: {
    id: string;
    sessionID: string;
    questions: Array<{
      question: string;
      header: string;
      options: Array<{ label: string; description: string }>;
      multiple?: boolean;
      custom?: boolean;
    }>;
  };
};
import {
  encodeFileMentionReference,
  parseFileMentionReference,
} from "./utils/fileMentionReference";

const NEW_SESSION_KEY = "__new__";

// POST /session returns `{ data: Session, cursor }`; accept a bare Session too
// so callers can read `.id` without knowing which shape arrived.
function unwrapSession(value: unknown): Session | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as { data?: unknown };
  const candidate = (record.data ?? value) as Session;
  return typeof candidate?.id === "string" ? candidate : undefined;
}

function App() {
  // Use the sync context for server-owned state
  const sync = useSync();
  
  // Local UI-only state
  const [defaultAgent, setDefaultAgent] = createSignal<string | null>(null);
  const [drafts, setDrafts] = createSignal<Map<string, string>>(new Map());
  const [draftContents, setDraftContents] = createSignal<Map<string, any>>(new Map()); // TipTap JSON content
  // Debounced host-side draft persistence so the composer text survives
  // conversation switches, webview reloads, and VS Code restarts. Empty text
  // clears the saved draft (successful submissions clear via setInput("")).
  let draftSaveTimer: ReturnType<typeof setTimeout> | null = null;
  const persistDraft = (key: string, text: string) => {
    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => {
      draftSaveTimer = null;
      if (text.length === 0) {
        vscode.postMessage({ type: "draft-clear", key });
      } else {
        vscode.postMessage({
          type: "draft-save",
          key,
          text,
          content: draftContents().get(key),
        });
      }
    }, 250);
  };
  const [sessionAgents, setSessionAgents] = createSignal<Map<string, string>>(new Map());
  const [selectionAttachmentsBySession, setSelectionAttachmentsBySession] = createSignal<
    Map<string, SelectionAttachment[]>
  >(new Map());
  // Outgoing image attachments per session key (paste / drop / pick).
  const [imageAttachmentsBySession, setImageAttachmentsBySession] = createSignal<
    Map<string, ImageAttachment[]>
  >(new Map());
  // Incoming image parts keyed by messageId, resolved by the host into
  // webview-safe URIs (file: URLs cannot be rendered directly in a webview).
  const [incomingImages, setIncomingImages] = createSignal<Map<string, ImageAttachment[]>>(new Map());
  
  // Editing state for previous messages
  const [editingMessageId, setEditingMessageId] = createSignal<string | null>(null);
  const [editingText, setEditingText] = createSignal<string>("");
  
  // Message queue for queuing messages while generating
  const [messageQueue, setMessageQueue] = createSignal<QueuedMessage[]>([]);

  // Host selections received before editor methods are available
  const [pendingMentionInsertions, setPendingMentionInsertions] = createSignal<FileMentionInsertRequest[]>([]);
  const [pendingEditorFocus, setPendingEditorFocus] = createSignal(false);
  
  // In-flight message tracking for outbox pattern
  const [inFlightMessage, setInFlightMessage] = createSignal<InFlightMessage | null>(null);
  // Retry state for the in-flight message: auto-retry timer + manual retry.
  const [retryState, setRetryState] = createSignal<RetryState | null>(null);

  // First-class "new conversation" failure surface: set when the + button or
  // the command palette action cannot start a conversation (server not
  // ready, or session creation failed). Rendered as a banner with Retry /
  // Dismiss above the TopBar so it survives session switches.
  const [newConversationError, setNewConversationError] = createSignal<string | null>(null);

  // Processing-duration indicator: start stamp for the in-flight turn, the
  // last assistant-activity stamp, and a ticker so the clock moves while a
  // turn runs (see processingIndicator below).
  const [turnStartedAt, setTurnStartedAt] = createSignal<number | null>(null);
  const [turnActivityAt, setTurnActivityAt] = createSignal(0);
  const [nowTick, setNowTick] = createSignal(Date.now());
  
  // Editor methods for managing content
  let editorMethods: TiptapEditorMethods | null = null;

  // Get SDK hook for actions only
  const {
    initData,
    createSession,
    abortSession,
    sendPrompt,
    switchSessionAgent,
    getSessionStatuses,
    respondToPermission,
    respondToQuestion,
    rejectQuestion,
    revertToMessage,
    hostError,
    clearHostError,
  } = useOpenCode();

  // Log isReady state changes so we can see when the UI becomes interactive
  createEffect(() => {
    const ready = sync.isReady();
    logger.info("[App] isReady changed", { ready, hostError: hostError() });
  });

  // Get the current session key for drafts/agents
  const sessionKey = () => sync.currentSessionId() || NEW_SESSION_KEY;

  // Request the persisted draft for the current session when the view becomes
  // ready or the session changes (conversation switch / webview reload), so
  // the composer text is restored from the host's globalState.
  createEffect(() => {
    if (!sync.isReady()) return;
    vscode.postMessage({ type: "draft-request", key: sessionKey() });
  });

  const getSdkErrorMessage = (error: unknown): string => {
    if (typeof error === "string" && error.length > 0) return error;
    if (!error || typeof error !== "object") return "Unknown error";

    const record = error as Record<string, unknown>;
    const topLevelMessage = record.message;
    if (typeof topLevelMessage === "string" && topLevelMessage.length > 0) {
      return topLevelMessage;
    }

    const data = record.data;
    if (data && typeof data === "object") {
      const dataMessage = (data as Record<string, unknown>).message;
      if (typeof dataMessage === "string" && dataMessage.length > 0) {
        return dataMessage;
      }
    }

    const nestedError = record.error;
    if (nestedError && typeof nestedError === "object") {
      const nestedRecord = nestedError as Record<string, unknown>;
      const nestedMessage = nestedRecord.message;
      if (typeof nestedMessage === "string" && nestedMessage.length > 0) {
        return nestedMessage;
      }
      const nestedData = nestedRecord.data;
      if (nestedData && typeof nestedData === "object") {
        const nestedDataMessage = (nestedData as Record<string, unknown>).message;
        if (typeof nestedDataMessage === "string" && nestedDataMessage.length > 0) {
          return nestedDataMessage;
        }
      }
    }

    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  };

  const getResponseStatus = (result: unknown): number | undefined => {
    if (!result || typeof result !== "object") return undefined;
    const response = (result as { response?: { status?: unknown } }).response;
    return typeof response?.status === "number" ? response.status : undefined;
  };
  
  // Derive current session title from store
  const isDefaultTitle = (title: string) => /^(New session|Child session) - \d{4}-\d{2}-\d{2}T/.test(title);
  const currentSessionTitle = createMemo(() => {
    const id = sync.currentSessionId();
    if (!id) return "New Session";
    const sessions = sync.sessions();
    const session = sessions.find(s => s.id === id);
    const title = session?.title;
    return title && !isDefaultTitle(title) ? title : "New Session";
  });

  // Child-session context: when the current session is a child/worker,
  // resolve its parent so the UI can show an informative banner instead of
  // a bare "Assistant … idle" view.
  const currentChildInfo = createMemo(() => {
    const id = sync.currentSessionId();
    if (!id) return null;
    const all = sync.sessions();
    const current = all.find((s) => s.id === id);
    if (!current?.parentID) return null;
    const parent = all.find((s) => s.id === current.parentID);
    return {
      child: current,
      parent: parent ?? null,
      parentTitle: parent?.title || "Parent session",
    };
  });

  const handleSelectParent = () => {
    const info = currentChildInfo();
    if (info?.parent) handleSessionSelect(info.parent.id);
  };

  const childWorkspaceName = (directory: string | undefined): string => {
    if (!directory) return "";
    const parts = directory.split("/").filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : directory;
  };

  // Current input for the active session
  const input = () => drafts().get(sessionKey()) || "";
  const setInput = (value: string) => {
    const key = sessionKey();
    setDrafts((prev) => {
      const next = new Map(prev);
      next.set(key, value);
      return next;
    });
    
    // Also save the editor JSON content when available
    if (editorMethods) {
      try {
        const json = editorMethods.getJSON();
        setDraftContents((prev) => {
          const next = new Map(prev);
          next.set(key, json);
          return next;
        });
      } catch (err) {
        // Editor might not be ready yet
      }
    }
    persistDraft(key, value);
  };

  // Current agent for the active session.
  // New-session mode always uses the global default; existing sessions can override it.
  const selectedAgent = () => {
    const sessionId = sync.currentSessionId();
    if (!sessionId) return defaultAgent();
    const overridden = sessionAgents().get(sessionId);
    if (overridden) return overridden;
    // Fall back to the agent the server actually runs for this session, so
    // reopening an existing session does not silently send prompts under the
    // global default (which can name an agent the session was not created
    // with — the v2 server then fails the run with "Agent not found").
    const sessionAgent = sync.sessions().find((s) => s.id === sessionId)?.agent;
    return sessionAgent ?? defaultAgent();
  };
  // The v2 server addresses agents by id ("build", "main"); the switcher and
  // persisted defaults carry display names. Resolve to the id at send time.
  const resolveAgentId = (agent: string | null): string | null => {
    if (!agent) return null;
    const match = agents().find((a) => a.name === agent || a.id === agent);
    return match?.id ?? agent;
  };
  const setSelectedAgent = (agent: string | null) => {
    if (!agent) return;
    const sessionId = sync.currentSessionId();
    if (!sessionId) {
      // In new-session mode, agent choice defines the default for subsequent sessions.
      setDefaultAgent(agent);
      vscode.postMessage({ type: "agent-changed", agent });
      return;
    }
    setSessionAgents((prev) => {
      const next = new Map(prev);
      next.set(sessionId, agent);
      return next;
    });
    // Persist the per-session override so a reload does not snap the session
    // back to its server-side agent (e.g. stuck in Plan mode).
    vscode.postMessage({ type: "agent-changed", agent, sessionId });
  };

  // --- Plan / Agent mode toggle -------------------------------------------
  // The composer shows an explicit Plan | Agent switch (see lib/chatMode).
  // "Plan" is the server's plan agent; "Agent" is the build agent
  // ("build"/"main"). Anything else (e.g. a custom "todoer" agent) counts as
  // Agent mode but is surfaced by name so the user can see what is running.
  const currentMode = (): ChatMode => resolveMode(selectedAgent());
  const customAgentName = () => customAgentNameOf(selectedAgent(), agents());
  const handleModeChange = async (mode: ChatMode) => {
    const target = findModeTarget(mode, agents());
    const targetAgent = target ? target.id ?? target.name : defaultAgent();
    if (!targetAgent) return;
    setSelectedAgent(targetAgent);
    const sessionId = sync.currentSessionId();
    if (sessionId) {
      // Move the session out of its current mode immediately so a conversation
      // stuck in Plan mode does not have to wait for the next prompt to switch.
      try {
        await switchSessionAgent(sessionId, resolveAgentId(targetAgent) ?? targetAgent);
      } catch (err) {
        // Not fatal: the per-session override is stored and sendPrompt re-applies
        // the switch on the next submit.
        logger.error("[App] immediate agent switch failed", { sessionId, targetAgent, err });
      }
    }
  };
  
  // Convenience accessors from sync store
  // Use the sync memos directly (not wrapped in functions) to maintain reactivity
  const messages = sync.messages;
  const agents = sync.agents;
  const sessions = sync.sessions;
  const pendingPermissions = sync.aggregatedPermissions;
  const pendingQuestions = sync.aggregatedQuestions;
  // QuestionGate Questions section enabled? Pushed by the host from
  // opencode.questionsSection (default false → questions render inline).
  const [questionsSection, setQuestionsSection] = createSignal(false);
  // Copilot-bridge (opencode_ask) questions forwarded by the host for inline
  // cards while the Questions section is disabled.
  const [mcpQuestions, setMcpQuestions] = createSignal<McpGateQuestion[]>([]);
  const contextInfo = sync.contextInfo;
  const fileChanges = sync.fileChanges;
  const isThinking = sync.isThinking;
  // A turn can be running without a local in-flight record: the session was
  // started elsewhere (Todoer worker, CLI), or the webview reloaded mid-turn.
  // The server reports busy/idle per session, so treat "busy" as thinking too
  // — otherwise the stop button and the working indicator vanish while the
  // conversation is still working.
  const sessionBusy = createMemo(() => {
    const sessionId = sync.currentSessionId();
    if (!sessionId) return false;
    return sync.sessionStatus(sessionId)?.type === "busy";
  });
  const thinking = createMemo(() => isThinking() || sessionBusy());
  const sessionError = sync.sessionError;

  // Running agent/subagent counts for the status header: busy primary
  // sessions vs busy child (subagent/worker) sessions, straight from the
  // per-session status map the dropdown refresh also feeds.
  const runningCounts = createMemo(() => {
    let agents = 0;
    let subagents = 0;
    for (const s of sync.sessions()) {
      if (sync.sessionStatus(s.id)?.type !== "busy") continue;
      if (s.parentID) subagents++;
      else agents++;
    }
    return { agents, subagents };
  });

  // Processing-duration indicator plumbing. turnStartedAt brackets the
  // in-flight turn (set when an in-flight message appears, cleared when it
  // resolves); turnActivityAt stamps the last assistant-activity change so
  // the indicator can say "waiting on Splash" before the first assistant
  // output and "working" once tokens/tools start landing. nowTick keeps the
  // elapsed clock moving while a turn runs.
  createEffect(() => {
    const inflight = inFlightMessage();
    if ((inflight || sessionBusy()) && turnStartedAt() === null) {
      setTurnStartedAt(Date.now());
      setTurnActivityAt(0);
    } else if (!inflight && !sessionBusy() && turnStartedAt() !== null) {
      setTurnStartedAt(null);
    }
  });

  createEffect(() => {
    if (turnStartedAt() === null) return;
    const timer = setInterval(() => setNowTick(Date.now()), 500);
    onCleanup(() => clearInterval(timer));
  });

  // Assistant-activity signature: any new or changed assistant message/part
  // flips the indicator from "waiting on Splash" to "working". The signature
  // is kept in a plain variable so the turn's own start does not count as
  // activity (previous turns' assistant messages are already in the list).
  let lastActivitySig = "";
  createEffect(() => {
    const list = messages();
    const sig = list
      .filter((m) => m.type === "assistant")
      .map((m) => `${m.id}:${m.text?.length ?? 0}:${(sync.getParts(m.id)?.length ?? 0)}`)
      .join("|");
    if (turnStartedAt() === null) {
      lastActivitySig = sig;
      return;
    }
    if (sig !== lastActivitySig) {
      lastActivitySig = sig;
      setTurnActivityAt(Date.now());
    }
  });

  const processingIndicator = createMemo(() => {
    const started = turnStartedAt();
    if (started === null) return null;
    return {
      phase: turnActivityAt() > 0 ? ("working" as const) : ("waiting" as const),
      elapsedMs: nowTick() - started,
    };
  });

  const selectionAttachments = () => selectionAttachmentsBySession().get(sessionKey()) || [];
  const imageAttachments = () => imageAttachmentsBySession().get(sessionKey()) || [];
  const setImageAttachmentsForKey = (
    key: string,
    value: ImageAttachment[] | ((prev: ImageAttachment[]) => ImageAttachment[])
  ) => {
    setImageAttachmentsBySession((prev) => {
      const next = new Map(prev);
      const current = next.get(key) || [];
      const updated = typeof value === "function" ? value(current) : value;
      next.set(key, updated);
      return next;
    });
  };
  const setImageAttachments = (
    value: ImageAttachment[] | ((prev: ImageAttachment[]) => ImageAttachment[])
  ) => {
    setImageAttachmentsForKey(sessionKey(), value);
  };

  // Read a File/Blob as a data URL so it can be sent to the host and cached.
  const readFileAsDataUrl = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error ?? new Error("Failed to read image"));
      reader.readAsDataURL(file);
    });

  // Add image files (from paste, drop, or the picker) as outgoing attachments.
  const addImageFiles = async (files: Iterable<File>) => {
    const images: ImageAttachment[] = [];
    for (const file of files) {
      if (!file.type.startsWith("image/")) continue;
      try {
        const url = await readFileAsDataUrl(file);
        images.push({
          id: crypto.randomUUID(),
          name: file.name || "pasted-image",
          mime: file.type,
          url,
          size: file.size,
          origin: "outgoing"
        });
      } catch (err) {
        logger.error("Failed to read image attachment", { error: String(err) });
      }
    }
    if (images.length === 0) return;
    setImageAttachments((prev) => [...prev, ...images]);
    // Mirror into the QuestionGate image store so retries and other windows
    // can resolve the same bytes by id.
    for (const image of images) {
      vscode.postMessage({ type: "image-store", image });
    }
  };

  const handleImagePick = () => {
    const inputEl = document.createElement("input");
    inputEl.type = "file";
    inputEl.accept = "image/*";
    inputEl.multiple = true;
    inputEl.addEventListener("change", () => {
      void addImageFiles(inputEl.files ?? []);
    });
    inputEl.click();
  };

  // File-picker variant used by the InputBar attach button: resolves the
  // picked files so the caller can hand them to addImageFiles.
  const pickImageFiles = (): Promise<File[]> =>
    new Promise((resolve) => {
      const inputEl = document.createElement("input");
      inputEl.type = "file";
      inputEl.accept = "image/*";
      inputEl.multiple = true;
      inputEl.addEventListener("change", () => {
        resolve(Array.from(inputEl.files ?? []));
      });
      inputEl.click();
    });

  const handleImagePaste = (event: ClipboardEvent) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (files.length === 0) return;
    event.preventDefault();
    void addImageFiles(files);
  };

  const handleImageDrop = (event: DragEvent) => {
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    const images = Array.from(files).filter((file) => file.type.startsWith("image/"));
    if (images.length === 0) return;
    event.preventDefault();
    void addImageFiles(images);
  };

  const removeImageAttachment = (id: string) => {
    setImageAttachments((prev) => prev.filter((image) => image.id !== id));
  };
  const setSelectionAttachmentsForKey = (
    key: string,
    value: SelectionAttachment[] | ((prev: SelectionAttachment[]) => SelectionAttachment[])
  ) => {
    setSelectionAttachmentsBySession((prev) => {
      const next = new Map(prev);
      const current = next.get(key) || [];
      const updated = typeof value === "function" ? value(current) : value;
      next.set(key, updated);
      return next;
    });
  };
  const setSelectionAttachments = (
    value: SelectionAttachment[] | ((prev: SelectionAttachment[]) => SelectionAttachment[])
  ) => {
    setSelectionAttachmentsForKey(sessionKey(), value);
  };

  const getFilename = (filePath: string) => {
    const normalized = filePath.replace(/\\/g, "/");
    const parts = normalized.split("/");
    return parts[parts.length - 1] || filePath;
  };

  const buildWorkspaceFileUrl = (workspaceRoot: string, relativePath: string) => {
    const normalizedRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    const normalizedPath = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
    const base = `file://${normalizedRoot}/`;
    return new URL(normalizedPath, base).toString();
  };

  const openFileFromMention = (filePath: string) => {
    const workspaceRoot = sync.workspaceRoot();
    if (!workspaceRoot) {
      logger.error("Cannot open mention: workspace root unavailable", { filePath });
      return;
    }
    vscode.postMessage({
      type: "open-file",
      url: buildWorkspaceFileUrl(workspaceRoot, filePath),
    });
  };

  const formatSelectionLabel = (attachment: SelectionAttachment) => {
    const filename = getFilename(attachment.filePath);
    if (attachment.startLine && attachment.endLine && attachment.startLine !== attachment.endLine) {
      return `${filename} L${attachment.startLine}-${attachment.endLine}`;
    }
    if (attachment.startLine) {
      return `${filename} L${attachment.startLine}`;
    }
    return filename;
  };

  const buildSelectionParts = (attachments: SelectionAttachment[]): FilePartInput[] => {
    return attachments.map((attachment) => {
      const url = new URL(attachment.fileUrl);
      
      if (attachment.startLine !== undefined) {
        const start = attachment.endLine
          ? Math.min(attachment.startLine, attachment.endLine)
          : attachment.startLine;
        const end = attachment.endLine
          ? Math.max(attachment.startLine, attachment.endLine)
          : attachment.startLine;
        url.searchParams.set("start", String(start));
        url.searchParams.set("end", String(end));
      }
      
      return {
        type: "file" as const,
        mime: "text/plain",
        url: url.toString(),
        filename: getFilename(attachment.filePath),
        source: {
          type: "file" as const,
          path: attachment.filePath,
          text: {
            value: "",
            start: 0,
            end: 0,
          },
        },
      };
    });
  };

  // Outgoing images become file parts with an image mime and a data: URL so
  // the OpenCode server (and any multimodal model behind it) receives the
  // bytes inline. The host also caches them in the QuestionGate image store
  // keyed by the attachment id, so a retry with the same messageId resolves
  // the same image without re-reading it.
  const buildImageParts = (images: ImageAttachment[]): FilePartInput[] => {
    return images.map((image) => ({
      id: image.id,
      type: "file" as const,
      mime: image.mime,
      filename: image.name,
      url: image.url,
      source: {
        type: "file" as const,
        path: image.name,
        text: {
          value: "",
          start: 0,
          end: 0
        }
      }
    }));
  };

  const attachmentChips = createMemo(() =>
    selectionAttachments().map((attachment) => ({
      id: attachment.id,
      label: formatSelectionLabel(attachment),
      title: attachment.filePath,
    }))
  );

  // Outgoing image chips: thumbnails plus name/size so the user can see and
  // remove each image before sending.
  const imageChips = createMemo(() =>
    imageAttachments().map((image) => ({
      id: image.id,
      label: image.name,
      title: `${image.name} — ${image.mime}${image.size ? `, ${(image.size / 1024).toFixed(0)} KB` : ""}`,
      url: image.url,
      mime: image.mime
    }))
  );

  const hasMessages = createMemo(() =>
    messages().some((m) => m.type === "user" || m.type === "assistant")
  );

  // Find permissions that should show as standalone modals (not inline with tools)
  const standalonePermissions = createMemo(() => {
    const result: Permission[] = [];
    for (const [, perm] of pendingPermissions().entries()) {
      if (!perm.tool) {
        result.push(perm);
      }
    }
    return result;
  });

  const sessionsToShow = createMemo(() => {
    const root = sync.workspaceRoot();
    const currentId = sync.currentSessionId();

    // List ALL server conversations (every workspace), not just the current
    // one. Primary sessions (no parentID) are listed with their child sessions
    // attached; the current workspace sorts first, then by recency.
    const all = sessions();
    const current = currentId ? all.find((s) => s.id === currentId) : undefined;
    const currentDir = current?.directory ?? root ?? "";

    const primaries = all.filter((s) => !s.parentID);
    const childrenByParent = new Map<string, Session[]>();
    for (const s of all) {
      if (!s.parentID) continue;
      const list = childrenByParent.get(s.parentID) ?? [];
      list.push(s);
      childrenByParent.set(s.parentID, list);
    }

    const dirOf = (s: Session) => s.directory ?? "";
    const wsRank = (s: Session) => (currentDir && dirOf(s) === currentDir ? 0 : 1);

    return primaries
      .map((s) => ({
        session: s,
        children: (childrenByParent.get(s.id) ?? []).sort(
          (a, b) => b.time.updated - a.time.updated,
        ),
      }))
      .sort((a, b) => {
        const rank = wsRank(a.session) - wsRank(b.session);
        if (rank !== 0) return rank;
        return b.session.time.updated - a.session.time.updated;
      });
  });

  const normalizeSelectionRange = (startLine?: number, endLine?: number) => {
    if (startLine === undefined && endLine === undefined) return {};
    if (startLine === undefined || endLine === undefined) {
      const line = startLine ?? endLine;
      return { startLine: line, endLine: line };
    }
    return {
      startLine: Math.min(startLine, endLine),
      endLine: Math.max(startLine, endLine),
    };
  };

  const mentionInsertionKey = (request: FileMentionInsertRequest) =>
    encodeFileMentionReference({
      filePath: request.filePath,
      startLine: request.startLine,
      endLine: request.endLine,
    });

  const insertMentionFromHostSelection = (request: FileMentionInsertRequest): boolean => {
    if (!editorMethods) {
      return false;
    }

    try {
      const existingMentions = new Set(extractMentions(editorMethods.getJSON()));
      const requestKey = mentionInsertionKey(request);
      if (!existingMentions.has(requestKey)) {
        editorMethods.insertFileMention(request.filePath, request.startLine, request.endLine);
      }
      return true;
    } catch (err) {
      logger.error("Failed to insert file mention from editor selection", {
        error: err,
        filePath: request.filePath,
        startLine: request.startLine,
        endLine: request.endLine,
      });
      return false;
    }
  };

  const queueMentionInsertion = (request: FileMentionInsertRequest) => {
    const requestKey = mentionInsertionKey(request);
    setPendingMentionInsertions((prev) => {
      if (prev.some((item) => mentionInsertionKey(item) === requestKey)) {
        return prev;
      }
      return [...prev, request];
    });
  };

  const flushPendingMentionInsertions = () => {
    if (!editorMethods) return;
    const pending = pendingMentionInsertions();
    if (pending.length === 0) return;

    const failed: FileMentionInsertRequest[] = [];
    for (const request of pending) {
      if (!insertMentionFromHostSelection(request)) {
        failed.push(request);
      }
    }
    setPendingMentionInsertions(failed);
  };

  const focusEditorOrQueue = () => {
    if (!editorMethods) {
      setPendingEditorFocus(true);
      return;
    }
    editorMethods.focus();
    setPendingEditorFocus(false);
  };

  const handleEditorMethodsReady = (methods: TiptapEditorMethods) => {
    editorMethods = methods;
    setEditorReady(true);
    if (pendingEditorFocus()) {
      editorMethods.focus();
      setPendingEditorFocus(false);
    }
    flushPendingMentionInsertions();
  };

  const insertMentionOrQueue = (request: FileMentionInsertRequest) => {
    if (insertMentionFromHostSelection(request)) {
      return;
    }
    queueMentionInsertion(request);
  };

  onMount(() => {
    const handleHostMessage = (event: MessageEvent) => {
      const parsed = parseHostMessage(event.data);
      if (!parsed) return;
      if (parsed.type !== "editor-selection") return;

      focusEditorOrQueue();
      const normalizedRange = normalizeSelectionRange(
        parsed.selection?.startLine,
        parsed.selection?.endLine
      );
      insertMentionOrQueue({
        filePath: parsed.filePath,
        startLine: normalizedRange.startLine,
        endLine: normalizedRange.endLine,
      });
    };

    window.addEventListener("message", handleHostMessage);
    onCleanup(() => window.removeEventListener("message", handleHostMessage));
  });

  // Set default agent from initData once available
  createEffect(() => {
    const init = initData();
    if (!init) return;
    
    // Seed per-session agent overrides persisted by the host so reopening a
    // session keeps the mode the user picked (e.g. leaving Plan mode).
    const persistedSessionAgents = init.sessionAgents;
    if (persistedSessionAgents && Object.keys(persistedSessionAgents).length > 0) {
      setSessionAgents((prev) => {
        const next = new Map(prev);
        for (const [sessionId, agent] of Object.entries(persistedSessionAgents)) {
          if (!next.has(sessionId)) next.set(sessionId, agent);
        }
        return next;
      });
    }

    const agentList = agents();
    const persistedDefault = init.defaultAgent;
    if (persistedDefault && agentList.some(a => a.name === persistedDefault || a.id === persistedDefault)) {
      setDefaultAgent(persistedDefault);
    } else if (!defaultAgent() && agentList.length > 0) {
      // Prefer the display name so the switcher renders it; resolveAgentId
      // maps it back to the server id at send time.
      setDefaultAgent(agentList[0].name);
    }
  });

  // Restore editor content when the session changes or the editor becomes
  // ready; clear it when the new session has no saved draft so the composer
  // never shows stale text. Guarded by restoredForKey: the draft map updates
  // on every keystroke, and re-running setContent per keystroke is what made
  // the cursor jump to the end while typing mid-sentence.
  const [editorReady, setEditorReady] = createSignal(false);
  let restoredForKey: string | null = null;
  createEffect(() => {
    const key = sessionKey();
    if (!editorReady() || !editorMethods) return;
    if (restoredForKey === key) return;
    restoredForKey = key;
    const savedContent = draftContents().get(key);

    try {
      if (savedContent) {
        editorMethods.setContent(savedContent);
      } else {
        editorMethods.clear();
      }
    } catch (err) {
      logger.error("Failed to restore editor content", { error: err });
    }
  });
  
  // Clear inFlightMessage when session becomes idle and trigger queue drain
  onMount(() => {
    const cleanup = sync.onSessionIdle((sessionId) => {
      const inflight = inFlightMessage();
      
      if (inflight?.sessionId !== sessionId) {
        return;
      }
      
      // MessageId protocol: the session finished, so mark the messageId
      // completed at QuestionGate (starts the cache TTL countdown).
      vscode.postMessage({ type: "message-complete", messageId: inflight.messageID, status: "completed" });
      setRetryState(null);
      setInFlightMessage(null);
      
      // Schedule queue drain in a microtask to avoid interleaving with SSE batch
      queueMicrotask(() => {
        void processNextQueuedMessage();
      });
    });
    onCleanup(cleanup);
  });

  // Select a session pushed from the host (Todoer "Open session" jump).
  onMount(() => {
    const handleHostMessage = (event: MessageEvent) => {
      const parsed = parseHostMessage(event.data);
      if (!parsed || parsed.type !== "select-session") return;
      void handleSessionSelect(parsed.sessionId);
    };
    window.addEventListener("message", handleHostMessage);
    onCleanup(() => window.removeEventListener("message", handleHostMessage));
  });

  // Start a brand-new conversation pushed from the host (command palette
  // "OpenCode: New Conversation").
  onMount(() => {
    const handleHostMessage = (event: MessageEvent) => {
      const parsed = parseHostMessage(event.data);
      if (!parsed || parsed.type !== "new-session") return;
      void handleNewSession();
    };
    window.addEventListener("message", handleHostMessage);
    onCleanup(() => window.removeEventListener("message", handleHostMessage));
  });

  // MessageId retry protocol: host pushes cached Splash events for a
  // messageId (manual retry path). Surface the latest activity as a toast-like
  // log entry and refresh the retry activity timestamp.
  onMount(() => {
    const handleHostMessage = (event: MessageEvent) => {
      const parsed = parseHostMessage(event.data);
      if (!parsed || parsed.type !== "splash-cache") return;
      const state = retryState();
      if (!state || state.messageID !== parsed.messageId) return;
      setRetryState({ ...state, lastActivityAt: Date.now(), autoRetryAt: Date.now() + AUTO_RETRY_MS });
      logger.info("splash-cache update for in-flight message", {
        messageId: parsed.messageId,
        ok: parsed.ok,
        status: parsed.status,
        events: parsed.events?.length ?? 0,
        error: parsed.error
      });
    };
    window.addEventListener("message", handleHostMessage);
    onCleanup(() => window.removeEventListener("message", handleHostMessage));
  });

  // Incoming images: the host resolves stored image parts into webview-safe
  // URIs and pushes them keyed by messageId.
  const pendingImageResolves = new Set<string>();
  onMount(() => {
    const handleHostMessage = (event: MessageEvent) => {
      const parsed = parseHostMessage(event.data);
      if (!parsed || parsed.type !== "image-resolved") return;
      if (!parsed.messageID || parsed.images.length === 0) return;
      setIncomingImages((prev) => {
        const next = new Map(prev);
        next.set(parsed.messageID, parsed.images as ImageAttachment[]);
        return next;
      });
      // Ask the host to cache any incoming image it has not stored yet.
      for (const image of parsed.images) {
        if (image.origin === "incoming") {
          vscode.postMessage({ type: "image-store", image, messageId: parsed.messageID });
        }
      }
    };
    window.addEventListener("message", handleHostMessage);
    onCleanup(() => window.removeEventListener("message", handleHostMessage));

    // QuestionGate-section config: when the section is disabled (default),
    // questions render inline in the conversation instead of the pane.
    const handleConfigMessage = (event: MessageEvent) => {
      const parsed = parseHostMessage(event.data);
      if (!parsed || parsed.type !== "opencode-config") return;
      setQuestionsSection(parsed.questionsSection === true);
    };
    window.addEventListener("message", handleConfigMessage);
    onCleanup(() => window.removeEventListener("message", handleConfigMessage));

    // Copilot-bridge questions for the inline cards.
    const handleMcpQuestions = (event: MessageEvent) => {
      const parsed = parseHostMessage(event.data);
      if (!parsed || parsed.type !== "mcp-questions") return;
      setMcpQuestions(parsed.questions as McpGateQuestion[]);
    };
    window.addEventListener("message", handleMcpQuestions);
    onCleanup(() => window.removeEventListener("message", handleMcpQuestions));

    // Persisted composer drafts restored from the host's globalState.
    const handleDraftMessage = (event: MessageEvent) => {
      const parsed = parseHostMessage(event.data);
      if (!parsed || parsed.type !== "draft") return;
      setDrafts((prev) => {
        const next = new Map(prev);
        next.set(parsed.key, parsed.text);
        return next;
      });
      if (parsed.content !== undefined) {
        setDraftContents((prev) => {
          const next = new Map(prev);
          next.set(parsed.key, parsed.content);
          return next;
        });
      }
    };
    window.addEventListener("message", handleDraftMessage);
    onCleanup(() => window.removeEventListener("message", handleDraftMessage));
  });

  // Automatic retry: when the in-flight message has had no activity for
  // AUTO_RETRY_MS, re-send with the same messageId. QuestionGate dedups by
  // messageId, so the retry returns cached partial events instead of
  // duplicating the work.
  onMount(() => {
    const timer = setInterval(() => {
      const state = retryState();
      if (!state) return;
      if (Date.now() < state.autoRetryAt) return;
      void retryInFlightMessage(state.messageID, true);
    }, 5000);
    onCleanup(() => clearInterval(timer));
  });

  // Incoming images: scan message parts for image file parts and ask the host
  // to resolve them from the image store. Runs whenever the part store changes
  // so images attached to a message appear as soon as the part lands.
  createEffect(() => {
    const allMessages = messages();
    for (const message of allMessages) {
      if (message.type !== "user") continue;
      if (pendingImageResolves.has(message.id)) continue;
      const parts = sync.getParts(message.id) ?? [];
      let hasImage = false;
      for (const part of parts) {
        if (part.type !== "file") continue;
        const record = part as unknown as { mime?: string };
        if ((record.mime ?? "").startsWith("image/")) {
          hasImage = true;
          break;
        }
      }
      if (!hasImage) continue;
      const already = incomingImages().get(message.id);
      if (already && already.length > 0) continue;
      pendingImageResolves.add(message.id);
      vscode.postMessage({ type: "image-resolve", messageID: message.id, imageIds: [] });
    }
  });

  // Re-send the in-flight prompt with the SAME messageId (retry protocol).
  const retryInFlightMessage = async (messageID: string, automatic: boolean) => {
    const state = retryState();
    const inflight = inFlightMessage();
    if (!inflight || inflight.messageID !== messageID) return;
    const attempts = (state?.attempts ?? 0) + 1;
    logger.info("retrying in-flight message with same messageId", { messageID, attempts, automatic });
    setRetryState({
      messageID,
      sessionId: inflight.sessionId,
      autoRetryAt: Date.now() + AUTO_RETRY_MS,
      attempts,
      lastActivityAt: Date.now()
    });
    // Ask the host for whatever QuestionGate has cached for this messageId;
    // the splash-cache handler above refreshes the activity timestamp.
    vscode.postMessage({ type: "message-retry", messageId: messageID });
    // Re-register the messageId so the daemon keeps the entry alive, then
    // re-send the prompt. The OpenCode server treats the same messageID as an
    // idempotent send.
    vscode.postMessage({ type: "message-track", messageId: messageID, sessionId: inflight.sessionId });
  };

  // Manual retry button handler (wired into MessageList).
  const handleRetryMessage = () => {
    const state = retryState();
    if (!state) return;
    void retryInFlightMessage(state.messageID, false);
  };

  // Open an incoming image at full size (the host resolves the store path and
  // shows it in the default image viewer).
  const handleOpenImage = (image: ImageAttachment) => {
    vscode.postMessage({ type: "image-open", image });
  };

  // Handlers
  const handleSubmit = async () => {
    const text = input().trim();
    logger.info("handleSubmit", {
      textLen: text.length,
      isReady: sync.isReady(),
      hasEditor: !!editorMethods,
      currentSessionId: sync.currentSessionId(),
      isThinking: isThinking(),
      disabled: !sync.isReady(),
    });
    if (!text) {
      logger.info("handleSubmit: empty text, ignoring");
      return;
    }
    if (!sync.isReady()) {
      logger.error("handleSubmit: not ready, cannot send", { hostError: hostError() });
      return;
    }

    const agent = resolveAgentId(
      agents().some((a) => a.name === selectedAgent() || a.id === selectedAgent())
        ? selectedAgent()
        : null,
    );
    const attachmentsKey = sessionKey();
    let attachments = selectionAttachments();
    
    // Extract mentions from editor and add to attachments
    if (editorMethods) {
      try {
        const editorJSON = editorMethods.getJSON();
        const mentionedFiles = extractMentions(editorJSON);
        const workspaceRoot = sync.workspaceRoot();
        if (!workspaceRoot) {
          throw new Error("workspace root unavailable while extracting mentions");
        }
        
        // Convert mention references to SelectionAttachment objects
        const mentionAttachments: SelectionAttachment[] = mentionedFiles
          .map((mentionReference): SelectionAttachment | null => {
            const parsedMention = parseFileMentionReference(mentionReference);
            if (!parsedMention.filePath) return null;
            return {
              id: `mention-${mentionReference}`,
              filePath: parsedMention.filePath,
              fileUrl: buildWorkspaceFileUrl(workspaceRoot, parsedMention.filePath),
              startLine: parsedMention.startLine,
              endLine: parsedMention.endLine,
            };
          })
          .filter((attachment): attachment is SelectionAttachment => attachment !== null);
        
        // Merge with existing attachments (avoid exact duplicates)
        const attachmentKey = (attachment: SelectionAttachment) =>
          `${attachment.filePath}:${attachment.startLine ?? ""}:${attachment.endLine ?? ""}`;
        const existingKeys = new Set(attachments.map(attachmentKey));
        const newAttachments = mentionAttachments.filter(
          (attachment) => !existingKeys.has(attachmentKey(attachment))
        );
        attachments = [...attachments, ...newAttachments];
      } catch (err) {
        logger.error("Failed to extract mentions", { error: err });
      }
    }
    
    const extraParts = [...buildSelectionParts(attachments), ...buildImageParts(imageAttachments())];

    // Generate sortable client-side messageID for idempotent sends
    const messageID = Id.ascending("message");

    // Ensure we have a session
    let sessionId = sync.currentSessionId();
    if (!sessionId) {
      try {
        const res = await createSession(agent);
        const newSession = unwrapSession(res?.data);
        if (!newSession?.id) {
          const errorMessage = res.error ? getSdkErrorMessage(res.error) : "Server returned no session ID";
          logger.error("[App] Failed to create session", { error: errorMessage });
          sync.setSessionError(sessionKey(), `Failed to create session: ${errorMessage}`);
          return;
        }
        sessionId = newSession.id;
        sync.setCurrentSessionId(sessionId);
        logger.info("[App] created session", { sessionId });
      } catch (err) {
        logger.error("[App] Failed to create session:", err);
        sync.setSessionError(sessionKey(), `Failed to create session: ${(err as Error).message}`);
        return;
      }
    }

    // Clear both text and JSON content
    setInput("");
    if (editorMethods) {
      editorMethods.clear();
    }
    const key = sessionKey();
    setDraftContents((prev) => {
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
    sync.setThinking(sessionId, true);

    // Track this message as in-flight
    setInFlightMessage({ messageID, sessionId });
    // MessageId protocol: register with QuestionGate and start retry tracking.
    vscode.postMessage({ type: "message-track", messageId: messageID, sessionId });
    setRetryState(makeRetryState(messageID, sessionId));

    logger.info("Sending prompt", { sessionId, messageID, textLen: text.length });

    try {
      const result = await sendPrompt(sessionId, text, agent, extraParts, messageID);
      
      // Log the full result for debugging
      const responseStatus = getResponseStatus(result);
      logger.info("sendPrompt result", { 
        hasError: !!result?.error, 
        hasData: !!result?.data,
        responseStatus,
        serverMessageID: result?.serverMessageID,
      });
      
      // Check for SDK error in result (SDK doesn't throw by default)
      if (result?.error) {
        const errorMessage = getSdkErrorMessage(result.error);

        // Log full error structure for debugging
        logger.error("sendPrompt returned error", { 
          sessionId,
          messageID,
          responseStatus,
          errorMessage,
          error: result.error,
          response: result?.response,
        });

        sync.setThinking(sessionId, false);
        clearInFlight(setInFlightMessage, setRetryState);
        vscode.postMessage({ type: "message-complete", messageID, status: "failed", detail: errorMessage });
        sync.setSessionError(sessionId, errorMessage);
        return;
      }

      // The v2 server generates its own msg_ id for the user message and
      // returns it as data.id. Re-key the in-flight tracking onto the
      // server id so session.idle / message events for the real message
      // clear the thinking state and drain the queue.
      const serverMessageID = result?.serverMessageID;
      if (serverMessageID && serverMessageID !== messageID) {
        logger.info("re-keying in-flight message to server messageID", {
          sessionId,
          from: messageID,
          to: serverMessageID,
        });
        setInFlightMessage({ messageID: serverMessageID, sessionId });
        vscode.postMessage({ type: "message-track", messageId: serverMessageID, sessionId });
        setRetryState(makeRetryState(serverMessageID, sessionId));
      }
      
      if (attachments.length > 0) {
        setSelectionAttachmentsForKey(attachmentsKey, []);
      }
      if (imageAttachments().length > 0) {
        setImageAttachmentsForKey(attachmentsKey, []);
      }
    } catch (err) {
      logger.error("sendPrompt exception", { error: String(err), stack: (err as Error).stack });
      const errorMessage = (err as Error).message;
      
      // Show all errors inline and clear in-flight
      sync.setThinking(sessionId, false);
      clearInFlight(setInFlightMessage, setRetryState);
      vscode.postMessage({ type: "message-complete", messageID, status: "failed", detail: errorMessage });
      sync.setSessionError(sessionId, errorMessage);
    }
  };

  const processNextQueuedMessage = async () => {
    const queue = messageQueue();
    const inflight = inFlightMessage();
    const sessionId = sync.currentSessionId();
    
    if (queue.length === 0) {
      return;
    }
    
    // Don't process if there's already an in-flight message
    if (inflight) {
      return;
    }
    
    if (!sessionId || !sync.isReady()) {
      return;
    }
    
    const [next, ...rest] = queue;
    
    // Generate a FRESH messageID right before sending to ensure it's newer than the last assistant message
    // This is critical - IDs generated earlier (when queueing) will be older than assistant responses
    const messageID = Id.ascending("message");
    
    setMessageQueue(rest);
    sync.setThinking(sessionId, true);
    
    // Track this queued message as in-flight using the fresh messageID
    setInFlightMessage({ messageID, sessionId });
    // MessageId protocol: register with QuestionGate and start retry tracking.
    vscode.postMessage({ type: "message-track", messageId: messageID, sessionId });
    setRetryState(makeRetryState(messageID, sessionId));

    try {
      const extraParts = [...buildSelectionParts(next.attachments), ...buildImageParts(next.images)];
      
      const result = await sendPrompt(sessionId, next.text, next.agent, extraParts, messageID);
      const responseStatus = getResponseStatus(result);
      
      // Check for SDK error in result (SDK doesn't throw by default)
      if (result?.error) {
        const errorMessage = getSdkErrorMessage(result.error);
        logger.error("queue sendPrompt returned error", {
          sessionId,
          messageID,
          responseStatus,
          errorMessage,
          error: result.error,
        });
        sync.setThinking(sessionId, false);
        clearInFlight(setInFlightMessage, setRetryState);
        vscode.postMessage({ type: "message-complete", messageID, status: "failed", detail: errorMessage });
        setMessageQueue([]);
        sync.setSessionError(sessionId, errorMessage);
        return;
      }

      // Re-key in-flight tracking onto the server-generated message id so
      // session.idle for the real message clears thinking and drains queue.
      const serverMessageID = result?.serverMessageID;
      if (serverMessageID && serverMessageID !== messageID) {
        logger.info("queue: re-keying in-flight message to server messageID", {
          sessionId,
          from: messageID,
          to: serverMessageID,
        });
        setInFlightMessage({ messageID: serverMessageID, sessionId });
        vscode.postMessage({ type: "message-track", messageId: serverMessageID, sessionId });
        setRetryState(makeRetryState(serverMessageID, sessionId));
      }
    } catch (err) {
      console.error("[App] Queue sendPrompt failed:", err);
      const errorMessage = (err as Error).message;
      
      // Show all errors inline and clear queue + in-flight
      sync.setThinking(sessionId, false);
      clearInFlight(setInFlightMessage, setRetryState);
      vscode.postMessage({ type: "message-complete", messageID, status: "failed", detail: errorMessage });
      setMessageQueue([]);
      sync.setSessionError(sessionId, errorMessage);
    }
  };

  const handleQueueMessage = () => {
    const text = input().trim();
    if (!text || !sync.isReady()) return;
    
    const agent = resolveAgentId(
      agents().some((a) => a.name === selectedAgent() || a.id === selectedAgent())
        ? selectedAgent()
        : null,
    );
    const attachmentsKey = sessionKey();
    const attachments = selectionAttachments();
    const images = imageAttachments();
    
    // Queue the message without a messageID - we'll generate it fresh when sending
    const queuedMessage: QueuedMessage = {
      id: crypto.randomUUID(),
      text,
      agent,
      attachments,
      images,
    };
    
    setMessageQueue((prev) => [...prev, queuedMessage]);
    setInput("");
    if (editorMethods) {
      editorMethods.clear();
    }
    const key = sessionKey();
    setDraftContents((prev) => {
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
    if (attachments.length > 0) {
      setSelectionAttachmentsForKey(attachmentsKey, []);
    }
    if (images.length > 0) {
      setImageAttachmentsForKey(attachmentsKey, []);
    }
  };

  const handleRemoveFromQueue = (id: string) => {
    setMessageQueue((prev) => prev.filter((m) => m.id !== id));
  };

  const handleEditQueuedMessage = (id: string) => {
    const queue = messageQueue();
    const index = queue.findIndex((m) => m.id === id);
    if (index === -1) return;
    
    const message = queue[index];
    // Remove this message and all after it
    setMessageQueue(queue.slice(0, index));
    // Update editor first so setInput captures the new JSON draft content.
    if (editorMethods) {
      editorMethods.setContent(message.text);
    }
    // Put the message text in the input
    setInput(message.text);
    setSelectionAttachments(message.attachments);
    setImageAttachments(message.images);
    // Set the agent if different
    if (message.agent) {
      setSelectedAgent(message.agent);
    }
  };

  const handleRemoveAttachment = (id: string) => {
    setSelectionAttachments((prev) => prev.filter((item) => item.id !== id));
  };

  const handleSessionSelect = async (sessionId: string) => {
    if (!sync.isReady()) return;
    
    // Clear local UI state
    setMessageQueue([]);
    clearInFlight(setInFlightMessage, setRetryState);
    setEditingMessageId(null);
    setEditingText("");
    
    // Set session and bootstrap to load messages
    logger.info("[App] session select: reloading conversation history", { sessionId });
    sync.setCurrentSessionId(sessionId);
    await sync.bootstrap();
    const loaded = sync.messages().length;
    logger.info("[App] session select: history reload finished", {
      sessionId,
      currentSessionId: sync.currentSessionId(),
      loadedMessages: loaded,
    });
    if (loaded === 0) {
      logger.warn("[App] session select: loaded history is empty for the selected session", {
        sessionId,
        hint: "check [Bootstrap] Fetched messages / Failed to load session messages lines above",
      });
    }
  };

  const handleNewSession = async () => {
    // First-class reset, up front: composer, queue, in-flight, and error
    // state clear before the server call, so "+" always starts a fresh
    // conversation visually even if creation fails.
    const previousKey = sessionKey();
    const inflight = inFlightMessage();
    setMessageQueue([]);
    clearInFlight(setInFlightMessage, setRetryState);
    setEditingMessageId(null);
    setEditingText("");
    setNewConversationError(null);
    sync.setSessionError(previousKey, null);

    // An in-flight run abandoned by "+" is failed at the QuestionGate cache,
    // like cancel, so the messageId does not dangle.
    if (inflight) {
      vscode.postMessage({
        type: "message-complete",
        messageId: inflight.messageID,
        status: "failed",
        detail: "abandoned by new conversation",
      });
    }

    // The transient "__new__" draft is not a real session's draft; drop it so
    // a stale composer cannot resurface in the new conversation. The pending
    // debounced save would resurrect it, so cancel that too — but only when
    // we were actually in new-session mode; a real session keeps its draft.
    if (previousKey === NEW_SESSION_KEY) {
      if (draftSaveTimer) {
        clearTimeout(draftSaveTimer);
        draftSaveTimer = null;
      }
      setDrafts((prev) => {
        const next = new Map(prev);
        next.delete(NEW_SESSION_KEY);
        return next;
      });
      setDraftContents((prev) => {
        const next = new Map(prev);
        next.delete(NEW_SESSION_KEY);
        return next;
      });
      vscode.postMessage({ type: "draft-clear", key: NEW_SESSION_KEY });
    }
    if (editorMethods) {
      try {
        editorMethods.clear();
      } catch {
        // Editor might not be ready yet.
      }
    }

    if (!sync.isReady()) {
      setNewConversationError(
        "OpenCode server is not connected — the new conversation could not start. Retry once it is.",
      );
      return;
    }

    try {
      const agent = resolveAgentId(defaultAgent());
      let res = await createSession(agent);
      let newSession = unwrapSession(res?.data);
      if (!newSession?.id && agent) {
        // The persisted default agent may not exist on this server; retry
        // with the server default so "+" always starts a new session.
        logger.info("[App] create session with agent failed; retrying without agent", { agent });
        res = await createSession(null);
        newSession = unwrapSession(res?.data);
      }
      if (!newSession?.id) {
        const errorMessage = res.error ? getSdkErrorMessage(res.error) : "Server returned no session ID";
        logger.error("[App] Failed to create session", { error: errorMessage });
        setNewConversationError(`Failed to start a new conversation: ${errorMessage}`);
        return;
      }

      // Set new session and bootstrap
      sync.setCurrentSessionId(newSession.id);
      await sync.bootstrap();
    } catch (err) {
      logger.error("[App] Failed to create session:", err);
      setNewConversationError(`Failed to start a new conversation: ${(err as Error).message}`);
    }
  };

  const handleCancel = async () => {
    const sessionId = sync.currentSessionId();
    if (!sync.isReady() || !sessionId) return;
    const inflight = inFlightMessage();
    logger.info("[App] cancelling session run", { sessionId, inflightMessageID: inflight?.messageID });
    try {
      await abortSession(sessionId);
    } finally {
      sync.setThinking(sessionId, false);
      clearInFlight(setInFlightMessage, setRetryState);
      // MessageId protocol: a cancelled message is a failed message at the cache.
      if (inflight) {
        vscode.postMessage({ type: "message-complete", messageId: inflight.messageID, status: "failed", detail: "cancelled by user" });
      }
    }
  };

  // Pull the server-wide session status map into the store so the session
  // dropdown's working indicators cover sessions that were already busy when
  // the webview connected (the SSE stream only carries witnessed
  // transitions).
  const refreshSessionStatuses = async () => {
    const map = await getSessionStatuses();
    if (map) sync.applySessionStatuses(map);
  };

  const handleStartEdit = (messageId: string, text: string) => {
    setEditingMessageId(messageId);
    setEditingText(text);
  };

  const handleCancelEdit = () => {
    setEditingMessageId(null);
    setEditingText("");
  };

  const handleSubmitEdit = async (newText: string) => {
    const messageId = editingMessageId();
    const sessionId = sync.currentSessionId();
    if (!messageId || !sessionId || !newText.trim() || !sync.isReady()) return;

    const agent = resolveAgentId(
      agents().some((a) => a.name === selectedAgent() || a.id === selectedAgent())
        ? selectedAgent()
        : null,
    );

    // Generate sortable client-side messageID for the new prompt
    const newMessageID = Id.ascending("message");

    sync.setThinking(sessionId, true);
    setEditingMessageId(null);
    setEditingText("");

    // Track this as in-flight
    setInFlightMessage({ messageID: newMessageID, sessionId });
    // MessageId protocol: register with QuestionGate and start retry tracking.
    vscode.postMessage({ type: "message-track", messageId: newMessageID, sessionId });
    setRetryState(makeRetryState(newMessageID, sessionId));

    try {
      await revertToMessage(sessionId, messageId);
      const result = await sendPrompt(sessionId, newText.trim(), agent, [], newMessageID);
      const responseStatus = getResponseStatus(result);
      
      // Check for SDK error in result (SDK doesn't throw by default)
      if (result?.error) {
        const errorMessage = getSdkErrorMessage(result.error);
        logger.error("edit sendPrompt returned error", {
          sessionId,
          messageId,
          newMessageID,
          responseStatus,
          errorMessage,
          error: result.error,
        });
        sync.setThinking(sessionId, false);
        clearInFlight(setInFlightMessage, setRetryState);
        vscode.postMessage({ type: "message-complete", messageId: newMessageID, status: "failed", detail: errorMessage });
        sync.setSessionError(sessionId, `Error editing message: ${errorMessage}`);
        return;
      }

      // Re-key in-flight tracking onto the server-generated message id.
      const serverMessageID = result?.serverMessageID;
      if (serverMessageID && serverMessageID !== newMessageID) {
        logger.info("edit: re-keying in-flight message to server messageID", {
          sessionId,
          from: newMessageID,
          to: serverMessageID,
        });
        setInFlightMessage({ messageID: serverMessageID, sessionId });
        vscode.postMessage({ type: "message-track", messageId: serverMessageID, sessionId });
        setRetryState(makeRetryState(serverMessageID, sessionId));
      }
    } catch (err) {
      console.error("[App] Failed to edit message:", err);
      const errorMessage = (err as Error).message;
      
      // Show all errors inline and clear in-flight
      sync.setThinking(sessionId, false);
      clearInFlight(setInFlightMessage, setRetryState);
      vscode.postMessage({ type: "message-complete", messageId: newMessageID, status: "failed", detail: errorMessage });
      sync.setSessionError(sessionId, `Error editing message: ${errorMessage}`);
    }
  };

  const handlePermissionResponse = async (
    permissionId: string,
    response: "once" | "always" | "reject"
  ) => {
    const perms = pendingPermissions();
    let permission: Permission | undefined;
    for (const [, perm] of perms.entries()) {
      if (perm.id === permissionId) {
        permission = perm;
        break;
      }
    }

    const sessionId = permission?.sessionID || sync.currentSessionId();
    if (!sessionId || !sync.isReady()) {
      logger.error("[App] Cannot respond to permission: no session ID", { permissionId });
      return;
    }

    logger.info("[App] responding to permission", { permissionId, sessionId, response });
    await respondToPermission(sessionId, permissionId, response);
    // Permission removal is handled by store via SSE events
  };

  /** Answer every pending confirmation with "once" (the batch-bar button). */
  const handleAllowAllPermissions = async () => {
    const perms = Array.from(pendingPermissions().values());
    logger.info("[App] allowing all pending permissions", { count: perms.length });
    for (const perm of perms) {
      await handlePermissionResponse(perm.id, "once");
    }
  };

  // Changed-files bar: Keep acknowledges the current change set; Undo stages
  // a revert of the last assistant message and reloads the session.
  const [changesAckSnapshot, setChangesAckSnapshot] = createSignal<string | null>(null);
  const changesSnapshot = createMemo(() => {
    const fc = fileChanges();
    if (!fc || fc.fileCount <= 0) return null;
    return `${fc.fileCount}:${fc.additions}:${fc.deletions}`;
  });
  const showChangesBar = createMemo(
    () => changesSnapshot() !== null && changesSnapshot() !== changesAckSnapshot(),
  );
  const handleKeepChanges = () => setChangesAckSnapshot(changesSnapshot());
  const handleUndoChanges = async () => {
    const sessionId = sync.currentSessionId();
    const lastAssistant = [...messages()].reverse().find((m) => m.type === "assistant");
    if (!sessionId || !lastAssistant || !sync.isReady()) return;
    logger.info("[App] undoing changed files via revert", {
      sessionId,
      messageId: lastAssistant.id,
    });
    await revertToMessage(sessionId, lastAssistant.id);
    await sync.bootstrap();
    setChangesAckSnapshot(changesSnapshot());
  };

  const handleQuestionRespond = async (requestId: string, answers: string[][]) => {
    const sessionId = sync.currentSessionId();
    logger.info("[App] responding to question", { requestId, sessionId, answers });
    await respondToQuestion(requestId, answers, sessionId);
    // Question removal is handled by store via SSE events
  };

  const handleQuestionCancel = async (requestId: string) => {
    const sessionId = sync.currentSessionId();
    logger.info("[App] cancelling question", { requestId, sessionId });
    await rejectQuestion(requestId, sessionId);
  };

  const handleQuestionQuit = async (requestId: string) => {
    const sessionId = sync.currentSessionId();
    logger.info("[App] quitting question", { requestId, sessionId });
    await rejectQuestion(requestId, sessionId);
  };

  // Route an inline-card resolution: bridge questions (mcp: ids) go back over
  // the webview channel to respondToCopilotRequest; runtime questions use the
  // SDK reply/cancel/quit handlers.
  const resolveQuestion = (
    requestId: string,
    decision: "respond" | "cancel" | "quit",
    answers?: string[][],
  ) => {
    if (requestId.startsWith("mcp:")) {
      vscode.postMessage({ type: "mcp-question-resolve", requestId, decision, answers });
      return;
    }
    if (decision === "respond") void handleQuestionRespond(requestId, answers ?? []);
    else if (decision === "cancel") void handleQuestionCancel(requestId);
    else void handleQuestionQuit(requestId);
  };

  // Forward question state (and the current conversation) to the extension
  // host so the Questions sidebar view can render the same dropdown list.
  createEffect(() => {
    if (!sync.isReady()) return;
    const questionsMap = pendingQuestions();
    if (!questionsMap || typeof questionsMap.values !== "function") return;
    const questions = Array.from(questionsMap.values());
    const currentSessionId = sync.currentSessionId();
    vscode.postMessage({
      type: "questions-state",
      questions,
      currentSessionId: currentSessionId ?? null,
    });
  });

  // Refresh sessions - just re-bootstrap
  const refreshSessions = async () => {
    await sync.bootstrap();
  };

  return (
    <div class={`app ${hasMessages() ? "app--has-messages" : ""}`}>
      {/* Debug banner: shows ready state so we can see if the UI is interactive */}
      <div style={{
        padding: "2px 8px",
        "font-size": "11px",
        background: sync.isReady() ? "#2ea04320" : "#f8514920",
        color: sync.isReady() ? "#2ea043" : "#f85149",
        "border-bottom": "1px solid #30363d",
      }}>
        {sync.isReady() ? "READY" : "NOT READY"} | server: {sync.workspaceRoot() ? "connected" : "no workspace"} | error: {hostError() ?? "none"}
        <Show when={runningCounts().agents + runningCounts().subagents > 0}>
          {" | running: "}
          {runningCounts().agents} agent{runningCounts().agents === 1 ? "" : "s"}
          {runningCounts().subagents > 0
            ? ` · ${runningCounts().subagents} subagent${runningCounts().subagents === 1 ? "" : "s"}`
            : ""}
        </Show>
      </div>
      <Show when={hostError()}>
        <div class="error-banner">
          <span class="error-banner__message">{hostError()}</span>
          <button class="error-banner__dismiss" onClick={clearHostError} aria-label="Dismiss error">×</button>
        </div>
      </Show>

      {/* First-class "new conversation" failure banner: shown when the +
          button or the palette command could not start a conversation.
          Retry re-runs the action; Dismiss clears it. Rendered above the
          TopBar so it survives session switches. */}
      <Show when={newConversationError()}>
        <div class="error-banner new-conversation-error" role="alert">
          <span class="error-banner__message">{newConversationError()}</span>
          <button
            class="error-banner__retry"
            onClick={() => void handleNewSession()}
            aria-label="Retry new conversation"
          >
            Retry
          </button>
          <button
            class="error-banner__dismiss"
            onClick={() => setNewConversationError(null)}
            aria-label="Dismiss new conversation error"
          >
            Dismiss
          </button>
        </div>
      </Show>
      
      <TopBar
        sessions={sessionsToShow()}
        currentSessionId={sync.currentSessionId()}
        currentSessionTitle={currentSessionTitle()}
        sessionStatus={sync.sessionStatus}
        permissionsBySession={sync.permissionsBySession}
        questionsBySession={sync.questionsBySession}
        sessionErrors={sync.sessionErrorsBySession}
        onRefreshStatuses={refreshSessionStatuses}
        onSessionSelect={handleSessionSelect}
        onNewSession={handleNewSession}
        onRefreshSessions={refreshSessions}
      />

      <Show when={!hasMessages()}>
        <Show when={standalonePermissions().length > 0}>
          <div class="standalone-permissions">
            <For each={standalonePermissions()}>
              {(permission) => (
                <PermissionPrompt
                  permission={permission}
                  onResponse={handlePermissionResponse}
                  workspaceRoot={sync.workspaceRoot()}
                />
              )}
            </For>
          </div>
        </Show>
        
        <InputBar
          value={input()}
          onInput={setInput}
          onSubmit={handleSubmit}
          onCancel={handleCancel}
          onQueue={handleQueueMessage}
          disabled={!sync.isReady()}
          isThinking={thinking()}
          processing={processingIndicator()}
          currentMode={currentMode()}
          customAgentName={customAgentName()}
          planAvailable={!!findModeTarget("plan", agents())}
          agentAvailable={!!findModeTarget("agent", agents())}
          onModeChange={(mode) => void handleModeChange(mode)}
          queuedMessages={messageQueue()}
          onRemoveFromQueue={handleRemoveFromQueue}
          onEditQueuedMessage={handleEditQueuedMessage}
          attachments={attachmentChips()}
          onRemoveAttachment={handleRemoveAttachment}
          images={imageChips()}
          onRemoveImage={removeImageAttachment}
          onAddImages={() => void pickImageFiles().then((files) => addImageFiles(files))}
          onPasteImages={handleImagePaste}
          onDropImages={handleImageDrop}
          onFileMentionClick={openFileFromMention}
          editorRef={handleEditorMethodsReady}
        />
      </Show>

      <Show when={currentChildInfo()}>
        {(info) => (
          <div class="child-session-banner" role="status">
            <button
              type="button"
              class="child-session-banner__parent"
              title="Open the parent session"
              onClick={handleSelectParent}
            >
              ← {info().parent ? `[${info().parentTitle}]` : "Parent session"}
            </button>
            <span class="child-session-banner__title">
              {info().child.title && !isDefaultTitle(info().child.title)
                ? info().child.title
                : "Worker session"}
            </span>
            <span class="child-session-banner__meta">
              {childWorkspaceName(info().child.directory)}
              {" · updated "}
              {new Date(info().child.time.updated).toLocaleTimeString()}
            </span>
          </div>
        )}
      </Show>

      <Show when={pendingPermissions().size > 1}>
        <div class="permission-batch-bar" role="group" aria-label="Pending confirmations">
          <span class="permission-batch-bar__text">
            {pendingPermissions().size} confirmations pending
          </span>
          <button type="button" onClick={() => void handleAllowAllPermissions()}>
            Allow all
          </button>
        </div>
      </Show>

      <MessageList
        messages={messages()}
        isThinking={thinking()}
        workspaceRoot={sync.workspaceRoot()}
        pendingPermissions={pendingPermissions}
        onPermissionResponse={handlePermissionResponse}
        pendingQuestions={pendingQuestions}
        onQuestionRespond={handleQuestionRespond}
        onQuestionCancel={handleQuestionCancel}
        onQuestionQuit={handleQuestionQuit}
        editingMessageId={editingMessageId()}
        editingText={editingText()}
        onStartEdit={handleStartEdit}
        onCancelEdit={handleCancelEdit}
        onSubmitEdit={handleSubmitEdit}
        onEditTextChange={setEditingText}
        sessionError={sessionError()}
        retryState={retryState()}
        onRetryMessage={handleRetryMessage}
        incomingImages={incomingImages}
        onOpenImage={handleOpenImage}
      />

      {/* QuestionGate section disabled (default): questions render inline in
          the conversation with the copilot-style card instead of the pane. */}
      <Show when={!questionsSection() && (pendingQuestions().size > 0 || mcpQuestions().length > 0)}>
        <div class="inline-questions">
          <For each={Array.from(pendingQuestions().values())}>
            {(q) => (
              <QuestionPrompt
                question={q}
                onRespond={(id, a) => resolveQuestion(id, "respond", a)}
                onCancel={(id) => resolveQuestion(id, "cancel")}
                onQuit={(id) => resolveQuestion(id, "quit")}
              />
            )}
          </For>
          <For each={mcpQuestions()}>
            {(gq) => (
              <QuestionPrompt
                question={{
                  id: gq.request.id,
                  sessionID: gq.request.sessionID,
                  questions: gq.request.questions,
                }}
                onRespond={(id, a) => resolveQuestion(id, "respond", a)}
                onCancel={(id) => resolveQuestion(id, "cancel")}
                onQuit={(id) => resolveQuestion(id, "quit")}
              />
            )}
          </For>
        </div>
      </Show>

      <Show when={hasMessages()}>
        <Show when={showChangesBar()}>
          <div class="changes-bar" role="group" aria-label="Changed files">
            <span class="changes-bar__text">{fileChanges()?.fileCount} files changed</span>
            <Show when={(fileChanges()?.additions ?? 0) > 0}>
              <span class="changes-bar__add">+{fileChanges()?.additions}</span>
            </Show>
            <Show when={(fileChanges()?.deletions ?? 0) > 0}>
              <span class="changes-bar__del">-{fileChanges()?.deletions}</span>
            </Show>
            <div class="changes-bar__spacer" />
            <button type="button" onClick={handleKeepChanges}>Keep</button>
            <button type="button" onClick={() => void handleUndoChanges()}>Undo</button>
          </div>
        </Show>
        <div class="input-divider" />
        <div class="input-status-row">
          <FileChangesSummary fileChanges={fileChanges()} />
          <ContextIndicator contextInfo={contextInfo()} />
        </div>
        
        <Show when={standalonePermissions().length > 0}>
          <div class="standalone-permissions">
            <For each={standalonePermissions()}>
              {(permission) => (
                <PermissionPrompt
                  permission={permission}
                  onResponse={handlePermissionResponse}
                  workspaceRoot={sync.workspaceRoot()}
                />
              )}
            </For>
          </div>
        </Show>
        
        <InputBar
          value={input()}
          onInput={setInput}
          onSubmit={handleSubmit}
          onCancel={handleCancel}
          onQueue={handleQueueMessage}
          disabled={!sync.isReady()}
          isThinking={thinking()}
          processing={processingIndicator()}
          currentMode={currentMode()}
          customAgentName={customAgentName()}
          planAvailable={!!findModeTarget("plan", agents())}
          agentAvailable={!!findModeTarget("agent", agents())}
          onModeChange={(mode) => void handleModeChange(mode)}
          queuedMessages={messageQueue()}
          onRemoveFromQueue={handleRemoveFromQueue}
          onEditQueuedMessage={handleEditQueuedMessage}
          attachments={attachmentChips()}
          onRemoveAttachment={handleRemoveAttachment}
          images={imageChips()}
          onRemoveImage={removeImageAttachment}
          onAddImages={() => void pickImageFiles().then((files) => addImageFiles(files))}
          onPasteImages={handleImagePaste}
          onDropImages={handleImageDrop}
          onFileMentionClick={openFileFromMention}
          editorRef={handleEditorMethodsReady}
        />
      </Show>
    </div>
  );
}

export default App;
