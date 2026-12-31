import { batch } from "solid-js";
import { produce, reconcile, type SetStoreFunction } from "solid-js/store";
import type {
  Event,
  Part,
  Session as SDKSession,
  PermissionRequest as SDKPermission,
  QuestionRequest as SDKQuestion,
  AssistantMessage,
} from "@opencode-ai/sdk/v2/client";
import type { Message, MessagePart, Session, Permission, Question } from "../types";
import type { SyncState } from "./types";
import { binarySearch, findById, extractTextFromParts, normalizeToolError, normalizeToolContent } from "./utils";
import { logger } from "../utils/logger";

export interface EventHandlerContext {
  store: SyncState;
  setStore: SetStoreFunction<SyncState>;
  currentSessionId: () => string | null;
  messageToSession: Map<string, string>;
  sessionIdleCallbacks: Set<(sessionId: string) => void>;
  /**
   * Turn-end reconcile hook: refetch the session's messages and replace the
   * live-streamed parts with the server's finalized state (sync.tsx wires
   * this). Optional so tests and other hosts can omit it.
   */
  reconcileSession?: (sessionId: string) => void;
}

/** Convert SDK Part to our internal MessagePart type */
function toPart(sdkPart: Part): MessagePart {
  const state = (sdkPart as { state?: unknown }).state;
  if (state === undefined) return sdkPart as MessagePart;
  const normalized = normalizeToolContent(normalizeToolError(state));
  if (normalized === state) return sdkPart as MessagePart;
  return { ...(sdkPart as object), state: normalized } as MessagePart;
}

/** Convert SDK Session to our internal Session type */
function toSession(sdkSession: SDKSession): Session {
  // The v2 server nests the working directory under `location.directory`;
  // older shapes put it at the top level. Accept both (same as bootstrap.ts).
  const directory =
    (sdkSession as { location?: { directory?: string } }).location?.directory ??
    sdkSession.directory;
  return {
    id: sdkSession.id,
    title: sdkSession.title,
    projectID: sdkSession.projectID,
    directory,
    parentID: sdkSession.parentID,
    time: sdkSession.time,
    summary: sdkSession.summary
      ? { 
          additions: sdkSession.summary.additions,
          deletions: sdkSession.summary.deletions,
          files: sdkSession.summary.files,
          diffs: sdkSession.summary.diffs 
        }
      : undefined,
  };
}

/** Convert SDK Permission to our internal Permission type */
function toPermission(sdkPerm: SDKPermission): Permission {
  return {
    id: sdkPerm.id,
    permission: sdkPerm.permission,
    patterns: sdkPerm.patterns,
    sessionID: sdkPerm.sessionID,
    metadata: sdkPerm.metadata ?? {},
    always: sdkPerm.always,
    tool: sdkPerm.tool,
  };
}

/** Convert SDK Question to our internal Question type */
function toQuestion(sdkQuestion: SDKQuestion): Question {
  return {
    id: sdkQuestion.id,
    sessionID: sdkQuestion.sessionID,
    questions: sdkQuestion.questions.map((q) => ({
      question: q.question,
      header: q.header,
      options: q.options.map((o) => ({ label: o.label, description: o.description })),
      multiple: q.multiple,
      custom: q.custom,
    })),
    tool: sdkQuestion.tool,
  };
}

/** Apply a delta (append) to a possibly nested field path (e.g. "text" or "state.output") */
function applyFieldDelta(obj: Record<string, unknown>, field: string, delta: string): void {
  const segments = field.split(".");
  let target: Record<string, unknown> = obj;
  for (let i = 0; i < segments.length - 1; i++) {
    if (target[segments[i]] == null || typeof target[segments[i]] !== "object") {
      target[segments[i]] = {};
    }
    target = target[segments[i]] as Record<string, unknown>;
  }
  const lastKey = segments[segments.length - 1];
  target[lastKey] = ((target[lastKey] as string) ?? "") + delta;
}

