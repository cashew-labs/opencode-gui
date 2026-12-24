/**
 * SimpleChatService — the engine behind the lean Copilot-style chat tab.
 *
 * Unlike the OpenCode agent tab, this service talks directly to the Splash
 * router's OpenAI-compatible chat completions endpoint, routed and tracked
 * through QuestionGate:
 *
 *   - messageId lifecycle: POST /track → streaming → POST /track/:id/complete
 *   - milestone events mirrored to POST /track/:id/event so a retry can show
 *     cached partial progress instead of duplicating work
 *   - router/model discovery via GET /connections (fallbacks for when the
 *     daemon is down)
 *
 * It also owns the agent loop (tool calls), the per-workspace permission
 * ruleset, and the changed-files report. No SDK, no event stream, no store.
 */

import type {
  HttpClient,
  FsHost,
  ProcessHost,
  HashHost,
  PathHost,
  SimpleChatPlatform,
} from "./simpleChatPlatform";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ChatImage {
  id: string;
  name: string;
  mime: string;
  /** data: URL — sent to the model as an image_url part. */
  dataUrl: string;
  size?: number;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status:
    | "pending"
    | "running"
    | "awaiting-permission"
    | "approved"
    | "rejected"
    | "completed"
    | "error";
  /** Short human summary of what the call does (shown on the card). */
  summary?: string;
  /**
   * The path or command the call acts on, workspace-relative when possible.
   * Populated by the host so the permission prompt can name its target.
   */
  target?: string;
  output?: string;
  error?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  /** Streaming reasoning text (rendered in a collapsible block). */
  reasoning?: string;
  images?: ChatImage[];
  toolCalls?: ToolCallRecord[];
  /** Set when the assistant message failed. */
  error?: string;
  streaming?: boolean;
  createdAt: number;
}

export interface PlanItem {
  id: string;
  text: string;
  status: "pending" | "in_progress" | "done";
}

export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions?: number;
  deletions?: number;
}

export interface ChatConversation {
  id: string;
  title: string;
  mode: ChatMode;
  model: string;
  messages: ChatMessage[];
  plan: PlanItem[];
  changedFiles: ChangedFile[];
  createdAt: number;
  updatedAt: number;
}

export type ChatMode = "plan" | "agent";

export type PermissionEffect = "allow" | "ask" | "deny";

export interface PermissionRule {
  tool: string;
  /** Glob-ish pattern matched against the workspace-relative path/command. */
  pattern: string;
  effect: PermissionEffect;
}

export interface PermissionRequest {
  id: string;
  conversationId: string;
  messageId: string;
  toolCallId: string;
  tool: string;
  /** Workspace-relative path or command being acted on. */
  target: string;
  reason: string;
  requestedAt: number;
}

export interface ChatModelsSnapshot {
  models: Array<{ id: string; vision?: boolean; contextLength?: number }>;
  defaultModel: string | null;
  contextLimit?: number;
  maxOutputTokens?: number;
}

/** Host replies to the delegated file/process requests above. */
export type SimpleChatFsReply =
  | { type: "sc-fs-result"; id: string; ok: true; text?: string; truncatedBytes?: number; isFile?: boolean; size?: number; entries?: Array<{ name: string; isDirectory: boolean }>; code?: number; stderr?: string }
  | { type: "sc-fs-result"; id: string; ok: false; error: string };

/** Host -> webview messages. */
export type SimpleChatHostMessage =
  | { type: "sc-init"; conversations: ChatConversation[]; currentConversationId: string | null; mode: ChatMode; model: string | null; models: ChatModelsSnapshot | null; permissions: PermissionRule[]; workspaceRoot: string | null }
  | { type: "sc-conversations"; conversations: ChatConversation[]; currentConversationId: string | null }
  | { type: "sc-conversation"; conversation: ChatConversation }
  | { type: "sc-message"; conversationId: string; message: ChatMessage }
  | { type: "sc-delta"; conversationId: string; messageId: string; text?: string; reasoning?: string }
  | { type: "sc-tool"; conversationId: string; messageId: string; toolCall: ToolCallRecord }
  | { type: "sc-plan"; conversationId: string; plan: PlanItem[] }
  | { type: "sc-permission"; conversationId: string; request: PermissionRequest }
  | { type: "sc-permission-resolved"; conversationId: string; requestId: string; effect: PermissionEffect }
  | { type: "sc-changed-files"; conversationId: string; files: ChangedFile[] }
  | { type: "sc-status"; status: "idle" | "streaming" | "waiting-permission"; model?: string }
  | { type: "sc-error"; message: string }
  | { type: "sc-models"; models: ChatModelsSnapshot | null }
  | { type: "sc-search-files-result"; files: string[] }
  | SimpleChatFsReply
  | { type: "sc-log"; level: "info" | "error"; message: string };

/** Webview -> host messages. */
export type SimpleChatWebviewMessage =
  | { type: "ready" }
  | { type: "sc-prompt"; conversationId: string; messageId: string; text: string; images?: ChatImage[] }
  | { type: "sc-new" }
  | { type: "sc-select"; conversationId: string }
  | { type: "sc-delete"; conversationId: string }
  | { type: "sc-cancel"; conversationId: string }
  | { type: "sc-retry"; conversationId: string; messageId: string }
  | { type: "sc-permission-reply"; requestId: string; effect: PermissionEffect; remember: boolean }
  | { type: "sc-model"; model: string }
  | { type: "sc-mode"; mode: ChatMode }
  | { type: "sc-open-file"; path: string; startLine?: number; endLine?: number }
  | { type: "sc-search-files"; query: string }
  | { type: "sc-log"; level: "info" | "error"; message: string }
  // File/process delegation, used when the webview cannot touch the disk or
  // spawn processes itself (standalone mode, or a future sandboxed webview).
  | { type: "sc-fs-read"; id: string; target: string }
  | { type: "sc-fs-read-slice"; id: string; target: string; maxBytes: number }
  | { type: "sc-fs-write"; id: string; target: string; content: string }
  | { type: "sc-fs-stat"; id: string; target: string }
  | { type: "sc-fs-readdir"; id: string; target: string }
  | { type: "sc-run"; id: string; cmd: string; args: string[]; cwd: string; timeoutMs: number };



// ---------------------------------------------------------------------------
// Constants and defaults
// ---------------------------------------------------------------------------

export const QUESTIONGATE_PORT = 8004;
export const QUESTIONGATE_TIMEOUT_MS = 2500;
export const DEFAULT_ROUTER_URL = "http://127.0.0.1:8000";
export const DEFAULT_MODEL = "local/qwen-4-35b-a3b-splash";
export const MAX_TOOL_ITERATIONS = 12;
export const MAX_FILE_READ_BYTES = 200_000;
export const MAX_TOOL_OUTPUT_CHARS = 20_000;
export const MAX_SHELL_OUTPUT_CHARS = 20_000;
export const SHELL_TIMEOUT_MS = 120_000;
export const MAX_CONVERSATIONS = 50;

