import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { QueuedMessage } from "../App";
import { ModeToggle, type ChatMode } from "./ModeToggle";
import { TiptapEditor, type TiptapEditorMethods } from "./TiptapEditor";
import { vscode } from "../utils/vscode";

interface InputBarProps {
  value: string;
  onInput: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  onQueue: () => void;
  disabled: boolean;
  isThinking: boolean;
  /** Current Plan/Agent mode of the session (shown as an explicit toggle). */
  currentMode: ChatMode;
  /** Display name of a custom agent the session runs under, if any. */
  customAgentName?: string | null;
  /** Whether each mode's target agent exists on the server (missing = disabled). */
  planAvailable?: boolean;
  agentAvailable?: boolean;
  onModeChange: (mode: ChatMode) => void;
  queuedMessages: QueuedMessage[];
  onRemoveFromQueue: (id: string) => void;
  onEditQueuedMessage: (id: string) => void;
  attachments: InputAttachment[];
  onRemoveAttachment: (id: string) => void;
  // Image attachments (outgoing): thumbnails with remove, plus add/paste/drop.
  images: InputImage[];
  onRemoveImage: (id: string) => void;
  onAddImages: () => void;
  onPasteImages: (event: ClipboardEvent) => void;
  onDropImages: (event: DragEvent) => void;
  onFileMentionClick?: (filePath: string) => void;
  editorRef?: (methods: TiptapEditorMethods) => void;
  /**
   * Processing duration shown right above the textarea while a turn runs:
   * "waiting on Splash" until the first assistant activity, then "working",
   * with an elapsed clock so the user can see the turn is still alive.
   */
  processing?: { phase: "waiting" | "working"; elapsedMs: number } | null;
}

interface InputAttachment {
  id: string;
  label: string;
  title?: string;
}

export interface InputImage {
  id: string;
  label: string;
  title?: string;
  url: string;
  mime: string;
}

