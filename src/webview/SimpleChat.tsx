import { createSignal, createMemo, For, Show, onMount, onCleanup } from "solid-js";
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
  SimpleChatHostMessage,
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
  setModel: (model: string | null) => void;
  setModels: (models: ModelsSnapshot | null) => void;
  setPermissions: (rules: PermissionRule[]) => void;
  setWorkspaceRoot: (root: string | null) => void;
  setStatus: (status: "idle" | "streaming" | "waiting-permission") => void;
  setHostError: (message: string | null) => void;
  setResolvedPermissions: (
    update: (prev: Map<string, "allow" | "ask" | "deny">) => Map<string, "allow" | "ask" | "deny">,
  ) => void;
  currentConversationId: () => string | null;
  status: () => "idle" | "streaming" | "waiting-permission";
}

function applyHostMessage(msg: HostMessage, state: ChatState) {
  switch (msg.type) {
    case "sc-init":
      state.setConversations(() => msg.conversations);
      state.setCurrentConversationId(msg.currentConversationId);
      state.setMode(msg.mode);
      state.setModel(msg.model);
      if (msg.models) state.setModels(msg.models);
      state.setPermissions(msg.permissions);
      state.setWorkspaceRoot(msg.workspaceRoot);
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
    case "sc-permission":
      // Permissions render inline on the tool card; nothing extra to store.
      break;
    case "sc-permission-resolved":
      state.setResolvedPermissions((prev) => {
        const next = new Map(prev);
        next.set(msg.requestId, msg.effect);
        return next;
      });
      if (msg.conversationId === state.currentConversationId() && state.status() === "waiting-permission") {
        state.setStatus("streaming");
      }
      break;
    case "sc-changed-files":
      state.setConversations((prev) =>
        prev.map((c) => (c.id === msg.conversationId ? { ...c, changedFiles: msg.files } : c)),
      );
      break;
    case "sc-status":
      state.setStatus(msg.status);
      if (msg.model) state.setModel(msg.model);
      break;
    case "sc-error":
      state.setHostError(msg.message);
      break;
    case "sc-models":
      if (msg.models) state.setModels(msg.models);
      break;
    case "sc-search-files-result":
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

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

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
  const [model, setModel] = createSignal<string | null>(null);
  const [models, setModels] = createSignal<ModelsSnapshot | null>(null);
  const [permissions, setPermissions] = createSignal<PermissionRule[]>([]);
  const [workspaceRoot, setWorkspaceRoot] = createSignal<string | null>(null);
  const [input, setInput] = createSignal("");
  const [images, setImages] = createSignal<ChatImage[]>([]);
  const [status, setStatus] = createSignal<"idle" | "streaming" | "waiting-permission">("idle");
  const [hostError, setHostError] = createSignal<string | null>(null);
  const [dropdownOpen, setDropdownOpen] = createSignal(false);
  const [modelMenuOpen, setModelMenuOpen] = createSignal(false);
  const [listening, setListening] = createSignal(false);
  const [speechError, setSpeechError] = createSignal<string | null>(null);
  const [dragOver, setDragOver] = createSignal(false);
  const [resolvedPermissions, setResolvedPermissions] = createSignal<Map<string, "allow" | "ask" | "deny">>(new Map());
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

  // -- host messaging -------------------------------------------------------

  onMount(() => {
    const state: ChatState = {
      setConversations,
      setCurrentConversationId,
      setMode,
      setModel,
      setModels,
      setPermissions,
      setWorkspaceRoot,
      setStatus,
      setHostError,
      setResolvedPermissions,
      currentConversationId,
      status,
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
      if (file.size > MAX_IMAGE_BYTES) {
        setHostError(`${file.name} is larger than ${MAX_IMAGE_BYTES / 1024 / 1024}MB`);
        continue;
      }
      const isImage = file.type.startsWith("image/");
      const dataUrl = await readFileAsDataUrl(file);
      setImages((prev) => [
        ...prev,
        {
          id: nextId("img"),
          name: file.name,
          mime: isImage ? file.type : "application/octet-stream",
          dataUrl,
          size: file.size,
        },
      ]);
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

  const submit = () => {
    const text = input().trim();
    const attached = images();
    if ((!text && attached.length === 0) || isStreaming()) return;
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
    });
    setInput("");
    editorMethods?.clear();
    setImages([]);
    stopSpeech();
    setStatus("streaming");
  };

  const cancel = () => {
    const conversationId = currentConversationId();
    if (!conversationId) return;
    send({ type: "sc-cancel", conversationId });
    setStatus("idle");
  };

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
    send({ type: "sc-select", conversationId: id });
  };

  const deleteConversation = (id: string) => {
    send({ type: "sc-delete", conversationId: id });
    setConversations((prev) => prev.filter((c) => c.id !== id));
    if (currentConversationId() === id) {
      const next = conversations().find((c) => c.id !== id);
      setCurrentConversationId(next?.id ?? null);
    }
  };

  const openFile = (target: string) => {
    send({ type: "sc-open-file", path: target });
  };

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
                        <span class="session-item-name">{conversation.title}</span>
                        <span class="simple-mode-chip">{conversation.mode}</span>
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

        <div class="simple-mode-switch" role="group" aria-label="Mode">
          <button
            type="button"
            class={`simple-mode-button ${mode() === "plan" ? "active" : ""}`}
            onClick={() => {
              setMode("plan");
              send({ type: "sc-mode", mode: "plan" });
            }}
          >
            Plan
          </button>
          <button
            type="button"
            class={`simple-mode-button ${mode() === "agent" ? "active" : ""}`}
            onClick={() => {
              setMode("agent");
              send({ type: "sc-mode", mode: "agent" });
            }}
          >
            Agent
          </button>
        </div>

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
            when={hasMessages() || images().length > 0}
            fallback={
              <div class="simple-empty">
                <div class="simple-empty__title">OpenCode</div>
                <div class="simple-empty__hint">
                  Ask anything. Text, files, and images — answered by the local
                  model through QuestionGate.
                </div>
              </div>
            }
          >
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
                                    <img
                                      class="message-image__thumb"
                                      src={image.dataUrl}
                                      alt={image.name}
                                      loading="lazy"
                                    />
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
                          <Show when={(message.reasoning?.length ?? 0) > 0}>
                            <details class="reasoning-block">
                              <summary>
                                <span>Thinking</span>
                              </summary>
                              <div class="reasoning-content">{message.reasoning}</div>
                            </details>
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
                        </Show>
                      </div>
                    </div>
                  </div>
                </Show>
              )}
            </For>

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
                    <button
                      type="button"
                      class={`simple-changed__file simple-changed__file--${file.status}`}
                      onClick={() => openFile(file.path)}
                      title={file.path}
                    >
                      <span class="simple-changed__path">{file.path}</span>
                      <Show when={file.additions !== undefined || file.deletions !== undefined}>
                        <span class="simple-changed__stats">
                          <span class="simple-changed__add">+{file.additions ?? 0}</span>
                          <span class="simple-changed__del">−{file.deletions ?? 0}</span>
                        </span>
                      </Show>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </div>
      </div>

      <div class="input-divider" />
      <div class="input-bar-wrapper">
        <Show when={images().length > 0}>
          <div class="input-images">
            <For each={images()}>
              {(image) => (
                <div class="input-image" title={image.name}>
                  <img class="input-image__thumb" src={image.dataUrl} alt={image.name} />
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

        <form
          class={`input-container${dragOver() ? " input-container--dragover" : ""}`}
          onSubmit={(e) => {
            e.preventDefault();
            submit();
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
            onInput={setInput}
            onSubmit={submit}
            disabled={isStreaming()}
            placeholder={
              isStreaming()
                ? "Waiting for response…"
                : "Ask, or drop / paste files and images…"
            }
            searchFiles={searchFiles}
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
              disabled={isStreaming()}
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
            <Show when={!isStreaming()}>
              <button
                type="submit"
                class="shortcut-button shortcut-button--secondary"
                disabled={!input().trim() && images().length === 0}
                aria-label="Submit"
              >
                <span>⌘⏎</span>
              </button>
            </Show>
          </div>
        </form>

        <div class="simple-status-row">
          <Show when={speechError()}>
            <span class="simple-speech-error">{speechError()}</span>
          </Show>
          <Show when={models()?.contextLimit}>
            <span class="simple-chip" title="Context limit reported by QuestionGate">
              ctx {Math.round((models()!.contextLimit ?? 0) / 1000)}k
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