/** Prefer extracted text, but keep prior text when parts exist with no extractable text. */
function resolveMessageText(parts: MessagePart[] | undefined, fallbackText: string | undefined): string {
  if (!parts || parts.length === 0) return fallbackText ?? "";
  const extracted = extractTextFromParts(parts);
  return extracted.length > 0 ? extracted : (fallbackText ?? "");
}

/**
 * v2 server execution lifecycle: succeeded/failed/interrupted all mean
 * the run finished, so clear thinking for the session (session.idle is
 * the primary signal; these are belt-and-braces for missed events).
 * These types are not in the SDK's Event union, so match on the raw type.
 * They read `data`, not `properties`, so they also run for raw v2 envelopes
 * that carry no properties.
 */
function applyExecutionLifecycle(event: Event, ctx: EventHandlerContext): void {
  const { setStore, currentSessionId, sessionIdleCallbacks } = ctx;
  const rawType = (event as { type?: string }).type;
  if (
    rawType !== "session.execution.succeeded" &&
    rawType !== "session.execution.failed" &&
    rawType !== "session.execution.interrupted"
  ) {
    return;
  }
  const data = (event as { data?: { sessionID?: string; error?: { message?: string; data?: { message?: string } } } }).data;
  const sessionID = data?.sessionID ?? currentSessionId();
  if (!sessionID) return;
  logger.info("Session execution finished", {
    type: rawType,
    sessionID,
    error: rawType === "session.execution.failed"
      ? (data?.error?.message ?? data?.error?.data?.message ?? "unknown")
      : undefined,
  });
  for (const callback of sessionIdleCallbacks) {
    callback(sessionID);
  }
  setStore("thinking", sessionID, false);
  // Belt-and-braces with session.idle: the execution lifecycle also means
  // the run finished, so pull the finalized parts in.
  ctx.reconcileSession?.(sessionID);
}