export function InputBar(props: InputBarProps) {
  const [isShiftHeld, setIsShiftHeld] = createSignal(false);
  let editorMethods: TiptapEditorMethods | null = null;

  const searchFiles = async (query: string): Promise<string[]> => {
    return new Promise((resolve) => {
      const handleMessage = (event: MessageEvent) => {
        const message = event.data;
        if (message.type === "search-files-result") {
          window.removeEventListener("message", handleMessage);
          resolve(message.files);
        }
      };
      
      window.addEventListener("message", handleMessage);
      
      vscode.postMessage({
        type: "search-files",
        query,
      });
      
      setTimeout(() => {
        window.removeEventListener("message", handleMessage);
        resolve([]);
      }, 5000);
    });
  };

  onMount(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Shift") {
        setIsShiftHeld(true);
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Shift") {
        setIsShiftHeld(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);

    onCleanup(() => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    });
  });

  // Drag-and-drop images onto the input bar.
  const [dragOver, setDragOver] = createSignal(false);

  const handleDragOver = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    setDragOver(true);
  };

  const handleDragLeave = (event: DragEvent) => {
    if (event.currentTarget === event.target) setDragOver(false);
  };

  const handleDrop = (event: DragEvent) => {
    setDragOver(false);
    props.onDropImages(event);
  };

  const handlePaste = (event: ClipboardEvent) => {
    props.onPasteImages(event);
  };

  const handleSubmit = (e: Event, queue = false) => {
    e.preventDefault();
    if (props.isThinking && !props.value.trim()) {
      props.onCancel();
      return;
    }
    if (!props.value.trim() || props.disabled) {
      return;
    }
    // ⇧⌘⏎ while thinking queues the message instead of steering.
    if (queue && props.isThinking) {
      props.onQueue();
      return;
    }
    props.onSubmit();
  };

  const handleContainerClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    if (
      !target.closest("button") &&
      !target.closest(".mode-toggle") &&
      !target.closest(".queued-message")
    ) {
      editorMethods?.focus();
    }
  };

  const hasText = () => props.value.trim().length > 0 || props.images.length > 0;
  const showQueueButton = () => props.isThinking && hasText() && isShiftHeld();
  const showSubmitButton = () => !props.isThinking || hasText();
  const showStopButton = () => props.isThinking && !hasText();

  const formatElapsed = (ms: number) => {
    const total = Math.max(0, Math.floor(ms / 1000));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${minutes}:${seconds.toString().padStart(2, "0")}`;
  };

  return (
    <div class="input-bar-wrapper">
      <Show when={props.processing}>
        {(processing) => (
          <div
            class="processing-indicator"
            role="status"
            aria-live="polite"
            title="A turn is running in this conversation"
          >
            <span
              class={`processing-indicator__dot processing-indicator__dot--${processing().phase}`}
            />
            <span class="processing-indicator__label">
              {processing().phase === "waiting" ? "waiting for response" : "working"}
            </span>
            <span class="processing-indicator__time">
              {formatElapsed(processing().elapsedMs)}
            </span>
          </div>
        )}
      </Show>
      <Show when={props.queuedMessages.length > 0}>
        <div class="queued-messages">
          <For each={props.queuedMessages}>
            {(message) => (
              <div
                class="queued-message"
                onClick={() => props.onEditQueuedMessage(message.id)}
              >
                <span class="queued-message__text">{message.text}</span>
                <Show when={message.images.length > 0}>
                  <span class="queued-message__images" title={`${message.images.length} image(s)`}>
                    🖼 {message.images.length}
                  </span>
                </Show>
                <button
                  type="button"
                  class="queued-message__remove"
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onRemoveFromQueue(message.id);
                  }}
                  aria-label="Remove from queue"
                >
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
                    <path d="M9.354 3.354a.5.5 0 0 0-.708-.708L6 5.293 3.354 2.646a.5.5 0 1 0-.708.708L5.293 6 2.646 8.646a.5.5 0 0 0 .708.708L6 6.707l2.646 2.647a.5.5 0 0 0 .708-.708L6.707 6l2.647-2.646z" />
                  </svg>
                </button>
              </div>
            )}
          </For>
        </div>
      </Show>
      <form
        class={`input-container${dragOver() ? " input-container--dragover" : ""}`}
        onSubmit={handleSubmit}
        onClick={handleContainerClick}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onPaste={handlePaste}
      >
        <Show when={props.images.length > 0}>
          <div class="input-images">
            <For each={props.images}>
              {(image) => (
                <div class="input-image" title={image.title ?? image.label}>
                  <img class="input-image__thumb" src={image.url} alt={image.label} />
                  <span class="input-image__name">{image.label}</span>
                  <button
                    type="button"
                    class="input-image__remove"
                    onClick={() => props.onRemoveImage(image.id)}
                    aria-label={`Remove ${image.label}`}
                  >
                    ×
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>
        <Show when={props.attachments.length > 0}>
          <div class="input-attachments">
            <For each={props.attachments}>
              {(attachment) => (
                <div class="input-attachment" title={attachment.title ?? attachment.label}>
                  <span class="input-attachment__text">{attachment.label}</span>
                  <button
                    type="button"
                    class="input-attachment__remove"
                    onClick={() => props.onRemoveAttachment(attachment.id)}
                    aria-label="Remove attachment"
                  >
                    ×
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>
        <TiptapEditor
          value={props.value}
          onInput={props.onInput}
          onSubmit={(modifiers) =>
            handleSubmit(new Event("submit"), modifiers?.shiftKey === true)
          }
          disabled={props.disabled}
          searchFiles={searchFiles}
          onFileMentionClick={props.onFileMentionClick}
          ref={(methods) => {
            editorMethods = methods;
            props.editorRef?.(methods);
          }}
        />
        <div class="input-buttons">
          <button
            type="button"
            class="shortcut-button shortcut-button--image"
            onClick={() => props.onAddImages()}
            disabled={props.disabled}
            aria-label="Attach image"
            title="Attach an image (or paste / drop one)"
          >
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
              <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />
              <circle cx="5.5" cy="6" r="1.3" />
              <path d="M2.5 12l3.6-3.6 2.7 2.7 2.2-2.2 2.5 2.5" />
            </svg>
          </button>
          <ModeToggle
            mode={props.currentMode}
            customAgentName={props.customAgentName}
            planAvailable={props.planAvailable}
            agentAvailable={props.agentAvailable}
            disabled={props.disabled}
            onChange={props.onModeChange}
          />
          <Show when={showStopButton()}>
            <button
              type="button"
              class="shortcut-button shortcut-button--stop"
              onClick={() => props.onCancel()}
              aria-label="Stop"
            >
              <svg viewBox="0 0 10 10" fill="currentColor">
                <rect width="10" height="10" rx="2" />
              </svg>
            </button>
          </Show>
          <Show when={showQueueButton()}>
            <button
              type="button"
              class="shortcut-button shortcut-button--queue"
              onClick={() => props.onQueue()}
              disabled={props.disabled || !hasText()}
              aria-label="Queue message"
            >
              <span>⇧⌘⏎</span>
              <span class="queue-label">Queue</span>
            </button>
          </Show>
          <Show when={showSubmitButton() && !showQueueButton()}>
            <button
              type="submit"
              class="shortcut-button shortcut-button--secondary"
              disabled={props.disabled || !hasText()}
              aria-label="Submit"
            >
              <span>⌘⏎</span>
              <Show when={props.isThinking && hasText()}>
                <span class="queue-label">Steer</span>
              </Show>
            </button>
          </Show>
        </div>
      </form>
    </div>
  );
}
