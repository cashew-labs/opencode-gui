import { createSignal, onMount, onCleanup, createContext, useContext, type ParentProps } from "solid-js";
import {
  createOpencodeClient,
  type OpencodeClient,
  type Event,
  type Agent,
  type Session,
  type Message as SDKMessage,
  type Part,
  type TextPartInput,
  type FilePartInput,
  type AgentPartInput,
  type SubtaskPartInput,
} from "@opencode-ai/sdk/v2/client";

import { hasVscodeApi, vscode } from "../utils/vscode";
import type { SessionStatus } from "../state/types";
import { proxyFetch } from "../utils/proxyFetch";
import { proxyEventSource } from "../utils/proxyEventSource";
import { logger } from "../utils/logger";

// Parse a proxied response body as JSON, falling back to the raw text.
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// Re-export types for convenience
export type { Event, Agent, Session, SDKMessage, Part };
export type PromptPartInput = TextPartInput | FilePartInput | AgentPartInput | SubtaskPartInput;

export type SSEStatus = {
  status: "connecting" | "connected" | "reconnecting" | "closed";
  attempt?: number;
  nextRetryMs?: number;
  reason?: "aborted" | "error" | "manual";
};

interface GlobalConfig {
  serverUrl: string;
  workspaceRoot?: string;
  serverPassword?: string;
}

// The shared OpenCode server rejects unauthenticated requests with 401, so the
// webview must send Basic auth on its own direct fetches (outside VS Code the
// host proxy is not in the path).
function authHeaders(password?: string): Record<string, string> {
  if (!password) return {};
  return { Authorization: `Basic ${btoa(`opencode:${password}`)}` };
}

// Direct fetch used by the hand-rolled v2 calls below; it carries the same
// Basic auth the SDK client uses. Defined inside createOpenCode so it can read
// the server password signal.
function authorizedFetch(
  password: string | undefined,
  base: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  if (!password) return base;
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    const extra = authHeaders(password);
    for (const [key, value] of Object.entries(extra)) headers.set(key, value);
    return base(input, { ...init, headers });
  };
}

const SPLASH_MODEL = {
  providerID: "splash",
  id: "local/qwen-4-35b-a3b-splash",
};

export interface InitData {
  currentSessionId?: string | null;
  currentSessionTitle?: string;
  currentSessionMessages?: Array<{ id: string; role: string }>;
  defaultAgent?: string;
  /** Per-session agent overrides persisted by the host. */
  sessionAgents?: Record<string, string>;
}

