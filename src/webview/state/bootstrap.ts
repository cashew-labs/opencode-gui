import { batch } from "solid-js";
import { produce, reconcile, type SetStoreFunction } from "solid-js/store";
import type {
  Agent as SDKAgent,
  Session as SDKSession,
  Message as SDKMessage,
  Part as SDKPart,
  AssistantMessage,
  PermissionRequest as SDKPermission,
} from "@opencode-ai/sdk/v2/client";
import type {
  Message,
  MessagePart,
  Session,
  Agent,
  Permission,
  ContextInfo,
  FileChangesInfo,
} from "../types";
import type { SyncState, SessionStatus } from "./types";
import { extractTextFromParts, normalizeToolError, normalizeToolContent } from "./utils";
import { logger } from "../utils/logger";
import { unwrapList } from "../../shared/listResponse";

/** API response for session.messages endpoint (v1 shape) */
interface MessageWithParts {
  info: SDKMessage;
  parts: SDKPart[];
}

/**
 * v2 server message record (GET /session/{id}/message returns
 * { data: Session.Message.Info[], cursor }). Only the fields the webview
 * consumes are typed; the discriminator is `type`.
 */
export interface V2Message {
  id: string;
  type: string;
  time?: { created: number; completed?: number; firstToken?: number; streamed?: number };
  text?: string;
  content?: Array<Record<string, unknown>>;
  files?: Array<Record<string, unknown>>;
  tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
  finish?: string;
  error?: { type?: string; message?: string };
  outcome?: string;
}

const V2_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  "user", "assistant", "idle", "synthetic", "system", "skill", "shell",
  "agent-switched", "model-switched", "location-switched", "compaction",
]);

/**
 * Convert a v2 message record into the wire Message + parts the webview
 * store expects. Returns null for record kinds the UI does not render
 * (idle markers, agent/model switches, compaction, ...).
 */
export function v2MessageToWire(m: V2Message): {
  message: Message;
  parts: MessagePart[];
} | null {
  if (m.type !== "user" && m.type !== "assistant") return null;
  const parts: MessagePart[] = [];
  let text = "";
  if (m.type === "user") {
    text = m.text ?? "";
    if (text) {
      parts.push({ id: `${m.id}:text`, type: "text", text } as MessagePart);
    }
    for (const file of m.files ?? []) {
      const uri = typeof file.uri === "string" ? file.uri : undefined;
      if (!uri) continue;
      parts.push({
        id: `${m.id}:file:${parts.length}`,
        type: "file",
        url: uri,
        filename: typeof file.name === "string" ? file.name : undefined,
        mime: typeof file.mime === "string" ? file.mime : undefined,
      } as unknown as MessagePart);
    }
  } else {
    for (const item of m.content ?? []) {
      if (item.type === "text" && typeof item.text === "string") {
        text += item.text;
        parts.push({ id: `${m.id}:text:${parts.length}`, type: "text", text: item.text } as MessagePart);
      } else if (item.type === "reasoning" && typeof item.text === "string") {
        parts.push({ id: `${m.id}:reasoning:${parts.length}`, type: "reasoning", text: item.text } as MessagePart);
      } else if (item.type === "tool") {
        parts.push({
          id: String(item.id ?? `${m.id}:tool:${parts.length}`),
          type: "tool",
          tool: typeof item.name === "string" ? item.name : undefined,
          callID: typeof item.id === "string" ? item.id : undefined,
          state: normalizeToolContent(normalizeToolError(item.state)) as MessagePart["state"],
        } as MessagePart);
      }
    }
  }
  return {
    message: {
      id: m.id,
      type: m.type,
      text,
      time: m.time ? { created: m.time.created, completed: m.time.completed } : undefined,
    } as Message,
    parts,
  };
}

/**
 * Convert a raw `session.messages` payload — the v2 server's flat message
 * records keyed by `type`, or the v1 SDK `{ info, parts }` shape — into wire
 * messages and per-message parts. Shared by bootstrap and the turn-end
 * reconcile so both see identical shapes.
 */
