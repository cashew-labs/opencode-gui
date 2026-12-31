import { createSignal, createEffect, createMemo, For, Show, onMount, onCleanup } from "solid-js";
import { Streamdown } from "./lib/streamdown";
import { messageMarkdownComponents } from "./components/markdownComponents";
import { TiptapEditor, type TiptapEditorMethods } from "./components/TiptapEditor";
import { send, onHostMessage, resolveFsReply } from "./simpleBridge";
import type {
  ChatConversation as HostChatConversation,
  ChatMessage as HostChatMessage,
  ToolCallRecord as HostToolCallRecord,
  PlanItem as HostPlanItem,
  ChangedFile as HostChangedFile,
  PermissionRule as HostPermissionRule,
  PermissionRequest as HostPermissionRequest,
  ChatImage as HostChatImage,
  ChatModelsSnapshot as HostModelsSnapshot,
  ChatVerbosity,
  ChatGearScope,
  ConversationUsage as HostConversationUsage,
  ExchangeRecord,
  WorkspaceTodo,
  MemoryEntry,
  MemoryScope,
  SimpleChatHostMessage,
  MentionEntry,
} from "../SimpleChatService";
import "./App.css";
import "./simple.css";

// ---------------------------------------------------------------------------
// SimpleChat — the lean Copilot-style chat UI for the OpenCode tab.
//
// Plain SolidJS: signals only, no store, no providers. The host
// (SimpleChatViewProvider + SimpleChatService) owns conversations, streams
// the completion, runs tools, and asks for permissions.
// ---------------------------------------------------------------------------

type ChatImage = HostChatImage;
type ToolCallRecord = HostToolCallRecord;
type ChatMessage = HostChatMessage;
type PlanItem = HostPlanItem;
type ChangedFile = HostChangedFile;
type ChatConversation = HostChatConversation;
type PermissionRule = HostPermissionRule;
type PermissionRequest = HostPermissionRequest;
type ModelsSnapshot = HostModelsSnapshot;
type HostMessage = SimpleChatHostMessage;

/** Agents offered by the mode switch (mirrors SimpleChatService.AGENTS). */
const AGENTS: Array<{ id: string; label: string; mode: "plan" | "agent" }> = [
  { id: "plan", label: "Plan", mode: "plan" },
  { id: "agent", label: "Agent", mode: "agent" },
  { id: "reviewer", label: "Reviewer", mode: "agent" },
  { id: "explorer", label: "Explorer", mode: "agent" },
];

const VERBOSITIES: Array<{ id: ChatVerbosity; label: string; title: string }> = [
  { id: "quiet", label: "Quiet", title: "Hide thinking and progress lines" },
  { id: "terse", label: "Terse", title: "Minimal thinking and minimal answer text" },
  { id: "normal", label: "Normal", title: "Show thinking; tool cards only" },
  { id: "detailed", label: "Detailed", title: "Show thinking plus per-step progress lines" },
];

/**
 * Mirror the host's reasoning-block accumulation on the webview copy: a
 * thinking phase that resumes after answer text or tool output starts a new
 * block, so consecutive thinking blocks stay individually drillable.
 */
function appendReasoningBlock(
  blocks: string[] | undefined,
  phaseOpen: boolean,
  delta: string,
): string[] {
  const next = [...(blocks ?? [])];
  if (!phaseOpen || next.length === 0) next.push("");
  next[next.length - 1] += delta;
  return next;
}