export function createOpenCode() {
  const [client, setClient] = createSignal<OpencodeClient | null>(null);
  const [isReady, setIsReady] = createSignal(false);
  const [workspaceRoot, setWorkspaceRoot] = createSignal<string | undefined>(undefined);
  const [initData, setInitData] = createSignal<InitData | null>(null);
  const [serverUrl, setServerUrl] = createSignal<string | undefined>(undefined);
  const [serverPassword, setServerPassword] = createSignal<string | undefined>(undefined);
  const [hostError, setHostError] = createSignal<string | null>(null);

  // Direct fetch used by the hand-rolled v2 calls below; it carries the same
  // Basic auth the SDK client uses.
  const authedFetch = (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => authorizedFetch(serverPassword(), proxyFetch)(input, init);

  logger.info("[createOpenCode] hook initialized", { hasVscodeApi, isReady: isReady() });

  onMount(() => {
    // Register the host-message listener before the standalone early return
    // so the harness (and tests) can drive the same init/host messages the
    // extension sends inside VS Code; standalone pages otherwise never see
    // them because the globalConfig branch below returns early.
    const handleMessage = (e: MessageEvent) => {
      const data = e.data;
      logger.info("[createOpenCode] message received", { type: data?.type, keys: data ? Object.keys(data) : [] });

      // Handle error messages from host
      if (data?.type === "error") {
        logger.error("[OpenCode] Host error received", { message: data?.message });
        setHostError(data.message ?? "An unknown error occurred");
        return;
      }

      // Support both legacy 'init' and future 'server-url' message types
      if (data?.type === "init" || data?.type === "server-url") {
        const url = data.serverUrl ?? data.url;
        logger.info("[OpenCode] Received init message", {
          type: data?.type,
          hasUrl: !!url,
          serverUrl: url,
          workspaceRoot: data?.workspaceRoot,
          currentSessionId: data?.currentSessionId,
          ready: data?.ready,
        });
        if (!url) {
          logger.error("[OpenCode] Init message missing serverUrl", { data });
          return;
        }

        // Store workspaceRoot for SSE subscriptions
        const wsRoot = data.workspaceRoot;
        if (wsRoot) {
          setWorkspaceRoot(wsRoot);
        }

        const opencodeClient = createOpencodeClient({
          baseUrl: url,
          fetch: authorizedFetch(data.serverPassword, proxyFetch),
          directory: wsRoot,
        });
        setClient(opencodeClient);
        setServerUrl(url);
        setServerPassword(data.serverPassword);
        setIsReady(true);
        logger.info("[OpenCode] setIsReady(true) called", { url, hasClient: !!opencodeClient });

        // Store initial session data from 'init' message
        if (data.type === "init") {
          setInitData({
            currentSessionId: data.currentSessionId,
            currentSessionTitle: data.currentSessionTitle,
            currentSessionMessages: data.currentSessionMessages,
            defaultAgent: data.defaultAgent,
            sessionAgents: data.sessionAgents,
          });
        }
      }
    };

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("message", handleMessage);
      onCleanup(() => {
        window.removeEventListener("message", handleMessage);
      });
    }

    // Check for standalone config (for E2E tests / web app)
    const globalConfig = (window as { OPENCODE_CONFIG?: GlobalConfig }).OPENCODE_CONFIG;
    logger.info("[createOpenCode] onMount", { hasGlobalConfig: !!globalConfig?.serverUrl, globalConfigServerUrl: globalConfig?.serverUrl });
    if (globalConfig?.serverUrl) {
      const opencodeClient = createOpencodeClient({
        baseUrl: globalConfig.serverUrl,
        fetch: authorizedFetch(globalConfig.serverPassword, proxyFetch),
        directory: globalConfig.workspaceRoot,
      });
      setClient(opencodeClient);
      setServerUrl(globalConfig.serverUrl);
      setServerPassword(globalConfig.serverPassword);
      setIsReady(true);
      if (globalConfig.workspaceRoot) {
        setWorkspaceRoot(globalConfig.workspaceRoot);
      }
      return; // Skip VSCode handshake
    }

    logger.info("[createOpenCode] message listener registered, sending ready", { hasVscodeApi });
    if (hasVscodeApi) {
      vscode.postMessage({ type: "ready" });
    }
  });

  // High-level helper to send a prompt.
  //
  // The v2 server (opencode serve, verified against v2.6.7) exposes
  // POST /session/{sessionID}/prompt with the body
  //   { id?, text, files?, agents?, skills?, metadata?, delivery?, resume? }
  // and additionalProperties: false — the old body ({ parts, messageID }) was
  // rejected/silently dropped, which is why the user message never appeared.
  // The server-generated message id (Session.Message.ID, ^msg_) is returned
  // as data.id and surfaced to the caller so the in-flight tracking can key
  // on the id the SSE stream actually uses.
  // Switch the agent a session runs under. Extracted from sendPrompt so the
  // mode toggle can move an existing session (e.g. out of Plan mode) without
  // waiting for the next prompt — a session left in Plan mode with no way to
  // switch felt stuck.
  async function switchSessionAgent(sessionId: string, agent: string) {
    const baseUrl = serverUrl();
    if (!baseUrl) throw new Error("Not connected");
    const switchResponse = await authedFetch(`${baseUrl}/session/${sessionId}/agent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent }),
    });
    if (!switchResponse.ok) {
      const detail = await switchResponse.text();
      throw new Error(`Failed to switch agent to ${agent}: HTTP ${switchResponse.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }
  }

  async function sendPrompt(
    sessionId: string,
    text: string,
    agent?: string | null,
    extraParts: PromptPartInput[] = [],
    messageID?: string
  ) {
    const c = client();
    if (!c) throw new Error("Not connected");

    // MessageId retry protocol: register the messageId with QuestionGate
    // before sending so a timeout retry can be answered from the cached
    // partial events instead of duplicating the work.
    if (messageID) {
      vscode.postMessage({ type: "message-track", messageId: messageID, sessionId });
    }

    const baseUrl = serverUrl();
    if (!baseUrl) throw new Error("Not connected");
    if (agent) {
      await switchSessionAgent(sessionId, agent);
    }
    const modelResponse = await authedFetch(`${baseUrl}/session/${sessionId}/model`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: SPLASH_MODEL }),
    });
    if (!modelResponse.ok) {
      const detail = await modelResponse.text();
      throw new Error(`Failed to switch model to Splash: HTTP ${modelResponse.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }
    const url = `${baseUrl}/session/${sessionId}/prompt`;

    // Split legacy SDK-style extraParts (text/file/agent/subtask) into the
    // v2 wire fields: `files` carries file attachments, `agents` carries
    // agent mentions; plain text parts are appended to the prompt text.
    const files: Record<string, unknown>[] = [];
    const agents: Record<string, unknown>[] = [];
    const extraText: string[] = [];
    for (const part of extraParts) {
      const p = part as Record<string, unknown>;
      if (p.type === "file") {
        files.push({
          uri: String(p.url ?? ""),
          ...(p.mime ? { mime: String(p.mime) } : {}),
          ...(p.filename ? { name: String(p.filename) } : {}),
          source: { type: "uri", uri: String(p.url ?? "") },
        });
      } else if (p.type === "text") {
        const t = String(p.text ?? "");
        if (t) extraText.push(t);
      } else if (p.type === "agent") {
        const name = String(p.name ?? "");
        if (name) agents.push({ name });
      } else if (p.type === "subtask") {
        const name = String(p.agent ?? "");
        if (name) agents.push({ name });
      }
    }

    const body: Record<string, unknown> = { text };
    if (extraText.length > 0) body.text = `${text}\n${extraText.join("\n")}`;
    if (files.length > 0) body.files = files;
    if (agents.length > 0) body.agents = agents;
    // `id` makes the send idempotent: re-sending the same id returns the
    // original item instead of queueing a duplicate (server dedup contract).
    if (messageID) body.id = messageID;

    const t0 = Date.now();
    logger.info("[sendPrompt] POST", {
      url,
      sessionId,
      messageID,
      agent,
      textLen: body.text ? String(body.text).length : 0,
      filesCount: files.length,
      agentsCount: agents.length,
    });
    const res = await authedFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const durationMs = Date.now() - t0;

    const text2 = await res.text();
    let parsed: unknown = null;
    try { parsed = JSON.parse(text2); } catch { parsed = text2; }

    const serverMessageID =
      parsed && typeof parsed === "object"
        ? (parsed as {
            id?: unknown;
            data?: { id?: unknown } | { data?: { id?: unknown } };
          }).id ??
          (parsed as { data?: { data?: { id?: unknown } } }).data?.data?.id ??
          (parsed as { data?: { id?: unknown } }).data?.id
        : undefined;

    logger.info("[sendPrompt] response", {
      status: res.status,
      durationMs,
      bodyLen: text2.length,
      serverMessageID: typeof serverMessageID === "string" ? serverMessageID : undefined,
    });

    if (!res.ok) {
      logger.error("[sendPrompt] error", { status: res.status, durationMs, body: text2.slice(0, 500) });
      return { error: { message: `HTTP ${res.status}: ${text2.slice(0, 200)}` }, data: null, response: res };
    }
    return {
      data: parsed,
      error: undefined,
      response: res,
      serverMessageID: typeof serverMessageID === "string" ? serverMessageID : undefined,
    };
  }

  // Subscribe to events for the workspace through the extension proxy
  // (native EventSource has CORS issues in webview)
  function subscribeToEvents(
    onEvent: (event: Event) => void,
    onStatus?: (status: SSEStatus) => void
  ): () => void {
    const baseUrl = serverUrl();
    const dir = workspaceRoot();
    if (!baseUrl) throw new Error("Not connected");

    // The SDK baseUrl already includes the /api prefix (e.g.
    // http://127.0.0.1:4196/api). The event stream lives at /api/event —
    // the bare /event path serves the web UI HTML, which ends the stream
    // immediately and causes an endless reconnect loop.
    const url = new URL("event", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    if (dir) {
      url.searchParams.set("directory", dir);
    }

    return proxyEventSource(
      url.toString(),
      (data) => {
        try {
          const parsed = JSON.parse(data);
          onEvent(parsed as Event);
        } catch (err) {
          console.error("[SSE] Failed to parse event:", err);
        }
      },
      (err) => {
        console.error("[SSE] EventSource error:", err);
      },
      onStatus,
      authHeaders(serverPassword()).Authorization
    );
  }

  // Respond to permission request
  async function respondToPermission(
    sessionId: string,
    permissionId: string,
    response: "once" | "always" | "reject"
  ) {
    const c = client();
    if (!c) throw new Error("Not connected");

    // v2 server: POST /session/{sessionID}/permission/{requestID}/reply with
    // body { decision }. The SDK's permission.reply() targets the v1
    // /permission/{requestID}/reply route which the v2 server does not serve.
    const baseUrl = serverUrl();
    if (!baseUrl) throw new Error("Not connected");
    const url = `${baseUrl}/session/${sessionId}/permission/${encodeURIComponent(permissionId)}/reply`;
    logger.info("[respondToPermission] POST", { url, sessionId, permissionId, response });
    const res = await authedFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: response }),
    });
    const text = await res.text();
    logger.info("[respondToPermission] response", { status: res.status, bodyLen: text.length });
    if (!res.ok) {
      logger.error("[respondToPermission] error", { status: res.status, body: text.slice(0, 300) });
    }
    return { data: safeJson(text), error: res.ok ? undefined : { message: `HTTP ${res.status}` }, response: res };
  }

  // Respond to a question request (provide answers).
  // v2 server models questions as forms: POST
  // /session/{sessionID}/form/{formID}/reply with body { answer: {...} }.
  // answers[i] is the list of selected labels for question i; the first
  // field's key receives them.
  async function respondToQuestion(
    requestID: string,
    answers: string[][],
    sessionId?: string | null
  ) {
    const c = client();
    if (!c) throw new Error("Not connected");

    const baseUrl = serverUrl();
    if (!baseUrl) throw new Error("Not connected");

    // Resolve the session for the form: prefer the explicit session, else the
    // current session.
    const sessionID = sessionId ?? undefined;
    if (!sessionID) {
      throw new Error("Cannot respond to question: no session id");
    }

    const url = `${baseUrl}/session/${sessionID}/form/${encodeURIComponent(requestID)}/reply`;
    // Build the answer map: field keys are unknown here, so send each
    // answered question's selections under its index-derived key. The server
    // expects { answer: { [fieldKey]: value } }; QuestionPrompt sends one
    // entry per question, so map positionally onto the form's field keys by
    // fetching the form first.
    const formRes = await authedFetch(
      `${baseUrl}/session/${sessionID}/form/${encodeURIComponent(requestID)}`,
      { method: "GET" }
    );
    const formText = await formRes.text();
    let fieldKeys: string[] = [];
    if (formRes.ok) {
      try {
        const parsed = JSON.parse(formText) as { data?: { fields?: Array<{ key?: string }> } };
        fieldKeys = (parsed.data?.fields ?? []).map((f) => String(f.key ?? ""));
      } catch {
        // fall through with empty keys
      }
    }
    const answer: Record<string, unknown> = {};
    answers.forEach((selections, i) => {
      const key = fieldKeys[i] ?? `q${i}`;
      answer[key] = selections.length === 1 ? selections[0] : selections;
    });

    logger.info("[respondToQuestion] POST", { url, requestID, sessionID, fieldKeys });
    const res = await authedFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ answer }),
    });
    const text = await res.text();
    logger.info("[respondToQuestion] response", { status: res.status, bodyLen: text.length });
    if (!res.ok) {
      logger.error("[respondToQuestion] error", { status: res.status, body: text.slice(0, 300) });
    }
    return { data: safeJson(text), error: res.ok ? undefined : { message: `HTTP ${res.status}` }, response: res };
  }

  // Reject a question request (cancel the form).
  async function rejectQuestion(requestID: string, sessionId?: string | null) {
    const sessionID = sessionId ?? undefined;
    if (!sessionID) throw new Error("Cannot reject question: no session id");

    const baseUrl = serverUrl();
    if (!baseUrl) throw new Error("Not connected");
    const url = `${baseUrl}/session/${sessionID}/form/${encodeURIComponent(requestID)}`;
    logger.info("[rejectQuestion] DELETE", { url, requestID, sessionID });
    const res = await authedFetch(url, { method: "DELETE" });
    const text = await res.text();
    logger.info("[rejectQuestion] response", { status: res.status, bodyLen: text.length });
    if (!res.ok) {
      logger.error("[rejectQuestion] error", { status: res.status, body: text.slice(0, 300) });
    }
    return { data: safeJson(text), error: res.ok ? undefined : { message: `HTTP ${res.status}` }, response: res };
  }

  // Revert to a previous message. The v2 server reverts by staging a revert
  // point (POST /session/{id}/revert/stage) — the SDK's session.revert()
  // targets the v1 DELETE-style route the v2 server does not serve.
  async function revertToMessage(sessionId: string, messageId: string) {
    const c = client();
    if (!c) throw new Error("Not connected");

    const baseUrl = serverUrl();
    if (!baseUrl) throw new Error("Not connected");
    const url = `${baseUrl}/session/${sessionId}/revert/stage`;
    logger.info("[revertToMessage] POST", { url, sessionId, messageId });
    const res = await authedFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageID: messageId }),
    });
    const text = await res.text();
    logger.info("[revertToMessage] response", { status: res.status, bodyLen: text.length });
    if (!res.ok) {
      logger.error("[revertToMessage] error", { status: res.status, body: text.slice(0, 300) });
    }
    return { data: safeJson(text), error: res.ok ? undefined : { message: `HTTP ${res.status}` }, response: res };
  }

  // Abort an active session. The v2 server exposes
  // POST /session/{sessionID}/interrupt (the SDK's session.abort() targets
  // the v1 /abort route the v2 server does not serve).
  async function abortSession(sessionId: string) {
    const baseUrl = serverUrl();
    if (!baseUrl) throw new Error("Not connected");
    const url = `${baseUrl}/session/${sessionId}/interrupt`;
    logger.info("[abortSession] POST", { url, sessionId });
    const res = await authedFetch(url, { method: "POST" });
    const text = await res.text();
    logger.info("[abortSession] response", { status: res.status, bodyLen: text.length });
    if (!res.ok) {
      logger.error("[abortSession] error", { status: res.status, body: text.slice(0, 300) });
    }
    return { data: safeJson(text), error: res.ok ? undefined : { message: `HTTP ${res.status}` }, response: res };
  }

  return {
    client,
    isReady,
    workspaceRoot,
    initData,
    hostError,
    setHostError,
    clearHostError: () => setHostError(null),
    // Expose SDK methods directly
    listSessions: () => {
      const dir = workspaceRoot();
      return client()?.session.list(dir ? { directory: dir } : undefined);
    },
    getSession: (id: string) => client()?.session.get({ sessionID: id }),
    createSession: async (agent?: string | null) => {
      const dir = workspaceRoot();
      // The v2 server takes the workspace location and agent in the body.
      const res = await authedFetch(
        `${serverUrl() ?? ""}/session`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(agent ? { agent } : {}),
            ...(dir ? { location: { directory: dir } } : {}),
          }),
        },
      );
      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      if (!res.ok) {
        return {
          data: undefined,
          error: { message: `HTTP ${res.status}: ${text.slice(0, 200)}` },
          response: res,
        };
      }
      return { data: parsed, error: undefined, response: res };
    },
    getAgents: () => {
      const dir = workspaceRoot();
      return client()?.app.agents(dir ? { directory: dir } : undefined);
    },
    // Server-wide session status map (busy/idle/retry). The session dropdown
    // pulls this on open so sessions that were already busy when the webview
    // connected still show their working indicator.
    getSessionStatuses: async (): Promise<Record<string, SessionStatus> | null> => {
      const dir = workspaceRoot();
      try {
        const res = await client()?.session.status(dir ? { directory: dir } : undefined);
        const data = res?.data as unknown;
        return data && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, SessionStatus>)
          : null;
      } catch {
        return null;
      }
    },
    getMessages: (id: string) => client()?.session.messages({ sessionID: id }),
    getConfig: () => {
      const dir = workspaceRoot();
      return client()?.config.get(dir ? { directory: dir } : undefined);
    },
    abortSession,
    // High-level helpers
    sendPrompt,
    switchSessionAgent,
    subscribeToEvents,
    respondToPermission,
    respondToQuestion,
    rejectQuestion,
    revertToMessage,
  };
}

// Context
const OpenCodeContext = createContext<ReturnType<typeof createOpenCode>>();

export function OpenCodeProvider(props: ParentProps) {
  const value = createOpenCode();
  return <OpenCodeContext.Provider value={value}>{props.children}</OpenCodeContext.Provider>;
}

export function useOpenCode() {
  const context = useContext(OpenCodeContext);
  if (!context) throw new Error("useOpenCode must be used within OpenCodeProvider");
  return context;
}