export function convertRawMessages(
  data: unknown,
): {
  messageList: Message[];
  partMap: { [messageID: string]: MessagePart[] };
  isV2Shape: boolean;
} {
  const rawMessages = unwrapList(
    data as Record<string, unknown>[] | { data: Record<string, unknown>[] } | undefined,
  );
  let messageList: Message[] = [];
  const partMap: { [messageID: string]: MessagePart[] } = {};

  const isV2Shape = rawMessages.some(
    (m) => typeof (m as { type?: unknown }).type === "string" &&
      V2_MESSAGE_TYPES.has((m as { type: string }).type),
  );

  if (isV2Shape) {
    const v2Messages = rawMessages as unknown as V2Message[];
    for (const raw of v2Messages) {
      const converted = v2MessageToWire(raw);
      if (!converted) continue;
      messageList.push(converted.message);
      if (converted.parts.length > 0) {
        partMap[converted.message.id] = converted.parts;
      }
    }
  } else {
    messageList = rawMessages
      .map((raw) => {
        const entry = raw as { info?: SDKMessage; parts?: SDKPart[] };
        if (!entry.info || !Array.isArray(entry.parts)) return null;
        const msgInfo = entry.info;
        const parts = entry.parts;
        const text = extractTextFromParts(parts.map(toPart));
        const messageId = msgInfo.id;
        const role = msgInfo.role;

        // Filter parts for user messages (exclude synthetic/ignored text parts)
        let normalizedParts = parts;
        if (role === "user") {
          normalizedParts = parts.filter((p) => {
            if (p.type !== "text") return true;
            return !p.synthetic && !p.ignored;
          });
        }

        // Store parts in partMap (single source of truth)
        if (normalizedParts.length > 0) {
          partMap[messageId] = normalizedParts
            .map(toPart)
            .sort((a, b) => a.id.localeCompare(b.id));
        }

        return {
          id: messageId,
          type: role,
          text,
          time: msgInfo.time,
        } as Message;
      })
      .filter((m): m is Message => !!m && !!m.id);
  }

  return { messageList, partMap, isV2Shape };
}

export interface BootstrapContext {
  client: {
    app: { agents: (opts?: { directory?: string }) => Promise<{ data?: SDKAgent[] }> };
  session: {
    list: (opts?: { directory?: string }) => Promise<{ data?: SDKSession[] }>;
    messages: (opts: { sessionID: string }) => Promise<{ data?: MessageWithParts[] | { data: MessageWithParts[] } }>;
    get: (opts: { sessionID: string }) => Promise<{ data?: SDKSession }>;
    status?: (opts?: { directory?: string }) => Promise<{ data?: { [key: string]: any } }>;
  };
    permission: {
      list: (opts?: { directory?: string }) => Promise<{ data?: any[] }>;
    };
  };
  sessionId: string | null;
  workspaceRoot: string | undefined;
}

export interface BootstrapResult {
  agents: Agent[];
  sessions: Session[];
  messageList: Message[];
  partMap: { [messageID: string]: MessagePart[] };
  permissionMap: { [sessionID: string]: Permission[] };
  sessionStatusMap: { [sessionID: string]: SessionStatus };
  contextInfo: ContextInfo | null;
  fileChanges: FileChangesInfo | null;
}

/** Convert SDK Agent to internal Agent type */
function toAgent(sdkAgent: SDKAgent): Agent {
  return {
    // The v2 server identifies agents by a lowercase id ("build", "main",
    // "todoer") while `name` is the display name ("Build"). Session.agent
    // and the prompt/agent-switch APIs expect the id, so carry both.
    name: sdkAgent.name,
    id: (sdkAgent as { id?: string }).id,
    description: sdkAgent.description,
    mode: sdkAgent.mode,
    builtIn: (sdkAgent as any).builtIn,
    options: sdkAgent.color ? { color: sdkAgent.color } : undefined,
  };
}

