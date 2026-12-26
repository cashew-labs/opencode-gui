
import { For, Show, createMemo, type Accessor } from "solid-js";
import type { Message, Permission, Question, MessagePart } from "../types";
import type { ImageAttachmentLike } from "./MessageList";
import { MessagePartRenderer } from "./MessagePartRenderer";
import { isRenderablePart } from "./MessagePartRenderer";
import { Streamdown } from "../lib/streamdown";
import { vscode } from "../utils/vscode";
import { useSync } from "../state/sync";
import { messageMarkdownComponents } from "./markdownComponents";

interface MessageItemProps {
  message: Message;
  parts: MessagePart[];
  workspaceRoot?: string;
  pendingPermissions?: Accessor<Map<string, Permission>>;
  onPermissionResponse?: (permissionId: string, response: "once" | "always" | "reject") => void;
  pendingQuestions?: Accessor<Map<string, Question>>;
  onQuestionRespond?: (requestId: string, answers: string[][]) => void;
  onQuestionCancel?: (requestId: string) => void;
  onQuestionQuit?: (requestId: string) => void;
  isStreaming?: boolean;
  // Incoming images for this message (host-resolved webview URIs).
  images?: ImageAttachmentLike[];
  onOpenImage?: (image: ImageAttachmentLike) => void;
}

export function MessageItem(props: MessageItemProps) {
  const sync = useSync();
  // TUI pattern: parts are passed as prop, already reactive
  const isUser = () => props.message.type === "user";
  const hasAnyParts = () => props.parts.length > 0;
  const renderableParts = createMemo(() => props.parts.filter(isRenderablePart));
  const hasRenderableParts = () => renderableParts().length > 0;
  
  // Derive user message text from parts (text parts only, excluding synthetic/ignored)
  const userText = createMemo(() => {
    if (!isUser()) return props.message.text ?? "";
    // Prefer message.text if set, otherwise derive from parts
    if (props.message.text) return props.message.text;
    return props.parts
      .filter(
        (p) =>
          p?.type === "text" &&
          typeof p.text === "string" &&
          !(p as { synthetic?: boolean }).synthetic &&
          !(p as { ignored?: boolean }).ignored
      )
      .map((p) => p.text as string)
      .join("\n");
  });
  
  const userAttachments = createMemo(() => {
    return props.parts
      .filter((part) => part.type === "file")
      .map((part) => {
        const filePart = part as MessagePart & { url?: string; filename?: string };
        const url = filePart.url || "";
        let filename = filePart.filename || "";
        let start: number | undefined;
        let end: number | undefined;

        if (url) {
          try {
            const parsed = new URL(url);
            const startRaw = parsed.searchParams.get("start");
            const endRaw = parsed.searchParams.get("end");
            start = startRaw ? Number(startRaw) : undefined;
            end = endRaw ? Number(endRaw) : undefined;
            if (!filename && parsed.pathname) {
              const pathname = decodeURIComponent(parsed.pathname);
              const parts = pathname.split("/");
              filename = parts[parts.length - 1] || pathname;
            }
          } catch {
            // Ignore non-file URLs
          }
        }

        const labelBase = filename || url || "attachment";
        const label =
          Number.isFinite(start) && start !== undefined
            ? `${labelBase} L${start}${Number.isFinite(end) && end !== start ? `-${end}` : ""}`
            : labelBase;

        return {
          id: filePart.id || `${url}-${label}`,
          label,
          title: filename ? labelBase : url,
          url,
          startLine: Number.isFinite(start) ? start : undefined,
          endLine: Number.isFinite(end) ? end : undefined,
        };
      });
  });

  const assistantText = createMemo(() => (props.message.text ?? "").trim());
  const shouldRenderAssistantMessage = createMemo(
    () => isUser() || hasAnyParts() || assistantText().length > 0
  );

  return (
    <Show when={shouldRenderAssistantMessage()}>
      <div class={`message message--${props.message.type}`} role="article" aria-label={`${props.message.type} message`}>
        <div class="message-content">
          <Show when={isUser()}>
            <Show when={(props.images?.length ?? 0) > 0}>
              <div class="message-images">
                <For each={props.images ?? []}>
                  {(image) => (
                    <button
                      type="button"
                      class="message-image"
                      title={`${image.name} — ${image.mime}${image.size ? `, ${(image.size / 1024).toFixed(0)} KB` : ""}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        props.onOpenImage?.(image);
                      }}
                    >
                      <img class="message-image__thumb" src={image.url} alt={image.name} loading="lazy" />
                      <span class="message-image__caption">{image.name}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
            <Show when={userAttachments().length > 0}>
              <div class="message-attachments">
                <For each={userAttachments()}>
                  {(attachment) => (
                    <button
                      type="button"
                      class="file-chip message-attachment"
                      title={attachment.title ?? attachment.label}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (!attachment.url) return;
                        vscode.postMessage({
                          type: "open-file",
                          url: attachment.url,
                          startLine: attachment.startLine,
                          endLine: attachment.endLine,
                        });
                      }}
                    >
                      <span class="message-attachment__text">{attachment.label}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
            <Show when={userText()}>
              <div class="message-text user-message-text">{userText()}</div>
            </Show>
          </Show>
          <Show
            when={!isUser()}
            fallback={null}
          >
            <Show 
              when={hasRenderableParts()} 
              fallback={
                <Show when={props.message.text}>
                  <Streamdown
                    mode={props.isStreaming ? "streaming" : "static"}
                    components={messageMarkdownComponents}
                    class="message-text"
                  >
                    {props.message.text!}
                  </Streamdown>
                </Show>
              }
            >
              <For each={renderableParts()}>
                {(part) => <MessagePartRenderer part={part} workspaceRoot={props.workspaceRoot} pendingPermissions={props.pendingPermissions} onPermissionResponse={props.onPermissionResponse} pendingQuestions={props.pendingQuestions} onQuestionRespond={props.onQuestionRespond} onQuestionCancel={props.onQuestionCancel} onQuestionQuit={props.onQuestionQuit} isStreaming={props.isStreaming} />}
              </For>
            </Show>
            <Show when={props.message.error}>
              <div class="session-error" role="alert">{props.message.error}</div>
            </Show>
          </Show>
        </div>
      </div>
    </Show>
  );
}
