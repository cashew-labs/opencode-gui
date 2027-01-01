import { createMemo } from "solid-js";
import { Show } from "solid-js";
import type { ToolState, MessagePart, Permission, Question } from "../../types";

export function toRelativePath(
  absolutePath: string | undefined,
  workspaceRoot?: string,
): string | undefined {
  if (!absolutePath || !workspaceRoot) return absolutePath;

  // Ensure paths have consistent separators
  const normalizedAbsolute = absolutePath.replace(/\\/g, "/");
  const normalizedRoot = workspaceRoot.replace(/\\/g, "/");

  // Check if the path starts with the workspace root
  if (normalizedAbsolute.startsWith(normalizedRoot)) {
    let relativePath = normalizedAbsolute.slice(normalizedRoot.length);
    // Remove leading slash if present
    if (relativePath.startsWith("/")) {
      relativePath = relativePath.slice(1);
    }
    return relativePath || ".";
  }

  return absolutePath;
}

export function splitFilePath(filePath: string): {
  dirPath: string;
  fileName: string;
  slash: string;
} {
  const lastSlash = Math.max(
    filePath.lastIndexOf("/"),
    filePath.lastIndexOf("\\"),
  );

  if (lastSlash === -1) {
    // No directory, just filename
    return { dirPath: "", fileName: filePath, slash: "" };
  }

  const dirPath = filePath.substring(0, lastSlash);
  return {
    dirPath,
    fileName: filePath.substring(lastSlash + 1),
    // Only show slash if there's actually a directory
    slash: dirPath ? "/" : "",
  };
}

// Extract the tool inputs from state
export function getToolInputs(
  state: ToolState,
  _part?: MessagePart,
): Record<string, unknown> {
  return state?.input ?? {};
}

// Shared permission lookup logic
export function usePermission(
  part: MessagePart,
  pendingPermissions: () => Map<string, Permission> | undefined,
) {
  return createMemo(() => {
    try {
      // Call the accessor inside memo to track it as a dependency
      const perms = typeof pendingPermissions === "function" ? pendingPermissions() : undefined;
      if (!perms) return undefined;
      const callID = part.callID;

      if (callID && perms.has(callID)) {
        return perms.get(callID);
      }
      if (perms.has(part.id)) {
        return perms.get(part.id);
      }
    } catch {
      // Defensive: if the accessor throws (e.g. during initial render
      // before the store is populated), return undefined instead of
      // crashing the entire component tree.
    }
    return undefined;
  });
}

// Shared question lookup logic (mirrors usePermission)
export function useQuestion(
  part: MessagePart,
  pendingQuestions: () => Map<string, Question> | undefined,
) {
  return createMemo(() => {
    try {
      const qs = typeof pendingQuestions === "function" ? pendingQuestions() : undefined;
      if (!qs) return undefined;
      const callID = part.callID;

      if (callID && qs.has(callID)) {
        return qs.get(callID);
      }
      if (qs.has(part.id)) {
        return qs.get(part.id);
      }
    } catch {
      // Defensive: same as usePermission.
    }
    return undefined;
  });
}

/**
 * The v2 server reports a failed tool part as
 * `error: { type, message }`, while the SSE path reports a plain string.
 * Normalize both into the string the cards render.
 */
export function toolErrorMessage(error: unknown): string | undefined {
  if (typeof error === "string") return error || undefined;
  if (!error || typeof error !== "object") return undefined;
  const record = error as { message?: unknown; data?: { message?: unknown } };
  const message =
    (typeof record.message === "string" && record.message) ||
    (typeof record.data?.message === "string" && record.data.message) ||
    "";
  return message || undefined;
}

// Shared error footer component
export function ErrorFooter(props: { error?: unknown }) {
  const message = createMemo(() => toolErrorMessage(props.error));
  const isInterrupted = () =>
    (message() ?? "").toLowerCase().includes("interrupted");

  return (
    <Show when={message()}>
      <div class="tool-footer tool-footer--error">
        <Show when={isInterrupted()} fallback={message()}>
          Interrupted
        </Show>
      </div>
    </Show>
  );
}

/**
 * Status chip for tool cards: pulsing dot while the command runs, "done"
 * with the measured duration once it finishes, "failed" on error. Renders
 * inside the card header so the user can see at a glance whether a command
 * is executing, has finished, or blew up — and for how long it took.
 */
export function ToolStatusChip(props: {
  status?: string;
  time?: { start?: number; end?: number };
}) {
  const status = () => props.status ?? "pending";
  const duration = createMemo(() => {
    const t = props.time;
    if (!t?.start || !t?.end || t.end < t.start) return null;
    const ms = t.end - t.start;
    return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
  });
  const label = createMemo(() => {
    switch (status()) {
      case "running":
        return "running";
      case "completed":
        return "done";
      case "error":
        return "failed";
      default:
        return "queued";
    }
  });

  return (
    <span class={`tool-status tool-status--${status()}`}>
      <Show when={status() === "running"}>
        <span class="tool-status__dot" />
      </Show>
      <span class="tool-status__label">{label()}</span>
      <Show when={duration()}>
        <span class="tool-status__time">{duration()}</span>
      </Show>
    </span>
  );
}
