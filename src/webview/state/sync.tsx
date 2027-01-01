/**
 * Sync context for managing server state.
 * 
 * Uses createStore with nested objects keyed by ID for efficient updates.
 */

import {
  createSignal,
  createEffect,
  createMemo,
  onCleanup,
  batch,
  createContext,
  useContext,
  untrack,
  type ParentProps,
} from "solid-js";
import { createStore, produce } from "solid-js/store";
import { useOpenCode, type Event, type SSEStatus } from "../hooks/useOpenCode";
import { hasVscodeApi, vscode } from "../utils/vscode";
import type { Message, MessagePart, Permission, Question } from "../types";
import { type SyncState, type SyncStatus, type SessionStatus, createEmptyState } from "./types";
import { applyEvent, type EventHandlerContext } from "./eventHandlers";
import { fetchBootstrapData, commitBootstrapData, convertRawMessages, selectVisibleAgents } from "./bootstrap";
import { logger } from "../utils/logger";
import { normalizeRawEvent } from "./utils";

export type { SyncStatus } from "./types";

function createSync() {
  const sdk = useOpenCode();
  const [store, setStore] = createStore<SyncState>(createEmptyState());
  const [currentSessionId, setCurrentSessionIdInternal] = createSignal<string | null>(null);
  const [sseCleanup, setSseCleanup] = createSignal<(() => void) | null>(null);
  const [bootstrapCount, setBootstrapCount] = createSignal(0);

  const inflight = new Map<string, Promise<void>>();
  let bootstrapToken = 0;
  const messageToSession = new Map<string, string>();
  const sessionIdleCallbacks = new Set<(sessionId: string) => void>();

  // Event batching: queue events and flush every 30ms
  const EVENT_BATCH_MS = 30;
  const eventQueue: Event[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const eventContext: EventHandlerContext = {
    get store() { return store; },
    setStore,
    currentSessionId,
    messageToSession,
    sessionIdleCallbacks,
    reconcileSession: (sessionId) => {
      void reconcileSession(sessionId);
    },
  };

  /**
   * Turn-end reconcile: refetch the session's messages and replace the
   * live-streamed parts with the server's finalized state, so tool cards
   * (file text, diffs) are complete and expandable even when the live event
   * stream missed the final state events. Safe to call at any time; the
   * history is authoritative once the session is idle.
   */
  async function reconcileSession(sessionId: string): Promise<void> {
    const client = sdk.client();
    if (!client) return;
    try {
      const res = await client.session.messages({ sessionID: sessionId });
      const { messageList, partMap } = convertRawMessages(res.data);
      batch(() => {
        for (const [messageID, parts] of Object.entries(partMap)) {
          const existing = store.part[messageID];
          if (!existing) {
            setStore("part", messageID, parts);
            continue;
          }
          // Merge in place instead of replacing the array: For diffs parts by
          // reference, so a replacement remounts every tool card and drops
          // its open/closed state mid-interaction.
          for (const incoming of parts) {
            const idx = existing.findIndex((p) => p.id === incoming.id);
            if (idx >= 0) {
              setStore(
                "part",
                messageID,
                idx,
                produce((draft: MessagePart) => {
                  const inc = incoming as Record<string, unknown>;
                  const dr = draft as Record<string, unknown>;
                  for (const [key, value] of Object.entries(inc)) {
                    if (key === "state" || value === undefined) continue;
                    dr[key] = value;
                  }
                  if (incoming.state !== undefined) {
                    draft.state = {
                      ...(draft.state ?? {}),
                      ...incoming.state,
                    };
                  }
                }),
              );
            } else {
              setStore("part", messageID, [...existing, incoming]);
            }
          }
        }
        const messages = store.message[sessionId];
        for (const msg of messageList) {
          const idx = messages?.findIndex((m) => m.id === msg.id) ?? -1;
          if (idx >= 0) {
            setStore("message", sessionId, idx, "text", msg.text);
            if (msg.time) setStore("message", sessionId, idx, "time", msg.time);
          }
          // No append path: replacing the messages array would re-key the
          // message For and remount every tool card (dropping open/closed
          // state) on each poll. Messages missing from the live store are
          // covered by bootstrap and session-switch reloads instead.
        }
      });
      logger.info("[Sync] reconciled session parts at turn end", {
        sessionId,
        messages: messageList.length,
        partKeys: Object.keys(partMap).length,
      });
    } catch (err) {
      logger.warn("[Sync] session reconcile failed", { sessionId, error: String(err) });
    }
  }

  // The v2 server's SSE stream can stall after permission.asked (observed
  // live: no session.idle, no tool.success), leaving thinking stuck true and
  // the finalized parts missing from the store. While any turn is active,
  // poll the reconcile every few seconds so tool cards get their finalized
  // file text/diff even when the event stream never delivers the turn-end
  // events. The in-place merge makes overlapping reconciles idempotent.
  const RECONCILE_POLL_MS = 4000;
  const [activeTurnCount, setActiveTurnCount] = createSignal(0);
  let reconcileTimer: ReturnType<typeof setInterval> | null = null;
  createEffect(() => {
    const active = activeTurnCount() > 0;
    if (active && !reconcileTimer) {
      reconcileTimer = setInterval(() => {
        const ses = currentSessionId();
        if (ses) void reconcileSession(ses);
        for (const [id, isThinking] of Object.entries(store.thinking)) {
          if (isThinking && id !== ses) void reconcileSession(id);
        }
      }, RECONCILE_POLL_MS);
    } else if (!active && reconcileTimer) {
      clearInterval(reconcileTimer);
      reconcileTimer = null;
    }
  });

  function flushEventQueue() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (eventQueue.length === 0) return;

    const events = eventQueue.splice(0);
    const eventTypes = events.map(e => e.type).join(", ");
    logger.debug("Flushing event queue", { count: events.length, types: eventTypes });
    batch(() => {
      for (const event of events) {
        applyEvent(event, eventContext);
      }
    });
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(flushEventQueue, EVENT_BATCH_MS);
  }

  // Debounced agent-list refresh, triggered by agent.* SSE events. The server
  // finishes initializing agents asynchronously after `serve` starts and emits
  // agent.updated as they land; without this the webview keeps whatever
  // (empty) list it fetched during that window.
  let agentRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  function scheduleAgentRefresh() {
    if (agentRefreshTimer) clearTimeout(agentRefreshTimer);
    agentRefreshTimer = setTimeout(() => {
      agentRefreshTimer = undefined;
      void refreshAgents();
    }, 400);
  }

  async function refreshAgents() {
    const client = sdk.client();
    if (!client) return;
    const dir = sdk.workspaceRoot();
    try {
      const res = await client.app.agents(dir ? { directory: dir } : undefined);
      const data = res?.data as unknown;
      const raw = Array.isArray(data)
        ? (data as unknown[])
        : Array.isArray((data as { data?: unknown[] })?.data)
          ? ((data as { data: unknown[] }).data as unknown[])
          : [];
      const next = selectVisibleAgents(raw as Parameters<typeof selectVisibleAgents>[0]);
      // Never wipe the list on a transient empty response.
      if (next.length > 0) setStore("agents", next);
    } catch {
      /* best-effort refresh; the next agent.* event or bootstrap retries */
    }
  }

  // Warm-up poller: covers the server's async agent initialization window
  // (bootstrap retry budget + agent.* events can both miss it on a cold
  // server). Stops as soon as the list is non-empty or the budget runs out.
  let agentsWarmupTimer: ReturnType<typeof setInterval> | undefined;
  function startAgentWarmup() {
    if (agentsWarmupTimer) return;
    let ticks = 0;
    agentsWarmupTimer = setInterval(() => {
      ticks++;
      if (store.agents.length > 0 || ticks > 10) {
        if (agentsWarmupTimer) clearInterval(agentsWarmupTimer);
        agentsWarmupTimer = undefined;
        return;
      }
      void refreshAgents();
    }, 2000);
  }

  function setCurrentSessionId(id: string | null) {
    const prevId = currentSessionId();
    if (prevId && prevId !== id) {
      const prevMessages = store.message[prevId] ?? [];
      batch(() => {
        setStore("message", produce((draft) => { delete draft[prevId]; }));
        setStore("part", produce((draft) => {
          for (const msg of prevMessages) { delete draft[msg.id]; }
        }));
        setStore("permission", produce((draft) => { delete draft[prevId]; }));
      });
      // Clean up messageToSession mapping
      for (const msg of prevMessages) {
        messageToSession.delete(msg.id);
      }
    }
    const changed = prevId !== id;
    setCurrentSessionIdInternal(id);
    // Persist the active session so the conversation survives webview reloads
    // (e.g. when toggling focus away from the OpenCode view and back).
    if (hasVscodeApi) {
      vscode.postMessage({ type: "session-changed", sessionId: id });
    }
    // Reload the historical conversation for the newly selected session: the
    // store only ever holds the active session's messages (the previous ones
    // were just deleted above), so without this the switcher would show an
    // empty conversation until the next SSE event or bootstrap. bootstrap()
    // reads currentSessionId() synchronously, so it must run after the set.
    if (changed && sdk.isReady()) {
      void bootstrap();
    }
  }

  // Plain function (NOT createMemo) so that every reactive consumer directly
  // tracks the store proxy. A createMemo here would return the same proxy
  // reference after in-place mutations, suppressing downstream updates.
  const EMPTY_MESSAGES: Message[] = [];
  const messages = () => {
    const sessionId = currentSessionId();
    if (!sessionId) return EMPTY_MESSAGES;
    return store.message[sessionId] ?? EMPTY_MESSAGES;
  };

  // Use equals: false for arrays that may be mutated in place by SSE handlers
  const sessions = createMemo(() => store.sessions.slice(), undefined, { equals: false });
  const agents = createMemo(() => store.agents.slice(), undefined, { equals: false });

  const permissions = createMemo(() => {
    const sessionId = currentSessionId();
    if (!sessionId) return new Map<string, Permission>();
    const perms = store.permission[sessionId] ?? [];
    const map = new Map<string, Permission>();
    for (const p of perms) {
      const key = p.tool?.callID || p.id;
      map.set(key, p);
    }
    return map;
  });

  // Aggregate permissions across current session and its children
  const aggregatedPermissions = createMemo(() => {
    const sessionId = currentSessionId();
    if (!sessionId) return new Map<string, Permission>();

    const currentSession = store.sessions.find((s) => s.id === sessionId);
    
    // Find root session (current if no parent, otherwise its parent)
    let rootId = sessionId;
    if (currentSession?.parentID) {
      rootId = currentSession.parentID;
    }

    // Collect all sessions where parentID === root (and optionally root itself)
    const childSessions = store.sessions.filter((s) => s.parentID === rootId);
    const relevantSessionIds = [rootId, ...childSessions.map((s) => s.id)];

    // Flatten permissions from all relevant sessions
    const map = new Map<string, Permission>();
    for (const sid of relevantSessionIds) {
      const perms = store.permission[sid] ?? [];
      for (const p of perms) {
        const key = p.tool?.callID || p.id;
        map.set(key, p);
      }
    }
    return map;
  });

  const questions = createMemo(() => {
    const sessionId = currentSessionId();
    if (!sessionId) return new Map<string, Question>();
    const qs = store.question[sessionId] ?? [];
    const map = new Map<string, Question>();
    for (const q of qs) {
      const key = q.tool?.callID || q.id;
      map.set(key, q);
    }
    return map;
  });

  // Aggregate questions across current session and its children
  const aggregatedQuestions = createMemo(() => {
    const sessionId = currentSessionId();
    if (!sessionId) return new Map<string, Question>();

    const currentSession = store.sessions.find((s) => s.id === sessionId);

    let rootId = sessionId;
    if (currentSession?.parentID) {
      rootId = currentSession.parentID;
    }

    const childSessions = store.sessions.filter((s) => s.parentID === rootId);
    const relevantSessionIds = [rootId, ...childSessions.map((s) => s.id)];

    const map = new Map<string, Question>();
    for (const sid of relevantSessionIds) {
      const qs = store.question[sid] ?? [];
      for (const q of qs) {
        const key = q.tool?.callID || q.id;
        map.set(key, q);
      }
    }
    return map;
  });

  const isThinking = createMemo(() => {
    const sessionId = currentSessionId();
    return sessionId ? store.thinking[sessionId] ?? false : false;
  });

  const sessionError = createMemo(() => {
    const sessionId = currentSessionId();
    return sessionId ? store.sessionError[sessionId] ?? null : null;
  });

  const contextInfo = createMemo(() => store.contextInfo);
  const fileChanges = createMemo(() => store.fileChanges);

  function setThinking(sessionId: string, thinking: boolean) {
    const prev = store.thinking[sessionId] ?? false;
    setStore("thinking", sessionId, thinking);
    if (thinking !== prev) {
      setActiveTurnCount((c) => Math.max(0, c + (thinking ? 1 : -1)));
    }
  }

  function setSessionError(sessionId: string, error: string | null) {
    if (error === null) {
      setStore("sessionError", produce((draft) => { delete draft[sessionId]; }));
    } else {
      setStore("sessionError", sessionId, error);
    }
  }

  async function bootstrap(): Promise<void> {
    const client = sdk.client();
    if (!client) {
      logger.warn("[Sync] Cannot bootstrap: SDK client not ready", {
        isReady: sdk.isReady(),
        hasClient: !!client,
      });
      return;
    }

    const sessionId = currentSessionId();
    const workspaceRoot = sdk.workspaceRoot();
    const key = `bootstrap:${sessionId ?? "none"}`;

    const pending = inflight.get(key);
    if (pending) return pending;

    const thisToken = ++bootstrapToken;
    const startedForSession = sessionId;

    logger.info("[Sync] Bootstrap starting", {
      sessionId,
      workspaceRoot,
      serverStatus: store.status.status,
    });
    setStore("status", { status: "bootstrapping" });

    const promise = (async () => {
      try {
        const data = await fetchBootstrapData({
          client: client as Parameters<typeof fetchBootstrapData>[0]["client"],
          sessionId,
          workspaceRoot,
        });

        if (thisToken !== bootstrapToken) {
          logger.info("[Sync] Bootstrap commit dropped: superseded by a newer bootstrap", {
            sessionId,
            thisToken,
            currentToken: bootstrapToken,
          });
          return;
        }
        if (startedForSession && startedForSession !== currentSessionId()) {
          logger.info("[Sync] Bootstrap commit dropped: session changed mid-fetch", {
            startedForSession,
            currentSessionId: currentSessionId(),
          });
          return;
        }

        logger.info("[Sync] Bootstrap fetched data", {
          sessionId,
          agentCount: data.agents.length,
          sessionCount: data.sessions.length,
          messageCount: data.messageList.length,
          firstSessions: data.sessions.slice(0, 5).map((s) => s.id),
        });
        commitBootstrapData(data, sessionId, setStore);

        // The server may still be initializing agents after `serve` starts;
        // keep polling until the list lands so the mode toggle and agent
        // switcher populate without a manual reload.
        if (data.agents.length === 0) startAgentWarmup();

        // Flush any events that arrived during bootstrap
        flushEventQueue();
      } catch (err) {
        logger.error("[Sync] Bootstrap failed", { sessionId, workspaceRoot, error: err });
        setStore("status", { status: "error", message: (err as Error).message });
        throw err;
      }
    })();

    inflight.set(key, promise);
    promise.finally(() => inflight.delete(key));
    return promise;
  }

  function handleEvent(event: Event) {
    // Log all events for debugging
    logger.debug("SSE event received", { type: event.type, queueLength: eventQueue.length, status: store.status.status });
    
    // Log error events prominently
    if (event.type === "session.error") {
      logger.error("SSE session.error event received", { event });
    }
    
    if ((event.type as string) === "server.instance.disposed") {
      // Flush pending events before re-bootstrap
      flushEventQueue();
      logger.info("Server disposed, re-bootstrapping...");
      setBootstrapCount((c) => c + 1);
      return;
    }

    // Agent lifecycle events change the agent list (config reloads, the
    // server's async agent initialization finishing after bootstrapping).
    // They carry no message state, so refresh the list instead of queueing.
    const eventType = event.type as string;
    if (
      eventType === "agent.updated" ||
      eventType === "agent.created" ||
      eventType === "agent.deleted"
    ) {
      scheduleAgentRefresh();
      return;
    }

    // Skip heartbeats - they carry no state and cause unnecessary batching
    if ((event.type as string) === "server.heartbeat") return;

    // The v2 server emits session.* lifecycle events (execution.*, text.*,
    // tool.*, inbox.*, step.*) that are not in the SDK's Event union; they
    // arrive as { id, created, type, data } envelopes. Normalize the ones we
    // consume into the properties shape applyEvent expects.
    for (const normalized of normalizeRawEvent(event)) {
      eventQueue.push(normalized);
    }

    // Buffer events during bootstrap, queue for batched processing
    eventQueue.push(event);

    // If bootstrapping, don't schedule flush - will flush after commit
    if (store.status.status === "bootstrapping") {
      logger.debug("Event queued during bootstrap", { type: event.type, queueLength: eventQueue.length });
      return;
    }

    scheduleFlush();
  }

  function handleStatus(status: SSEStatus) {
    if (status.status === "connecting") {
      setStore("status", { status: "connecting" });
    } else if (status.status === "connected") {
      setStore("status", { status: "connected" });
      setBootstrapCount((c) => c + 1);
    } else if (status.status === "reconnecting") {
      setStore("status", { status: "reconnecting", attempt: status.attempt ?? 0 });
    } else if (status.status === "closed") {
      setStore("status", { status: "disconnected" });
    }
  }

  function startSSE() {
    const cleanup = sseCleanup();
    if (cleanup) cleanup();

    if (!sdk.isReady()) return;

    try {
      const newCleanup = sdk.subscribeToEvents(handleEvent, handleStatus);
      setSseCleanup(() => newCleanup);
    } catch (err) {
      console.error("[Sync] Failed to start SSE:", err);
    }
  }

  function reconnect() {
    startSSE();
    setBootstrapCount((c) => c + 1);
  }

  function onSessionIdle(callback: (sessionId: string) => void): () => void {
    sessionIdleCallbacks.add(callback);
    return () => sessionIdleCallbacks.delete(callback);
  }

  // SSE startup
  let sseStarted = false;
  createEffect(() => {
    if (!sdk.isReady()) return;
    if (sseStarted) return;
    sseStarted = true;
    startSSE();
  });

  // Bootstrap on count change. untrack: bootstrap() reads currentSessionId()
  // and store.status synchronously; tracking them would re-run this effect on
  // every session switch / status change and fire redundant bootstraps.
  createEffect(async () => {
    const count = bootstrapCount();
    if (count === 0) return;
    if (!sdk.isReady()) return;
    await untrack(() => bootstrap());
  });

  // Initialize from SDK init data. untrack is load-bearing: bootstrap() reads
  // currentSessionId() and store.status synchronously, so without it this
  // effect would depend on the current session and re-run on every switch —
  // re-applying the stale initData session id and undoing the user's selection
  // (the tab would keep showing the previous conversation). With untrack the
  // effect only re-runs when a fresh init message arrives.
  createEffect(() => {
    const init = sdk.initData();
    if (!init) return;
    untrack(() => {
      if (init.currentSessionId) {
        setCurrentSessionIdInternal(init.currentSessionId);
        // Load the restored conversation. The host already fetched the session's
        // messages for the init handshake, but the store is empty until a
        // bootstrap runs, so trigger one to repopulate messages/parts/permissions
        // for the restored session.
        void bootstrap();
      }
    });
  });

  onCleanup(() => {
    // Flush pending events before cleanup
    flushEventQueue();
    const cleanup = sseCleanup();
    if (cleanup) cleanup();
  });

  const getParts = (messageId: string) => store.part[messageId] ?? [];
  const sessionStatus = (sessionId: string) => store.sessionStatus[sessionId] ?? null;

  // Merge a server-wide status map (GET /session/status) into the store. The
  // SSE stream only carries transitions the webview witnesses; sessions that
  // were already busy when it connected (or whose event was missed) would
  // otherwise never show their working indicator in the session dropdown.
  function applySessionStatuses(map: Record<string, SessionStatus>) {
    setStore("sessionStatus", produce((draft) => {
      for (const [sessionId, status] of Object.entries(map)) {
        draft[sessionId] = status;
      }
    }));
  }

  // Per-session maps for the session dropdown's idle-reason chips. Plain
  // functions (not createMemo) so consumers track the store proxy directly.
  const permissionsBySession = () => {
    const map = new Map<string, Permission[]>();
    for (const [sessionId, perms] of Object.entries(store.permission)) {
      if (perms.length > 0) map.set(sessionId, perms);
    }
    return map;
  };
  const questionsBySession = () => {
    const map = new Map<string, Question[]>();
    for (const [sessionId, qs] of Object.entries(store.question)) {
      if (qs.length > 0) map.set(sessionId, qs);
    }
    return map;
  };
  const sessionErrorsBySession = () => {
    const map = new Map<string, string>();
    for (const [sessionId, err] of Object.entries(store.sessionError)) {
      if (err) map.set(sessionId, err);
    }
    return map;
  };

  return {
    messages,
    sessions,
    agents,
    permissions,
    aggregatedPermissions,
    questions,
    aggregatedQuestions,
    isThinking,
    sessionError,
    sessionStatus,
    applySessionStatuses,
    permissionsBySession,
    questionsBySession,
    sessionErrorsBySession,
    contextInfo,
    fileChanges,
    status: () => store.status,
    getParts,

    currentSessionId,
    setCurrentSessionId,

    setThinking,
    setSessionError,
    bootstrap,
    reconnect,
    onSessionIdle,

    isReady: sdk.isReady,
    workspaceRoot: sdk.workspaceRoot,
  };
}

export const SyncContext = createContext<ReturnType<typeof createSync>>();

export function SyncProvider(props: ParentProps) {
  const value = createSync();
  return <SyncContext.Provider value={value}>{props.children}</SyncContext.Provider>;
}

export function useSync() {
  const context = useContext(SyncContext);
  if (!context) throw new Error("useSync must be used within SyncProvider");
  return context;
}

export type SyncContextValue = ReturnType<typeof createSync>;
