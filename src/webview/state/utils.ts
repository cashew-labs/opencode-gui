import type { MessagePart } from "../types";
import type { Event } from "@opencode-ai/sdk/v2/client";

/**
 * Normalize a raw v2-server SSE envelope ({ id, created, type, data }) into
 * the SDK Event shapes applyEvent consumes. The v2 server emits session.*
 * lifecycle events (execution.*, text.*, tool.*, inbox.*, step.*) that are
 * not in the SDK's Event union. Returns the events to queue for the raw
 * envelope itself (which applyEvent also inspects for execution lifecycle),
 * or an empty array when the envelope is not one we recognize.
 */
export function normalizeRawEvent(event: Event): Event[] {
  const out: Event[] = [];
  const raw = event as unknown as Record<string, unknown>;
  const rawType = raw.type as string | undefined;
  const rawData = raw.data as Record<string, unknown> | undefined;
  if (!rawType || !rawData || (raw as { properties?: unknown }).properties) return out;

  if (rawType === "session.idle" || rawType === "session.execution.succeeded" ||
      rawType === "session.execution.interrupted") {
    out.push({ type: rawType, properties: rawData } as unknown as Event);
  } else if (rawType === "session.execution.failed") {
    // The v2 server carries the failure reason on the execution.failed
    // envelope (data.error.message); without this normalization the
    // webview only saw "run finished" and the user was left with a
    // silent non-response. Normalize into session.error so the message
    // renders and the in-flight messageId completes as failed. The raw
    // envelope is still queued by the caller, whose default case logs the
    // finished execution and clears the thinking flag.
    const err = rawData.error as { message?: string; data?: { message?: string } } | undefined;
    const message =
      (typeof err?.message === "string" && err.message) ||
      (typeof err?.data?.message === "string" && err.data?.message) ||
      "Session execution failed";
    out.push({
      type: "session.error",
      properties: { sessionID: rawData.sessionID, error: { name: "UnknownError", data: { message } } },
    } as unknown as Event);
  } else if (rawType === "session.text.delta" || rawType === "session.reasoning.delta") {
    out.push({
      type: "message.part.delta",
      properties: {
        sessionID: rawData.sessionID,
        messageID: rawData.assistantMessageID,
        partID: `text:${rawData.ordinal}`,
        field: "text",
        delta: rawData.delta,
      },
    } as unknown as Event);
  } else if (rawType === "session.text.ended" || rawType === "session.reasoning.ended") {
    out.push({
      type: "message.part.updated",
      properties: {
        part: {
          id: `${rawType === "session.text.ended" ? "text" : "reasoning"}:${rawData.ordinal}`,
          sessionID: rawData.sessionID,
          messageID: rawData.assistantMessageID,
          type: rawType === "session.text.ended" ? "text" : "reasoning",
          text: rawData.text,
        },
      },
    } as unknown as Event);
  } else if (rawType === "session.tool.input.started" || rawType === "session.tool.called") {
    out.push({
      type: "message.part.updated",
      properties: {
        part: {
          id: rawData.id,
          sessionID: rawData.sessionID,
          messageID: rawData.assistantMessageID,
          type: "tool",
          tool: rawData.name,
          callID: rawData.id,
          state: { status: "running", input: rawData.input ?? {} },
        },
      },
    } as unknown as Event);
  } else if (rawType === "session.tool.success") {
    const content = Array.isArray(rawData.content) ? rawData.content : [];
    const textOut = content
      .map((c) => (c && typeof c === "object" && (c as { text?: unknown }).text ? String((c as { text: string }).text) : ""))
      .join("");
    out.push({
      type: "message.part.updated",
      properties: {
        part: {
          id: rawData.id,
          sessionID: rawData.sessionID,
          messageID: rawData.assistantMessageID,
          type: "tool",
          callID: rawData.id,
          state: { status: "completed", input: {}, output: textOut, metadata: rawData.metadata },
        },
      },
    } as unknown as Event);
  } else if (rawType === "session.tool.failed") {
    const err = rawData.error as { message?: string } | undefined;
    out.push({
      type: "message.part.updated",
      properties: {
        part: {
          id: rawData.id,
          sessionID: rawData.sessionID,
          messageID: rawData.assistantMessageID,
          type: "tool",
          callID: rawData.id,
          state: { status: "error", input: {}, error: err?.message ?? "tool failed" },
        },
      },
    } as unknown as Event);
  } else if (rawType === "permission.asked") {
    // v2 permission request: { id, sessionID, action, resources, save,
    // source }. applyEvent's case reads the SDK permission shape
    // { id, permission, patterns, sessionID, metadata, tool }.
    const source = rawData.source as { messageID?: string; id?: string } | undefined;
    out.push({
      type: "permission.asked",
      properties: {
        id: rawData.id,
        sessionID: rawData.sessionID,
        permission: rawData.action,
        patterns: Array.isArray(rawData.resources) ? rawData.resources : undefined,
        metadata: {},
        tool:
          source && (source.messageID || source.id)
            ? { messageID: source.messageID, callID: source.id }
            : undefined,
      },
    } as unknown as Event);
  } else if (rawType === "session.inbox.enqueued") {
    const item = rawData.item as { type?: string; payload?: { text?: string } } | undefined;
    if (item?.type === "user" && typeof item.payload?.text === "string") {
      out.push({
        type: "message.updated",
        properties: {
          info: {
            id: rawData.inboxID,
            sessionID: rawData.sessionID,
            role: "user",
            time: { created: Date.now() },
          },
          text: item.payload.text,
        },
      } as unknown as Event);
    }
  }
  return out;
}