export function applyEvent(event: Event, ctx: EventHandlerContext): void {
  const { store, setStore, currentSessionId, messageToSession, sessionIdleCallbacks } = ctx;
  
  logger.debug("Applying event", { type: event.type });

  // v2 server envelopes arrive as { id, created, type, data } with no
  // `properties`; every case in the switch below reads `properties`, so for
  // those only the execution-lifecycle types (which read `data`) apply.
  // Without this guard a colliding raw type (e.g. "message.updated") throws
  // "Cannot read properties of undefined (reading 'info')" and rejects the
  // whole event flush.
  const properties = (event as { properties?: unknown }).properties;
  if (properties === undefined || properties === null) {
    applyExecutionLifecycle(event, ctx);
    return;
  }

  switch (event.type) {
    case "message.updated": {
      const { info } = event.properties;
      const sessionId = info.sessionID ?? currentSessionId();
      if (!sessionId) break;

      // The v2 inbox.enqueued normalization carries the user text on the
      // event; use it so the user message renders immediately.
      const normalizedText = (event.properties as { text?: unknown }).text;
      const presetText =
        typeof normalizedText === "string" ? normalizedText : undefined;

      logger.info("message.updated", {
        messageID: info.id,
        role: info.role,
        sessionID: sessionId,
        completed: (info as { time?: { completed?: number } }).time?.completed,
        hasPresetText: presetText !== undefined,
      });

      setStore("sessionError", produce((draft) => {
        delete draft[sessionId];
      }));

      const messages = store.message[sessionId] ?? [];
      // Use linear search for messages (client and server IDs have incompatible sort orders)
      const result = findById(messages, info.id, (m) => m.id);
      const prev = result.found ? messages[result.index] : undefined;

      // Compute text from existing parts in the store.
      // Keep previous text if current part snapshot has no extractable text yet.
      const partsForText = store.part[info.id];
      const nextText = resolveMessageText(partsForText, prev?.text);

      // The v2 server attaches the failure reason to the assistant message
      // info (error.data.message); carry it onto the stored message so the
      // failed turn renders its reason instead of vanishing silently.
      const infoError = (info as { error?: { message?: string; data?: { message?: string } } }).error;
      const errorMessage =
        (typeof infoError?.message === "string" && infoError.message) ||
        (typeof infoError?.data?.message === "string" && infoError.data?.message) ||
        undefined;

      const msg: Message = {
        id: info.id,
        type: info.role,
        text: presetText !== undefined ? presetText : nextText,
        ...(errorMessage ? { error: errorMessage } : {}),
        time: info.time,
      };

      // Carry the preset text into the part store too so the message renders
      // even before any part events arrive.
      if (presetText !== undefined && presetText.length > 0) {
        const existingParts = store.part[info.id] ?? [];
        const hasTextPart = existingParts.some((p) => p.type === "text");
        if (!hasTextPart) {
          setStore("part", info.id, [
            { id: `${info.id}:text`, type: "text", text: presetText } as MessagePart,
          ]);
        }
      }

      messageToSession.set(info.id, sessionId);

      if (!messages.length) {
        console.log(
          `[EventHandler] Creating message array for session sessionId=${sessionId} msgId=${msg.id}`
        );
        setStore("message", sessionId, [msg]);
      } else if (result.found) {
        setStore("message", sessionId, result.index, msg);
      } else {
        // Replace the array (not in-place mutate) so downstream subscribers
        // see a new reference and propagate updates.
        setStore("message", sessionId, [...messages, msg]);
      }

      // Cap messages at 100 per session (matching TUI)
      const updatedMessages = store.message[sessionId];
      if (updatedMessages && updatedMessages.length > 100) {
        const oldest = updatedMessages[0];
        batch(() => {
          setStore("message", sessionId, updatedMessages.slice(1));
          setStore("part", produce((draft) => { delete draft[oldest.id]; }));
        });
        messageToSession.delete(oldest.id);
      }

      // Update context info from the last assistant message in the current session
      // This ensures we show cumulative context for the session being viewed
      const viewingSessionId = currentSessionId();
      if (viewingSessionId && sessionId === viewingSessionId && info.role === "assistant") {
        const assistantInfo = info as AssistantMessage;
        const tokens = assistantInfo.tokens;
        const usedTokens =
          tokens.input +
          tokens.output +
          tokens.reasoning +
          tokens.cache.read +
          tokens.cache.write;
        if (usedTokens > 0) {
          const limit = 200000; // Default context limit, could be fetched from config
          setStore("contextInfo", {
            usedTokens,
            limitTokens: limit,
            percentage: Math.min(100, (usedTokens / limit) * 100),
          });
        }
      }
      break;
    }

    case "message.removed": {
      const { sessionID, messageID } = event.properties;
      const sessionId = sessionID ?? currentSessionId();
      if (!sessionId) break;

      const messages = store.message[sessionId];
      if (messages) {
        const result = findById(messages, messageID, (m) => m.id);
        if (result.found) {
          // Replace array to ensure messages memo propagates
          setStore("message", sessionId, [
            ...messages.slice(0, result.index),
            ...messages.slice(result.index + 1),
          ]);
        }
      }
      setStore("part", produce((draft) => {
        delete draft[messageID];
      }));
      messageToSession.delete(messageID);
      break;
    }

    case "message.part.delta": {
      const delta = event.properties as {
        sessionID?: string;
        messageID?: string;
        partID?: string;
        field?: string;
        delta?: string;
      };
      const dMessageID = delta.messageID;
      const dPartID = delta.partID;
      const dField = delta.field;
      const dDelta = delta.delta;
      if (!dMessageID || !dPartID || !dField || dDelta === undefined) {
        logger.warn("message.part.delta missing fields", { delta });
        break;
      }

      const dSessionId = delta.sessionID
        ?? messageToSession.get(dMessageID)
        ?? currentSessionId();

      batch(() => {
        if (dSessionId) {
          setStore("sessionError", produce((draft) => { delete draft[dSessionId]; }));
        }

        // Update or create the part
        const parts = store.part[dMessageID];
        if (!parts) {
          const newPart: Record<string, unknown> = {
            id: dPartID,
            sessionID: delta.sessionID,
            messageID: dMessageID,
            type: "text",
          };
          applyFieldDelta(newPart, dField, dDelta);
          setStore("part", dMessageID, [newPart as MessagePart]);
        } else {
          const result = findById(parts, dPartID, (p) => p.id);
          if (result.found) {
            // Append delta to existing part's field using produce
            setStore("part", dMessageID, result.index, produce((draft: Record<string, unknown>) => {
              applyFieldDelta(draft, dField, dDelta);
            }));
          } else {
            // Create new part and append (use array replacement, not produce+push)
            const newPart: Record<string, unknown> = {
              id: dPartID,
              sessionID: delta.sessionID,
              messageID: dMessageID,
              type: "text",
            };
            applyFieldDelta(newPart, dField, dDelta);
            setStore("part", dMessageID, [...parts, newPart as MessagePart]);
          }
        }

        // Ensure message exists
        if (dSessionId) {
          messageToSession.set(dMessageID, dSessionId);
          const messages = store.message[dSessionId];
          if (!messages) {
            setStore("message", dSessionId, [{
              id: dMessageID,
              type: "assistant" as const,
              text: "",
            } as Message]);
          } else {
            const msgResult = findById(messages, dMessageID, (m) => m.id);
            if (!msgResult.found) {
              setStore("message", dSessionId, [...messages, {
                id: dMessageID,
                type: "assistant" as const,
                text: "",
              } as Message]);
            }
          }

          // Update message text from parts when text field changes
          if (dField === "text") {
            const updatedParts = store.part[dMessageID] ?? [];
            const msgs = store.message[dSessionId];
            if (msgs) {
              const msgResult = findById(msgs, dMessageID, (m) => m.id);
              if (msgResult.found) {
                const prevText = msgs[msgResult.index]?.text;
                const newText = resolveMessageText(updatedParts, prevText);
                setStore("message", dSessionId, msgResult.index, "text", newText);
              }
            }
          }
        }
      });
      break;
    }
    
    case "message.part.updated": {
      const { part: sdkPart } = event.properties as { part?: any };
      if (!sdkPart) {
        logger.warn("message.part.updated without part", { event });
        break;
      }
      const part = toPart(sdkPart);
      const sessionId = sdkPart.sessionID
        ?? messageToSession.get(sdkPart.messageID)
        ?? currentSessionId();
      logger.debug("message.part.updated", {
        messageID: sdkPart.messageID,
        partID: part.id,
        partType: (part as { type?: string }).type,
        sessionId,
      });
      
      batch(() => {
        if (sessionId) {
          setStore("sessionError", produce((draft) => {
            delete draft[sessionId];
          }));
        }

        // Update store.part (single source of truth) - use linear search + append
        const parts = store.part[sdkPart.messageID];
        if (!parts) {
          setStore("part", sdkPart.messageID, [part]);
        } else {
          const result = findById(parts, part.id, (p) => p.id);
          if (result.found) {
            // Merge partial updates into the existing part so we don't drop
            // streamed fields (for example text accumulated via delta events).
            setStore("part", sdkPart.messageID, result.index, produce((draft: MessagePart) => {
              const incoming = part as Record<string, unknown>;
              const draftRecord = draft as Record<string, unknown>;
              for (const [key, value] of Object.entries(incoming)) {
                if (key === "state" || value === undefined) continue;
                draftRecord[key] = value;
              }
              if (part.state !== undefined) {
                draft.state = {
                  ...(draft.state ?? {}),
                  ...part.state,
                };
              }
            }));
          } else {
            // Append new parts using array replacement (not produce+push)
            setStore("part", sdkPart.messageID, [...parts, part]);
          }
        }

        // Ensure the message exists (part may arrive before message.updated)
        if (sessionId) {
          messageToSession.set(sdkPart.messageID, sessionId);

          const messages = store.message[sessionId];
          if (!messages) {
            const newMsg: Message = {
              id: sdkPart.messageID,
              type: "assistant",
              text: resolveMessageText(store.part[sdkPart.messageID], ""),
            };
            setStore("message", sessionId, [newMsg]);
          } else {
            const msgResult = findById(messages, sdkPart.messageID, (m) => m.id);
            if (!msgResult.found) {
              const newMsg: Message = {
                id: sdkPart.messageID,
                type: "assistant",
                text: resolveMessageText(store.part[sdkPart.messageID], ""),
              };
              // Replace array (not in-place mutate) so messages memo propagates
              setStore("message", sessionId, [...messages, newMsg]);
            } else {
              // Update the message's text from the updated parts
              // This triggers reactivity so UI re-renders when parts stream in
              const updatedParts = store.part[sdkPart.messageID] ?? [];
              const prevText = messages[msgResult.index]?.text;
              const newText = resolveMessageText(updatedParts, prevText);
              setStore("message", sessionId, msgResult.index, "text", newText);
            }
          }
        }
      });
      break;
    }

    case "message.part.removed": {
      const { messageID, partID } = event.properties;
      const parts = store.part[messageID];
      if (parts) {
        const result = findById(parts, partID, (p) => p.id);
        if (result.found) {
          setStore("part", messageID, produce((draft) => {
            draft.splice(result.index, 1);
          }));
        }
      }
      break;
    }

    case "session.created":
    case "session.updated": {
      const session = toSession(event.properties.info);

      // Skip child sessions (system agents like title, compaction, etc.)
      if (session.parentID) break;

      batch(() => {
        const result = binarySearch(store.sessions, session.id, (s) => s.id);
        if (result.found) {
          setStore("sessions", result.index, reconcile(session));
        } else {
          setStore("sessions", produce((draft) => {
            draft.splice(result.index, 0, session);
          }));
        }

        if (session.summary) {
          if (session.summary.diffs && session.summary.diffs.length > 0) {
            // Use detailed diffs if available
            const diffs = session.summary.diffs;
            setStore("fileChanges", {
              fileCount: diffs.length,
              additions: diffs.reduce((sum, d) => sum + (d.additions || 0), 0),
              deletions: diffs.reduce((sum, d) => sum + (d.deletions || 0), 0),
            });
          } else if (session.summary.files > 0) {
            // Fallback to summary-level aggregates
            setStore("fileChanges", {
              fileCount: session.summary.files,
              additions: session.summary.additions,
              deletions: session.summary.deletions,
            });
          }
        }
      });
      break;
    }

    case "session.deleted": {
      const sessionId = event.properties.info.id;
      if (!sessionId) break;

      const result = binarySearch(store.sessions, sessionId, (s) => s.id);
      if (result.found) {
        setStore("sessions", produce((draft) => {
          draft.splice(result.index, 1);
        }));
      }
      break;
    }

    case "session.idle": {
      const { sessionID } = event.properties;
      
      if (sessionID) {
        logger.info("Session idle event received", { sessionID });
        // Fire callbacks first to clear inFlightMessage
        for (const callback of sessionIdleCallbacks) {
          callback(sessionID);
        }
        setStore("thinking", sessionID, false);
        // Finalized state (tool outputs, diffs) lands in the history; pull
        // it in so the cards are complete and expandable after the turn.
        ctx.reconcileSession?.(sessionID);
      }
      break;
    }

    case "session.error": {
      const { sessionID, error } = event.properties;
      const errorMessage: string = String(error?.data?.message ?? "Unknown error");
      
      // Log session errors for debugging
      logger.error("Session error received", {
        sessionID,
        errorName: error?.name,
        errorMessage,
        errorData: error?.data,
      });

      if (sessionID) {
        // Fire callbacks to clear inFlightMessage so queue can drain after errors
        for (const callback of sessionIdleCallbacks) {
          callback(sessionID);
        }
        batch(() => {
          setStore("thinking", sessionID, false);
          setStore("sessionError", produce((draft: Record<string, string>) => {
            draft[sessionID] = errorMessage;
          }));
        });
      }
      break;
    }

    case "session.diff": {
      const { sessionID, diff } = event.properties as { sessionID?: string; diff?: Array<{ file: string; additions: number; deletions: number }> };
      const sessionId = sessionID ?? currentSessionId();
      if (!sessionId || !diff) break;

      // Aggregate file changes from diff array
      setStore("fileChanges", {
        fileCount: diff.length,
        additions: diff.reduce((sum, d) => sum + (d.additions || 0), 0),
        deletions: diff.reduce((sum, d) => sum + (d.deletions || 0), 0),
      });
      break;
    }

    case "permission.asked": {
      const permission = toPermission(event.properties);
      const sessionId = permission.sessionID;
      
      logger.debug("Permission event received", {
        permissionId: permission.id,
        sessionId,
        type: permission.permission,
        patterns: permission.patterns,
        tool: permission.tool,
      });
      
      if (!sessionId) break;

      const permissions = store.permission[sessionId];
      if (!permissions) {
        setStore("permission", sessionId, [permission]);
        break;
      }

      const result = binarySearch(permissions, permission.id, (p) => p.id);
      if (result.found) {
        setStore("permission", sessionId, result.index, reconcile(permission));
      } else {
        setStore("permission", sessionId, produce((draft) => {
          draft.splice(result.index, 0, permission);
        }));
      }
      break;
    }

    case "permission.replied": {
      const { sessionID, requestID } = event.properties;
      const sessionId = sessionID ?? currentSessionId();
      if (!sessionId) break;

      const permissions = store.permission[sessionId];
      if (!permissions) break;

      const result = binarySearch(permissions, requestID, (p) => p.id);
      if (result.found) {
        setStore("permission", sessionId, produce((draft) => {
          draft.splice(result.index, 1);
        }));
      }
      break;
    }

    case "question.asked": {
      const question = toQuestion(event.properties);
      const sessionId = question.sessionID;

      logger.debug("Question event received", {
        questionId: question.id,
        sessionId,
        questionCount: question.questions.length,
      });

      if (!sessionId) break;

      const questions = store.question[sessionId];
      if (!questions) {
        setStore("question", sessionId, [question]);
        break;
      }

      const result = binarySearch(questions, question.id, (q) => q.id);
      if (result.found) {
        setStore("question", sessionId, result.index, reconcile(question));
      } else {
        setStore("question", sessionId, produce((draft) => {
          draft.splice(result.index, 0, question);
        }));
      }
      break;
    }

    case "question.replied": {
      const { sessionID, requestID } = event.properties;
      const sessionId = sessionID ?? currentSessionId();
      if (!sessionId) break;

      const questions = store.question[sessionId];
      if (!questions) break;

      const result = binarySearch(questions, requestID, (q) => q.id);
      if (result.found) {
        setStore("question", sessionId, produce((draft) => {
          draft.splice(result.index, 1);
        }));
      }
      break;
    }

    case "question.rejected": {
      const { sessionID, requestID } = event.properties;
      const sessionId = sessionID ?? currentSessionId();
      if (!sessionId) break;

      const questions = store.question[sessionId];
      if (!questions) break;

      const result = binarySearch(questions, requestID, (q) => q.id);
      if (result.found) {
        setStore("question", sessionId, produce((draft) => {
          draft.splice(result.index, 1);
        }));
      }
      break;
    }

    case "session.status": {
      const { sessionID, status } = event.properties;
      if (sessionID) {
        setStore("sessionStatus", sessionID, status);
        // The v2 server reports busy/idle through session.status as well;
        // clear the thinking flag when the session goes idle so a missed
        // session.idle event cannot leave the spinner stuck.
        if ((status as { type?: string }).type === "idle") {
          setStore("thinking", sessionID, false);
        }
      }
      break;
    }

    // v2 execution lifecycle types are not in the SDK's Event union; they
    // are matched on the raw type inside applyExecutionLifecycle.
    default:
      applyExecutionLifecycle(event, ctx);
      break;

    case "server.instance.disposed":
      // Handled by sync.tsx separately
      break;
  }
}