/** Convert SDK Session to internal Session type */
function toSession(sdkSession: SDKSession): Session {
  // The v2 server nests the working directory under `location.directory`;
  // older shapes put it at the top level. Accept both.
  const directory =
    (sdkSession as any).location?.directory ?? sdkSession.directory ?? "";
  return {
    id: sdkSession.id,
    title: sdkSession.title,
    projectID: sdkSession.projectID,
    directory,
    // Carry the server-reported agent id so reopening a session sends prompts
    // under the agent the session actually runs (the global default can name
    // an agent the session was not created with).
    agent: (sdkSession as { agent?: string }).agent,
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

/** Convert SDK Part to internal MessagePart type */
function toPart(sdkPart: SDKPart): MessagePart {
  return normalizeToolState(sdkPart) as MessagePart;
}

function normalizeToolState(sdkPart: SDKPart): SDKPart {
  const state = (sdkPart as { state?: unknown }).state;
  if (state === undefined) return sdkPart;
  const normalized = normalizeToolContent(normalizeToolError(state));
  if (normalized === state) return sdkPart;
  return { ...(sdkPart as object), state: normalized } as SDKPart;
}

/** Convert SDK Permission to internal Permission type */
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

// System agents that should be hidden from the UI
const HIDDEN_AGENTS = new Set(["compaction", "title", "summary"]);

/**
 * Filter + convert the raw server agent list to the visible UI agents.
 * Shared by the bootstrap fetch and the agent-event refresh so both see the
 * same list.
 */
export function selectVisibleAgents(rawAgents: SDKAgent[]): Agent[] {
  return rawAgents
    .filter((a): a is SDKAgent =>
      (a.mode === "primary" || a.mode === "all") && !HIDDEN_AGENTS.has(a.name)
    )
    .map(toAgent);
}

export async function fetchBootstrapData(ctx: BootstrapContext): Promise<BootstrapResult> {
  const { client, sessionId, workspaceRoot } = ctx;

  const sessionStatusPromise =
    typeof client.session.status === "function"
      ? client.session.status(workspaceRoot ? { directory: workspaceRoot } : undefined)
      : Promise.resolve<{ data?: { [key: string]: any } }>({ data: {} });

  logger.info("[Bootstrap] Fetching agents/sessions/status", {
    workspaceRoot,
    sessionId,
    hasStatusFn: typeof client.session.status === "function",
  });
  let [agentsRes, sessionsRes, sessionStatusRes] = await Promise.all([
    // The v2 server resolves agents per directory; without the query the
    // request lands on "/" and comes back empty (no agents there).
    client.app.agents(workspaceRoot ? { directory: workspaceRoot } : undefined),
    client.session.list(workspaceRoot ? { directory: workspaceRoot } : undefined),
    sessionStatusPromise,
  ]);

  // The SDK wraps list responses in { data: { data: T[], ... } } or
  // { location, data: T[] }. Unwrap to a flat array in all cases.
  function unwrapData<T>(res: any): T[] {
    if (!res?.data) return [];
    if (Array.isArray(res.data)) return res.data;
    if (Array.isArray(res.data.data)) return res.data.data;
    return [];
  }

  const rawAgents = unwrapData<SDKAgent>(agentsRes);
  const rawSessions = unwrapData<SDKSession>(sessionsRes);

  // The server initializes agents asynchronously after `serve` starts; a
  // bootstrap that lands in that window gets an empty list. Retry briefly
  // while the list is empty so the UI (mode toggle, agent switcher) populates
  // without a manual reload. sync.tsx runs a longer warm-up poller on top.
  // Only real v2 list envelopes carry `location`; bare { data: [] } responses
  // (test mocks, older servers) skip the retry so gated test doubles cannot
  // hang on an unfulfilled second call.
  const firstAgentsRes = agentsRes as Record<string, unknown> | undefined | null;
  const serverShaped = !!firstAgentsRes && "location" in firstAgentsRes;
  if (rawAgents.length === 0 && workspaceRoot && serverShaped) {
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 700));
      try {
        const retry = await client.app.agents({ directory: workspaceRoot });
        const retryAgents = unwrapData<SDKAgent>(retry);
        if (retryAgents.length > 0) {
          agentsRes = retry;
          break;
        }
      } catch {
        /* server still starting; keep retrying until the budget runs out */
      }
    }
  }
  const rawAgentsFinal = unwrapData<SDKAgent>(agentsRes);

  logger.info("[Bootstrap] Raw responses received", {
    agentsCount: rawAgentsFinal.length,
    sessionsRawCount: rawSessions.length,
    sessionsRawSample: rawSessions.slice(0, 5).map((s: any) => ({
      id: s?.id,
      parentID: s?.parentID,
      title: s?.title,
      directory: s?.location?.directory ?? s?.directory,
    })),
  });

  const agents = selectVisibleAgents(rawAgentsFinal);

  const sessions = rawSessions
    .filter((s: any): s is SDKSession => !!s?.id && !s.parentID)
    .map(toSession)
    .sort((a, b) => a.id.localeCompare(b.id));
  logger.info("[Bootstrap] Sessions after filter", {
    rawCount: rawSessions.length,
    filteredCount: sessions.length,
    filteredSample: sessions.slice(0, 5).map((s) => s.id),
  });

  let messageList: Message[] = [];
  let contextInfo: ContextInfo | null = null;
  let fileChanges: FileChangesInfo | null = null;
  const partMap: { [messageID: string]: MessagePart[] } = {};
  const permissionMap: { [sessionID: string]: Permission[] } = {};
  const sessionStatusMap: { [sessionID: string]: SessionStatus } = sessionStatusRes?.data ?? {};

  // Fetch pending permissions
  try {
    const permissionsRes = await client.permission.list(
      workspaceRoot ? { directory: workspaceRoot } : undefined
    );
    const permissions = permissionsRes?.data ?? [];
    
    // Group permissions by sessionID
    for (const sdkPerm of permissions) {
      const perm = toPermission(sdkPerm as SDKPermission);
      if (!permissionMap[perm.sessionID]) {
        permissionMap[perm.sessionID] = [];
      }
      permissionMap[perm.sessionID].push(perm);
    }
  } catch (err) {
    console.error("[Sync] Failed to load permissions during bootstrap:", err);
  }

  if (sessionId) {
    try {
      const [messagesRes, sessionRes] = await Promise.all([
        client.session.messages({ sessionID: sessionId }),
        client.session.get({ sessionID: sessionId }),
      ]);

      const rawMessages = unwrapList(
        messagesRes.data as unknown as Record<string, unknown>[] | { data: Record<string, unknown>[] } | undefined,
      );
      logger.info("[Bootstrap] Fetched messages", { count: rawMessages.length, sessionId });

      const converted = convertRawMessages(messagesRes.data);
      messageList = converted.messageList;
      Object.assign(partMap, converted.partMap);
      const isV2Shape = converted.isV2Shape;
      logger.info("[Bootstrap] Converted messages", {
        count: converted.messageList.length,
        partKeys: Object.keys(converted.partMap).length,
        isV2Shape,
      });

      const session = sessionRes?.data;
      
      // Extract file changes from session summary
      if (session?.summary) {
        if (session.summary.diffs && session.summary.diffs.length > 0) {
          // Use detailed diffs if available
          const diffs = session.summary.diffs;
          fileChanges = {
            fileCount: diffs.length,
            additions: diffs.reduce((sum, d) => sum + (d.additions || 0), 0),
            deletions: diffs.reduce((sum, d) => sum + (d.deletions || 0), 0),
          };
        } else if (session.summary.files > 0) {
          // Fallback to summary-level aggregates
          fileChanges = {
            fileCount: session.summary.files,
            additions: session.summary.additions,
            deletions: session.summary.deletions,
          };
        }
      }

      // Extract context info from the last assistant message. Handles both
      // the v2 flat record (tokens on the message) and the v1 { info } shape.
      const lastAssistantV2 = isV2Shape
        ? [...(rawMessages as unknown as V2Message[])].reverse().find((m) => m.type === "assistant")
        : undefined;
      const lastAssistantV1 = isV2Shape
        ? undefined
        : ([...rawMessages]
            .reverse()
            .find((raw) => {
              const entry = raw as { info?: { role?: string } };
              return entry.info?.role === "assistant";
            }) as { info: AssistantMessage } | undefined);

      const assistantTokens = lastAssistantV2?.tokens ?? lastAssistantV1?.info?.tokens;
      if (assistantTokens) {
        const usedTokens =
          assistantTokens.input +
          assistantTokens.output +
          assistantTokens.reasoning +
          assistantTokens.cache.read +
          assistantTokens.cache.write;
        if (usedTokens > 0) {
          const limit = 200000;
          contextInfo = {
            usedTokens,
            limitTokens: limit,
            percentage: Math.min(100, (usedTokens / limit) * 100),
          };
        }
      }
    } catch (err) {
      logger.error("[Sync] Failed to load session messages:", err);
    }
  }

  console.log("[Bootstrap] Returning data", { 
    agentCount: agents.length, 
    sessionCount: sessions.length, 
    messageCount: messageList.length,
    sessionId 
  });
  return { agents, sessions, messageList, partMap, permissionMap, sessionStatusMap, contextInfo, fileChanges };
}