/**
 * Binary search for sorted arrays (used for sessions which have sortable IDs).
 * Returns the index where the item is or should be inserted.
 * 
 * NOTE: Only use for server-generated IDs that are guaranteed to be sortable.
 * For messages/parts that may have client-generated IDs, use findById instead.
 */
export function binarySearch<T>(
  arr: T[],
  id: string,
  getId: (item: T) => string
): { found: boolean; index: number } {
  let low = 0;
  let high = arr.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (getId(arr[mid]) < id) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return {
    found: low < arr.length && getId(arr[low]) === id,
    index: low,
  };
}

/**
 * Linear search to find an item by ID.
 * Use for messages/parts where IDs may have incompatible sort orders
 * (client-generated vs server-generated).
 */
export function findById<T>(
  arr: T[],
  id: string,
  getId: (item: T) => string
): { found: boolean; index: number } {
  for (let i = 0; i < arr.length; i++) {
    if (getId(arr[i]) === id) {
      return { found: true, index: i };
    }
  }
  return { found: false, index: arr.length };
}

/**
 * Extract text content from message parts, filtering out synthetic/ignored parts.
 */
export function extractTextFromParts(parts: MessagePart[]): string {
  return parts
    .filter(
      (p) =>
        p?.type === "text" &&
        typeof p.text === "string" &&
        !(p as { synthetic?: boolean }).synthetic &&
        !(p as { ignored?: boolean }).ignored
    )
    .map((p) => p.text as string)
    .join("\n");
}

/**
 * The v2 server reports a failed tool part as `state.error = { type, message }`
 * while the SSE path uses a plain string. Fold the object form into a string so
 * every consumer (ErrorFooter, hasFooter) sees the declared shape.
 */
export function normalizeToolError(state: unknown): unknown {
  if (!state || typeof state !== "object") return state;
  const record = state as Record<string, unknown>;
  const error = record.error;
  if (typeof error === "string" || error == null) return state;
  const message =
    (typeof (error as { message?: unknown }).message === "string" &&
      (error as { message: string }).message) ||
    (typeof (error as { data?: { message?: unknown } }).data?.message === "string" &&
      (error as { data: { message: string } }).data.message) ||
    "tool failed";
  return { ...record, error: message };
}

/**
 * v2 history states carry a tool's result under `content`; the tool cards
 * read `output`. Alias it so history-sourced parts (bootstrap, turn-end
 * reconcile) render their file text/diff like live-streamed ones.
 */
export function normalizeToolContent(state: unknown): unknown {
  if (!state || typeof state !== "object") return state;
  const record = state as Record<string, unknown>;
  if (record.output === undefined && typeof record.content === "string") {
    return { ...record, output: record.content };
  }
  return record;
}