function formatRelativeTime(timestamp: number): string {
  const diff = Date.now() - timestamp;
  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ago`;
  if (hours > 0) return `${hours}h ago`;
  if (minutes > 0) return `${minutes}m ago`;
  return "just now";
}

// ---------------------------------------------------------------------------
// Host message handling.
//
// The switch lives outside the component so the bridge (both the VS Code
// webview and the standalone in-page service) can feed it from anywhere.
// ---------------------------------------------------------------------------

interface ChatState {
  setConversations: (
    update: (prev: ChatConversation[]) => ChatConversation[],
  ) => void;
  setCurrentConversationId: (id: string | null) => void;
  setMode: (mode: "plan" | "agent") => void;
  setAgentId: (id: string) => void;
  setSelectedAgentIds: (ids: string[]) => void;
  setModel: (model: string | null) => void;
  setModels: (models: ModelsSnapshot | null) => void;
  setPermissions: (rules: PermissionRule[]) => void;
  setWorkspaceRoot: (root: string | null) => void;
  setStatus: (status: "idle" | "streaming" | "waiting-permission", conversationId?: string | null) => void;
  setUsage: (conversationId: string, usage: HostConversationUsage) => void;
  setHostError: (message: string | null) => void;
  setVerbosity: (verbosity: ChatVerbosity) => void;
  setTodos: (todos: WorkspaceTodo[]) => void;
  setMemories: (memories: MemoryEntry[]) => void;
  setDiffs: (
    update: (prev: Map<string, string>) => Map<string, string>,
  ) => void;
  setGearScope: (scope: ChatGearScope) => void;
  setGearLogging: (logging: boolean) => void;
  setGearMcp: (servers: string[]) => void;
  setAvailableMcp: (servers: Array<{ id: string; label: string }>) => void;
  gearOpen: () => boolean;
  setProgress: (update: (prev: ProgressLine[]) => ProgressLine[]) => void;
  setResolvedPermissions: (
    update: (prev: Map<string, "allow" | "ask" | "deny">) => Map<string, "allow" | "ask" | "deny">,
  ) => void;
  currentConversationId: () => string | null;
  status: () => "idle" | "streaming" | "waiting-permission";
  statusFor: (conversationId: string) => "idle" | "streaming" | "waiting-permission";
  setInput: (text: string) => void;
  setImages: (update: ((prev: ChatImage[]) => ChatImage[]) | ChatImage[]) => void;
  setMentions: (mentions: MentionData) => void;
  setQueued: (update: ((prev: QueuedPrompt[]) => QueuedPrompt[]) | QueuedPrompt[]) => void;
}

/** @-mention candidate lists fed by the host (`sc-mentions`). */
export interface MentionData {
  skills: MentionEntry[];
  commands: MentionEntry[];
  subAgents: MentionEntry[];
}

export interface ProgressLine {
  id: number;
  conversationId: string;
  messageId: string;
  text: string;
  at: number;
}

function applyHostMessage(msg: HostMessage, state: ChatState) {
  switch (msg.type) {
    case "sc-init":
      state.setConversations(() => msg.conversations);
      state.setCurrentConversationId(msg.currentConversationId);
      state.setMode(msg.mode);
      state.setAgentId(msg.agentId);
      state.setSelectedAgentIds(
        msg.conversations.find((c) => c.id === msg.currentConversationId)?.agentIds ?? ["agent"],
      );
      state.setModel(msg.model);
      if (msg.models) state.setModels(msg.models);
      state.setPermissions(msg.permissions);
      state.setWorkspaceRoot(msg.workspaceRoot);
      if (msg.verbosity) state.setVerbosity(msg.verbosity);
      if (msg.todos) state.setTodos(msg.todos);
      if (msg.memories) state.setMemories(msg.memories);
      // Session restore on tab switch: the host answers `ready` with the
      // conversation this view last had open, so the messages list swaps to
      // it here; clear any in-flight draft state that belongs to the old tab.
      state.setInput("");
      state.setImages([]);
      // A conversation switch also drops anything waiting in the queue.
      state.setQueued([]);
      break;
    case "sc-conversations":
      state.setConversations(() => msg.conversations);
      state.setCurrentConversationId(msg.currentConversationId);
      break;
    case "sc-conversation":
      state.setConversations((prev) =>
        prev.map((c) => (c.id === msg.conversation.id ? msg.conversation : c)),
      );
      break;
    case "sc-message":
      state.setConversations((prev) =>
        prev.map((c) => {
          if (c.id !== msg.conversationId) return c;
          const existing = c.messages.findIndex((m) => m.id === msg.message.id);
          const next =
            existing >= 0
              ? c.messages.map((m, i) => (i === existing ? msg.message : m))
              : [...c.messages, msg.message];
          return { ...c, messages: next };
        }),
      );
      break;
    case "sc-delta":
      state.setConversations((prev) =>
        prev.map((c) => {
          if (c.id !== msg.conversationId) return c;
          return {
            ...c,
            messages: c.messages.map((m) =>
              m.id === msg.messageId
                ? {
                    ...m,
                    text: msg.text ? m.text + msg.text : m.text,
                    reasoning: msg.reasoning ? (m.reasoning ?? "") + msg.reasoning : m.reasoning,
                    reasoningBlocks: msg.reasoning
                      ? appendReasoningBlock(m.reasoningBlocks, m.reasoningPhaseOpen === true, msg.reasoning)
                      : m.reasoningBlocks,
                    reasoningPhaseOpen: msg.reasoning ? true : msg.text ? false : m.reasoningPhaseOpen,
                  }
                : m,
            ),
          };
        }),
      );
      break;
    case "sc-tool":
      state.setConversations((prev) =>
        prev.map((c) => {
          if (c.id !== msg.conversationId) return c;
          return {
            ...c,
            messages: c.messages.map((m) => {
              if (m.id !== msg.messageId) return m;
              const calls = m.toolCalls ?? [];
              const index = calls.findIndex((tc) => tc.id === msg.toolCall.id);
              const next =
                index >= 0
                  ? calls.map((tc, i) => (i === index ? msg.toolCall : tc))
                  : [...calls, msg.toolCall];
              return { ...m, toolCalls: next };
            }),
          };
        }),
      );
      break;
    case "sc-plan":
      state.setConversations((prev) =>
        prev.map((c) => (c.id === msg.conversationId ? { ...c, plan: msg.plan } : c)),
      );
      break;
    case "sc-progress":
      state.setProgress((prev) => [
        ...prev.slice(-49),
        {
          id: ++progressCounter,
          conversationId: msg.conversationId,
          messageId: msg.messageId,
          text: msg.text,
          at: Date.now(),
        },
      ]);
      break;
    case "sc-permission":
      // Permissions render inline on the tool card; nothing extra to store.
      break;
    case "sc-permission-resolved":
      state.setResolvedPermissions((prev) => {
        const next = new Map(prev);
        next.set(msg.requestId, msg.effect);
        return next;
      });
      if (state.statusFor(msg.conversationId) === "waiting-permission") {
        state.setStatus("streaming", msg.conversationId);
      }
      break;
    case "sc-changed-files":
      state.setConversations((prev) =>
        prev.map((c) => (c.id === msg.conversationId ? { ...c, changedFiles: msg.files } : c)),
      );
      break;
    case "sc-exchange":
      state.setConversations((prev) =>
        prev.map((c) => {
          if (c.id !== msg.conversationId) return c;
          const list = c.exchanges ?? [];
          const index = list.findIndex((e) => e.id === msg.exchange.id);
          const next =
            index >= 0
              ? list.map((e, i) => (i === index ? msg.exchange : e))
              : [...list, msg.exchange];
          return { ...c, exchanges: next };
        }),
      );
      break;
    case "sc-diff":
      state.setDiffs((prev) => {
        const next = new Map(prev);
        next.set(`${msg.conversationId}:${msg.path}`, msg.diff);
        return next;
      });
      break;
    case "sc-todos":
      state.setTodos(msg.todos);
      break;
    case "sc-memories":
      state.setMemories(msg.memories);
      break;
    case "sc-status":
      state.setStatus(msg.status, msg.conversationId);
      if (msg.model) state.setModel(msg.model);
      break;
    case "sc-usage":
      state.setUsage(msg.conversationId, msg.usage);
      break;
    case "sc-gear-state":
      state.setGearScope(msg.scope);
      state.setGearLogging(msg.settings.logging);
      state.setGearMcp(msg.settings.mcpServers);
      // Only adopt the agent list when the gear is actually open; a background
      // refresh must not clobber the user's in-flight multi-select.
      if (state.gearOpen()) state.setSelectedAgentIds(msg.settings.agentIds);
      state.setAvailableMcp(msg.availableMcp);
      break;
    case "sc-log-line":
      break;
    case "sc-error":
      state.setHostError(msg.message);
      break;
    case "sc-models":
      if (msg.models) state.setModels(msg.models);
      break;
    case "sc-search-files-result":
      break;
    case "sc-mentions":
      state.setMentions({ skills: msg.skills, commands: msg.commands, subAgents: msg.subAgents });
      break;
    case "sc-fs-result":
      // Delegated file/process replies are resolved by the bridge, not the UI.
      resolveFsReply(msg);
      break;
    case "sc-log":
      break;
  }
}

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

/** A message queued while a turn streams; drains when the session goes idle. */
export interface QueuedPrompt {
  id: string;
  conversationId: string;
  text: string;
  images: ChatImage[];
}

let progressCounter = 0;

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 200_000;

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function App() {
  const [conversations, setConversations] = createSignal<ChatConversation[]>([]);
  const [currentConversationId, setCurrentConversationId] = createSignal<string | null>(null);
  const [mode, setMode] = createSignal<"plan" | "agent">("agent");
  const [agentId, setAgentId] = createSignal<string>("agent");
  /** Agents running in parallel for the current conversation's turns. */
  const [selectedAgentIds, setSelectedAgentIds] = createSignal<string[]>(["agent"]);
  const [model, setModel] = createSignal<string | null>(null);
  const [models, setModels] = createSignal<ModelsSnapshot | null>(null);
  const [permissions, setPermissions] = createSignal<PermissionRule[]>([]);
  const [workspaceRoot, setWorkspaceRoot] = createSignal<string | null>(null);
  const [input, setInput] = createSignal("");
  const [images, setImages] = createSignal<ChatImage[]>([]);
  // Per-conversation turn status. The host tags every `sc-status` with the
  // conversationId it belongs to, so several conversations can stream at the
  // same time. `status` is the derived view for the conversation currently
  // open in the UI; `PENDING_KEY` holds optimistic state for a brand-new
  // conversation whose id the host has not assigned yet.
  const PENDING_KEY = "__pending__";
  const [statusByConversation, setStatusByConversation] = createSignal<
    Record<string, "idle" | "streaming" | "waiting-permission">
  >({});
  const status = createMemo<"idle" | "streaming" | "waiting-permission">(() =>
    statusByConversation()[currentConversationId() ?? PENDING_KEY] ?? "idle",
  );
  const statusFor = (conversationId: string) =>
    statusByConversation()[conversationId] ?? "idle";
  const setStatus = (
    next: "idle" | "streaming" | "waiting-permission",
    conversationId?: string | null,
  ) => {
    const id = conversationId ?? currentConversationId() ?? PENDING_KEY;
    setStatusByConversation((prev) => ({ ...prev, [id]: next }));
  };
  const [hostError, setHostError] = createSignal<string | null>(null);
  /**
   * Per-conversation token usage from the router's final usage chunk (or a
   * charsPerToken estimate), rendered in the context chip as used/limit.
   */
  const [usageByConversation, setUsageByConversation] = createSignal<
    Record<string, HostConversationUsage>
  >({});
  const currentUsage = createMemo<HostConversationUsage | null>(() => {
    const id = currentConversationId();
    return id ? usageByConversation()[id] ?? null : null;
  });
  const [verbosity, setVerbosity] = createSignal<ChatVerbosity>("terse");
  const [verbosityMenuOpen, setVerbosityMenuOpen] = createSignal(false);
  const [gearOpen, setGearOpen] = createSignal(false);
  const [gearScope, setGearScope] = createSignal<ChatGearScope>("conversation");
  const [gearLogging, setGearLogging] = createSignal(false);
  const [gearMcp, setGearMcp] = createSignal<string[]>([]);
  const [availableMcp, setAvailableMcp] = createSignal<Array<{ id: string; label: string }>>([]);
  const [attachmentsOpen, setAttachmentsOpen] = createSignal(false);
  const [progress, setProgress] = createSignal<ProgressLine[]>([]);
  const [dropdownOpen, setDropdownOpen] = createSignal(false);
  const [modelMenuOpen, setModelMenuOpen] = createSignal(false);
  const [listening, setListening] = createSignal(false);
  const [speechError, setSpeechError] = createSignal<string | null>(null);
  const [dragOver, setDragOver] = createSignal(false);
  const [resolvedPermissions, setResolvedPermissions] = createSignal<Map<string, "allow" | "ask" | "deny">>(new Map());
  const [todos, setTodos] = createSignal<WorkspaceTodo[]>([]);
  const [memories, setMemories] = createSignal<MemoryEntry[]>([]);
  const [diffs, setDiffs] = createSignal<Map<string, string>>(new Map());
  const [rememberOpen, setRememberOpen] = createSignal(false);
  const [rememberText, setRememberText] = createSignal("");
  const [rememberScope, setRememberScope] = createSignal<MemoryScope>("workspace");
  const [renamingId, setRenamingId] = createSignal<string | null>(null);
  const [renameDraft, setRenameDraft] = createSignal("");
  const [openDiffPath, setOpenDiffPath] = createSignal<string | null>(null);
  /** Per-prompt verbosity override for the current conversation's next turn. */
  const [promptVerbosity, setPromptVerbosity] = createSignal<ChatVerbosity | null>(null);
  /** Prompt-box input mode: chat, slash-command autocomplete, or shell (!). */
  const [inputMode, setInputMode] = createSignal<"chat" | "slash" | "shell">("chat");
  /**
   * Messages queued while a turn streams (⇧⌘⏎). Each entry drains through
   * the host as a fresh prompt once the session goes idle.
   */
  const [queued, setQueued] = createSignal<QueuedPrompt[]>([]);
  /** @-mention candidates (skills, slash commands, sub-agents) from the host. */
  const [mentions, setMentions] = createSignal<MentionData>({ skills: [], commands: [], subAgents: [] });
  let editorMethods: TiptapEditorMethods | null = null;
  let containerRef!: HTMLDivElement;
  let fileInputRef!: HTMLInputElement;
  let recognitionRef: any = null;

  const currentConversation = createMemo(
    () => conversations().find((c) => c.id === currentConversationId()) ?? null,
  );
  const messages = createMemo(() => currentConversation()?.messages ?? []);
  const plan = createMemo(() => currentConversation()?.plan ?? []);
  const changedFiles = createMemo(() => currentConversation()?.changedFiles ?? []);
  const hasMessages = createMemo(() => messages().length > 0);
  const isStreaming = createMemo(() => status() !== "idle");
  const conversationProgress = createMemo(() =>
    progress().filter((line) => line.conversationId === currentConversationId()),
  );
  /** Attachments carried by this conversation, oldest first. */
  const attachments = createMemo(() => {
    const list: Array<{ message: ChatMessage; image: ChatImage }> = [];
    for (const message of messages()) {
      for (const image of message.images ?? []) list.push({ message, image });
    }
    return list;
  });
  const workspaceName = createMemo(() => {
    const root = workspaceRoot();
    if (!root) return "no workspace";
    const parts = root.split("/").filter(Boolean);
    return parts[parts.length - 1] || root;
  });

  const searchFiles = (query: string): Promise<string[]> =>
    new Promise((resolve) => {
      let settled = false;
      const finish = (files: string[]) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        clearTimeout(timer);
        resolve(files);
      };
      const unsubscribe = onHostMessage((message) => {
        if (message.type === "sc-search-files-result") finish(message.files);
      });
      const timer = setTimeout(() => finish([]), 5000);
      send({ type: "sc-search-files", query });
    });

  /**
   * @-mention search: asks the host for skills, slash commands, and sub-agents
   * matching the query. The host answers with `sc-mentions`, which also feeds
   * the dropdown; this promise resolves the same payload for Tiptap.
   */
  const searchMentions = (query: string): Promise<MentionData> =>
    new Promise((resolve) => {
      let settled = false;
      const finish = (data: MentionData) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        clearTimeout(timer);
        resolve(data);
      };
      const unsubscribe = onHostMessage((message) => {
        if (message.type === "sc-mentions") {
          const data: MentionData = {
            skills: message.skills,
            commands: message.commands,
            subAgents: message.subAgents,
          };
          setMentions(data);
          finish(data);
        }
      });
      const timer = setTimeout(() => finish(mentions()), 5000);
      send({ type: "sc-mention-search", query });
    });

  /**
   * Input modes: typing `/` at the start of the prompt arms the
   * slash-command autocomplete; typing `!` (exclamation) puts the box into
   * shell mode. Editing the prefix away returns to chat mode.
   */
  const handleInputModeChange = (text: string) => {
    const trimmed = text.trimStart();
    if (trimmed.startsWith("!")) {
      if (inputMode() !== "shell") setInputMode("shell");
      return;
    }
    if (trimmed.startsWith("/")) {
      if (inputMode() !== "slash") setInputMode("slash");
      return;
    }
    if (inputMode() !== "chat") setInputMode("chat");
  };

  // -- host messaging -------------------------------------------------------

  onMount(() => {
    const state: ChatState = {
      setConversations,
      setCurrentConversationId,
      setMode,
      setAgentId,
      setSelectedAgentIds,
      setModel,
      setModels,
      setPermissions,
      setWorkspaceRoot,
      setStatus,
      setUsage: (conversationId: string, usage: HostConversationUsage) =>
        setUsageByConversation((prev) => ({ ...prev, [conversationId]: usage })),
      setHostError,
      setVerbosity,
      setGearScope,
      setGearLogging,
      setGearMcp,
      setAvailableMcp,
      gearOpen,
      setProgress,
      setResolvedPermissions,
      setTodos,
      setMemories,
      setDiffs,
      setMentions,
      setInput,
      setImages,
      setQueued,
      currentConversationId,
      status,
      statusFor,
    };
    const unsubscribe = onHostMessage((msg) => applyHostMessage(msg, state));
    send({ type: "ready" });
    onCleanup(() => {
      unsubscribe();
      stopSpeech();
    });
  });

  // Auto-scroll on message changes.
  createMemo(() => {
    const list = messages();
    const last = list[list.length - 1];
    void last?.text.length;
    void last?.reasoning?.length;
    void list.length;
    queueMicrotask(() => {
      if (containerRef) containerRef.scrollTop = containerRef.scrollHeight;
    });
    return null;
  });

  // -- images ---------------------------------------------------------------

  const addFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    for (const file of list) {
      const isImage = file.type.startsWith("image/");
      const limit = isImage ? MAX_IMAGE_BYTES : MAX_TEXT_FILE_BYTES;
      if (file.size > limit) {
        setHostError(`${file.name} exceeds the ${isImage ? "8MB image" : "200KB text file"} limit.`);
        continue;
      }
      try {
        if (!isImage && (file.type === "application/pdf" || /\.pdf$/i.test(file.name))) {
          throw new Error("PDF attachments are not supported by this chat yet.");
        }
        const dataUrl = isImage ? await readFileAsDataUrl(file) : "";
        const text = isImage ? undefined : new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
        if (text?.includes("\0")) throw new Error("Binary files, including PDFs, are not supported.");
        setImages((prev) => [
          ...prev,
          {
            id: nextId("img"),
            name: file.name,
            mime: file.type || "text/plain",
            dataUrl,
            text,
            size: file.size,
          },
        ]);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        setHostError(`Could not attach ${file.name}: ${detail}`);
      }
    }
  };

  const removeImage = (id: string) => {
    setImages((prev) => prev.filter((i) => i.id !== id));
  };

  // -- speech to text -------------------------------------------------------

  const startSpeech = () => {
    setSpeechError(null);
    const Ctor =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!Ctor) {
      setSpeechError("Speech recognition is not supported in this webview.");
      return;
    }
    if (recognitionRef) {
      stopSpeech();
      return;
    }
    const recognition = new Ctor();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = navigator.language || "en-US";
    let finalText = "";
    recognition.onresult = (event: any) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const transcript = result[0]?.transcript ?? "";
        if (result.isFinal) finalText += transcript;
        else interim += transcript;
      }
      const base = input().trim();
      const prefix = base && !base.endsWith(" ") && base.length > 0 ? `${base} ` : base;
      setInput(`${prefix}${finalText}${interim}`.trimStart());
    };
    recognition.onerror = (event: any) => {
      setSpeechError(`Microphone error: ${event.error ?? "unknown"}`);
      setListening(false);
      recognitionRef = null;
    };
    recognition.onend = () => {
      setListening(false);
      recognitionRef = null;
    };
    recognitionRef = recognition;
    try {
      recognition.start();
      setListening(true);
    } catch (error) {
      setSpeechError(`Could not start microphone: ${String(error)}`);
      recognitionRef = null;
    }
  };

  const stopSpeech = () => {
    if (recognitionRef) {
      try {
        recognitionRef.stop();
      } catch {
        // ignore
      }
      recognitionRef = null;
    }
    setListening(false);
  };

  // -- actions --------------------------------------------------------------

  const submit = (options?: { queue?: boolean }) => {
    const text = input().trim();
    const attached = images();
    if (!text && attached.length === 0) return;
    // ⇧⌘⏎ (or the Queue button) while a turn runs parks the message instead
    // of steering; it drains when the session goes idle.
    if (options?.queue && isStreaming()) {
      queueMessage();
      return;
    }
    // Prompt-level verbosity rides along with the prompt so the host can send
    // the matching directive to Splash and mirror events at that detail level.
    const turnVerbosity = promptVerbosity() ?? undefined;
    // Shell mode (!) or the exclamation prefix sends the line straight to the
    // host's shell runner instead of the model.
    const mode = inputMode();
    const inputModeValue = mode === "chat" ? undefined : mode;
    // The prompt box stays alive while a turn runs: submitting mid-stream
    // steers the in-flight turn instead of being rejected.
    if (isStreaming()) {
      const conversationId = currentConversationId();
      if (!conversationId) return;
      const pinned = (window as { __nextMessageId?: string }).__nextMessageId;
      const messageId = pinned || nextId("msg");
      if (pinned) (window as { __nextMessageId?: string }).__nextMessageId = undefined;
      send({
        type: "sc-prompt",
        conversationId,
        messageId,
        text,
        images: attached.length > 0 ? attached : undefined,
        steer: true,
        verbosity: turnVerbosity,
        inputMode: inputModeValue,
      });
      setInput("");
      editorMethods?.clear();
      setImages([]);
      stopSpeech();
      return;
    }
    // The host creates the conversation when conversationId is empty, so the
    // user's message is always the first thing on screen.
    const conversationId = currentConversationId() ?? "";
    // The harness can pin an id so it can script the router's answer.
    const pinned = (window as { __nextMessageId?: string }).__nextMessageId;
    const messageId = pinned || nextId("msg");
    if (pinned) (window as { __nextMessageId?: string }).__nextMessageId = undefined;
    send({
      type: "sc-prompt",
      conversationId,
      messageId,
      text,
      images: attached.length > 0 ? attached : undefined,
      verbosity: turnVerbosity,
      inputMode: inputModeValue,
    });
    setInput("");
    editorMethods?.clear();
    setImages([]);
    setInputMode("chat");
    stopSpeech();
    setStatus("streaming");
  };

  const cancel = () => {
    const conversationId = currentConversationId();
    if (!conversationId) return;
    send({ type: "sc-cancel", conversationId });
    setStatus("idle");
  };

  /**
   * Queue the prompt box's text (and images) to run after the current turn.
   * ⇧⌘⏎ in the editor, the Queue button, and the form's shift-modified
   * submit all land here.
   */
  /** Slot remembered by editQueued so re-queuing the edited text restores
   *  the message to its original position in the queue. */
  let editedSlot: { index: number; text: string } | null = null;
  const queueMessage = () => {
    const text = input().trim();
    const attached = images();
    if (!text && attached.length === 0) return;
    // A message edited out of the queue goes back to its original slot;
    // anything new queues at the end.
    const slot = editedSlot;
    editedSlot = null;
    setQueued((prev) => {
      const item = { id: nextId("queued"), conversationId: currentConversationId() ?? "", text, images: attached };
      if (slot && slot.text === text && slot.index <= prev.length) {
        const next = prev.slice();
        next.splice(slot.index, 0, item);
        return next;
      }
      return [...prev, item];
    });
    setInput("");
    editorMethods?.clear();
    setImages([]);
    stopSpeech();
  };

  const removeQueued = (id: string) => {
    setQueued((prev) => prev.filter((q) => q.id !== id));
  };

  /**
   * Clicking a queued message edits it back into the prompt box: only that
   * message leaves the queue (the rest keep their place), and re-queuing the
   * edited text restores it to its original slot.
   */
  const editQueued = (id: string) => {
    const list = queued();
    const index = list.findIndex((q) => q.id === id);
    if (index === -1) return;
    const message = list[index]!;
    editedSlot = { index, text: message.text };
    setQueued(list.filter((q) => q.id !== id));
    setInput(message.text);
    editorMethods?.setContent(message.text);
    if (message.images.length > 0) {
      setImages((prev) => [...prev, ...message.images]);
    }
  };

  // Drain the queue on a streaming -> idle transition: the first queued
  // message for the conversation that just went idle becomes a fresh prompt
  // with its own messageId. Queued items carry the conversationId they were
  // typed into, so a queue parked in a background conversation still drains
  // when that conversation finishes, even if the user has switched away.
  const prevStatusRef = {
    current: {} as Record<string, "idle" | "streaming" | "waiting-permission">,
  };
  createEffect(() => {
    const map = statusByConversation();
    const prev = prevStatusRef.current;
    prevStatusRef.current = { ...map };
    // Read the queue so the effect re-runs when the transition happens while
    // the queue is still empty, and again when an item is added after it.
    const list = [...queued()];
    if (list.length === 0) return;
    // Drain at most one item per conversation that just went idle (was
    // streaming or waiting-permission, now idle).
    const drained = new Set<string>();
    for (const [convId, st] of Object.entries(map)) {
      if (st !== "idle") continue;
      const was = prev[convId];
      if (was !== "streaming" && was !== "waiting-permission") continue;
      if (drained.has(convId)) continue;
      const idx = list.findIndex((q) => q.conversationId === convId);
      if (idx === -1) continue;
      drained.add(convId);
      const [next] = list.splice(idx, 1);
      setQueued([...list]);
      const messageId = nextId("msg");
      send({
        type: "sc-prompt",
        conversationId: convId,
        messageId,
        text: next.text,
        images: next.images.length > 0 ? next.images : undefined,
        verbosity: promptVerbosity() ?? undefined,
        inputMode: inputMode() === "chat" ? undefined : inputMode(),
      });
      setStatus("streaming", convId);
    }
  });

  const retry = (messageId: string) => {
    const conversationId = currentConversationId();
    if (!conversationId) return;
    send({ type: "sc-retry", conversationId, messageId });
    setStatus("streaming");
  };

  const replyPermission = (requestId: string, effect: "allow" | "ask" | "deny", remember: boolean) => {
    send({ type: "sc-permission-reply", requestId, effect, remember });
    setResolvedPermissions((prev) => {
      const next = new Map(prev);
      next.set(requestId, effect);
      return next;
    });
    if (effect !== "deny") setStatus("streaming");
  };

  const selectConversation = (id: string) => {
    setDropdownOpen(false);
    setCurrentConversationId(id);
    // Switching conversations drops anything waiting in the queue.
    setQueued([]);
    send({ type: "sc-select", conversationId: id });
  };

  const deleteConversation = (id: string) => {
    send({ type: "sc-delete", conversationId: id });
    setConversations((prev) => prev.filter((c) => c.id !== id));
    if (currentConversationId() === id) {
      // The queue belongs to the deleted conversation; drop it with it.
      setQueued([]);
      const next = conversations().find((c) => c.id !== id);
      setCurrentConversationId(next?.id ?? null);
    }
  };

  const openFile = (target: string) => {
    send({ type: "sc-open-file", path: target });
  };

  const toggleAgent = (id: string) => {
    const next = selectedAgentIds().includes(id)
      ? selectedAgentIds().filter((value) => value !== id)
      : [...selectedAgentIds(), id];
    // At least one agent must stay selected.
    const safe = next.length > 0 ? next : [id];
    setSelectedAgentIds(safe);
    send({ type: "sc-gear-set", scope: "conversation", agentIds: safe });
  };

  const startRename = (id: string, title: string) => {
    setRenamingId(id);
    setRenameDraft(title);
  };

  const commitRename = () => {
    const id = renamingId();
    const title = renameDraft().trim();
    if (!id || !title) {
      setRenamingId(null);
      return;
    }
    send({ type: "sc-rename", conversationId: id, title });
    setConversations((prev) =>
      prev.map((c) => (c.id === id ? { ...c, title } : c)),
    );
    setRenamingId(null);
  };

  const submitRemember = () => {
    const text = rememberText().trim();
    if (!text) return;
    send({ type: "sc-remember", scope: rememberScope(), text });
    setRememberText("");
    setRememberOpen(false);
  };

  const toggleTodoStatus = (id: string, status: WorkspaceTodo["status"]) => {
    setTodos((prev) => prev.map((t) => (t.id === id ? { ...t, status } : t)));
    send({ type: "sc-todo-toggle", id, status });
  };

  const requestDiff = (path: string) => {
    const conversationId = currentConversationId();
    if (!conversationId) return;
    setOpenDiffPath(path);
    if (!diffs().has(`${conversationId}:${path}`)) {
      send({ type: "sc-diff-request", conversationId, path });
    }
  };

  const exchanges = createMemo(() => currentConversation()?.exchanges ?? []);
  /** Exchange cards belonging to one assistant message, oldest first. */
  const exchangesForMessage = (messageId: string): ExchangeRecord[] =>
    exchanges().filter((e) => messageId.startsWith(e.messageId.split("_t")[0]));

  const currentTitle = createMemo(() => currentConversation()?.title ?? "New chat");
  const activeModel = createMemo(() => currentConversation()?.model ?? model() ?? "");

  return (
    <div class="app simple-chat">
      <Show when={hostError()}>
        <div class="error-banner">
          <span class="error-banner__message">{hostError()}</span>
          <button
            class="error-banner__dismiss"
            onClick={() => setHostError(null)}
            aria-label="Dismiss error"
          >
            ×
          </button>
        </div>
      </Show>

      <div class="top-bar">
        <div class="session-switcher">
          <button
            class={`session-switcher-button ${dropdownOpen() ? "active" : ""}`}
            onClick={() => setDropdownOpen((v) => !v)}
            aria-label="Switch conversation"
            aria-expanded={dropdownOpen()}
          >
            <span class="session-title">
              [{workspaceName()}] {currentTitle()}
            </span>
          </button>
          <Show when={dropdownOpen()}>
            <div class="session-dropdown">
              <Show
                when={conversations().length > 0}
                fallback={<div class="session-loading">No chats yet</div>}
              >
                <For each={conversations()}>
                  {(conversation) => (
                    <div
                      class={`session-item ${
                        conversation.id === currentConversationId() ? "current" : ""
                      }`}
                      role="button"
                      tabIndex={0}
                      aria-label={`Open conversation: ${conversation.title}`}
                      onClick={() => selectConversation(conversation.id)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          selectConversation(conversation.id);
                        }
                      }}
                    >
                      <div class="session-item-title">
                        <Show
                          when={renamingId() === conversation.id}
                          fallback={
                            <>
                              <span class="session-item-name">{conversation.title}</span>
                              <button
                                type="button"
                                class="simple-rename-button"
                                aria-label="Rename chat"
                                title="Rename this conversation"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  startRename(conversation.id, conversation.title);
                                }}
                              >
                                ✎
                              </button>
                            </>
                          }
                        >
                          <input
                            class="simple-rename-input"
                            value={renameDraft()}
                            aria-label="Conversation title"
                            onClick={(e) => e.stopPropagation()}
                            onInput={(e) => setRenameDraft(e.currentTarget.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                commitRename();
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                setRenamingId(null);
                              }
                            }}
                            onBlur={() => commitRename()}
                          />
                        </Show>
                      </div>
                      <div class="session-item-time">
                        {formatRelativeTime(conversation.updatedAt)}
                      </div>
                      <button
                        type="button"
                        class="simple-delete-button"
                        aria-label="Delete chat"
                        onClick={(e) => {
                          e.stopPropagation();
                          deleteConversation(conversation.id);
                        }}
                      >
                        ×
                      </button>
                    </div>
                  )}
                </For>
              </Show>
            </div>
          </Show>
        </div>

        <div class="simple-mode-switch" role="group" aria-label="Agents">
          <For each={AGENTS}>
            {(agent) => (
              <button
                type="button"
                class={`simple-mode-button ${selectedAgentIds().includes(agent.id) ? "active" : ""}`}
                aria-pressed={selectedAgentIds().includes(agent.id)}
                title={`Run ${agent.label} in parallel with the other selected agents`}
                onClick={() => toggleAgent(agent.id)}
              >
                {agent.label}
              </button>
            )}
          </For>
        </div>

        <div class="simple-verbosity-picker">
          <button
            type="button"
            class={`simple-model-button ${promptVerbosity() ? "simple-verbosity-picker--prompt" : ""}`}
            onClick={() => setVerbosityMenuOpen((v) => !v)}
            aria-label="Prompt verbosity"
            aria-expanded={verbosityMenuOpen()}
            title="Thought verbosity for this prompt: changes the detail sent to and from Splash and QuestionGate"
          >
            {promptVerbosity() ?? verbosity()}
            <Show when={promptVerbosity()}>
              <span class="simple-verbosity-picker__badge" title="Per-prompt override">•</span>
            </Show>
          </button>
          <Show when={verbosityMenuOpen()}>
            <div class="simple-model-menu">
              <For each={VERBOSITIES}>
                {(entry) => (
                  <button
                    type="button"
                    class={`simple-model-option ${entry.id === (promptVerbosity() ?? verbosity()) ? "active" : ""}`}
                    title={entry.title}
                    onClick={() => {
                      // Prompt-level: the override applies to this conversation's
                      // next prompts and travels with each request.
                      const conversationId = currentConversationId();
                      setVerbosity(entry.id);
                      setPromptVerbosity(entry.id);
                      setVerbosityMenuOpen(false);
                      send({ type: "sc-verbosity", verbosity: entry.id });
                      if (conversationId) {
                        send({ type: "sc-prompt-verbosity", conversationId, verbosity: entry.id });
                      }
                    }}
                  >
                    <span class="simple-model-option__name">{entry.label}</span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>

        <div class="simple-gear-picker">
          <button
            type="button"
            class="simple-model-button"
            onClick={() => {
              const next = !gearOpen();
              setGearOpen(next);
              if (next) send({ type: "sc-gear-open", scope: gearScope() });
            }}
            aria-label="Conversation settings"
            aria-expanded={gearOpen()}
            title="Logging, MCP servers, and agents for this conversation or all"
          >
            ⚙
          </button>
          <Show when={gearOpen()}>
            <div class="simple-gear-menu">
              <div class="simple-gear-row" role="group" aria-label="Gear scope">
                <button
                  type="button"
                  class={`simple-mode-button ${gearScope() === "conversation" ? "active" : ""}`}
                  onClick={() => setGearScope("conversation")}
                >
                  This chat
                </button>
                <button
                  type="button"
                  class={`simple-mode-button ${gearScope() === "all" ? "active" : ""}`}
                  onClick={() => setGearScope("all")}
                >
                  All chats
                </button>
              </div>
              <label class="simple-gear-row">
                <input
                  type="checkbox"
                  checked={gearLogging()}
                  onChange={(e) => {
                    const logging = e.currentTarget.checked;
                    setGearLogging(logging);
                    send({ type: "sc-gear-set", scope: gearScope(), logging });
                  }}
                />
                <span>Log conversation (JSONL)</span>
              </label>
              <div class="simple-gear-section">MCP servers</div>
              <Show
                when={availableMcp().length > 0}
                fallback={<div class="simple-gear-empty">No MCP servers contributed.</div>}
              >
                <For each={availableMcp()}>
                  {(server) => (
                    <label class="simple-gear-row">
                      <input
                        type="checkbox"
                        checked={gearMcp().includes(server.id)}
                        onChange={(e) => {
                          const checked = e.currentTarget.checked;
                          const next = checked
                            ? [...gearMcp(), server.id]
                            : gearMcp().filter((id) => id !== server.id);
                          setGearMcp(next);
                          send({ type: "sc-gear-set", scope: gearScope(), mcpServers: next });
                        }}
                      />
                      <span>{server.label}</span>
                    </label>
                  )}
                </For>
              </Show>
              <div class="simple-gear-section">Agents</div>
              <For each={AGENTS}>
                {(agent) => (
                  <label class="simple-gear-row">
                    <input
                      type="checkbox"
                      checked={selectedAgentIds().includes(agent.id)}
                      onChange={() => toggleAgent(agent.id)}
                    />
                    <span>{agent.label}</span>
                  </label>
                )}
              </For>
              <div class="simple-gear-section">Remember mode</div>
              <Show
                when={memories().length > 0}
                fallback={<div class="simple-gear-empty">No memories stored yet.</div>}
              >
                <For each={memories()}>
                  {(memory) => (
                    <div class="simple-gear-row simple-memory-row" title={new Date(memory.createdAt).toLocaleString()}>
                      <span class="simple-memory-scope">{memory.scope}</span>
                      <span class="simple-memory-text">{memory.text}</span>
                    </div>
                  )}
                </For>
              </Show>
              <Show when={rememberOpen()}>
                <div class="simple-remember-form">
                  <input
                    class="simple-rename-input"
                    placeholder="Remember…"
                    aria-label="Memory text"
                    value={rememberText()}
                    onInput={(e) => setRememberText(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        submitRemember();
                      }
                    }}
                  />
                  <div class="simple-gear-row" role="group" aria-label="Memory scope">
                    <For each={(["conversation", "workspace", "global"] as MemoryScope[])}>
                      {(scope) => (
                        <button
                          type="button"
                          class={`simple-mode-button ${rememberScope() === scope ? "active" : ""}`}
                          onClick={() => setRememberScope(scope)}
                        >
                          {scope}
                        </button>
                      )}
                    </For>
                    <button
                      type="button"
                      class="simple-mode-button"
                      onClick={submitRemember}
                      aria-label="Save memory"
                    >
                      save
                    </button>
                  </div>
                </div>
              </Show>
              <button
                type="button"
                class="simple-mode-button simple-remember-toggle"
                onClick={() => setRememberOpen((v) => !v)}
              >
                {rememberOpen() ? "Close remember" : "Add memory"}
              </button>
            </div>
          </Show>
        </div>

        <button
          type="button"
          class={`simple-attachments-button ${attachmentsOpen() ? "active" : ""}`}
          onClick={() => setAttachmentsOpen((v) => !v)}
          aria-label="Conversation attachments"
          title="Attachments carried by this conversation"
        >
          📎{attachments().length > 0 ? attachments().length : ""}
        </button>

        <div class="simple-model-picker">
          <button
            type="button"
            class="simple-model-button"
            onClick={() => setModelMenuOpen((v) => !v)}
            aria-label="Choose model"
            aria-expanded={modelMenuOpen()}
            title={activeModel()}
          >
            {activeModel().split("/").pop() || "model"}
          </button>
          <Show when={modelMenuOpen()}>
            <div class="simple-model-menu">
              <Show
                when={(models()?.models.length ?? 0) > 0}
                fallback={<div class="session-loading">No models available</div>}
              >
                <For each={models()?.models ?? []}>
                  {(entry) => (
                    <button
                      type="button"
                      class={`simple-model-option ${
                        entry.id === activeModel() ? "active" : ""
                      }`}
                      onClick={() => {
                        setModel(entry.id);
                        setModelMenuOpen(false);
                        send({ type: "sc-model", model: entry.id });
                      }}
                    >
                      <span class="simple-model-option__name">{entry.id}</span>
                      <Show when={entry.vision}>
                        <span class="simple-model-option__tag">vision</span>
                      </Show>
                      <Show when={(entry.outputModalities ?? []).includes("image")}>
                        <span class="simple-model-option__tag">image out</span>
                      </Show>
                    </button>
                  )}
                </For>
              </Show>
            </div>
          </Show>
        </div>

        <button
          class="new-session-button"
          onClick={() => {
            setDropdownOpen(false);
            setQueued([]);
            send({ type: "sc-new" });
          }}
          aria-label="New chat"
        >
          +
        </button>
      </div>

      <div
        class="messages-container"
        ref={containerRef!}
        role="log"
        aria-label="Messages"
        onDragOver={(e) => {
          if (!e.dataTransfer?.types.includes("Files")) return;
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setDragOver(false);
        }}
        onDrop={(e) => {
          setDragOver(false);
          if (!e.dataTransfer?.files?.length) return;
          e.preventDefault();
          void addFiles(e.dataTransfer.files);
        }}
        onPaste={(e) => {
          const files = e.clipboardData?.files;
          if (!files?.length) return;
          e.preventDefault();
          void addFiles(files);
        }}
      >
        <div class="messages-content">
          <Show
            when={!hasMessages() && images().length === 0}
            fallback={null}
          >
            <div class="simple-empty">
              <div class="simple-empty__title">OpenCode</div>
              <div class="simple-empty__hint">
                Ask anything. Text, files, and images — answered by the local
                model through QuestionGate.
              </div>
            </div>
          </Show>
          <Show when={hasMessages() || images().length > 0}>
            <For each={messages()}>
              {(message) => (
                <Show when={message.role !== "tool"}>
                  <div class="message-wrapper">
                    <div
                      class={`message message--${message.role}`}
                      role="article"
                      aria-label={`${message.role} message`}
                    >
                      <div class="message-content">
                        <Show when={message.role === "user"}>
                          <Show when={(message.images?.length ?? 0) > 0}>
                            <div class="message-images">
                              <For each={message.images ?? []}>
                                {(image) => (
                                  <button
                                    type="button"
                                    class="message-image"
                                    title={image.name}
                                    onClick={() => openFile(image.name)}
                                  >
                                    <Show when={image.text === undefined} fallback={<span>File</span>}>
                                      <img
                                        class="message-image__thumb"
                                        src={image.dataUrl}
                                        alt={image.name}
                                        loading="lazy"
                                      />
                                    </Show>
                                    <span class="message-image__caption">{image.name}</span>
                                  </button>
                                )}
                              </For>
                            </div>
                          </Show>
                          <Show when={message.text}>
                            <div class="message-text user-message-text">{message.text}</div>
                          </Show>
                        </Show>

                        <Show when={message.role === "assistant"}>
                          <Show when={(message.reasoningBlocks?.length ?? 0) > 0 || (message.reasoning?.length ?? 0) > 0}>
                            <For
                              each={
                                (message.reasoningBlocks?.length ?? 0) > 0
                                  ? (message.reasoningBlocks ?? [])
                                  : [message.reasoning ?? ""]
                              }
                            >
                              {(block, i) => (
                                <details class="reasoning-block">
                                  <summary>
                                    <span>
                                      {(message.reasoningBlocks?.length ?? 0) > 1
                                        ? `Thinking ${i() + 1}`
                                        : "Thinking"}
                                    </span>
                                  </summary>
                                  <div class="reasoning-content">{block}</div>
                                </details>
                              )}
                            </For>
                          </Show>

                          <Show when={(message.generatedImages?.length ?? 0) > 0}>
                            <div class="message-images message-images--generated">
                              <For each={message.generatedImages ?? []}>
                                {(image) => (
                                  <button
                                    type="button"
                                    class="message-image message-image--generated"
                                    title={`${image.name}${image.size ? ` — ${(image.size / 1024).toFixed(0)} KB` : ""}`}
                                    onClick={() => openFile(image.name)}
                                  >
                                    <Show
                                      when={image.mime.startsWith("image/")}
                                      fallback={
                                        <span class="message-image__file" aria-hidden="true">
                                          {image.mime === "application/pdf"
                                            ? "PDF"
                                            : image.mime === "application/zip"
                                              ? "ZIP"
                                              : "FILE"}
                                        </span>
                                      }
                                    >
                                      <img
                                        class="message-image__thumb"
                                        src={image.dataUrl}
                                        alt={image.name}
                                        loading="lazy"
                                      />
                                    </Show>
                                    <span class="message-image__caption">{image.name}</span>
                                  </button>
                                )}
                              </For>
                            </div>
                          </Show>

                          <For each={message.toolCalls ?? []}>
                            {(toolCall) => (
                              <ToolCallCard
                                toolCall={toolCall}
                                resolved={resolvedPermissions().get(toolCall.id)}
                                onReply={(effect, remember) =>
                                  replyPermission(toolCall.id, effect, remember)
                                }
                              />
                            )}
                          </For>

                          <Show
                            when={message.text.length > 0}
                            fallback={
                              <Show when={message.streaming && !message.error}>
                                <div class="loading-indicator">
                                  <span class="simple-streaming-dot">●</span>
                                </div>
                              </Show>
                            }
                          >
                            <Streamdown
                              mode={message.streaming ? "streaming" : "static"}
                              components={messageMarkdownComponents}
                              class="message-text"
                            >
                              {message.text}
                            </Streamdown>
                          </Show>

                          <Show when={message.error}>
                            <div class="simple-error" role="alert">
                              <span>{message.error}</span>
                              <button
                                type="button"
                                class="simple-retry-button"
                                onClick={() => retry(message.id.replace(/_assistant$/, ""))}
                              >
                                Retry
                              </button>
                            </div>
                          </Show>

                          <Show when={exchangesForMessage(message.id).length > 0}>
                            <div class="simple-exchanges" role="group" aria-label="Request and response cards">
                              <For each={exchangesForMessage(message.id)}>
                                {(exchange) => <ExchangeCard exchange={exchange} baseMessageId={message.id} />}
                              </For>
                            </div>
                          </Show>
                        </Show>
                      </div>
                    </div>
                  </div>
                </Show>
              )}
            </For>

            <Show when={conversationProgress().length > 0 && verbosity() === "detailed"}>
              <div class="simple-progress" role="log" aria-label="Prompt processing">
                <For each={conversationProgress()}>
                  {(line) => (
                    <div class="simple-progress__line">
                      <span class="simple-progress__text">{line.text}</span>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <Show when={plan().length > 0}>
              <div class="simple-plan" role="group" aria-label="Plan">
                <div class="simple-plan__title">Plan</div>
                <For each={plan()}>
                  {(item) => (
                    <div class={`simple-plan__item simple-plan__item--${item.status}`}>
                      <span class="simple-plan__box">
                        {item.status === "done" ? "✓" : item.status === "in_progress" ? "→" : "○"}
                      </span>
                      <span class="simple-plan__text">{item.text}</span>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <Show when={changedFiles().length > 0}>
              <div class="simple-changed" role="group" aria-label="Changed files">
                <div class="simple-changed__title">
                  {changedFiles().length} file{changedFiles().length === 1 ? "" : "s"} changed
                </div>
                <For each={changedFiles()}>
                  {(file) => (
                    <div class={`simple-changed__row simple-changed__row--${file.status}`}>
                      <button
                        type="button"
                        class={`simple-changed__file simple-changed__file--${file.status}`}
                        onClick={() => requestDiff(file.path)}
                        title={`Show diff for ${file.path}`}
                      >
                        <span class="simple-changed__path">{file.path}</span>
                        <Show when={file.additions !== undefined || file.deletions !== undefined}>
                          <span class="simple-changed__stats">
                            <span class="simple-changed__add">+{file.additions ?? 0}</span>
                            <span class="simple-changed__del">−{file.deletions ?? 0}</span>
                          </span>
                        </Show>
                      </button>
                      <button
                        type="button"
                        class="simple-changed__open"
                        title={`Open ${file.path} in the editor`}
                        onClick={() => openFile(file.path)}
                      >
                        ⧉
                      </button>
                      <Show when={openDiffPath() === file.path}>
                        <div class="simple-diff" role="group" aria-label={`Diff for ${file.path}`}>
                          <div class="simple-diff__header">
                            <span class="simple-diff__path">{file.path}</span>
                            <button
                              type="button"
                              class="simple-diff__close"
                              aria-label="Close diff"
                              onClick={() => setOpenDiffPath(null)}
                            >
                              ×
                            </button>
                          </div>
                          <Show
                            when={(diffs().get(`${currentConversationId()}:${file.path}`) ?? "").length > 0}
                            fallback={<div class="simple-diff__empty">No diff available for this file.</div>}
                          >
                            <pre class="simple-diff__body">
                              {diffs().get(`${currentConversationId()}:${file.path}`)}
                            </pre>
                          </Show>
                        </div>
                      </Show>
                    </div>
                  )}
                </For>
              </div>
            </Show>

          </Show>

          <Show when={todos().length > 0}>
            <div class="simple-todos" role="group" aria-label="Workspace todos">
              <div class="simple-todos__title">Workspace todos</div>
              <For each={todos()}>
                {(todo) => (
                  <div class={`simple-todos__item simple-todos__item--${todo.status}`}>
                    <button
                      type="button"
                      class="simple-todos__box"
                      aria-label={`Toggle todo: ${todo.text}`}
                      title="Toggle status"
                      onClick={() =>
                        toggleTodoStatus(
                          todo.id,
                          todo.status === "done" ? "pending" : todo.status === "in_progress" ? "done" : "in_progress",
                        )
                      }
                    >
                      {todo.status === "done" ? "✓" : todo.status === "in_progress" ? "→" : "○"}
                    </button>
                    <span class="simple-todos__text">{todo.text}</span>
                    <Show when={todo.agents.length > 0}>
                      <span class="simple-todos__agents">
                        <For each={todo.agents}>
                          {(agentId) => <span class="simple-todos__agent">{agentId}</span>}
                        </For>
                      </span>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </div>
      </div>

      <div class="input-divider" />
      <Show when={attachmentsOpen()}>
        <div class="simple-attachments" role="group" aria-label="Conversation attachments">
          <div class="simple-attachments__title">
            Attachments ({attachments().length})
            <button
              type="button"
              class="simple-attachments__close"
              onClick={() => setAttachmentsOpen(false)}
              aria-label="Close attachments"
            >
              ×
            </button>
          </div>
          <Show
            when={attachments().length > 0}
            fallback={<div class="simple-attachments__empty">No attachments in this conversation yet.</div>}
          >
            <For each={attachments()}>
              {({ message, image }) => (
                <div class="simple-attachments__item" title={image.name}>
                  <Show when={image.text === undefined} fallback={<span>File</span>}>
                    <img class="simple-attachments__thumb" src={image.dataUrl} alt={image.name} />
                  </Show>
                  <div class="simple-attachments__meta">
                    <span class="simple-attachments__name">{image.name}</span>
                    <span class="simple-attachments__detail">
                      {Math.round((image.size ?? 0) / 1024)}KB ·{" "}
                      {formatRelativeTime(message.createdAt)}
                    </span>
                  </div>
                  <Show when={image.text === undefined}>
                    <button
                      type="button"
                      class="simple-attachments__action"
                      title="Compress this attachment"
                      onClick={() =>
                        send({
                          type: "sc-attachment-action",
                          conversationId: currentConversationId() ?? "",
                          messageId: message.id,
                          imageId: image.id,
                          action: "compress",
                        })
                      }
                    >
                      Compress
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="simple-attachments__action simple-attachments__action--delete"
                    title="Delete this attachment from the conversation"
                    onClick={() =>
                      send({
                        type: "sc-attachment-action",
                        conversationId: currentConversationId() ?? "",
                        messageId: message.id,
                        imageId: image.id,
                        action: "delete",
                      })
                    }
                  >
                    Delete
                  </button>
                </div>
              )}
            </For>
          </Show>
        </div>
      </Show>
      <div class="input-bar-wrapper">
        <Show when={images().length > 0}>
          <div class="input-images">
            <For each={images()}>
              {(image) => (
                <div class="input-image" title={image.name}>
                  <Show when={image.text === undefined} fallback={<span>File</span>}>
                    <img class="input-image__thumb" src={image.dataUrl} alt={image.name} />
                  </Show>
                  <span class="input-image__name">{image.name}</span>
                  <button
                    type="button"
                    class="input-image__remove"
                    onClick={() => removeImage(image.id)}
                    aria-label={`Remove ${image.name}`}
                  >
                    ×
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>

        <Show when={queued().length > 0}>
          <div class="queued-messages" aria-label="Queued messages">
            <For each={queued()}>
              {(item) => (
                <div
                  class="queued-message"
                  role="button"
                  tabIndex={0}
                  aria-label={`Edit queued message: ${item.text}`}
                  title="Click to edit — removes this message and any after it"
                  onClick={() => editQueued(item.id)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      editQueued(item.id);
                    }
                  }}
                >
                  <span class="queued-message__text">{item.text}</span>
                  <Show when={item.images.length > 0}>
                    <span class="queued-message__images" title={`${item.images.length} image(s)`}>
                      📎{item.images.length}
                    </span>
                  </Show>
                  <button
                    type="button"
                    class="queued-message__remove"
                    aria-label="Remove from queue"
                    title="Remove from queue"
                    onClick={(event) => {
                      event.stopPropagation();
                      removeQueued(item.id);
                    }}
                  >
                    ×
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>

        <form
          class={`input-container${dragOver() ? " input-container--dragover" : ""}`}
          onSubmit={(e) => {
            e.preventDefault();
            const keyboard = (e as unknown as { shiftKey?: boolean }).shiftKey === true;
            submit({ queue: keyboard });
          }}
          onDragOver={(e) => {
            if (!e.dataTransfer?.types.includes("Files")) return;
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget === e.target) setDragOver(false);
          }}
          onDrop={(e) => {
            setDragOver(false);
            if (!e.dataTransfer?.files?.length) return;
            e.preventDefault();
            void addFiles(e.dataTransfer.files);
          }}
          onPaste={(e) => {
            const files = e.clipboardData?.files;
            if (!files?.length) return;
            e.preventDefault();
            void addFiles(files);
          }}
        >
          <TiptapEditor
            value={input()}
            onInput={(text) => {
              setInput(text);
              handleInputModeChange(text);
            }}
            onSubmit={(modifiers) => submit({ queue: modifiers?.shiftKey === true })}
            disabled={false}
            placeholder={
              inputMode() === "shell"
                ? "Shell mode — run the command with ⌘⏎…"
                : isStreaming()
                  ? "Steer — type while the response runs…"
                  : "Ask, or drop / paste files and images… (/ commands, ! shell, @ mentions)"
            }
            searchFiles={searchFiles}
            searchMentions={searchMentions}
            onFileMentionClick={openFile}
            ref={(methods) => {
              editorMethods = methods;
            }}
          />
          <div class="input-buttons">
            <input
              ref={fileInputRef!}
              type="file"
              multiple
              accept="image/*,text/*,.md,.json,.ts,.js,.py,.txt"
              style={{ display: "none" }}
              onChange={(e) => {
                const files = e.currentTarget.files;
                if (files?.length) void addFiles(files);
                e.currentTarget.value = "";
              }}
            />
            <button
              type="button"
              class="shortcut-button shortcut-button--image"
              onClick={() => fileInputRef?.click()}
              aria-label="Attach file or image"
              title="Attach a file or image"
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
                <path d="M8 3v10M3 8h10" />
              </svg>
            </button>
            <button
              type="button"
              class={`shortcut-button simple-mic-button ${listening() ? "active" : ""}`}
              onClick={() => (listening() ? stopSpeech() : startSpeech())}
              aria-label={listening() ? "Stop dictation" : "Start dictation"}
              title={
                listening()
                  ? "Stop dictation"
                  : speechError() ?? "Dictate with the microphone"
              }
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
                <rect x="6" y="1.5" width="4" height="8" rx="2" />
                <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5" />
              </svg>
            </button>
            <Show when={isStreaming()}>
              <button
                type="button"
                class="shortcut-button shortcut-button--stop"
                onClick={cancel}
                aria-label="Stop"
              >
                <svg viewBox="0 0 10 10" fill="currentColor">
                  <rect width="10" height="10" rx="2" />
                </svg>
              </button>
            </Show>
            <Show when={isStreaming() && (input().trim().length > 0 || images().length > 0)}>
              <button
                type="button"
                class="shortcut-button shortcut-button--queue"
                onClick={() => queueMessage()}
                aria-label="Queue message"
                title="Queue this message to run after the current turn (⇧⌘⏎)"
              >
                <span>⇧⌘⏎</span>
                <span class="queue-label">Queue</span>
              </button>
            </Show>
            <Show when={!isStreaming() || input().trim().length > 0 || images().length > 0}>
              <button
                type="submit"
                class="shortcut-button shortcut-button--secondary"
                disabled={!input().trim() && images().length === 0}
                aria-label={isStreaming() ? "Steer" : "Submit"}
                title={isStreaming() ? "Send into the running turn" : "Submit"}
              >
                <span>{isStreaming() ? "→" : "⌘⏎"}</span>
              </button>
            </Show>
          </div>
        </form>

        <div class="simple-status-row">
          <Show when={inputMode() === "shell"}>
            <span class="simple-chip simple-chip--shell" title="Shell mode — the next submit runs as a command">
              $ shell
            </span>
          </Show>
          <Show when={speechError()}>
            <span class="simple-speech-error">{speechError()}</span>
          </Show>
          <Show when={models()?.contextLimit}>
            <span
              class="simple-chip"
              title={
                currentUsage()
                  ? `Context usage from the router${currentUsage()!.estimated ? " (estimated from character counts)" : ""}: ${currentUsage()!.contextTokens.toLocaleString()} of ${(models()!.contextLimit ?? 0).toLocaleString()} tokens`
                  : "Context limit reported by QuestionGate"
              }
            >
              ctx{currentUsage() ? ` ${Math.round(currentUsage()!.contextTokens / 1000)}k` : ""}/{Math.round((models()!.contextLimit ?? 0) / 1000)}k
            </span>
          </Show>
          <Show when={permissions().some((p) => p.effect === "allow")}>
            <span class="simple-chip" title="Tools approved for this workspace">
              {permissions().filter((p) => p.effect === "allow").length} auto-allowed
            </span>
          </Show>
          <Show when={status() === "waiting-permission"}>
            <span class="simple-chip simple-chip--warn">waiting for permission</span>
          </Show>
          <Show when={status() === "streaming"}>
            <span class="simple-chip">streaming…</span>
          </Show>
          <Show when={status() === "streaming" && input().trim().length > 0}>
            <span class="simple-chip simple-chip--warn">steer ready</span>
          </Show>
        </div>
      </div>
    </div>
  );
}

/**
 * The permission prompt names the thing being acted on. The host does not
 * send a separate target field, so derive it from the resolved path (set by
 * the host when the path stays inside the workspace) or the tool args.
 */
function toolTargetLabel(toolCall: ToolCallRecord): string {
  if (toolCall.target) return toolCall.target;
  const resolved = toolCall.args?._resolved;
  if (typeof resolved === "string" && resolved.length > 0) return resolved;
  const args = toolCall.args ?? {};
  for (const key of ["path", "command", "pattern", "query"]) {
    const value = args[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return toolCall.summary || toolCall.name;
}

/**
 * One request/response card: the outgoing completion request and the incoming
 * streamed response for a single agent-loop iteration. Drills into the
 * thoughts (reasoning) and the processing steps (tool calls); the inner
 * content scrolls when it exceeds the viewport.
 */
function ExchangeCard(props: { exchange: ExchangeRecord; baseMessageId: string }) {
  const [open, setOpen] = createSignal(false);
  const exchange = () => props.exchange;
  /** The prompt's base messageId (continuations append _t<n>). */
  const baseMessageId = () => props.baseMessageId;
  const label = createMemo(() => {
    const iteration = exchange().iteration;
    const agent = exchange().agentId;
    return iteration > 0
      ? `Iteration ${iteration + 1} · ${agent}`
      : `Request · ${agent}`;
  });
  const status = createMemo(() => {
    if (exchange().error) return "error";
    if (exchange().streaming) return "streaming";
    return exchange().finishReason ?? "done";
  });

  return (
    <div class={`simple-exchange ${open() ? "simple-exchange--open" : ""}`}>
      <button
        type="button"
        class="simple-exchange__header"
        aria-expanded={open()}
        onClick={() => setOpen((v) => !v)}
      >
        <span class="simple-exchange__title">{label()}</span>
        <span class={`simple-exchange__status simple-exchange__status--${status()}`}>
          {status()}
        </span>
        <span class="simple-exchange__meta">
          {exchange().requestMessages.length} msgs · {exchange().toolCount} tools
        </span>
      </button>
      <Show when={open()}>
        <div class="simple-exchange__body">
          <section class="simple-exchange__section">
            <div class="simple-exchange__section-title">Request</div>
            <pre class="simple-exchange__pre">
              {exchange().requestMessages
                .map((m) => `${m.role}: ${typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? null)}`)
                .join("\n\n")}
            </pre>
          </section>
          <Show when={(exchange().responseReasoning ?? "").length > 0}>
            <section class="simple-exchange__section">
              <div class="simple-exchange__section-title">Thoughts</div>
              <pre class="simple-exchange__pre simple-exchange__pre--thoughts">
                {exchange().responseReasoning}
              </pre>
            </section>
          </Show>
          <Show when={exchange().toolCalls.length > 0}>
            <section class="simple-exchange__section">
              <div class="simple-exchange__section-title">Processing steps</div>
              <For each={exchange().toolCalls}>
                {(toolCall) => (
                  <div class="simple-exchange__step">
                    <span class="simple-exchange__step-name">{toolCall.summary || toolCall.name}</span>
                    <span class={`simple-tool-status simple-tool-status--${toolCall.status}`}>
                      {toolCall.status}
                    </span>
                  </div>
                )}
              </For>
            </section>
          </Show>
          <section class="simple-exchange__section">
            <div class="simple-exchange__section-title">Response</div>
            <pre class="simple-exchange__pre">
              {exchange().responseText || (exchange().streaming ? "…" : "(empty)")}
            </pre>
          </section>
        </div>
      </Show>
    </div>
  );
}

function ToolCallCard(props: {
  toolCall: ToolCallRecord;
  resolved?: "allow" | "ask" | "deny";
  onReply: (effect: "allow" | "ask" | "deny", remember: boolean) => void;
}) {
  const needsPermission = () => props.toolCall.status === "awaiting-permission";
  const isRunning = () => props.toolCall.status === "running" || props.toolCall.status === "pending";
  const isOpen = () => needsPermission() || props.toolCall.status === "error";

  const statusLabel = createMemo(() => {
    switch (props.toolCall.status) {
      case "completed":
        return "done";
      case "error":
        return "error";
      case "rejected":
        return "rejected";
      case "awaiting-permission":
        return "needs permission";
      case "running":
        return "running";
      default:
        return "queued";
    }
  });

  // For edit_file / write_file the changed lines render inline with the edit
  // description: "-" lines are the removed/old text, "+" lines the added/new
  // text, so the card shows exactly what changed without opening the diff.
  const editDiffLines = createMemo(() => {
    const args = props.toolCall.args ?? {};
    const str = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
    if (props.toolCall.name === "edit_file") {
      const oldText = str("oldString");
      const newText = str("newString");
      if (!oldText && !newText) return [];
      const lines: string[] = [];
      for (const l of oldText.split("\n")) lines.push(`- ${l}`);
      for (const l of newText.split("\n")) lines.push(`+ ${l}`);
      return lines;
    }
    if (props.toolCall.name === "write_file") {
      const content = str("content");
      if (!content) return [];
      const lines = content.split("\n");
      const shown = lines.slice(0, 40);
      const out = shown.map((l) => `+ ${l}`);
      if (lines.length > shown.length) out.push(`+ … ${lines.length - shown.length} more lines`);
      return out;
    }
    return [];
  });
  const lineClass = (line: string) =>
    line.startsWith("- ") ? "tool-diff__line tool-diff__line--del" : "tool-diff__line tool-diff__line--add";

  return (
    <div
      class={`tool-call ${needsPermission() ? "tool-call--needs-permission" : ""} ${
        isRunning() ? "tool-call--pending" : ""
      } ${isOpen() ? "tool-call--open" : ""}`}
    >
      <div class="tool-header">
        <div class="tool-header-text">
          <span class="tool-text">{props.toolCall.summary || props.toolCall.name}</span>
          <span class={`simple-tool-status simple-tool-status--${props.toolCall.status}`}>
            {statusLabel()}
          </span>
        </div>
      </div>
      <Show when={props.toolCall.output || props.toolCall.error}>
        <div class="tool-output-container">
          <pre class="tool-output tool-output--bash">
            {props.toolCall.error ?? props.toolCall.output}
          </pre>
        </div>
      </Show>
      <Show when={editDiffLines().length > 0}>
        <div class="tool-diff-container">
          <pre class="tool-diff">
            <For each={editDiffLines()}>{(line) => <div class={lineClass(line)}>{line}</div>}</For>
          </pre>
        </div>
      </Show>
      <Show when={needsPermission()}>
        <div class="tool-permission-prompt">
          <div class="tool-permission-message">
            Allow {props.toolCall.name}: {toolTargetLabel(props.toolCall)}?
          </div>
          <div class="tool-permission-buttons">
            <button
              type="button"
              class="permission-button permission-button--quiet"
              aria-label="Reject"
              onClick={() => props.onReply("deny", false)}
            >
              reject
            </button>
            <div class="permission-spacer" />
            <button
              type="button"
              class="permission-button permission-button--quiet"
              aria-label="Allow always"
              onClick={() => props.onReply("allow", true)}
            >
              always
            </button>
            <button
              type="button"
              class="permission-button permission-button--primary"
              aria-label="Allow once"
              onClick={() => props.onReply("allow", false)}
            >
              allow
            </button>
          </div>
        </div>
      </Show>
    </div>
  );
}

export default App;