export function commitBootstrapData(
  data: BootstrapResult,
  sessionId: string | null,
  setStore: SetStoreFunction<SyncState>
): void {
  console.log("[Bootstrap] Committing data", { 
    messageCount: data.messageList.length, 
    sessionId,
    firstMsgId: data.messageList[0]?.id 
  });
  batch(() => {
    setStore("agents", data.agents);
    setStore("sessions", data.sessions);
    if (sessionId) {
      setStore("message", sessionId, data.messageList);
      console.log("[Bootstrap] Committed messages to store for session", sessionId);
    }
    // Don't use reconcile for parts - it replaces the internal store proxy,
    // which breaks reactive tracking for keys added later (e.g., assistant
    // message parts that arrive via SSE after bootstrap).
    // Instead, clear old entries and set new ones individually.
    setStore("part", produce((draft) => {
      // Remove old entries not in the new data
      for (const key of Object.keys(draft)) {
        if (!(key in data.partMap)) {
          delete draft[key];
        }
      }
    }));
    for (const [messageId, parts] of Object.entries(data.partMap)) {
      setStore("part", messageId, parts);
    }
    setStore("permission", reconcile(data.permissionMap));
    setStore("sessionStatus", reconcile(data.sessionStatusMap));
    setStore("contextInfo", data.contextInfo);
    setStore("fileChanges", data.fileChanges);
    setStore("status", { status: "connected" });
  });
}
