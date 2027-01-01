import { describe, it, expect } from "vitest";
import { createStore } from "solid-js/store";
import { applyEvent, type EventHandlerContext } from "../../src/webview/state/eventHandlers";
import { normalizeRawEvent } from "../../src/webview/state/utils";
import { createEmptyState } from "../../src/webview/state/types";
import type { Event } from "../../src/webview/types";

/**
 * The v2 OpenCode server reports prompt failures (for example
 * `Agent not found: "General"`) only through the raw
 * `session.execution.failed` SSE envelope. The webview must surface that
 * error instead of silently ignoring the failed run.
 */
function makeContext() {
  const [store, setStore] = createStore(createEmptyState());
  const idleCalls: string[] = [];
  const ctx: EventHandlerContext = {
    store,
    setStore,
    currentSessionId: () => "ses_1",
    messageToSession: new Map(),
    sessionIdleCallbacks: new Set([(sessionId) => idleCalls.push(sessionId)]),
  };
  return { store, ctx, idleCalls };
}

function applyRaw(event: Event, ctx: EventHandlerContext) {
  // Mirror sync.tsx handleEvent: normalized events are queued, then the raw
  // envelope itself is queued (applyEvent inspects it for the execution
  // lifecycle default case).
  const queue = [...normalizeRawEvent(event), event];
  for (const queued of queue) {
    applyEvent(queued, ctx);
  }
}

describe("session.execution.failed normalization", () => {
  it("surfaces the failure reason as a session error", () => {
    const { store, ctx, idleCalls } = makeContext();
    const event = {
      id: "evt_1",
      created: Date.now(),
      type: "session.execution.failed",
      data: {
        sessionID: "ses_1",
        error: { type: "unknown", message: 'Agent not found: "General"' },
      },
    } as unknown as Event;

    applyRaw(event, ctx);

    expect(store.sessionError["ses_1"]).toBe('Agent not found: "General"');
    expect(store.thinking["ses_1"]).toBe(false);
    expect(idleCalls).toContain("ses_1");
  });

  it("falls back to a generic message when the envelope carries none", () => {
    const { store, ctx } = makeContext();
    const event = {
      id: "evt_2",
      created: Date.now(),
      type: "session.execution.failed",
      data: { sessionID: "ses_1" },
    } as unknown as Event;

    applyRaw(event, ctx);

    expect(store.sessionError["ses_1"]).toBe("Session execution failed");
  });

  it("normalizes text deltas into message.part.delta events", () => {
    const event = {
      id: "evt_3",
      created: Date.now(),
      type: "session.text.delta",
      data: { sessionID: "ses_1", assistantMessageID: "msg_1", ordinal: 0, delta: "hi" },
    } as unknown as Event;
    const normalized = normalizeRawEvent(event);
    expect(normalized).toHaveLength(1);
    expect(normalized[0].type).toBe("message.part.delta");
  });

  it("returns nothing for envelopes it does not recognize", () => {
    const event = {
      id: "evt_4",
      created: Date.now(),
      type: "project.updated",
      data: { id: "proj_1" },
    } as unknown as Event;
    expect(normalizeRawEvent(event)).toHaveLength(0);
  });
});

describe("object-shaped tool part errors over SSE", () => {
  it("stores the message text instead of the error object", () => {
    const { store, ctx } = makeContext();
    applyEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "prt_err_1",
            sessionID: "ses_1",
            messageID: "msg_err_1",
            type: "tool",
            tool: "edit",
            callID: "call_1",
            state: {
              status: "error",
              input: {},
              error: { type: "tool.execution", message: "No changes to apply." },
            },
          },
        },
      } as unknown as Event,
      ctx,
    );

    const parts = store.part["msg_err_1"];
    expect(parts).toHaveLength(1);
    expect((parts[0].state as { error: unknown }).error).toBe("No changes to apply.");
  });
});