export const CONVERSATIONS_KEY = "opencode.simpleChat.conversations";
export const CURRENT_KEY = "opencode.simpleChat.currentConversation";
export const MODE_KEY = "opencode.simpleChat.mode";
export const MODEL_KEY = "opencode.simpleChat.model";
export const PERMISSIONS_KEY_PREFIX = "opencode.simpleChat.permissions.";

/** Tools offered in agent mode. */
export const AGENT_TOOLS = [
  "read_file",
  "write_file",
  "edit_file",
  "list_dir",
  "search",
  "shell",
] as const;

/** Tools offered in plan mode (read-only plus the plan recorder). */
export const PLAN_TOOLS = ["read_file", "list_dir", "search", "plan"] as const;

/** Default per-tool permission effect. */
export const DEFAULT_PERMISSIONS: PermissionRule[] = [
  { tool: "read_file", pattern: "*", effect: "allow" },
  { tool: "list_dir", pattern: "*", effect: "allow" },
  { tool: "search", pattern: "*", effect: "allow" },
  { tool: "plan", pattern: "*", effect: "allow" },
  { tool: "write_file", pattern: "*", effect: "ask" },
  { tool: "edit_file", pattern: "*", effect: "ask" },
  { tool: "shell", pattern: "*", effect: "ask" },
];

const SYSTEM_PROMPT_AGENT = `You are a coding assistant working inside the user's workspace.
Use the provided tools to read, search, and edit files. Prefer small, targeted
edits. When a task is done, say so briefly. Do not invent file contents — read
them first.`;

const SYSTEM_PROMPT_PLAN = `You are a planning assistant. Do not edit files.
Inspect the workspace with read-only tools, then call the plan tool to record
an ordered checklist of steps that would accomplish the user's request. Keep
each step to one line. Finish with a short summary of the plan.`;

// ---------------------------------------------------------------------------
// Pure helpers (unit tested)
// ---------------------------------------------------------------------------

/** A raw tool-call delta as it arrives on the wire. */
interface ToolCallChunk {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

/** One parsed SSE chunk from /v1/chat/completions. */
export interface ChatCompletionChunkDelta {
  content?: string;
  reasoning?: string;
  finishReason?: string;
  toolCalls?: Array<{
    index: number;
    id?: string;
    name?: string;
    argumentsDelta?: string;
  }>;
}

/**
 * Parse one `data:` payload from the chat completions SSE stream.
 * Returns null for keep-alives, [DONE], and unparseable chunks.
 */
export function parseChatCompletionChunk(payload: string): ChatCompletionChunkDelta | null {
  const trimmed = payload.trim();
  if (!trimmed || trimmed === "[DONE]") return null;
  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const choice = parsed?.choices?.[0];
  if (!choice) return null;
  const delta = choice.delta ?? {};
  const result: ChatCompletionChunkDelta = {};
  if (typeof delta.content === "string" && delta.content.length > 0) {
    result.content = delta.content;
  }
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
    result.reasoning = delta.reasoning_content;
  }
  if (typeof choice.finish_reason === "string" && choice.finish_reason) {
    result.finishReason = choice.finish_reason;
  }
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
    const chunks: ToolCallChunk[] = delta.tool_calls;
    result.toolCalls = chunks
      .map((tc, i: number) => ({
        index: typeof tc.index === "number" ? tc.index : i,
        id: typeof tc.id === "string" ? tc.id : undefined,
        name: typeof tc.function?.name === "string" ? tc.function.name : undefined,
        argumentsDelta:
          typeof tc.function?.arguments === "string" ? tc.function.arguments : undefined,
      }))
      .filter((tc) => tc.id || tc.name || tc.argumentsDelta);
  }
  if (!result.content && !result.reasoning && !result.finishReason && !result.toolCalls) {
    return null;
  }
  return result;
}

/**
 * Split an SSE byte stream buffer into complete `data:` payloads.
 * Returns the payloads and the leftover buffer.
 */
export function splitSseData(buffer: string): { payloads: string[]; rest: string } {
  const payloads: string[] = [];
  let rest = buffer;
  let index: number;
  while ((index = rest.indexOf("\n")) >= 0) {
    const line = rest.slice(0, index).replace(/\r$/, "");
    rest = rest.slice(index + 1);
    if (line.startsWith("data:")) {
      payloads.push(line.slice(5).replace(/^ /, ""));
    }
  }
  return { payloads, rest };
}

/**
 * Resolve a tool target against the workspace. Returns null when the target
 * escapes the workspace (or is not absolute-resolvable).
 */
export function resolveWorkspacePath(
  paths: PathHost,
  workspaceRoot: string,
  target: string,
): string | null {
  if (!target) return null;
  const trimmed = target.trim();
  const resolved = paths.isAbsolute(trimmed)
    ? paths.normalize(trimmed)
    : paths.resolve(workspaceRoot, trimmed);
  const root = paths.resolve(workspaceRoot);
  if (resolved === root) return resolved;
  if (resolved.startsWith(root + paths.sep)) return resolved;
  return null;
}

/**
 * Match a target against a permission pattern. Supports `*` (any), trailing
 * `*` globs (`src/*`), and exact matches.
 */
export function matchesPermissionPattern(pattern: string, target: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) {
    const prefix = pattern.slice(0, -1);
    return target.startsWith(prefix);
  }
  return pattern === target;
}

/**
 * Resolve the permission effect for a tool call. `ask` wins over `allow` when
 * both match; an explicit `deny` always wins.
 */
export function resolvePermissionEffect(
  rules: PermissionRule[],
  tool: string,
  target: string,
): PermissionEffect {
  let effect: PermissionEffect | null = null;
  for (const rule of rules) {
    if (rule.tool !== tool && rule.tool !== "*") continue;
    if (!matchesPermissionPattern(rule.pattern, target)) continue;
    if (rule.effect === "deny") return "deny";
    if (rule.effect === "ask") effect = "ask";
    else if (effect === null) effect = "allow";
  }
  return effect ?? "ask";
}

/** Parse `git status --porcelain` output into changed files. */
export function parseGitStatus(porcelain: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const line of porcelain.split("\n")) {
    if (!line.trim()) continue;
    const status = line.slice(0, 2);
    let filePath = line.slice(3);
    if (filePath.includes(" -> ")) {
      filePath = filePath.split(" -> ").pop() ?? filePath;
    }
    const trimmedStatus = status.trim();
    let kind: ChangedFile["status"] = "modified";
    if (trimmedStatus === "A" || trimmedStatus === "??" || trimmedStatus === "U") kind = "added";
    else if (trimmedStatus === "D") kind = "deleted";
    else if (trimmedStatus === "R") kind = "renamed";
    files.push({ path: filePath, status: kind });
  }
  return files;
}

/** Merge `git diff --numstat` additions/deletions into changed files. */
export function applyNumstat(files: ChangedFile[], numstat: string): ChangedFile[] {
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const line of numstat.split("\n")) {
    if (!line.trim()) continue;
    const [addRaw, delRaw, ...rest] = line.split("\t");
    const filePath = rest.join("\t");
    const existing = byPath.get(filePath);
    if (!existing) continue;
    existing.additions = Number(addRaw) || 0;
    existing.deletions = Number(delRaw) || 0;
  }
  return files;
}

/** Relative path for display, falling back to the absolute path. */
export function displayPath(paths: PathHost, workspaceRoot: string, absolute: string): string {
  const rel = paths.relative(workspaceRoot, absolute);
  return rel && !rel.startsWith("..") ? rel : absolute;
}

/** Truncate tool output for display and for the model context. */
export function truncateOutput(text: string, max = MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… truncated (${text.length - max} more chars)`;
}

/** Drop host-internal argument keys before sending tool calls to the model. */
function stripInternalArgs(args: Record<string, unknown>): Record<string, unknown> {
  const { _resolved, ...rest } = args;
  return rest;
}

function workspaceHash(paths: PathHost, hash: HashHost, directory: string): string {
  const resolved = paths.resolve(directory);
  const normalized = paths.platform === "win32" ? resolved.toLowerCase() : resolved;
  return hash(normalized).slice(0, 16);
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

interface StreamState {
  aborted: boolean;
  messageId: string;
  conversationId: string;
  assistantMessageId: string;
}

export interface SimpleChatServiceDeps {
  globalState: {
    get<T>(key: string): T | undefined;
    update(key: string, value: unknown): { then(onFulfilled?: any, onRejected?: any): any };
  };
  getWorkspaceRoot(): string | undefined;
  log(level: "info" | "error", message: string): void;
  post(message: SimpleChatHostMessage): void;
  openFile(target: string, startLine?: number, endLine?: number): Promise<void>;
  searchFiles(query: string): Promise<string[]>;
  /**
   * QuestionGate daemon base URL. Defaults to the local daemon; the
   * standalone/e2e harness overrides it to point at a fake daemon.
   */
  gateBaseUrl?: string;
  /**
   * I/O hosts. Required: the service never touches a platform built-in
   * directly, so the same engine runs in the extension host (Node) and in the
   * webview bundle (browser fetch).
   */
  platform: SimpleChatPlatform;
}

export class SimpleChatService {
  private conversations: ChatConversation[] = [];
  private currentConversationId: string | null = null;
  private mode: ChatMode = "agent";
  private model: string | null = null;
  private models: ChatModelsSnapshot | null = null;
  private permissions: PermissionRule[] = [...DEFAULT_PERMISSIONS];
  private permissionWorkspace: string | null = null;
  private streams = new Map<string, StreamState>();
  private pendingPermissions = new Map<string, PermissionRequest>();
  private eventMirrorCounter = 0;
  /** QuestionGate daemon base URL (overridable for standalone/e2e). */
  private readonly gateUrl: string;
  /**
   * Splash router base URL override. Set by the standalone bridge so /v1
   * calls skip QuestionGate discovery; undefined inside VS Code.
   */
  overrideRouterUrl?: string;

  constructor(private readonly deps: SimpleChatServiceDeps) {
    this.gateUrl = deps.gateBaseUrl ?? `http://127.0.0.1:${QUESTIONGATE_PORT}`;
    this.restore();
  }

  /** Shorthands for the injected I/O hosts. */
  private get http(): HttpClient {
    return this.deps.platform.http;
  }
  private get fs(): FsHost {
    return this.deps.platform.bridge ?? this.deps.platform.fs;
  }
  private get paths(): PathHost {
    return this.deps.platform.path;
  }
  private get hash(): HashHost {
    return this.deps.platform.hash;
  }
  private get run(): ProcessHost {
    const bridge = this.deps.platform.bridge;
    if (bridge) return (cmd, args, cwd, timeoutMs) => bridge.run(cmd, args, cwd, timeoutMs);
    return this.deps.platform.run;
  }

  /** QuestionGate daemon request; never throws, reports ok/status/body. */
  private async gateRequest(
    method: string,
    pathName: string,
    body?: unknown,
    timeoutMs = QUESTIONGATE_TIMEOUT_MS,
    baseUrl = this.gateUrl,
  ): Promise<{ ok: boolean; status: number; body: any }> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const result = await this.http({
      baseUrl,
      path: pathName,
      method,
      headers: {
        Accept: "application/json",
        ...(payload ? { "Content-Type": "application/json" } : {}),
      },
      body: payload,
      timeoutMs,
    });
    let parsed: unknown = undefined;
    try {
      parsed = result.text ? JSON.parse(result.text) : undefined;
    } catch {
      parsed = result.text;
    }
    return { ok: result.status > 0 && result.status < 400, status: result.status, body: parsed };
  }

  // -- persistence ---------------------------------------------------------

  private restore() {
    try {
      const stored = this.deps.globalState.get<ChatConversation[]>(CONVERSATIONS_KEY);
      if (Array.isArray(stored)) this.conversations = stored;
      this.currentConversationId =
        this.deps.globalState.get<string | null>(CURRENT_KEY) ?? null;
      if (
        this.currentConversationId &&
        !this.conversations.some((c) => c.id === this.currentConversationId)
      ) {
        this.currentConversationId = null;
      }
      const mode = this.deps.globalState.get<ChatMode>(MODE_KEY);
      if (mode === "plan" || mode === "agent") this.mode = mode;
      this.model = this.deps.globalState.get<string | null>(MODEL_KEY) ?? null;
    } catch (error) {
      this.deps.log("error", `Failed to restore conversations: ${String(error)}`);
      this.conversations = [];
      this.currentConversationId = null;
    }
    this.loadPermissions();
  }

  private persist() {
    void this.deps.globalState.update(CONVERSATIONS_KEY, this.conversations);
    void this.deps.globalState.update(CURRENT_KEY, this.currentConversationId);
    void this.deps.globalState.update(MODE_KEY, this.mode);
    void this.deps.globalState.update(MODEL_KEY, this.model);
  }

  private get permissionsKey(): string {
    const root = this.deps.getWorkspaceRoot();
    return `${PERMISSIONS_KEY_PREFIX}${root ? workspaceHash(this.paths, this.hash, root) : "none"}`;
  }

  private loadPermissions() {
    const root = this.deps.getWorkspaceRoot();
    if (root && this.permissionWorkspace === root) return;
    this.permissionWorkspace = root ?? null;
    try {
      const stored = this.deps.globalState.get<PermissionRule[]>(this.permissionsKey);
      this.permissions =
        Array.isArray(stored) && stored.length > 0 ? [...stored] : [...DEFAULT_PERMISSIONS];
    } catch {
      this.permissions = [...DEFAULT_PERMISSIONS];
    }
  }

  private savePermissions() {
    void this.deps.globalState.update(this.permissionsKey, this.permissions);
  }

  // -- conversation management ---------------------------------------------

  getConversations(): ChatConversation[] {
    return this.conversations;
  }

  getCurrentConversationId(): string | null {
    return this.currentConversationId;
  }

  getMode(): ChatMode {
    return this.mode;
  }

  getModel(): string | null {
    return this.model;
  }

  getPermissions(): PermissionRule[] {
    return this.permissions;
  }

  private find(id: string): ChatConversation | undefined {
    return this.conversations.find((c) => c.id === id);
  }

  private pushInit() {
    this.deps.post({
      type: "sc-init",
      conversations: this.conversations,
      currentConversationId: this.currentConversationId,
      mode: this.mode,
      model: this.model,
      models: this.models,
      permissions: this.permissions,
      workspaceRoot: this.deps.getWorkspaceRoot() ?? null,
    });
  }

  private pushConversations() {
    this.deps.post({
      type: "sc-conversations",
      conversations: this.conversations,
      currentConversationId: this.currentConversationId,
    });
  }

  newConversation(): ChatConversation {
    const conversation: ChatConversation = {
      id: `sc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      title: "New chat",
      mode: this.mode,
      model: this.model ?? DEFAULT_MODEL,
      messages: [],
      plan: [],
      changedFiles: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.conversations.unshift(conversation);
    if (this.conversations.length > MAX_CONVERSATIONS) {
      this.conversations = this.conversations.slice(0, MAX_CONVERSATIONS);
    }
    this.currentConversationId = conversation.id;
    this.persist();
    this.pushConversations();
    return conversation;
  }

  selectConversation(id: string) {
    if (!this.find(id)) return;
    this.currentConversationId = id;
    this.persist();
    this.pushInit();
  }

  deleteConversation(id: string) {
    this.cancel(id);
    this.conversations = this.conversations.filter((c) => c.id !== id);
    for (const [requestId, request] of this.pendingPermissions) {
      if (request.conversationId === id) this.pendingPermissions.delete(requestId);
    }
    if (this.currentConversationId === id) {
      this.currentConversationId = this.conversations[0]?.id ?? null;
    }
    this.persist();
    this.pushInit();
  }

  setMode(mode: ChatMode) {
    this.mode = mode;
    const conversation = this.currentConversationId ? this.find(this.currentConversationId) : undefined;
    if (conversation) conversation.mode = mode;
    this.persist();
    this.pushInit();
  }

  setModel(model: string) {
    this.model = model;
    const conversation = this.currentConversationId ? this.find(this.currentConversationId) : undefined;
    if (conversation) conversation.model = model;
    this.persist();
    this.pushInit();
  }

  // -- models ---------------------------------------------------------------

  async refreshModels(): Promise<ChatModelsSnapshot | null> {
    const routerUrl = await this.resolveRouterUrl();
    const models = await this.fetchModels(routerUrl);
    this.models = models;
    if (!this.model) {
      this.model = models.defaultModel ?? DEFAULT_MODEL;
      this.persist();
    }
    this.deps.post({ type: "sc-models", models: this.models });
    return models;
  }

  private async resolveRouterUrl(): Promise<string> {
    if (this.overrideRouterUrl) return this.overrideRouterUrl;
    const res = await this.gateRequest("GET", "/connections", undefined, undefined, this.gateUrl);
    if (res.ok && res.body && typeof res.body.routerUrl === "string") {
      return res.body.routerUrl;
    }
    return DEFAULT_ROUTER_URL;
  }

  private async fetchModels(routerUrl: string): Promise<ChatModelsSnapshot> {
    const capabilities = await this.fetchCapabilities(routerUrl);
    try {
      const result = await this.http({
        baseUrl: routerUrl,
        path: "/v1/models",
        method: "GET",
        headers: { Accept: "application/json" },
        timeoutMs: 5000,
      });
      if (result.status === 0) throw new Error("Failed to reach the router");
      let parsed: any;
      try {
        parsed = JSON.parse(result.text);
      } catch {
        throw new Error(`HTTP ${result.status}: ${result.text.slice(0, 200)}`);
      }
      const list = Array.isArray(parsed?.data) ? parsed.data : [];
      return {
        models: list.map((m: any) => ({
          id: String(m.id),
          vision: m.vision === true,
          contextLength: typeof m.context_length === "number" ? m.context_length : undefined,
        })),
        defaultModel:
          (typeof capabilities?.model === "string" && capabilities.model) ||
          (list[0] ? String(list[0].id) : null),
        contextLimit: capabilities?.contextLimit,
        maxOutputTokens: capabilities?.maxOutputTokens,
      };
    } catch (error) {
      this.deps.log("error", `Failed to list models: ${String(error)}`);
      return {
        models: [],
        defaultModel:
          (typeof capabilities?.model === "string" && capabilities.model) || DEFAULT_MODEL,
        contextLimit: capabilities?.contextLimit,
        maxOutputTokens: capabilities?.maxOutputTokens,
      };
    }
  }

  private async fetchCapabilities(routerUrl: string): Promise<{ model?: string; contextLimit?: number; maxOutputTokens?: number } | undefined> {
    const res = await this.gateRequest("GET", "/connections", undefined, undefined, this.gateUrl);
    if (res.ok && res.body?.capabilities) {
      const caps = res.body.capabilities;
      return {
        model: typeof caps.model === "string" ? caps.model : undefined,
        contextLimit: typeof caps.contextLimit === "number" ? caps.contextLimit : undefined,
        maxOutputTokens: typeof caps.maxOutputTokens === "number" ? caps.maxOutputTokens : undefined,
      };
    }
    return undefined;
  }

  // -- prompt entry point ---------------------------------------------------

  async handlePrompt(conversationId: string, messageId: string, text: string, images?: ChatImage[]) {
    let conversation = this.find(conversationId);
    if (!conversation) {
      conversation = this.newConversation();
      conversationId = conversation.id;
    }

    const userMessage: ChatMessage = {
      id: messageId,
      role: "user",
      text,
      images: images && images.length > 0 ? images : undefined,
      createdAt: Date.now(),
    };
    conversation.messages.push(userMessage);
    conversation.updatedAt = Date.now();
    if (conversation.title === "New chat") {
      conversation.title = text.length > 48 ? `${text.slice(0, 48)}…` : text;
    }
    this.deps.post({ type: "sc-message", conversationId, message: userMessage });
    this.pushConversations();

    await this.runTurn(conversationId, messageId);
  }

  async handleRetry(conversationId: string, messageId: string) {
    const conversation = this.find(conversationId);
    if (!conversation) return;
    // Drop the failed assistant message and re-run with the same messageId so
    // QuestionGate/Splash dedup can answer from cached partial events.
    conversation.messages = conversation.messages.filter(
      (m) => !(m.role === "assistant" && m.id.startsWith(`${messageId}_`)),
    );
    await this.runTurn(conversationId, messageId);
  }

  cancel(conversationId: string) {
    const stream = this.streams.get(conversationId);
    if (stream) stream.aborted = true;
    for (const [requestId, request] of this.pendingPermissions) {
      if (request.conversationId === conversationId) {
        this.pendingPermissions.delete(requestId);
        this.deps.post({
          type: "sc-permission-resolved",
          conversationId,
          requestId,
          effect: "deny",
        });
      }
    }
  }

  // -- the agent turn -------------------------------------------------------

  private async runTurn(conversationId: string, messageId: string) {
    const conversation = this.find(conversationId);
    const workspaceRoot = this.deps.getWorkspaceRoot();
    if (!conversation || !workspaceRoot) {
      this.deps.post({ type: "sc-error", message: "No workspace folder is open." });
      return;
    }

    const assistantMessage: ChatMessage = {
      id: `${messageId}_assistant`,
      role: "assistant",
      text: "",
      reasoning: "",
      toolCalls: [],
      streaming: true,
      createdAt: Date.now(),
    };
    conversation.messages.push(assistantMessage);
    this.deps.post({ type: "sc-message", conversationId, message: assistantMessage });
    this.deps.post({
      type: "sc-status",
      status: "streaming",
      model: conversation.model,
    });

    const stream: StreamState = {
      aborted: false,
      messageId,
      conversationId,
      assistantMessageId: assistantMessage.id,
    };
    this.streams.set(conversationId, stream);

    // MessageId protocol: register with QuestionGate before sending.
    await this.gateRequest(
      "POST",
      "/track",
      {
        messageId,
        workspace: workspaceRoot,
        sessionID: conversationId,
        promptHash: this
          .hash(conversation.messages.map((m) => `${m.role}:${m.text}`).join("\n"))
          .slice(0, 16),
      },
      undefined,
      this.gateUrl,
    );

    const routerUrl = await this.resolveRouterUrl();
    const model = conversation.model || this.model || DEFAULT_MODEL;
    const tools = this.toolDefinitions(conversation.mode);
    let status: "completed" | "failed" = "completed";
    let detail: string | undefined;

    try {
      // Iteration 0 streams the answer to the user's prompt; later iterations
      // continue the same assistant turn after tool results come back.
      //
      // A continuation must not reuse the messageId: the router dedupes on
      // x-request-id, so a repeat would be answered from cache and the loop
      // would never see the tool results.
      let continuationId = messageId;
      for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration++) {
        if (stream.aborted) break;

        const isContinuation = iteration > 0;
        if (isContinuation) continuationId = `${messageId}_t${iteration}`;
        const requestMessages = isContinuation
          ? this.buildContinuationMessages(conversation, assistantMessage, workspaceRoot)
          : this.buildRequestMessages(conversation, workspaceRoot);
        const outcome = await this.streamCompletion({
          routerUrl,
          model,
          messages: requestMessages,
          tools,
          messageId: continuationId,
          conversation,
          assistantMessage,
          stream,
        });

        if (stream.aborted) break;

        if (outcome.toolCalls.length === 0) break;

        const results = await this.executeToolCalls({
          conversation,
          assistantMessage,
          workspaceRoot,
          toolCalls: outcome.toolCalls,
          stream,
        });
        if (stream.aborted) break;

        for (const result of results) {
          conversation.messages.push({
            id: `${result.toolCallId}_result`,
            role: "tool",
            text: result.content,
            createdAt: Date.now(),
          });
        }
      }

      assistantMessage.streaming = false;
      this.deps.post({
        type: "sc-message",
        conversationId,
        message: assistantMessage,
      });
      this.deps.post({
        type: "sc-conversation",
        conversation: { ...conversation },
      });

      // Refresh the changed-files report for this turn.
      const changed = await this.collectChangedFiles(workspaceRoot, conversation);
      conversation.changedFiles = changed;
      this.deps.post({ type: "sc-changed-files", conversationId, files: changed });
    } catch (error) {
      status = "failed";
      detail = String((error as Error)?.message ?? error);
      // Clone before posting: the webview keeps its own copy, and a shared
      // reference would let later mutations overwrite the failed state.
      assistantMessage.streaming = false;
      assistantMessage.error = detail;
      const failedMessage: ChatMessage = { ...assistantMessage };
      this.deps.post({ type: "sc-message", conversationId, message: failedMessage });
      this.deps.post({
        type: "sc-conversation",
        conversation: {
          ...conversation,
          messages: conversation.messages.map((m) =>
            m.id === assistantMessage.id ? failedMessage : m,
          ),
        },
      });
      this.deps.post({ type: "sc-error", message: detail });
    } finally {
      this.streams.delete(conversationId);
      conversation.updatedAt = Date.now();
      this.persist();
      this.pushConversations();
      this.deps.post({ type: "sc-status", status: "idle", model });
      await this.gateRequest("POST", `/track/${encodeURIComponent(messageId)}/complete`, {
        status,
        detail,
      }, undefined, this.gateUrl);
    }
  }

  private toolDefinitions(mode: ChatMode) {
    const definitions: Array<{
      type: "function";
      function: { name: string; description: string; parameters: Record<string, unknown> };
    }> = [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a text file from the workspace. Returns the contents, truncated for large files.",
          parameters: {
            type: "object",
            properties: { path: { type: "string", description: "Workspace-relative or absolute file path" } },
            required: ["path"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "write_file",
          description: "Create or overwrite a file in the workspace.",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
              content: { type: "string", description: "Full file contents" },
            },
            required: ["path", "content"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "edit_file",
          description: "Replace an exact string in a workspace file.",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
              old: { type: "string", description: "Exact text to replace" },
              new: { type: "string", description: "Replacement text" },
            },
            required: ["path", "old", "new"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "list_dir",
          description: "List the entries of a workspace directory.",
          parameters: {
            type: "object",
            properties: { path: { type: "string", description: "Directory path; defaults to the workspace root" } },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "search",
          description: "Search file contents in the workspace with ripgrep/grep.",
          parameters: {
            type: "object",
            properties: {
              pattern: { type: "string" },
              glob: { type: "string", description: "Optional file glob filter" },
            },
            required: ["pattern"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "shell",
          description: "Run a shell command in the workspace directory. Output is truncated.",
          parameters: {
            type: "object",
            properties: { command: { type: "string" } },
            required: ["command"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "plan",
          description: "Record or update the ordered plan of steps for this task.",
          parameters: {
            type: "object",
            properties: {
              items: {
                type: "array",
                description: "Ordered plan steps, one line each",
                items: {
                  type: "object",
                  properties: {
                    text: { type: "string" },
                    status: { type: "string", enum: ["pending", "in_progress", "done"] },
                  },
                  required: ["text"],
                },
              },
            },
            required: ["items"],
          },
        },
      },
    ];
    const allowed = new Set<string>(mode === "plan" ? PLAN_TOOLS : AGENT_TOOLS);
    return definitions.filter((d) => allowed.has(d.function.name));
  }

  /** Build the OpenAI message array sent to the model. */
  private buildRequestMessages(
    conversation: ChatConversation,
    workspaceRoot: string,
  ): Array<Record<string, unknown>> {
    const mode = conversation.mode;
    const system =
      mode === "plan" ? SYSTEM_PROMPT_PLAN : SYSTEM_PROMPT_AGENT;
    const messages: Array<Record<string, unknown>> = [
      {
        role: "system",
        content: `${system}\n\nWorkspace root: ${workspaceRoot}\nMode: ${mode}.`,
      },
    ];

    for (const message of conversation.messages) {
      if (message.role === "user") {
        if (message.images && message.images.length > 0) {
          const content: Array<Record<string, unknown>> = [
            { type: "text", text: message.text },
            ...message.images.map((image) => ({
              type: "image_url",
              image_url: { url: image.dataUrl },
            })),
          ];
          messages.push({ role: "user", content });
        } else {
          messages.push({ role: "user", content: message.text });
        }
        continue;
      }
      if (message.role === "tool") {
        messages.push({ role: "tool", content: message.text });
        continue;
      }
      // assistant
      const entry: Record<string, unknown> = { role: "assistant", content: message.text || null };
      if (message.toolCalls && message.toolCalls.length > 0) {
        entry.tool_calls = message.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(stripInternalArgs(tc.args ?? {})) },
        }));
      }
      messages.push(entry);
    }
    return messages;
  }

  /**
   * Messages for a tool continuation: everything up to and including the user
   * prompt, then the assistant turn with its tool_calls, then the tool results.
   *
   * The assistant message accumulates text and tool calls across iterations, so
   * re-sending the whole history would duplicate it; the continuation is built
   * from the prompt plus the single assistant turn instead.
   */
  private buildContinuationMessages(
    conversation: ChatConversation,
    assistantMessage: ChatMessage,
    workspaceRoot: string,
  ): Array<Record<string, unknown>> {
    const mode = conversation.mode;
    const system = mode === "plan" ? SYSTEM_PROMPT_PLAN : SYSTEM_PROMPT_AGENT;
    const messages: Array<Record<string, unknown>> = [
      {
        role: "system",
        content: `${system}\n\nWorkspace root: ${workspaceRoot}\nMode: ${mode}.`,
      },
    ];

    for (const message of conversation.messages) {
      if (message.id === assistantMessage.id) continue;
      if (message.role === "user") {
        if (message.images && message.images.length > 0) {
          const content: Array<Record<string, unknown>> = [
            { type: "text", text: message.text },
            ...message.images.map((image) => ({
              type: "image_url",
              image_url: { url: image.dataUrl },
            })),
          ];
          messages.push({ role: "user", content });
        } else {
          messages.push({ role: "user", content: message.text });
        }
        continue;
      }
      if (message.role === "tool") {
        messages.push({ role: "tool", content: message.text });
        continue;
      }
      // Any earlier assistant turn goes back verbatim.
      const entry: Record<string, unknown> = { role: "assistant", content: message.text || null };
      if (message.toolCalls && message.toolCalls.length > 0) {
        entry.tool_calls = message.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(stripInternalArgs(tc.args)) },
        }));
      }
      messages.push(entry);
    }

    messages.push({
      role: "assistant",
      content: assistantMessage.text || null,
      tool_calls: assistantMessage.toolCalls?.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: JSON.stringify(stripInternalArgs(tc.args)) },
      })),
    });

    return messages;
  }

  /** Stream one completion; returns the assembled tool calls. */
  private async streamCompletion(opts: {
    routerUrl: string;
    model: string;
    messages: Array<Record<string, unknown>>;
    tools: Array<{ type: "function"; function: Record<string, unknown> }>;
    messageId: string;
    conversation: ChatConversation;
    assistantMessage: ChatMessage;
    stream: StreamState;
  }): Promise<{ toolCalls: ToolCallRecord[] }> {
    const { routerUrl, model, messages, tools, messageId, conversation, assistantMessage, stream } = opts;
    const body = JSON.stringify({
      model,
      messages,
      tools,
      stream: true,
      message_id: messageId,
    });

    const toolCalls: ToolCallRecord[] = [];
    /** Accumulated tool-call arguments keyed by stream index. */
    const toolBuffers = new Map<number, { id?: string; name?: string; args: string }>();
    let finishReason: string | undefined;
    let reasoningStarted = false;
    /**
     * Tool calls already committed to the assistant message in an earlier
     * iteration of the agent loop. Each completion only contributes the calls
     * it streamed itself, so the assistant turn accumulates instead of
     * replacing.
     */
    const priorToolCalls = assistantMessage.toolCalls ?? [];

    const applyDelta = (delta: NonNullable<ReturnType<typeof parseChatCompletionChunk>>) => {
      if (delta.reasoning) {
        assistantMessage.reasoning = (assistantMessage.reasoning ?? "") + delta.reasoning;
        this.deps.post({
          type: "sc-delta",
          conversationId: stream.conversationId,
          messageId: stream.assistantMessageId,
          reasoning: delta.reasoning,
        });
        if (!reasoningStarted) {
          reasoningStarted = true;
          void this.mirrorEvent(messageId, "thinking_started", undefined, undefined, undefined);
        }
        this.maybeMirrorEvent(messageId, "thinking_delta", delta.reasoning);
      }
      if (delta.content) {
        assistantMessage.text += delta.content;
        this.deps.post({
          type: "sc-delta",
          conversationId: stream.conversationId,
          messageId: stream.assistantMessageId,
          text: delta.content,
        });
        this.maybeMirrorEvent(messageId, "text_delta", delta.content);
      }
      if (delta.toolCalls) {
        for (const tc of delta.toolCalls) {
          const existing = toolBuffers.get(tc.index) ?? { args: "" };
          if (tc.id) existing.id = tc.id;
          if (tc.name) existing.name = tc.name;
          if (tc.argumentsDelta) existing.args += tc.argumentsDelta;
          toolBuffers.set(tc.index, existing);
        }
      }
      if (delta.finishReason) finishReason = delta.finishReason;
    };

    // SSE frames can straddle network chunks, so the parser keeps its own
    // leftover buffer across calls.
    let leftover = "";
    const request = this.http.stream(
      {
        baseUrl: routerUrl,
        path: "/v1/chat/completions",
        method: "POST",
        headers: {
          Accept: "text/event-stream",
          "Content-Type": "application/json",
          "x-request-id": messageId,
        },
        body,
      },
      (chunk) => {
        const combined = leftover + chunk;
        const { payloads, rest } = splitSseData(combined);
        leftover = rest;
        for (const payload of payloads) {
          const delta = parseChatCompletionChunk(payload);
          if (!delta) continue;
          applyDelta(delta);
        }
      },
    );

    const abortTimer = setInterval(() => {
      if (stream.aborted) request.cancel();
    }, 250);

    try {
      const result = await request;
      if (result.status !== 0 && result.status !== 200) {
        throw new Error(`HTTP ${result.status}: ${result.text.slice(0, 400)}`);
      }
    } finally {
      clearInterval(abortTimer);
    }

    for (const [, buffered] of toolBuffers) {
      if (!buffered.id && !buffered.name) continue;
      let args: Record<string, unknown> = {};
      if (buffered.args) {
        try {
          const parsed = JSON.parse(buffered.args);
          if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
        } catch {
          args = { _raw: buffered.args };
        }
      }
      const name = buffered.name ?? "unknown";
      toolCalls.push({
        id: buffered.id ?? `call_${toolCalls.length}_${Date.now().toString(36)}`,
        name,
        args,
        status: "pending",
        summary: this.toolSummary(name, args),
        target: this.toolTarget(name, args),
      });
    }

    assistantMessage.toolCalls = [...priorToolCalls, ...toolCalls];
    // The assistant turn is now complete: persist it before the tool loop so a
    // follow-up completion sends it back with its tool_calls, and so a crash
    // mid-tool-run does not lose the request that produced them.
    this.deps.post({
      type: "sc-message",
      conversationId: stream.conversationId,
      message: assistantMessage,
    });
    if (toolCalls.length > 0) {
      for (const tc of toolCalls) {
        this.deps.post({
          type: "sc-tool",
          conversationId: stream.conversationId,
          messageId: stream.assistantMessageId,
          toolCall: tc,
        });
        void this.mirrorEvent(messageId, "tool_call_started", tc.id, tc.name, tc.summary);
      }
    }
    if (finishReason === "stop" || toolCalls.length === 0) {
      void this.mirrorEvent(messageId, "response_complete", undefined, undefined, undefined);
    }
    void finishReason;
    void conversation;
    return { toolCalls };
  }

  /** Throttled milestone mirror to QuestionGate's event cache. */
  private maybeMirrorEvent(messageId: string, kind: string, text?: string) {
    this.eventMirrorCounter += 1;
    // Mirror every 8th delta to keep the cache small at level 1.
    if (kind === "text_delta" || kind === "thinking_delta") {
      if (this.eventMirrorCounter % 8 !== 0) return;
    }
    void this.mirrorEvent(messageId, kind, undefined, undefined, text);
  }

  private async mirrorEvent(
    messageId: string,
    kind: string,
    partID?: string,
    tool?: string,
    text?: string,
  ) {
    await this.gateRequest("POST", `/track/${encodeURIComponent(messageId)}/event`, {
      kind,
      partID,
      tool,
      text,
    }, undefined, this.gateUrl);
  }

  private toolSummary(name: string, args: Record<string, unknown>): string {
    const str = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
    switch (name) {
      case "read_file":
        return `read ${str("path")}`;
      case "write_file":
        return `write ${str("path")}`;
      case "edit_file":
        return `edit ${str("path")}`;
      case "list_dir":
        return `list ${str("path") || "."}`;
      case "search":
        return `search "${str("pattern")}"`;
      case "shell":
        return `run ${str("command")}`;
      case "plan":
        return "update plan";
      default:
        return name;
    }
  }

  // -- permissions ----------------------------------------------------------

  private toolTarget(tool: string, args: Record<string, unknown>): string {
    if (tool === "shell") return String(args.command ?? "");
    if (tool === "search") return String(args.pattern ?? "");
    if (tool === "list_dir") return String(args.path ?? ".");
    if (tool === "plan") return "*";
    return String(args.path ?? "");
  }

  private async requestPermission(opts: {
    conversation: ChatConversation;
    messageId: string;
    toolCall: ToolCallRecord;
    workspaceRoot: string;
  }): Promise<PermissionEffect> {
    const { conversation, messageId, toolCall, workspaceRoot } = opts;
    const target = this.toolTarget(toolCall.name, toolCall.args);

    // Paths outside the workspace are always denied.
    if (["read_file", "write_file", "edit_file", "list_dir"].includes(toolCall.name)) {
      const resolved = resolveWorkspacePath(this.paths, workspaceRoot, target);
      if (!resolved) {
        toolCall.status = "error";
        toolCall.error = `Path outside workspace: ${target}`;
        this.deps.post({
          type: "sc-tool",
          conversationId: conversation.id,
          messageId: `${messageId}_assistant`,
          toolCall,
        });
        return "deny";
      }
      toolCall.args = { ...toolCall.args, _resolved: resolved };
      toolCall.target = resolved;
    }

    const effect = resolvePermissionEffect(this.permissions, toolCall.name, target);
    if (effect !== "ask") {
      toolCall.status = effect === "allow" ? "approved" : "rejected";
      this.deps.post({
        type: "sc-tool",
        conversationId: conversation.id,
        messageId: `${messageId}_assistant`,
        toolCall,
      });
      return effect;
    }

    const request: PermissionRequest = {
      // Keyed by the tool-call id so the webview can resolve the inline
      // permission card without tracking a separate request id.
      id: toolCall.id,
      conversationId: conversation.id,
      messageId,
      toolCallId: toolCall.id,
      tool: toolCall.name,
      target,
      reason: this.toolSummary(toolCall.name, toolCall.args),
      requestedAt: Date.now(),
    };
    this.pendingPermissions.set(request.id, request);
    toolCall.status = "awaiting-permission";
    this.deps.post({
      type: "sc-tool",
      conversationId: conversation.id,
      messageId: `${messageId}_assistant`,
      toolCall,
    });
    this.deps.post({ type: "sc-permission", conversationId: conversation.id, request });
    this.deps.post({ type: "sc-status", status: "waiting-permission" });

    return await new Promise<PermissionEffect>((resolve) => {
      const timeout = setTimeout(() => {
        if (this.pendingPermissions.has(request.id)) {
          this.pendingPermissions.delete(request.id);
          toolCall.status = "rejected";
          this.deps.post({
            type: "sc-permission-resolved",
            conversationId: conversation.id,
            requestId: request.id,
            effect: "deny",
          });
          resolve("deny");
        }
      }, 10 * 60 * 1000);
      (request as PermissionRequest & { _resolve?: (e: PermissionEffect) => void })._resolve = (
        next: PermissionEffect,
      ) => {
        clearTimeout(timeout);
        resolve(next);
      };
    });
  }

  async replyPermission(requestId: string, effect: PermissionEffect, remember: boolean) {
    const request = this.pendingPermissions.get(requestId);
    if (!request) return;
    this.pendingPermissions.delete(requestId);

    if (remember && effect === "allow") {
      this.permissions = [
        ...this.permissions.filter(
          (rule) => !(rule.tool === request.tool && rule.pattern === "*"),
        ),
        { tool: request.tool, pattern: "*", effect: "allow" },
      ];
      this.savePermissions();
      this.deps.post({ type: "sc-init", conversations: this.conversations, currentConversationId: this.currentConversationId, mode: this.mode, model: this.model, models: this.models, permissions: this.permissions, workspaceRoot: this.deps.getWorkspaceRoot() ?? null });
    }

    this.deps.post({
      type: "sc-permission-resolved",
      conversationId: request.conversationId,
      requestId,
      effect,
    });

    const resolver = (request as PermissionRequest & { _resolve?: (e: PermissionEffect) => void })
      ._resolve;
    if (resolver) resolver(effect);
  }

  // -- tool execution -------------------------------------------------------

  private async executeToolCalls(opts: {
    conversation: ChatConversation;
    assistantMessage: ChatMessage;
    workspaceRoot: string;
    toolCalls: ToolCallRecord[];
    stream: StreamState;
  }): Promise<Array<{ toolCallId: string; content: string }>> {
    const { conversation, assistantMessage, workspaceRoot, toolCalls, stream } = opts;
    const results: Array<{ toolCallId: string; content: string }> = [];

    for (const toolCall of toolCalls) {
      if (stream.aborted) break;

      const effect = await this.requestPermission({
        conversation,
        messageId: stream.messageId,
        toolCall,
        workspaceRoot,
      });

      if (effect === "deny") {
        toolCall.status = "rejected";
        toolCall.output = "Rejected by user.";
        this.deps.post({
          type: "sc-tool",
          conversationId: conversation.id,
          messageId: assistantMessage.id,
          toolCall,
        });
        results.push({ toolCallId: toolCall.id, content: "Permission denied by user." });
        continue;
      }

      toolCall.status = "running";
      this.deps.post({
        type: "sc-tool",
        conversationId: conversation.id,
        messageId: assistantMessage.id,
        toolCall,
      });

      try {
        const output = await this.executeTool(toolCall, workspaceRoot);
        toolCall.status = "completed";
        toolCall.output = truncateOutput(output);
        void this.mirrorEvent(stream.messageId, "tool_call_completed", toolCall.id, toolCall.name, toolCall.output);
      } catch (error) {
        toolCall.status = "error";
        toolCall.error = String((error as Error)?.message ?? error);
        toolCall.output = toolCall.error;
      }

      this.deps.post({
        type: "sc-tool",
        conversationId: conversation.id,
        messageId: assistantMessage.id,
        toolCall,
      });
      results.push({
        toolCallId: toolCall.id,
        content: `${toolCall.name}: ${truncateOutput(toolCall.output ?? toolCall.error ?? "")}`,
      });
    }

    return results;
  }

  private async executeTool(toolCall: ToolCallRecord, workspaceRoot: string): Promise<string> {
    const args = toolCall.args;
    const resolvedPath =
      typeof args._resolved === "string" ? (args._resolved as string) : undefined;

    switch (toolCall.name) {
      case "read_file": {
        const target = resolvedPath ?? resolveWorkspacePath(this.paths, workspaceRoot, String(args.path ?? ""));
        if (!target) throw new Error(`Path outside workspace: ${String(args.path)}`);
        const stat = await this.fs.stat(target);
        if (!stat.isFile) throw new Error(`Not a file: ${target}`);
        const { text, truncatedBytes } = await this.fs.readSlice(target, MAX_FILE_READ_BYTES);
        return truncatedBytes > 0
          ? `${text}\n… truncated (${truncatedBytes} more bytes)`
          : text;
      }
      case "write_file": {
        const target = resolvedPath ?? resolveWorkspacePath(this.paths, workspaceRoot, String(args.path ?? ""));
        if (!target) throw new Error(`Path outside workspace: ${String(args.path)}`);
        await this.fs.writeFile(target, String(args.content ?? ""));
        return `Wrote ${displayPath(this.paths, workspaceRoot, target)} (${String(args.content ?? "").length} bytes)`;
      }
      case "edit_file": {
        const target = resolvedPath ?? resolveWorkspacePath(this.paths, workspaceRoot, String(args.path ?? ""));
        if (!target) throw new Error(`Path outside workspace: ${String(args.path)}`);
        const oldText = String(args.old ?? "");
        const newText = String(args.new ?? "");
        const current = await this.fs.readFile(target);
        if (!current.includes(oldText)) {
          throw new Error(`Exact text not found in ${displayPath(this.paths, workspaceRoot, target)}`);
        }
        const updated = current.replace(oldText, newText);
        await this.fs.writeFile(target, updated);
        return `Edited ${displayPath(this.paths, workspaceRoot, target)}`;
      }
      case "list_dir": {
        const raw = String(args.path ?? ".");
        const target = resolvedPath ?? resolveWorkspacePath(this.paths, workspaceRoot, raw);
        if (!target) throw new Error(`Path outside workspace: ${raw}`);
        const entries = await this.fs.readdir(target);
        return entries.map((entry) => `${entry.isDirectory ? "d" : "f"} ${entry.name}`).join("\n");
      }
      case "search": {
        const pattern = String(args.pattern ?? "");
        if (!pattern) throw new Error("Missing search pattern");
        const glob = typeof args.glob === "string" ? (args.glob as string) : undefined;
        const useRg = await this.hasRipgrep();
        const args2 = useRg
          ? ["--line-number", "--no-heading", "--max-count", "200", pattern, ...(glob ? ["--glob", glob] : [])]
          : ["-rn", "--max-count", "200", pattern, ...(glob ? ["--include", glob] : [])];
        const cmd = useRg ? "rg" : "grep";
        const result = await this.run(cmd, args2, workspaceRoot, SHELL_TIMEOUT_MS);
        const output = `${result.stdout}${result.stderr}`.trim();
        return output || "No matches.";
      }
      case "shell": {
        const command = String(args.command ?? "");
        if (!command) throw new Error("Missing command");
        const result = await this.run("/bin/sh", ["-c", command], workspaceRoot, SHELL_TIMEOUT_MS);
        const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
        return `exit ${result.code}\n${truncateOutput(output, MAX_SHELL_OUTPUT_CHARS)}`;
      }
      case "plan": {
        const items = Array.isArray(args.items) ? (args.items as Array<Record<string, unknown>>) : [];
        const conversation = this.conversations.find(
          (c) => c.messages.some((m) => m.toolCalls?.some((tc) => tc.id === toolCall.id)),
        );
        if (conversation) {
          conversation.plan = items.map((item, index) => ({
            id: `plan_${index}_${Math.random().toString(36).slice(2, 6)}`,
            text: String(item.text ?? ""),
            status:
              item.status === "done" || item.status === "in_progress"
                ? (item.status as PlanItem["status"])
                : "pending",
          }));
          this.deps.post({
            type: "sc-plan",
            conversationId: conversation.id,
            plan: conversation.plan,
          });
        }
        return `Recorded ${items.length} plan steps.`;
      }
      default:
        throw new Error(`Unknown tool: ${toolCall.name}`);
    }
  }

  private ripgrepAvailable: boolean | null = null;
  private async hasRipgrep(): Promise<boolean> {
    if (this.ripgrepAvailable !== null) return this.ripgrepAvailable;
    const result = await this.run("rg", ["--version"], this.paths.cwd(), 5000);
    this.ripgrepAvailable = result.code === 0;
    return this.ripgrepAvailable;
  }

  // -- changed files --------------------------------------------------------

  private async collectChangedFiles(
    workspaceRoot: string,
    conversation: ChatConversation,
  ): Promise<ChangedFile[]> {
    const files: ChangedFile[] = [];
    try {
      const status = await this.run("git", ["status", "--porcelain"], workspaceRoot, 10_000);
      if (status.code === 0 && status.stdout.trim()) {
        files.push(...parseGitStatus(status.stdout));
      }
      const numstat = await this.run("git", ["diff", "--numstat", "HEAD"], workspaceRoot, 10_000);
      if (numstat.code === 0 && numstat.stdout.trim()) {
        applyNumstat(files, numstat.stdout);
      }
    } catch (error) {
      this.deps.log("error", `git status failed: ${String(error)}`);
    }

    // Add files touched by write/edit tools this turn (covers non-git dirs).
    for (const message of conversation.messages) {
      for (const tc of message.toolCalls ?? []) {
        if (tc.name !== "write_file" && tc.name !== "edit_file") continue;
        const target =
          typeof tc.args._resolved === "string"
            ? (tc.args._resolved as string)
            : undefined;
        if (!target) continue;
        const rel = displayPath(this.paths, workspaceRoot, target);
        if (!files.some((f) => f.path === rel)) {
          files.push({ path: rel, status: "modified" });
        }
      }
    }

    // De-duplicate by path, keeping the first status seen.
    const seen = new Set<string>();
    return files.filter((f) => {
      if (seen.has(f.path)) return false;
      seen.add(f.path);
      return true;
    });
  }

  // -- file helpers ---------------------------------------------------------

  async openFile(target: string, startLine?: number, endLine?: number) {
    await this.deps.openFile(target, startLine, endLine);
  }

  async searchFiles(query: string): Promise<string[]> {
    return this.deps.searchFiles(query);
  }
}