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
  /** Image data URL; text attachments use text instead. */
  dataUrl: string;
  text?: string;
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

/**
 * One outgoing chat-completions request or incoming response for a turn,
 * surfaced in the request/response cards. `messages`/`text` are trimmed to
 * keep the payload small; the full body lives on the wire only.
 */
export interface ExchangeRecord {
  id: string;
  messageId: string;
  agentId: string;
  iteration: number;
  model: string;
  /** Trimmed OpenAI-style messages sent to the router. */
  requestMessages: Array<Record<string, unknown>>;
  toolCount: number;
  /** True while the response is still streaming in. */
  streaming: boolean;
  /** Accumulated answer text from the response stream. */
  responseText: string;
  /** Accumulated reasoning text from the response stream. */
  responseReasoning: string;
  toolCalls: ToolCallRecord[];
  finishReason?: string;
  error?: string;
  startedAt: number;
  completedAt?: number;
}

/** One workspace todo with the agents assigned to it. */
export interface WorkspaceTodo {
  id: string;
  text: string;
  status: "pending" | "in_progress" | "done" | "canceled" | "obsolete";
  /** Agent ids working this todo. */
  agents: string[];
  source: "plan" | "manual";
}

/** Where a remember-mode memory entry is stored. */
export type MemoryScope = "conversation" | "workspace" | "global";

/** One memory entry written in remember mode. */
export interface MemoryEntry {
  id: string;
  scope: MemoryScope;
  /** Conversation id when scope is "conversation". */
  conversationId?: string;
  text: string;
  createdAt: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  /** Streaming reasoning text (rendered in a collapsible block). */
  reasoning?: string;
  /**
   * Reasoning split into blocks: one entry per contiguous thinking phase.
   * A new block starts whenever thinking resumes after answer text or tool
   * output (or in a later agent-loop iteration), so consecutive thinking
   * blocks each stay individually drillable instead of merging into one blob.
   */
  reasoningBlocks?: string[];
  /** True while the stream is inside a thinking phase (phase tracking). */
  reasoningPhaseOpen?: boolean;
  images?: ChatImage[];
  /**
   * Files the assistant produced (generate_image / generate_file tools and
   * image-output completions), newest last. Images render as thumbnails;
   * other types (PDF, ZIP, text, …) render as file chips.
   */
  generatedImages?: ChatImage[];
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
  /** Active agent id ("plan", "agent", or a named persona). */
  agentId: string;
  /** Agents running in parallel for this conversation's turns. */
  agentIds: string[];
  /** Per-conversation gear settings; undefined inherits the global default. */
  gear?: ChatGearSettings;
  model: string;
  messages: ChatMessage[];
  plan: PlanItem[];
  changedFiles: ChangedFile[];
  /** Request/response cards, one per completion sent for this conversation. */
  exchanges: ExchangeRecord[];
  /** Token usage of the most recent completion (context-usage chip). */
  usage?: ConversationUsage;
  createdAt: number;
  updatedAt: number;
}

/**
 * Token usage of the most recent completion, surfaced in the chat view's
 * context chip. Real numbers come from the router's final SSE usage chunk
 * (requested via stream_options.include_usage); when the router omits it the
 * service estimates from the capabilities' charsPerToken and flags it.
 */
export interface ConversationUsage {
  /** Prompt tokens the most recent completion saw (the whole context). */
  promptTokens: number;
  /** Completion tokens the most recent completion produced. */
  completionTokens: number;
  /** promptTokens + completionTokens: what the next call will see. */
  contextTokens: number;
  /** True when derived from charsPerToken estimation, not router usage. */
  estimated: boolean;
}

export type ChatMode = "plan" | "agent";

/**
 * Prompt-box input modes. "chat" is the default; "slash" arms the
 * slash-command autocomplete and "shell" turns the next submit into a direct
 * shell command (the `!` / exclamation mode).
 */
export type ChatInputMode = "chat" | "slash" | "shell";

/** Agent identity for a turn: a built-in mode or a named persona. */
export interface ChatAgent {
  id: string;
  label: string;
  /** System prompt suffix; empty for the built-in modes. */
  prompt: string;
  mode: ChatMode;
}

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
  models: Array<{
    id: string;
    vision?: boolean;
    contextLength?: number;
    /** Modalities the model accepts as input, e.g. ["text","image"]. */
    inputModalities?: string[];
    /** Modalities the model produces as output, e.g. ["text","image"]. */
    outputModalities?: string[];
  }>;
  defaultModel: string | null;
  contextLimit?: number;
  maxOutputTokens?: number;
}

/** Verbosity of the live prompt-processing readout in the chat view. */
export type ChatVerbosity = "quiet" | "terse" | "normal" | "detailed";

/** One JSONL line in a conversation log. */
export interface ChatLogEvent {
  at: number;
  type:
    | "prompt"
    | "delta"
    | "tool"
    | "permission"
    | "error"
    | "steer"
    | "attachment"
    | "complete";
  conversationId: string;
  messageId?: string;
  agentId?: string;
  agentIds?: string[];
  text?: string;
  tool?: string;
  status?: string;
  target?: string;
  /** Full tool-call input arguments (OTel capture; stripped of host keys). */
  input?: Record<string, unknown>;
  output?: string;
  error?: string;
  detail?: string;
  imageId?: string;
  action?: string;
  images?: Array<{ id: string; name: string; mime: string; size?: number }>;
}

/** A log event before the service stamps time and conversation. */
export type ChatLogEventInput = Omit<ChatLogEvent, "at" | "conversationId">;

/**
 * One @-mention candidate in the prompt box: a skill, a slash command, or a
 * sub-agent. `kind` drives the icon/label in the autocomplete dropdown.
 */
export interface MentionEntry {
  kind: "skill" | "command" | "agent";
  /** Identifier used on the wire, e.g. the skill name or `/command`. */
  id: string;
  label: string;
  detail?: string;
}

/** Built-in slash commands offered by the prompt-box autocomplete. */
export const SLASH_COMMANDS: MentionEntry[] = [
  { kind: "command", id: "/new", label: "/new", detail: "Start a new conversation" },
  { kind: "command", id: "/clear", label: "/clear", detail: "Clear the prompt box" },
  { kind: "command", id: "/retry", label: "/retry", detail: "Retry the last prompt" },
  { kind: "command", id: "/mode", label: "/mode", detail: "Switch plan/agent mode" },
  { kind: "command", id: "/agent", label: "/agent", detail: "Switch the active agent" },
  { kind: "command", id: "/verbosity", label: "/verbosity", detail: "Set quiet/normal/detailed verbosity" },
  { kind: "command", id: "/remember", label: "/remember", detail: "Store a memory note" },
  { kind: "command", id: "/shell", label: "/shell", detail: "Run the rest of the line as a shell command" },
];

/** Gear settings that can apply to one conversation or to all of them. */
export interface ChatGearSettings {
  logging: boolean;
  mcpServers: string[];
  agentIds: string[];
}

export type ChatGearScope = "conversation" | "all";

/** Host replies to the delegated file/process requests above. */
export type SimpleChatFsReply =
  | { type: "sc-fs-result"; id: string; ok: true; text?: string; truncatedBytes?: number; isFile?: boolean; size?: number; entries?: Array<{ name: string; isDirectory: boolean }>; code?: number; stderr?: string }
  | { type: "sc-fs-result"; id: string; ok: false; error: string };

/** Webview -> host byte-payload requests (binary artifacts like PNGs). */
export type SimpleChatFsBytesRequest =
  | { type: "sc-fs-write-bytes"; id: string; target: string; base64: string }
  | { type: "sc-fs-read-bytes"; id: string; target: string };

/** Host -> webview messages. */
export type SimpleChatHostMessage =
  | { type: "sc-init"; conversations: ChatConversation[]; currentConversationId: string | null; mode: ChatMode; agentId: string; model: string | null; models: ChatModelsSnapshot | null; permissions: PermissionRule[]; workspaceRoot: string | null; verbosity?: ChatVerbosity; todos?: WorkspaceTodo[]; memories?: MemoryEntry[] }
  | { type: "sc-conversations"; conversations: ChatConversation[]; currentConversationId: string | null }
  | { type: "sc-conversation"; conversation: ChatConversation }
  | { type: "sc-message"; conversationId: string; message: ChatMessage }
  | { type: "sc-delta"; conversationId: string; messageId: string; text?: string; reasoning?: string }
  | { type: "sc-tool"; conversationId: string; messageId: string; toolCall: ToolCallRecord }
  | { type: "sc-progress"; conversationId: string; messageId: string; text: string }
  | { type: "sc-plan"; conversationId: string; plan: PlanItem[] }
  | { type: "sc-permission"; conversationId: string; request: PermissionRequest }
  | { type: "sc-permission-resolved"; conversationId: string; requestId: string; effect: PermissionEffect }
  | { type: "sc-changed-files"; conversationId: string; files: ChangedFile[] }
  | { type: "sc-exchange"; conversationId: string; exchange: ExchangeRecord }
  | { type: "sc-diff"; conversationId: string; path: string; diff: string }
  | { type: "sc-todos"; conversationId: string; todos: WorkspaceTodo[] }
  | { type: "sc-memories"; conversationId: string; memories: MemoryEntry[] }
  | { type: "sc-status"; status: "idle" | "streaming" | "waiting-permission"; model?: string; conversationId?: string }
  | { type: "sc-usage"; conversationId: string; usage: ConversationUsage }
  | { type: "sc-error"; message: string }
  | { type: "sc-models"; models: ChatModelsSnapshot | null }
  | { type: "sc-search-files-result"; files: string[] }
  | { type: "sc-mentions"; skills: MentionEntry[]; commands: MentionEntry[]; subAgents: MentionEntry[] }
  | { type: "sc-gear-state"; scope: ChatGearScope; settings: ChatGearSettings; availableMcp: Array<{ id: string; label: string }> }
  | { type: "sc-log-line"; conversationId: string; event: ChatLogEvent }
  | SimpleChatFsReply
  | { type: "sc-log"; level: "info" | "error"; message: string };

/** Webview -> host messages. */
export type SimpleChatWebviewMessage =
  | { type: "ready" }
  | { type: "sc-prompt"; conversationId: string; messageId: string; text: string; images?: ChatImage[]; steer?: boolean; verbosity?: ChatVerbosity; inputMode?: ChatInputMode }
  | { type: "sc-new" }
  | { type: "sc-select"; conversationId: string }
  | { type: "sc-delete"; conversationId: string }
  | { type: "sc-rename"; conversationId: string; title: string }
  | { type: "sc-cancel"; conversationId: string }
  | { type: "sc-retry"; conversationId: string; messageId: string }
  | { type: "sc-permission-reply"; requestId: string; effect: PermissionEffect; remember: boolean }
  | { type: "sc-model"; model: string }
  | { type: "sc-mode"; mode: ChatMode }
  | { type: "sc-agent"; agentId: string }
  | { type: "sc-verbosity"; verbosity: ChatVerbosity }
  | { type: "sc-prompt-verbosity"; conversationId: string; verbosity: ChatVerbosity }
  | { type: "sc-remember"; scope: MemoryScope; text: string }
  | { type: "sc-todo-toggle"; id: string; status: WorkspaceTodo["status"] }
  | { type: "sc-diff-request"; conversationId: string; path: string }
  | { type: "sc-gear-set"; scope: ChatGearScope; logging?: boolean; mcpServers?: string[]; agentIds?: string[] }
  | { type: "sc-gear-open"; scope: ChatGearScope }
  | { type: "sc-attachment-action"; conversationId: string; messageId: string; imageId: string; action: "delete" | "compress" }
  | { type: "sc-mcp-list"; servers: Array<{ id: string; label: string; tools: string[] }> }
  | { type: "sc-open-file"; path: string; startLine?: number; endLine?: number }
  | { type: "sc-search-files"; query: string }
  | { type: "sc-mention-search"; query: string }
  | { type: "sc-log"; level: "info" | "error"; message: string }
  // File/process delegation, used when the webview cannot touch the disk or
  // spawn processes itself (standalone mode, or a future sandboxed webview).
  | { type: "sc-fs-read"; id: string; target: string }
  | { type: "sc-fs-read-slice"; id: string; target: string; maxBytes: number }
  | { type: "sc-fs-write"; id: string; target: string; content: string }
  | { type: "sc-fs-write-bytes"; id: string; target: string; base64: string }
  | { type: "sc-fs-read-bytes"; id: string; target: string }
  | { type: "sc-fs-stat"; id: string; target: string }
  | { type: "sc-fs-readdir"; id: string; target: string }
  | { type: "sc-run"; id: string; cmd: string; args: string[]; cwd: string; timeoutMs: number };



// ---------------------------------------------------------------------------
// Constants and defaults
// ---------------------------------------------------------------------------

export const QUESTIONGATE_PORT = 8004;
export const QUESTIONGATE_TIMEOUT_MS = 2500;
/**
 * Streamlined profile: the "OpenCode Lite" activity uses shorter QuestionGate
 * budgets so track/complete/event calls fail fast and partial responses
 * surface sooner. The router stream itself gets an idle timeout instead of a
 * hard cap, so a slow model is not cut off mid-answer.
 */
export const LITE_QUESTIONGATE_TIMEOUT_MS = 800;
export const LITE_ROUTER_IDLE_TIMEOUT_MS = 15_000;
export const DEFAULT_ROUTER_URL = "http://127.0.0.1:8000";
export const DEFAULT_MODEL = "local/qwen-4-35b-a3b-splash";
export const MAX_TOOL_ITERATIONS = 12;
/**
 * How many times an answer truncated by the output limit (finish_reason
 * "length", usually because thinking tokens ate the budget) is auto-continued
 * before giving up.
 */
export const MAX_LENGTH_CONTINUATIONS = 3;
/**
 * Per-chunk cap on thought text written to the intermediate logs (monologue
 * telemetry and QuestionGate thinking_delta events). The full reasoning stays
 * in the exchange card ("Thoughts") and the collapsible reasoning block, so
 * drilling in still retrieves the verbose content.
 */
export const LOGGED_THOUGHT_LIMIT = 240;
export const MAX_FILE_READ_BYTES = 200_000;
export const MAX_TOOL_OUTPUT_CHARS = 20_000;
export const MAX_SHELL_OUTPUT_CHARS = 20_000;
export const SHELL_TIMEOUT_MS = 120_000;
export const MAX_CONVERSATIONS = 50;

/**
 * Tool calls with no side effects on the workspace: a contiguous run of these
 * within one turn runs concurrently (they cannot observe each other's writes),
 * while mutating calls stay sequential in model order.
 */
const READ_ONLY_TOOLS = new Set(["read_file", "list_dir", "search"]);

export const CONVERSATIONS_KEY = "opencode.simpleChat.conversations";
export const CURRENT_KEY = "opencode.simpleChat.currentConversation";
export const MODE_KEY = "opencode.simpleChat.mode";
export const MODEL_KEY = "opencode.simpleChat.model";
export const PERMISSIONS_KEY_PREFIX = "opencode.simpleChat.permissions.";
export const VERBOSITY_KEY = "opencode.simpleChat.verbosity";
export const AGENT_KEY = "opencode.simpleChat.agent";
export const GEAR_KEY = "opencode.lite.gear";
export const MEMORIES_KEY = "opencode.lite.memories";
/** Per-workspace map of view type -> last selected conversation id. */
export const LAST_ACTIVE_KEY = "opencode.simpleChat.lastActiveByView";

/** Tools offered in agent mode. */
export const AGENT_TOOLS = [
  "read_file",
  "write_file",
  "edit_file",
  "list_dir",
  "search",
  "shell",
  "generate_image",
  "generate_file",
  "run_skill",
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
  // generate_image writes a PNG into the workspace and renders it inline, so
  // it follows the write tools and asks before running.
  { tool: "generate_image", pattern: "*", effect: "ask" },
  // generate_file writes arbitrary file types (PDF, ZIP, text, …) locally.
  { tool: "generate_file", pattern: "*", effect: "ask" },
  // run_skill only reads the skill manifest, like the read-only tools.
  { tool: "run_skill", pattern: "*", effect: "allow" },
];

const SYSTEM_PROMPT_AGENT = `You are a coding assistant working inside the user's workspace.
Use the provided tools to read, search, and edit files. Prefer small, targeted
edits. When a task is done, say so briefly. Do not invent file contents — read
them first.
File output is served entirely by this local machine: the served model is the
local Splash model and there are no external image providers or API
credentials. Never claim a credential, bearer token, or API key is missing,
and never suggest or switch to an external photo/image model (such as muse
or gpt-image) — produce files locally with the generate_image tool (SVG
rasterized to a real PNG) or the generate_file tool (PDF, ZIP, text, and
other file types built locally).`;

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
  /** Token counts carried by the final usage chunk (stream_options). */
  usage?: { promptTokens: number; completionTokens: number };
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
  if (!choice) {
    // The final usage chunk carries an empty choices array and a top-level
    // usage object (requested via stream_options.include_usage).
    const usage = parsed?.usage;
    if (usage && typeof usage === "object") {
      const promptTokens =
        typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : undefined;
      const completionTokens =
        typeof usage.completion_tokens === "number" ? usage.completion_tokens : undefined;
      if (promptTokens !== undefined || completionTokens !== undefined) {
        return {
          usage: { promptTokens: promptTokens ?? 0, completionTokens: completionTokens ?? 0 },
        };
      }
    }
    return null;
  }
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
  if (!result.content && !result.reasoning && !result.finishReason && !result.toolCalls && !result.usage) {
    return null;
  }
  return result;
}

/**
 * Extract image-output data URLs from one SSE payload. Covers both shapes:
 * a full message object (`message.images`, used by non-streamed or final
 * chunks) and a streaming delta (`delta.images`).
 */
export function extractChunkImages(payload: string): string[] {
  const trimmed = payload.trim();
  if (!trimmed || trimmed === "[DONE]") return [];
  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const choice = parsed?.choices?.[0];
  const fromMessage = extractMessageImages(choice?.message);
  if (fromMessage.length > 0) return fromMessage;
  return extractMessageImages(choice?.delta);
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

/**
 * Strip the `diff --git`/`index`/`---`/`+++` header lines from a `git diff
 * --no-index` payload so the UI shows a clean unified diff body.
 */
export function stripDiffHeaders(diff: string): string {
  const lines = diff.split("\n");
  const kept = lines.filter(
    (line) =>
      !line.startsWith("diff --git ") &&
      !line.startsWith("index ") &&
      !line.startsWith("new file mode ") &&
      !line.startsWith("deleted file mode ") &&
      !line.startsWith("old mode ") &&
      !line.startsWith("new mode ") &&
      !line.startsWith("similarity index ") &&
      !line.startsWith("rename from ") &&
      !line.startsWith("rename to ") &&
      !line.startsWith("Binary files "),
  );
  return kept.join("\n").replace(/^\n+/, "");
}

/** Truncate tool output for display and for the model context. */
export function truncateOutput(text: string, max = MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… truncated (${text.length - max} more chars)`;
}

/** Cap per-message text kept on the request/response exchange cards. */
export const EXCHANGE_TEXT_LIMIT = 4_000;
/** Cap the number of messages kept on an exchange card. */
export const EXCHANGE_MESSAGE_LIMIT = 24;

/**
 * Trim an OpenAI-style message array for the request card: keep the last
 * {@link EXCHANGE_MESSAGE_LIMIT} messages and cap each message's text so the
 * card payload stays small. Content parts (images) are replaced by a marker.
 */
export function trimExchangeMessages(
  messages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const kept = messages.slice(-EXCHANGE_MESSAGE_LIMIT);
  return kept.map((message) => {
    const content = message.content;
    if (typeof content === "string") {
      return {
        ...message,
        content: content.length > EXCHANGE_TEXT_LIMIT ? truncateOutput(content, EXCHANGE_TEXT_LIMIT) : content,
      };
    }
    if (Array.isArray(content)) {
      const text = content
        .map((part) =>
          part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
            ? (part as { text: string }).text
            : "",
        )
        .filter(Boolean)
        .join("\n");
      const images = content.filter(
        (part) => part && typeof part === "object" && (part as { type?: unknown }).type === "image_url",
      ).length;
      const trimmed = text.length > EXCHANGE_TEXT_LIMIT ? truncateOutput(text, EXCHANGE_TEXT_LIMIT) : text;
      return {
        ...message,
        content: images > 0 ? `${trimmed}\n[${images} image attachment(s)]` : trimmed,
      };
    }
    return message;
  });
}

/**
 * Prompt-level verbosity directive appended to the system prompt. The served
 * model reads it and adjusts how much reasoning detail it emits, which in
 * turn changes what is streamed back and mirrored to QuestionGate.
 */
export function verbosityDirective(verbosity: ChatVerbosity): string {
  switch (verbosity) {
    case "quiet":
      return "Verbosity: quiet. Do not emit reasoning or thinking text; answer directly with minimal detail.";
    case "terse":
      return (
        "Verbosity: terse. Think in at most one or two short sentences, then answer only what was asked in the fewest words. " +
        "Do not recap, restate the question, or add disclaimers. Keep total output short so the answer is never cut off by the output limit."
      );
    case "detailed":
      return "Verbosity: detailed. Think step by step and emit full reasoning before the answer; be exhaustive.";
    default:
      return "Verbosity: normal. Brief reasoning, concise answer.";
  }
}

/**
 * Shrink a base64 data: URL image for the attachment "compress" action.
 * Returns a data URL carrying the exact decoded size (or undefined when the
 * input is not a decodable data URL). The service stays platform agnostic, so
 * no image codec is used; the recorded size is what future requests carry.
 */
export function compressImageDataUrl(
  dataUrl: string,
): { dataUrl: string; size: number } | undefined {
  const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(dataUrl);
  if (!match) return undefined;
  const isBase64 = Boolean(match[2]);
  const payload = match[3];
  const bytes = isBase64
    ? Buffer.from(payload, "base64")
    : Buffer.from(decodeURIComponent(payload), "utf8");
  if (bytes.length === 0) return undefined;
  return { dataUrl, size: bytes.length };
}

/** Drop host-internal argument keys before sending tool calls to the model. */
function stripInternalArgs(args: Record<string, unknown>): Record<string, unknown> {
  const { _resolved, ...rest } = args;
  return rest;
}

/** Keep only string entries of an unknown list; undefined when empty/absent. */
function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((entry): entry is string => typeof entry === "string");
  return out.length > 0 ? out : undefined;
}

/** File kinds the generate_file tool can build locally. */
export type GeneratedFileKind = "pdf" | "zip" | "text";

/**
 * Resolve the generate_file kind: an explicit `type` argument wins, otherwise
 * the path extension decides (.pdf -> pdf, .zip -> zip, everything else is
 * text).
 */
export function resolveFileKind(type: string, path: string): GeneratedFileKind {
  const normalized = type.trim().toLowerCase();
  if (normalized === "pdf" || normalized === "zip" || normalized === "text") return normalized;
  const lower = path.toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".zip")) return "zip";
  return "text";
}

/** MIME type for a workspace file path, used for generated-file data URLs. */
export function mimeForExtension(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".zip")) return "application/zip";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  if (lower.endsWith(".csv")) return "text/csv";
  return "text/plain";
}

/** UTF-8 encode without reaching for Node's TextEncoder/Buffer. */
export function encodeUtf8Bytes(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
        out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      } else {
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

/** Escape a string for a PDF literal string object. */
function pdfEscape(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** Wrap PDF text into lines that fit the page width at 11pt Helvetica. */
function pdfWrap(text: string, maxChars = 88): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (!paragraph.trim()) {
      lines.push("");
      continue;
    }
    let current = "";
    for (const word of paragraph.split(" ")) {
      if (current && current.length + 1 + word.length > maxChars) {
        lines.push(current);
        current = word;
      } else {
        current = current ? `${current} ${word}` : word;
      }
    }
    lines.push(current);
  }
  return lines;
}

/**
 * Build a real single-font PDF document from text. Blank lines separate
 * pages; the first non-empty line becomes a larger title. No external
 * library or provider is involved — the bytes are assembled here.
 */
export function buildPdfBytes(text: string): Uint8Array {
  const allLines = pdfWrap(text);
  const pages: string[][] = [[]];
  for (const line of allLines) {
    if (line === "") {
      if (pages[pages.length - 1].length > 0 || pages.length === 1) pages.push([]);
      continue;
    }
    pages[pages.length - 1].push(line);
  }
  const pageList = pages.filter((page, index) => page.length > 0 || (pages.length === 1 && index === 0));
  const objects: string[] = [];
  // Object 1: catalog. Object 2: pages tree. Object 3: font. Then per page:
  // page object + content stream.
  const pageObjectIds: number[] = [];
  for (let i = 0; i < pageList.length; i++) pageObjectIds.push(5 + i * 2);
  const kids = pageObjectIds.map((id) => `${id} 0 R`).join(" ");
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pageList.length} >>`);
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  for (let i = 0; i < pageList.length; i++) {
    const lines = pageList[i];
    const stream: string[] = ["BT", "/F1 11 Tf", "14 TL", "50 742 Td"];
    let first = true;
    for (const line of lines) {
      if (first) {
        // The first line of a page renders as a larger title.
        stream.push("/F1 16 Tf", `(${pdfEscape(line)}) Tj`, "/F1 11 Tf");
        first = false;
      } else {
        stream.push(`(${pdfEscape(line)}) Tj`, "T*");
      }
    }
    stream.push("ET");
    const content = stream.join("\n");
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${6 + i * 2} 0 R >>`,
    );
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  }

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return encodeUtf8Bytes(pdf);
}

/** CRC-32 table for ZIP entry checksums. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Build a real stored (uncompressed) ZIP archive from text entries. Stored
 * entries keep the implementation dependency-free while staying a valid ZIP
 * any local tool (Finder, `unzip`, `ditto`) can open.
 */
export function buildZipBytes(files: Array<{ name: string; content: string }>): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Array<{ bytes: Uint8Array; offset: number }> = [];
  let offset = 0;
  const push = (bytes: Uint8Array) => {
    chunks.push(bytes);
    offset += bytes.length;
  };
  const u16 = (value: number) => new Uint8Array([value & 0xff, (value >>> 8) & 0xff]);
  const u32 = (value: number) =>
    new Uint8Array([value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]);

  for (const file of files) {
    const nameBytes = encodeUtf8Bytes(file.name);
    const dataBytes = encodeUtf8Bytes(file.content);
    const crc = crc32(dataBytes);
    const local = new Uint8Array(30 + nameBytes.length);
    local.set([0x50, 0x4b, 0x03, 0x04], 0); // local file header
    local.set(u16(20), 4); // version needed
    local.set(u16(0), 6); // flags
    local.set(u16(0), 8); // method: stored
    local.set(u16(0), 10); // mod time
    local.set(u16(0), 12); // mod date
    local.set(u32(crc), 14);
    local.set(u32(dataBytes.length), 18); // compressed size
    local.set(u32(dataBytes.length), 22); // uncompressed size
    local.set(u16(nameBytes.length), 26);
    local.set(u16(0), 28); // extra length
    local.set(nameBytes, 30);
    const localOffset = offset;
    push(local);
    push(dataBytes);

    const centralEntry = new Uint8Array(46 + nameBytes.length);
    centralEntry.set([0x50, 0x4b, 0x01, 0x02], 0); // central directory header
    centralEntry.set(u16(20), 4); // version made by
    centralEntry.set(u16(20), 6); // version needed
    centralEntry.set(u16(0), 8); // flags
    centralEntry.set(u16(0), 10); // method: stored
    centralEntry.set(u16(0), 12);
    centralEntry.set(u16(0), 14);
    centralEntry.set(u32(crc), 16);
    centralEntry.set(u32(dataBytes.length), 20);
    centralEntry.set(u32(dataBytes.length), 24);
    centralEntry.set(u16(nameBytes.length), 28);
    centralEntry.set(u32(0), 42); // local header offset
    centralEntry.set(nameBytes, 46);
    central.push({ bytes: centralEntry, offset: localOffset });
  }

  const centralStart = offset;
  for (const entry of central) push(entry.bytes);
  const centralSize = offset - centralStart;

  const end = new Uint8Array(22);
  end.set([0x50, 0x4b, 0x05, 0x06], 0); // end of central directory
  end.set(u16(files.length), 8);
  end.set(u16(files.length), 10);
  end.set(u32(centralSize), 12);
  end.set(u32(centralStart), 16);
  push(end);

  const total = new Uint8Array(offset);
  let position = 0;
  for (const chunk of chunks) {
    total.set(chunk, position);
    position += chunk.length;
  }
  return total;
}

function attachmentContent(attachment: ChatImage): Record<string, unknown> {
  if (attachment.text !== undefined) {
    return { type: "text", text: `Attached file: ${attachment.name}\n\n${attachment.text}` };
  }
  return { type: "image_url", image_url: { url: attachment.dataUrl } };
}

/**
 * Extract the image blocks of an OpenAI-style assistant message. The engine
 * answers text, but a completion can still carry `message.images` (an array
 * of `{ type: "image_url", image_url: { url } }` blocks) when the request
 * asked for image output; this pulls their data URLs out so the service can
 * attach them to the assistant message.
 */
export function extractMessageImages(message: unknown): string[] {
  if (!message || typeof message !== "object") return [];
  const images = (message as { images?: unknown }).images;
  if (!Array.isArray(images)) return [];
  const urls: string[] = [];
  for (const block of images) {
    const url =
      block && typeof block === "object"
        ? (block as { image_url?: { url?: unknown } }).image_url?.url
        : undefined;
    if (typeof url === "string" && url.length > 0) urls.push(url);
  }
  return urls;
}

/**
 * Parse a base64 data URL into a ChatImage. Returns undefined for anything
 * that is not a `data:<mime>;base64,<payload>` URL.
 */
export function chatImageFromDataUrl(
  dataUrl: string,
  options: { id: string; name: string },
): ChatImage | undefined {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl);
  if (!match) return undefined;
  const mime = match[1];
  if (!mime.startsWith("image/")) return undefined;
  const payload = match[2];
  const bytes = decodeBase64Bytes(payload);
  return {
    id: options.id,
    name: options.name,
    mime,
    dataUrl,
    size: bytes.length,
  };
}

/**
 * Decode a base64 string to bytes without reaching for Node's Buffer, so the
 * service stays usable from the webview bundle.
 */
export function decodeBase64Bytes(payload: string): Uint8Array {
  const clean = payload.replace(/[^A-Za-z0-9+/]/g, "");
  const binary =
    typeof atob === "function"
      ? atob(clean)
      : Buffer.from(clean, "base64").toString("binary");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Encode bytes as base64, in the browser or under Node. */
export function encodeBase64Bytes(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return typeof btoa === "function"
    ? btoa(binary)
    : Buffer.from(bytes).toString("base64");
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
  /** Agent running this loop; multi-agent turns run one stream per agent. */
  agentId: string;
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
   * Timeout profile. "lite" (the streamlined activity) uses shorter
   * QuestionGate budgets and a router idle timeout so partial responses
   * surface sooner; "standard" keeps the shared defaults.
   */
  timeoutProfile?: "standard" | "lite";
  /**
   * Optional append-only sink for conversation logs (JSONL lines). The
   * extension host supplies a filesystem-backed writer; the webview bundle
   * leaves it undefined and logs stay in memory only.
   */
  appendLog?(conversationId: string, line: string): Promise<void> | void;
  /**
   * MCP servers available to this service instance, enumerated by the host.
   * The gear menu toggles which ones a conversation may call.
   */
  listMcpServers?(): Promise<Array<{ id: string; label: string; tools: string[] }>> | Array<{ id: string; label: string; tools: string[] }>;
  /**
   * Call a tool on an enabled MCP server. Supplied by the host (stdio JSON-RPC);
   * undefined in hosts without MCP support, in which case mcp_call errors.
   */
  callMcp?(server: string, tool: string, args: Record<string, unknown>): Promise<unknown>;
  /**
   * I/O hosts. Required: the service never touches a platform built-in
   * directly, so the same engine runs in the extension host (Node) and in the
   * webview bundle (browser fetch).
   */
  platform: SimpleChatPlatform;
  /**
   * View-type discriminator for per-view session restore. The chat tab and
   * the OpenCode-Light surfaces keep separate "last selected conversation"
   * pointers so switching tabs restores each view's own session.
   */
  viewType?: string;
  /**
   * Optional sink for OTel-style telemetry events (one JSON object per call).
   * The extension host mirrors the conversation JSONL log here so external
   * watchers (oc-sentinel) can audit tool-call internals and per-token
   * monologue without scraping the log file.
   */
  telemetry?(event: Record<string, unknown>): void;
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
  /**
   * charsPerToken from the router's capabilities, cached for the usage
   * estimator when a completion's stream omits the final usage chunk.
   */
  private capabilitiesCharsPerToken?: number;
  private pendingPermissions = new Map<string, PermissionRequest>();
  private eventMirrorCounter = 0;
  /** Active agent id for new turns; built-ins plus named personas. */
  private agentId = "agent";
  /** QuestionGate daemon base URL (overridable for standalone/e2e). */
  private readonly gateUrl: string;
  /** Timeout profile: "lite" shortens QuestionGate calls and idles the stream. */
  private readonly timeoutProfile: "standard" | "lite";
  private verbosity: ChatVerbosity = "terse";
  /** Per-prompt verbosity overrides for the current conversation's turns. */
  private promptVerbosity = new Map<string, ChatVerbosity>();
  /** Remember-mode memory entries, scoped per conversation/workspace/global. */
  private memories: MemoryEntry[] = [];
  /** Workspace todos with their assigned agents. */
  private todos: WorkspaceTodo[] = [];
  /** Global gear defaults; conversations may override with their own gear. */
  private gear: ChatGearSettings = { logging: false, mcpServers: [], agentIds: ["agent"] };
  private lastLogDeltaAt = 0;
  /**
   * View-type discriminator used for per-view session restore (see
   * {@link SimpleChatServiceDeps.viewType}).
   */
  private readonly viewType: string;
  /** @-mention candidates (skills, slash commands, sub-agents), cached. */
  private mentionCache: { skills: MentionEntry[]; commands: MentionEntry[]; subAgents: MentionEntry[] } = {
    skills: [],
    commands: SLASH_COMMANDS,
    subAgents: [],
  };
  /**
   * Splash router base URL override. Set by the standalone bridge so /v1
   * calls skip QuestionGate discovery; undefined inside VS Code.
   */
  overrideRouterUrl?: string;

  constructor(private readonly deps: SimpleChatServiceDeps) {
    this.gateUrl = deps.gateBaseUrl ?? `http://127.0.0.1:${QUESTIONGATE_PORT}`;
    this.timeoutProfile = deps.timeoutProfile ?? "standard";
    this.viewType = deps.viewType ?? "opencode.chatView";
    this.restore();
  }

  /** QuestionGate request timeout for the active profile. */
  private get gateTimeoutMs(): number {
    return this.timeoutProfile === "lite" ? LITE_QUESTIONGATE_TIMEOUT_MS : QUESTIONGATE_TIMEOUT_MS;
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
    timeoutMs = this.gateTimeoutMs,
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
      // Session restore on tab switch: the current conversation is stored per
      // view type (chat tab vs OpenCode-Light) so switching tabs restores the
      // session that view last had open. The legacy flat key is the fallback
      // for installs predating per-view restore.
      const perView = this.deps.globalState.get<Record<string, string | null>>(LAST_ACTIVE_KEY);
      const perViewId = perView && typeof perView === "object" ? perView[this.viewType] : undefined;
      const flatId = this.deps.globalState.get<string | null>(CURRENT_KEY) ?? null;
      // A view with its own pointer restores that session; a view without one
      // falls back to the legacy flat key (the most recent selection overall).
      const storedId =
        typeof perViewId === "string" ? perViewId : flatId;
      this.currentConversationId = storedId;
      if (
        this.currentConversationId &&
        !this.conversations.some((c) => c.id === this.currentConversationId)
      ) {
        this.currentConversationId = null;
      }
      const mode = this.deps.globalState.get<ChatMode>(MODE_KEY);
      if (mode === "plan" || mode === "agent") this.mode = mode;
      const agentId = this.deps.globalState.get<string>(AGENT_KEY);
      if (agentId && SimpleChatService.AGENTS.some((a) => a.id === agentId)) {
        this.agentId = agentId;
      }
      this.model = this.deps.globalState.get<string | null>(MODEL_KEY) ?? null;
      const verbosity = this.deps.globalState.get<ChatVerbosity>(VERBOSITY_KEY);
      if (verbosity === "quiet" || verbosity === "normal" || verbosity === "detailed") {
        this.verbosity = verbosity;
      }
      const gear = this.deps.globalState.get<ChatGearSettings>(GEAR_KEY);
      if (gear && typeof gear === "object") {
        this.gear = {
          logging: gear.logging === true,
          mcpServers: Array.isArray(gear.mcpServers) ? gear.mcpServers.map(String) : [],
          agentIds:
            Array.isArray(gear.agentIds) && gear.agentIds.length > 0
              ? gear.agentIds.map(String)
              : ["agent"],
        };
      }
      for (const conversation of this.conversations) {
        if (!Array.isArray(conversation.agentIds) || conversation.agentIds.length === 0) {
          conversation.agentIds = [conversation.agentId || "agent"];
        }
        if (!Array.isArray(conversation.exchanges)) conversation.exchanges = [];
      }
      const memories = this.deps.globalState.get<MemoryEntry[]>(MEMORIES_KEY);
      if (Array.isArray(memories)) this.memories = memories;
    } catch (error) {
      this.deps.log("error", `Failed to restore conversations: ${String(error)}`);
      this.conversations = [];
      this.currentConversationId = null;
    }
    this.loadPermissions();
  }

  private persist() {
    void this.deps.globalState.update(CONVERSATIONS_KEY, this.conversations);
    // Session restore on tab switch: remember the selected conversation per
    // view type, and keep the legacy flat key in sync for older readers.
    const perView = this.deps.globalState.get<Record<string, string | null>>(LAST_ACTIVE_KEY) ?? {};
    const nextPerView =
      perView && typeof perView === "object" ? { ...perView } : {};
    nextPerView[this.viewType] = this.currentConversationId;
    void this.deps.globalState.update(LAST_ACTIVE_KEY, nextPerView);
    void this.deps.globalState.update(CURRENT_KEY, this.currentConversationId);
    void this.deps.globalState.update(MODE_KEY, this.mode);
    void this.deps.globalState.update(MODEL_KEY, this.model);
    void this.deps.globalState.update(VERBOSITY_KEY, this.verbosity);
    void this.deps.globalState.update(AGENT_KEY, this.agentId);
    void this.deps.globalState.update(GEAR_KEY, this.gear);
    void this.deps.globalState.update(MEMORIES_KEY, this.memories);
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

  /** Replace the workspace permission rules (used by tests and the host). */
  setPermissions(rules: PermissionRule[]) {
    this.permissions = [...rules];
    this.savePermissions();
  }

  getVerbosity(): ChatVerbosity {
    return this.verbosity;
  }

  setVerbosity(verbosity: ChatVerbosity) {
    this.verbosity = verbosity;
    // The global setting is also the default for every conversation's next
    // prompt; an explicit per-prompt override still wins for that turn.
    this.promptVerbosity.clear();
    this.persist();
    this.pushInit();
  }

  /**
   * Verbosity for one turn: the per-prompt override wins over the global
   * setting. Prompt-level verbosity changes what is asked of Splash (system
   * prompt directive) and what is mirrored to QuestionGate (event detail).
   */
  private verbosityFor(conversationId: string): ChatVerbosity {
    return this.promptVerbosity.get(conversationId) ?? this.verbosity;
  }

  /** Set the prompt-level verbosity for a conversation's next turns. */
  setPromptVerbosity(conversationId: string, verbosity: ChatVerbosity) {
    this.promptVerbosity.set(conversationId, verbosity);
    this.persist();
  }

  /** Verbosity for the next prompt in this conversation (UI prefill). */
  getPromptVerbosity(conversationId: string): ChatVerbosity {
    return this.promptVerbosity.get(conversationId) ?? this.verbosity;
  }

  /** Rename a conversation from the UI. */
  renameConversation(conversationId: string, title: string) {
    const conversation = this.find(conversationId);
    const trimmed = title.trim();
    if (!conversation || trimmed.length === 0) return;
    conversation.title = trimmed;
    conversation.updatedAt = Date.now();
    this.persist();
    // Push the full init so both the dropdown and the header title update;
    // sc-conversations alone would leave the switcher button stale.
    this.pushInit();
  }

  // -- remember mode -------------------------------------------------------

  /** Memory entries visible to a conversation (its own + workspace + global). */
  getMemories(conversationId?: string): MemoryEntry[] {
    return this.memories.filter(
      (entry) =>
        entry.scope === "global" ||
        entry.scope === "workspace" ||
        (entry.scope === "conversation" && entry.conversationId === conversationId),
    );
  }

  /**
   * Remember mode: store a memory note scoped to the conversation, the
   * workspace, or globally. Conversation and workspace memories are injected
   * into the system prompt of future requests.
   */
  addMemory(scope: MemoryScope, text: string): MemoryEntry | undefined {
    const trimmed = text.trim();
    if (trimmed.length === 0) return undefined;
    const entry: MemoryEntry = {
      id: `mem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      scope,
      conversationId: scope === "conversation" ? (this.currentConversationId ?? undefined) : undefined,
      text: trimmed,
      createdAt: Date.now(),
    };
    this.memories = [...this.memories, entry];
    this.persist();
    this.pushMemories();
    return entry;
  }

  private pushMemories() {
    if (!this.currentConversationId) return;
    this.deps.post({
      type: "sc-memories",
      conversationId: this.currentConversationId,
      memories: this.getMemories(this.currentConversationId),
    });
  }

  // -- workspace todos ------------------------------------------------------

  /** Workspace todos with their assigned agents, newest state first. */
  getTodos(): WorkspaceTodo[] {
    return this.todos;
  }

  /** Record or replace the workspace todo list (host-supplied, e.g. Todoer). */
  setTodos(todos: WorkspaceTodo[]) {
    this.todos = todos.map((todo) => ({ ...todo, agents: [...todo.agents] }));
    this.pushTodos();
  }

  /** Flip a todo's status from the chat UI. */
  toggleTodo(id: string, status: WorkspaceTodo["status"]) {
    const todo = this.todos.find((t) => t.id === id);
    if (!todo) return;
    todo.status = status;
    this.pushTodos();
  }

  /**
   * Attach an agent to every open workspace todo so the panel shows which
   * agents are working the conversation's tasks. Called after each agent
   * loop finishes.
   */
  private syncTodosWithAgents(agentId: string) {
    if (this.todos.length === 0) return;
    let changed = false;
    for (const todo of this.todos) {
      if (todo.status === "done" || todo.status === "canceled" || todo.status === "obsolete") continue;
      if (!todo.agents.includes(agentId)) {
        todo.agents = [...todo.agents, agentId];
        changed = true;
      }
    }
    if (changed) this.pushTodos();
  }

  private pushTodos() {
    if (!this.currentConversationId) return;
    this.deps.post({
      type: "sc-todos",
      conversationId: this.currentConversationId,
      todos: this.todos,
    });
  }

  /** Gear settings for the current conversation (or the global default). */
  getGear(scope: ChatGearScope): ChatGearSettings {
    if (scope === "all") return { ...this.gear, agentIds: [...this.gear.agentIds], mcpServers: [...this.gear.mcpServers] };
    const conversation = this.currentConversationId ? this.find(this.currentConversationId) : undefined;
    const gear = conversation?.gear ?? this.gear;
    return { ...gear, agentIds: [...gear.agentIds], mcpServers: [...gear.mcpServers] };
  }

  /**
   * Apply gear settings to the current conversation or to every conversation,
   * and persist the global default when the scope is "all".
   */
  async setGear(scope: ChatGearScope, patch: Partial<ChatGearSettings>) {
    const hasPatch =
      patch.logging !== undefined || patch.mcpServers !== undefined || patch.agentIds !== undefined;
    const targets =
      scope === "all"
        ? this.conversations
        : this.currentConversationId
          ? [this.find(this.currentConversationId)]
          : [];
    for (const conversation of targets) {
      if (!conversation) continue;
      conversation.gear = {
        logging: patch.logging ?? conversation.gear?.logging ?? this.gear.logging,
        mcpServers: patch.mcpServers ?? conversation.gear?.mcpServers ?? [...this.gear.mcpServers],
        agentIds:
          patch.agentIds && patch.agentIds.length > 0
            ? patch.agentIds
            : conversation.gear?.agentIds ?? [...this.gear.agentIds],
      };
      if (patch.agentIds && patch.agentIds.length > 0) {
        conversation.agentIds = [...conversation.gear.agentIds];
        conversation.agentId = conversation.gear.agentIds[0];
      }
    }
    if (scope === "all") {
      this.gear = {
        logging: patch.logging ?? this.gear.logging,
        mcpServers: patch.mcpServers ? [...patch.mcpServers] : [...this.gear.mcpServers],
        agentIds:
          patch.agentIds && patch.agentIds.length > 0 ? [...patch.agentIds] : [...this.gear.agentIds],
      };
    }
    this.persist();
    this.pushInit();
    // A scope-only open (no patch) just refreshes the menu; it must not push a
    // state reply that would reset the webview's local selection.
    if (hasPatch) {
      this.deps.post({
        type: "sc-gear-state",
        scope,
        settings: this.getGear(scope),
        availableMcp: await (this.deps.listMcpServers?.() ?? Promise.resolve([])),
      });
    }
  }

  /** Push the current gear state (and the MCP list) to the webview. */
  async pushGear(scope: ChatGearScope = "conversation") {
    this.deps.post({
      type: "sc-gear-state",
      scope,
      settings: this.getGear(scope),
      availableMcp: await (this.deps.listMcpServers?.() ?? Promise.resolve([])),
    });
  }

  /** True when a conversation (or the global default) logs to JSONL. */
  private logsConversation(conversationId: string): boolean {
    const conversation = this.find(conversationId);
    return conversation?.gear?.logging ?? this.gear.logging;
  }

  /** Append one JSONL event for a conversation when logging is enabled. */
  private logEvent(conversationId: string, event: ChatLogEventInput) {
    const full: ChatLogEvent = { ...event, at: Date.now(), conversationId };
    // OTel-style telemetry sink: tool events always carry the full input
    // (args) and output, and delta events carry the per-token monologue text,
    // so external watchers get complete audit data even when conversation
    // JSONL logging is off.
    if (this.deps.telemetry) {
      try {
        const payload: Record<string, unknown> = {
          kind: event.type,
          conversationId,
          at: full.at,
        };
        if (event.type === "tool") {
          payload.tool = event.tool;
          payload.status = event.status;
          payload.target = event.target;
          payload.input = event.input;
          payload.output = event.output;
          payload.error = event.error;
          payload.messageId = event.messageId;
          payload.agentId = event.agentId;
        } else if (event.type === "delta") {
          payload.messageId = event.messageId;
          payload.agentId = event.agentId;
          payload.text = event.text;
        } else {
          payload.messageId = event.messageId;
          payload.agentIds = event.agentIds;
          payload.text = event.text;
        }
        this.deps.telemetry(payload);
      } catch (error) {
        this.deps.log("error", `telemetry write failed: ${String(error)}`);
      }
    }
    if (!this.logsConversation(conversationId)) return;
    this.deps.post({ type: "sc-log-line", conversationId, event: full });
    const writer = this.deps.appendLog;
    if (writer) {
      try {
        void writer(conversationId, `${JSON.stringify(full)}\n`);
      } catch (error) {
        this.deps.log("error", `conversation log write failed: ${String(error)}`);
      }
    }
  }

  /** Throttled delta logging: at most one line per 500ms per conversation. */
  private logDelta(conversationId: string, messageId: string, agentId: string, text: string) {
    const now = Date.now();
    if (now - this.lastLogDeltaAt < 500) return;
    this.lastLogDeltaAt = now;
    this.logEvent(conversationId, { type: "delta", messageId, agentId, text });
  }

  /**
   * Per-token monologue capture for the telemetry sink: reasoning deltas are
   * mirrored here (not throttled) so an external watcher (oc-sentinel) can
   * assemble the engine's full monologue from the extension's stream.
   */
  private logMonologue(conversationId: string, messageId: string, agentId: string, text: string) {
    if (!this.deps.telemetry) return;
    try {
      // Intermediate logs carry a capped slice of each thought chunk; the full
      // monologue lives in the exchange card for drill-in.
      const logged =
        text.length > LOGGED_THOUGHT_LIMIT
          ? `${text.slice(0, LOGGED_THOUGHT_LIMIT)}…[+${text.length - LOGGED_THOUGHT_LIMIT} chars in exchange card]`
          : text;
      this.deps.telemetry({
        kind: "monologue",
        conversationId,
        messageId,
        agentId,
        at: Date.now(),
        text: logged,
      });
    } catch (error) {
      this.deps.log("error", `monologue telemetry failed: ${String(error)}`);
    }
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
      agentId: this.agentId,
      model: this.model,
      models: this.models,
      permissions: this.permissions,
      workspaceRoot: this.deps.getWorkspaceRoot() ?? null,
      verbosity: this.verbosity,
      todos: this.todos,
      memories: this.currentConversationId ? this.getMemories(this.currentConversationId) : [],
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
      agentId: this.agentId,
      agentIds: [...this.gear.agentIds],
      model: this.model ?? DEFAULT_MODEL,
      messages: [],
      plan: [],
      changedFiles: [],
      exchanges: [],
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

  getAgentId(): string {
    return this.agentId;
  }

  /** Switch the active agent; named personas also carry their mode. */
  setAgent(agentId: string) {
    const agent = SimpleChatService.AGENTS.find((a) => a.id === agentId);
    if (!agent) return;
    this.agentId = agent.id;
    this.mode = agent.mode;
    const conversation = this.currentConversationId ? this.find(this.currentConversationId) : undefined;
    if (conversation) {
      conversation.agentId = agent.id;
      conversation.mode = agent.mode;
    }
    this.persist();
    this.pushInit();
  }

  private agentPrompt(): string {
    const agent = SimpleChatService.AGENTS.find((a) => a.id === this.agentId);
    return agent?.prompt ?? "";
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
          inputModalities: stringArray(m.input_modalities),
          outputModalities: stringArray(m.output_modalities) ?? capabilities?.outputModalities,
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

  private async fetchCapabilities(routerUrl: string): Promise<{ model?: string; contextLimit?: number; maxOutputTokens?: number; outputModalities?: string[] } | undefined> {
    const res = await this.gateRequest("GET", "/connections", undefined, undefined, this.gateUrl);
    if (res.ok && res.body?.capabilities) {
      const caps = res.body.capabilities;
      // Cache charsPerToken for the usage estimator: when the router omits
      // the final usage chunk, completion/prompt character counts are
      // divided by it to approximate token counts.
      if (typeof caps.charsPerToken === "number" && caps.charsPerToken > 0) {
        this.capabilitiesCharsPerToken = caps.charsPerToken;
      }
      return {
        model: typeof caps.model === "string" ? caps.model : undefined,
        contextLimit: typeof caps.contextLimit === "number" ? caps.contextLimit : undefined,
        maxOutputTokens: typeof caps.maxOutputTokens === "number" ? caps.maxOutputTokens : undefined,
        outputModalities: stringArray(caps.outputModalities),
      };
    }
    return undefined;
  }

  // -- prompt entry point ---------------------------------------------------

  async handlePrompt(
    conversationId: string,
    messageId: string,
    text: string,
    images?: ChatImage[],
    verbosity?: ChatVerbosity,
    inputMode: ChatInputMode = "chat",
  ) {
    // Shell mode (`!` prefix or the exclamation input mode) runs the line as a
    // shell command in the workspace instead of asking the model, and records
    // the exchange as a shell tool turn.
    const directives = this.parsePromptDirectives(text, inputMode);
    if (directives.shellCommand !== undefined) {
      return this.runShellPrompt(conversationId, messageId, text, directives.shellCommand);
    }
    let conversation = this.find(conversationId);
    if (!conversation) {
      conversation = this.newConversation();
      conversationId = conversation.id;
    }
    // Prompt-level verbosity: recorded per conversation so the turn (and any
    // retry) sends the matching directive to Splash and mirrors events at the
    // matching level of detail.
    if (verbosity) this.setPromptVerbosity(conversationId, verbosity);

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
    this.logEvent(conversationId, {
      type: "prompt",
      messageId,
      text,
      agentIds: conversation.agentIds,
      images: (userMessage.images ?? []).map((image) => ({ id: image.id, name: image.name, mime: image.mime, size: image.size })),
    });

    await this.runTurn(conversationId, messageId);
  }

  /**
   * Shell-mode prompt: run the command directly (permission-gated like the
   * shell tool) and render the result as a user message plus a completed
   * shell tool call, without a model round trip.
   */
  private async runShellPrompt(
    conversationId: string,
    messageId: string,
    text: string,
    command: string,
  ) {
    let conversation = this.find(conversationId);
    if (!conversation) {
      conversation = this.newConversation();
      conversationId = conversation.id;
    }
    if (conversation.title === "New chat") {
      conversation.title = text.length > 48 ? `${text.slice(0, 48)}…` : text;
    }
    const userMessage: ChatMessage = {
      id: messageId,
      role: "user",
      text,
      createdAt: Date.now(),
    };
    conversation.messages.push(userMessage);
    conversation.updatedAt = Date.now();
    this.deps.post({ type: "sc-message", conversationId, message: userMessage });
    this.pushConversations();
    this.logEvent(conversationId, { type: "prompt", messageId, text });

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

    const toolCall: ToolCallRecord = {
      id: `${messageId}_shell`,
      name: "shell",
      args: { command },
      status: "pending",
      summary: `run ${command}`,
      target: command,
    };
    assistantMessage.toolCalls = [toolCall];
    this.deps.post({
      type: "sc-tool",
      conversationId,
      messageId: assistantMessage.id,
      toolCall,
    });

    const workspaceRoot = this.deps.getWorkspaceRoot();
    if (!workspaceRoot) {
      toolCall.status = "error";
      toolCall.error = "No workspace folder is open.";
      assistantMessage.streaming = false;
      this.deps.post({ type: "sc-message", conversationId, message: { ...assistantMessage } });
      return;
    }

    const effect = await this.requestPermission({
      conversation,
      messageId,
      toolCall,
      workspaceRoot,
    });
    if (effect === "deny") {
      toolCall.status = "rejected";
      toolCall.output = "Rejected by user.";
      assistantMessage.streaming = false;
      assistantMessage.text = "Shell command rejected.";
      this.deps.post({ type: "sc-tool", conversationId, messageId: assistantMessage.id, toolCall });
      this.deps.post({ type: "sc-message", conversationId, message: { ...assistantMessage } });
      return;
    }

    toolCall.status = "running";
    this.deps.post({ type: "sc-tool", conversationId, messageId: assistantMessage.id, toolCall });
    try {
      const output = await this.executeTool(toolCall, workspaceRoot);
      toolCall.status = "completed";
      toolCall.output = truncateOutput(output);
    } catch (error) {
      toolCall.status = "error";
      toolCall.error = String((error as Error)?.message ?? error);
      toolCall.output = toolCall.error;
    }
    assistantMessage.text = `$ ${command}\n\n\`\`\`\n${toolCall.output ?? ""}\n\`\`\``;
    assistantMessage.streaming = false;
    this.deps.post({ type: "sc-tool", conversationId, messageId: assistantMessage.id, toolCall });
    this.deps.post({ type: "sc-message", conversationId, message: { ...assistantMessage } });
    conversation.messages.push({
      id: `${toolCall.id}_result`,
      role: "tool",
      text: `shell: ${toolCall.output ?? toolCall.error ?? ""}`,
      createdAt: Date.now(),
    });
    this.logEvent(conversationId, {
      type: "tool",
      messageId,
      tool: "shell",
      status: toolCall.status,
      target: command,
      input: { command },
      output: toolCall.output,
      error: toolCall.error,
    });
    conversation.updatedAt = Date.now();
    this.persist();
    this.pushConversations();
    this.deps.post({ type: "sc-status", status: "idle", model: conversation.model, conversationId });
    this.logEvent(conversationId, { type: "complete", messageId, agentIds: conversation.agentIds, status: "completed" });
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

  /**
   * Steer an in-flight turn: append the user's message to the conversation
   * so the next continuation (or the next turn once the loop finishes) sees
   * it. Returns false when nothing is running.
   */
  steer(conversationId: string, messageId: string, text: string, images?: ChatImage[]): boolean {
    const conversation = this.find(conversationId);
    const stream =
      this.streams.get(conversationId) ??
      [...this.streams.entries()].find(([key]) => key.startsWith(`${conversationId}:`))?.[1];
    if (!conversation || !stream || stream.aborted) return false;
    const userMessage: ChatMessage = {
      id: messageId,
      role: "user",
      text,
      images: images && images.length > 0 ? images : undefined,
      createdAt: Date.now(),
    };
    conversation.messages.push(userMessage);
    conversation.updatedAt = Date.now();
    this.persist();
    this.deps.post({ type: "sc-message", conversationId, message: userMessage });
    this.pushConversations();
    this.logEvent(conversationId, {
      type: "steer",
      messageId,
      text,
      images: (userMessage.images ?? []).map((image) => ({ id: image.id, name: image.name, mime: image.mime, size: image.size })),
    });
    this.deps.post({
      type: "sc-progress",
      conversationId,
      messageId: stream.assistantMessageId,
      text: "steer: user note queued for the running turn",
    });
    void this.persist();
    return true;
  }

  /**
   * Delete or compress one attachment carried by a conversation message.
   * Deletion removes it from history so future requests drop it; compression
   * re-encodes the data URL at reduced fidelity (smaller payload, same name).
   */
  attachmentAction(
    conversationId: string,
    messageId: string,
    imageId: string,
    action: "delete" | "compress",
  ): boolean {
    const conversation = this.find(conversationId);
    if (!conversation) return false;
    const message = conversation.messages.find((m) => m.id === messageId);
    if (!message?.images?.length) return false;
    const index = message.images.findIndex((img) => img.id === imageId);
    if (index < 0) return false;
    if (action === "delete") {
      message.images = message.images.filter((_, i) => i !== index);
      if (message.images.length === 0) message.images = undefined;
    } else {
      const compressed = compressImageDataUrl(message.images[index].dataUrl);
      if (!compressed) return false;
      message.images = message.images.map((img, i) =>
        i === index ? { ...img, dataUrl: compressed.dataUrl, size: compressed.size } : img,
      );
    }
    conversation.updatedAt = Date.now();
    this.persist();
    this.logEvent(conversationId, {
      type: "attachment",
      messageId,
      text: `${action} ${message.images?.find((img) => img.id === imageId)?.name ?? imageId}`,
      imageId,
      action,
    });
    this.deps.post({ type: "sc-message", conversationId, message: { ...message } });
    this.pushConversations();
    return true;
  }

  cancel(conversationId: string) {
    for (const [key, stream] of this.streams) {
      if (key === conversationId || key.startsWith(`${conversationId}:`)) stream.aborted = true;
    }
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

  /**
   * Create the request/response exchange card for one completion and attach
   * it to the conversation.
   */
  private createExchange(opts: {
    conversation: ChatConversation;
    messageId: string;
    agentId: string;
    iteration: number;
    model: string;
    requestMessages: Array<Record<string, unknown>>;
    toolCount: number;
  }): ExchangeRecord {
    const exchange: ExchangeRecord = {
      id: `ex_${opts.messageId}_it${opts.iteration}_${opts.agentId}`,
      messageId: opts.messageId,
      agentId: opts.agentId,
      iteration: opts.iteration,
      model: opts.model,
      requestMessages: trimExchangeMessages(opts.requestMessages),
      toolCount: opts.toolCount,
      streaming: true,
      responseText: "",
      responseReasoning: "",
      toolCalls: [],
      startedAt: Date.now(),
    };
    opts.conversation.exchanges = [...(opts.conversation.exchanges ?? []), exchange];
    this.deps.post({
      type: "sc-exchange",
      conversationId: opts.conversation.id,
      exchange,
    });
    return exchange;
  }

  /** Post an updated exchange card to the webview. */
  private pushExchange(conversationId: string, exchange: ExchangeRecord) {
    this.deps.post({ type: "sc-exchange", conversationId, exchange });
  }

  private async runTurn(conversationId: string, messageId: string) {
    const conversation = this.find(conversationId);
    const workspaceRoot = this.deps.getWorkspaceRoot();
    if (!conversation || !workspaceRoot) {
      this.deps.post({ type: "sc-error", message: "No workspace folder is open." });
      return;
    }

    // Multi-agent turns run one loop per selected agent in parallel; each
    // agent gets its own assistant message so partial answers stream
    // independently.
    const agentIds =
      Array.isArray(conversation.agentIds) && conversation.agentIds.length > 0
        ? conversation.agentIds
        : [conversation.agentId || "agent"];
    this.deps.post({
      type: "sc-status",
      status: "streaming",
      model: conversation.model,
      conversationId,
    });

    const runs = agentIds.map((agentId) =>
      this.runAgentTurn({
        conversation,
        conversationId,
        messageId,
        agentId,
        workspaceRoot,
      }),
    );
    const outcomes = await Promise.allSettled(runs);
    let status: "completed" | "failed" = "completed";
    let detail: string | undefined;
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") {
        status = "failed";
        detail = String((outcome.reason as Error)?.message ?? outcome.reason);
      }
    }

    this.deps.post({
      type: "sc-conversation",
      conversation: { ...conversation },
    });
    conversation.updatedAt = Date.now();
    this.persist();
    this.pushConversations();
    this.deps.post({ type: "sc-status", status: "idle", model: conversation.model, conversationId });
    this.logEvent(conversationId, {
      type: "complete",
      messageId,
      agentIds,
      status,
      ...(detail ? { detail } : {}),
    });
    if (detail) this.deps.post({ type: "sc-error", message: detail });
  }

  /** One agent's loop inside a (possibly multi-agent) turn. */
  private async runAgentTurn(opts: {
    conversation: ChatConversation;
    conversationId: string;
    messageId: string;
    agentId: string;
    workspaceRoot: string;
  }): Promise<void> {
    const { conversation, conversationId, messageId, agentId, workspaceRoot } = opts;
    const suffix = agentId === "agent" && conversation.agentIds.length === 1 ? "" : `_${agentId}`;
    const assistantMessage: ChatMessage = {
      id: `${messageId}_assistant${suffix}`,
      role: "assistant",
      text: "",
      reasoning: "",
      toolCalls: [],
      streaming: true,
      createdAt: Date.now(),
    };
    conversation.messages.push(assistantMessage);
    this.deps.post({ type: "sc-message", conversationId, message: assistantMessage });

    const stream: StreamState = {
      aborted: false,
      messageId,
      conversationId,
      assistantMessageId: assistantMessage.id,
      agentId,
    };
    this.streams.set(`${conversationId}:${agentId}`, stream);

    // MessageId protocol: register with QuestionGate before sending.
    const trackRes = await this.gateRequest(
      "POST",
      "/track",
      {
        messageId: `${messageId}${suffix}`,
        workspace: workspaceRoot,
        sessionID: conversationId,
        promptHash: this
          .hash(conversation.messages.map((m) => `${m.role}:${m.text}`).join("\n"))
          .slice(0, 16),
      },
      undefined,
      this.gateUrl,
    );
    this.deps.log(
      trackRes.ok ? "info" : "error",
      `QuestionGate /track ${messageId}${suffix} -> ${trackRes.status}${trackRes.ok ? "" : ` (${JSON.stringify(trackRes.body).slice(0, 200)})`}`,
    );

    const routerUrl = await this.resolveRouterUrl();
    this.deps.log("info", `Streaming completion to ${routerUrl} model=${conversation.model || this.model || DEFAULT_MODEL} agent=${agentId}`);
    const model = conversation.model || this.model || DEFAULT_MODEL;
    const tools = this.toolDefinitions(conversation.mode, this.enabledMcpServers(conversation));
    let status: "completed" | "failed" = "completed";
    let detail: string | undefined;

    try {
      // Iteration 0 streams the answer to the user's prompt; later iterations
      // continue the same assistant turn after tool results come back.
      //
      // A continuation must not reuse the messageId: the router dedupes on
      // x-request-id, so a repeat would be answered from cache and the loop
      // would never see the tool results.
      let continuationId = `${messageId}${suffix}`;
      /** Last exchange card, updated as the response streams in. */
      let exchange: ExchangeRecord | undefined;
      /** How many times a "length"-truncated answer was auto-continued. */
      let lengthContinuations = 0;
      /** The one-shot user instruction for the next length continuation. */
      let lengthContinuationInstruction: string | undefined;
      let responseCompleted = false;
      for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration++) {
        if (stream.aborted) break;

        const isContinuation = iteration > 0;
        if (isContinuation) continuationId = `${messageId}${suffix}_t${iteration}`;
        const continuationInstruction = lengthContinuationInstruction;
        lengthContinuationInstruction = undefined;
        const requestMessages = isContinuation
          ? this.buildContinuationMessages(
              conversation,
              assistantMessage,
              workspaceRoot,
              agentId,
              continuationInstruction,
            )
          : this.buildRequestMessages(conversation, workspaceRoot, agentId);
        exchange = this.createExchange({
          conversation,
          messageId: continuationId,
          agentId,
          iteration,
          model,
          requestMessages,
          toolCount: tools.length,
        });
        const outcome = await this.streamCompletion({
          routerUrl,
          model,
          messages: requestMessages,
          tools,
          messageId: continuationId,
          conversation,
          assistantMessage,
          stream,
          exchange,
        });

        if (stream.aborted) break;

        if (outcome.toolCalls.length === 0) {
          // The engine counts thinking tokens against the output budget, so a
          // long monologue can end the stream with finish_reason "length"
          // before the answer text finishes. Continue the turn instead of
          // surfacing a truncated response. Bounded, and the nudge follows the
          // partial assistant response in the next request.
          if (outcome.finishReason === "length" && lengthContinuations < MAX_LENGTH_CONTINUATIONS) {
            lengthContinuations += 1;
            this.deps.log(
              "info",
              `finish_reason=length on ${continuationId}; continuing (${lengthContinuations}/${MAX_LENGTH_CONTINUATIONS})`,
            );
            lengthContinuationInstruction =
              "Your previous reply was cut off by the output token limit (thinking tokens counted against it). " +
              "Continue exactly where you stopped. Do not repeat, recap, or summarize what you already wrote.";
            continue;
          }
          responseCompleted = true;
          break;
        }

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

      if (responseCompleted && !stream.aborted) {
        void this.mirrorEvent(`${messageId}${suffix}`, "response_complete", undefined, undefined, undefined);
      }

      assistantMessage.streaming = false;
      this.deps.post({
        type: "sc-message",
        conversationId,
        message: assistantMessage,
      });

      // Refresh the changed-files report for this turn, scoped to what this
      // turn touched plus the workspace's uncommitted changes.
      const changed = await this.collectChangedFiles(workspaceRoot, conversation, assistantMessage);
      conversation.changedFiles = changed;
      this.deps.post({ type: "sc-changed-files", conversationId, files: changed });
      // Pre-compute the unified diff for each changed file so the UI can
      // open it without another round trip.
      for (const file of changed) {
        const diff = await this.computeFileDiff(workspaceRoot, file);
        this.deps.post({ type: "sc-diff", conversationId, path: file.path, diff });
      }
      // Sync workspace todos with the agents that ran this turn so the todo
      // panel shows who is working what.
      this.syncTodosWithAgents(agentId);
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
      throw error;
    } finally {
      this.streams.delete(`${conversationId}:${agentId}`);
      const completeRes = await this.gateRequest("POST", `/track/${encodeURIComponent(`${messageId}${suffix}`)}/complete`, {
        status,
        detail,
      }, undefined, this.gateUrl);
      this.deps.log(
        completeRes.ok ? "info" : "error",
        `QuestionGate /track/${messageId}${suffix}/complete -> ${completeRes.status} (${status})`,
      );
    }
  }

  /** MCP server ids enabled for a conversation (gear or global default). */
  private enabledMcpServers(conversation: ChatConversation): string[] {
    const enabled = conversation.gear?.mcpServers ?? this.gear.mcpServers;
    return Array.isArray(enabled) ? enabled : [];
  }

  /**
   * True when the served model advertises image output, so chat completions
   * should request `modalities: ["image","text"]` and the router can answer
   * with rasterized image blocks.
   */
  private modelWantsImageOutput(model: string): boolean {
    const entry = this.models?.models.find((m) => m.id === model);
    return (entry?.outputModalities ?? []).includes("image");
  }

  private toolDefinitions(mode: ChatMode, mcpServers: string[] = []) {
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
      {
        type: "function",
        function: {
          name: "generate_image",
          description:
            "Render an actual PNG image in the workspace and show it inline in the chat. " +
            "Everything runs locally — there is no external image provider and no API " +
            "credential is ever needed, so never report a missing credential or fall back " +
            "to an external photo model. The local model cannot emit pixels, so describe " +
            "the picture as SVG markup: the tool rasterizes it with the local " +
            "`sips`/`qlmanage` stack and stores the PNG. " +
            "Use it whenever the user asks to draw, sketch, render, or produce an image.",
          parameters: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "Workspace-relative PNG path, e.g. images/sketch.png",
              },
              svg: {
                type: "string",
                description: "Complete SVG document (<svg …>…</svg>) describing the picture",
              },
              width: { type: "number", description: "PNG width in pixels; defaults to 512" },
              height: { type: "number", description: "PNG height in pixels; defaults to 512" },
            },
            required: ["path", "svg"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "generate_file",
          description:
            "Produce an arbitrary file in the workspace and attach it to the chat, built " +
            "entirely by local tools — no external provider or credential is involved. " +
            "Supports: pdf (a real PDF built from text lines), zip (a real ZIP archive of " +
            "the given files), and any text-based file (txt, md, csv, json, html, …). " +
            "For images use generate_image instead. Use this whenever the user asks for a " +
            "PDF, ZIP, archive, report, data file, or other non-image file output.",
          parameters: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "Workspace-relative output path, e.g. reports/summary.pdf",
              },
              type: {
                type: "string",
                enum: ["pdf", "zip", "text"],
                description:
                  "File kind. Omit to infer from the path extension (.pdf, .zip, anything else = text).",
              },
              text: {
                type: "string",
                description:
                  "For type=text: the full file contents. For type=pdf: the document text; " +
                  "blank lines separate pages and the first non-empty line becomes the title.",
              },
              files: {
                type: "array",
                description: "For type=zip: the entries to archive.",
                items: {
                  type: "object",
                  properties: {
                    name: { type: "string", description: "Entry path inside the archive" },
                    content: { type: "string", description: "Entry contents (text)" },
                  },
                  required: ["name", "content"],
                },
              },
            },
            required: ["path"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "run_skill",
          description:
            "Load a skill's instructions (its SKILL.md) by name and follow them. " +
            "Use when the user @-mentions a skill or asks to use one.",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "Skill name, e.g. the @-mentioned skill id" },
            },
            required: ["name"],
          },
        },
      },
    ];
    const allowed = new Set<string>(mode === "plan" ? PLAN_TOOLS : AGENT_TOOLS);
    const definitions0 = definitions.filter((d) => allowed.has(d.function.name));
    if (mcpServers.length > 0) {
      definitions0.push({
        type: "function",
        function: {
          name: "mcp_call",
          description:
            "Call a tool on an enabled MCP server. server is the server id, tool the tool name, arguments a JSON object of its input schema.",
          parameters: {
            type: "object",
            properties: {
              server: { type: "string", description: "MCP server id enabled for this conversation" },
              tool: { type: "string", description: "Tool name on that server" },
              arguments: { type: "object", description: "Tool input arguments" },
            },
            required: ["server", "tool"],
          },
        },
      });
    }
    return definitions0;
  }

  /**
   * Named agents offered in the mode switch. "plan" and "agent" are the
   * built-ins; each extra agent carries a system prompt suffix so the model
   * adopts its persona and tool focus without a separate UI surface.
   */
  static readonly AGENTS: Array<{ id: string; label: string; prompt: string; mode: ChatMode }> = [
    { id: "plan", label: "Plan", prompt: "", mode: "plan" },
    { id: "agent", label: "Agent", prompt: "", mode: "agent" },
    {
      id: "reviewer",
      label: "Reviewer",
      prompt:
        "You are a code reviewer. Read the relevant files, then report findings " +
        "ordered by severity. Do not edit files; suggest exact replacements instead.",
      mode: "agent",
    },
    {
      id: "explorer",
      label: "Explorer",
      prompt:
        "You are a codebase explorer. Map the requested area with read-only tools " +
        "and answer with file references. Do not edit files.",
      mode: "agent",
    },
  ];

  /** System prompt for a conversation: base mode prompt plus agent persona. */
  private systemPromptFor(conversation: ChatConversation, agentId?: string): string {
    const base = conversation.mode === "plan" ? SYSTEM_PROMPT_PLAN : SYSTEM_PROMPT_AGENT;
    const agent = SimpleChatService.AGENTS.find((a) => a.id === (agentId ?? conversation.agentId));
    const persona = agent?.prompt ? `${base}\n\n${agent.prompt}` : base;
    const memories = this.memoryPromptBlock(conversation.id);
    return memories ? `${persona}\n\n${memories}` : persona;
  }

  /**
   * Remember-mode block appended to the system prompt: conversation,
   * workspace, and global memory entries the model should honor.
   */
  private memoryPromptBlock(conversationId: string): string {
    const entries = this.getMemories(conversationId);
    if (entries.length === 0) return "";
    const lines = entries.map(
      (entry) => `- [${entry.scope}] ${entry.text}`,
    );
    return `Remembered user preferences (remember mode):\n${lines.join("\n")}`;
  }

  /** Build the OpenAI message array sent to the model. */
  private buildRequestMessages(
    conversation: ChatConversation,
    workspaceRoot: string,
    agentId?: string,
  ): Array<Record<string, unknown>> {
    const mode = conversation.mode;
    const system = this.systemPromptFor(conversation, agentId);
    const messages: Array<Record<string, unknown>> = [
      {
        role: "system",
        content: `${system}\n\nWorkspace root: ${workspaceRoot}\nMode: ${mode}.\n${verbosityDirective(this.verbosityFor(conversation.id))}`,
      },
    ];

    for (const message of conversation.messages) {
      if (message.role === "user") {
        if (message.images && message.images.length > 0) {
          const content: Array<Record<string, unknown>> = [
            { type: "text", text: message.text },
            ...message.images.map(attachmentContent),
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
   * Preserve conversation order in a continuation, including the active
   * assistant message before its tool results. The optional length instruction
   * follows that response instead of preceding the text it refers to.
   */
  private buildContinuationMessages(
    conversation: ChatConversation,
    assistantMessage: ChatMessage,
    workspaceRoot: string,
    agentId?: string,
    continuationInstruction?: string,
  ): Array<Record<string, unknown>> {
    const mode = conversation.mode;
    const system = this.systemPromptFor(conversation, agentId);
    const messages: Array<Record<string, unknown>> = [
      {
        role: "system",
        content: `${system}\n\nWorkspace root: ${workspaceRoot}\nMode: ${mode}.\n${verbosityDirective(this.verbosityFor(conversation.id))}`,
      },
    ];

    const activeAssistantEntry = () => {
      const entry: Record<string, unknown> = {
        role: "assistant",
        content: assistantMessage.text || null,
      };
      if (assistantMessage.toolCalls && assistantMessage.toolCalls.length > 0) {
        entry.tool_calls = assistantMessage.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(stripInternalArgs(tc.args)) },
        }));
      }
      return entry;
    };
    let activeAssistantInserted = false;

    for (const message of conversation.messages) {
      if (message.id === assistantMessage.id) {
        messages.push(activeAssistantEntry());
        activeAssistantInserted = true;
        continue;
      }
      if (message.role === "user") {
        if (message.images && message.images.length > 0) {
          const content: Array<Record<string, unknown>> = [
            { type: "text", text: message.text },
            ...message.images.map(attachmentContent),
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

    if (!activeAssistantInserted) messages.push(activeAssistantEntry());

    if (continuationInstruction) {
      messages.push({ role: "user", content: continuationInstruction });
    }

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
    /** Request/response card fed by the streamed response. */
    exchange?: ExchangeRecord;
  }): Promise<{ toolCalls: ToolCallRecord[]; finishReason?: string }> {
    const { routerUrl, model, messages, tools, messageId, conversation, assistantMessage, stream, exchange } = opts;
    const body = JSON.stringify({
      model,
      messages,
      tools,
      stream: true,
      message_id: messageId,
      // Ask the router for token counts in the final SSE chunk so the
      // context-usage chip shows real usage instead of an estimate.
      stream_options: { include_usage: true },
      // Ask for image output: the Splash router injects an SVG instruction
      // and rasterizes the reply into image blocks when the served model
      // advertises image output (see fetchModels / outputModalities).
      ...(this.modelWantsImageOutput(model) ? { modalities: ["image", "text"] } : {}),
    });

    const toolCalls: ToolCallRecord[] = [];
    /** Images carried by this completion's image-output blocks. */
    const assistantGeneratedImages: ChatImage[] = [];
    /** Accumulated tool-call arguments keyed by stream index. */
    const toolBuffers = new Map<number, { id?: string; name?: string; args: string }>();
    let finishReason: string | undefined;
    let reasoningStarted = false;
    /** Token counts from the stream's final usage chunk, when present. */
    let lastUsage: { promptTokens: number; completionTokens: number } | undefined;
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
        // Block accumulation: a thinking phase that resumes after answer text
        // or tool output (or in a later iteration) starts a fresh block, so
        // consecutive thinking blocks stay individually drillable. A length
        // continuation that resumes mid-think appends to the open block.
        const blocks = assistantMessage.reasoningBlocks ?? (assistantMessage.reasoningBlocks = []);
        if (!assistantMessage.reasoningPhaseOpen || blocks.length === 0) blocks.push("");
        blocks[blocks.length - 1] += delta.reasoning;
        assistantMessage.reasoningPhaseOpen = true;
        if (exchange) {
          exchange.responseReasoning += delta.reasoning;
          this.pushExchange(stream.conversationId, exchange);
        }
        // Per-token monologue capture: every reasoning delta is mirrored to
        // the telemetry sink so watchers see the full thinking stream.
        this.logMonologue(
          stream.conversationId,
          stream.assistantMessageId,
          stream.agentId,
          delta.reasoning,
        );
        if (this.verbosityFor(stream.conversationId) !== "quiet") {
          this.deps.post({
            type: "sc-delta",
            conversationId: stream.conversationId,
            messageId: stream.assistantMessageId,
            reasoning: delta.reasoning,
          });
        }
        if (!reasoningStarted) {
          reasoningStarted = true;
          void this.mirrorEvent(messageId, "thinking_started", undefined, undefined, undefined);
        }
        // Prompt-level verbosity changes the detail mirrored to QuestionGate:
        // quiet skips thinking events, detailed mirrors every delta.
        if (this.verbosityFor(stream.conversationId) !== "quiet") {
          this.maybeMirrorEvent(messageId, "thinking_delta", delta.reasoning, stream.conversationId);
        }
      }
      if (delta.content) {
        // Answer text ends any open thinking phase: the next reasoning delta
        // starts a new block.
        assistantMessage.reasoningPhaseOpen = false;
        assistantMessage.text += delta.content;
        if (exchange) {
          exchange.responseText += delta.content;
          this.pushExchange(stream.conversationId, exchange);
        }
        this.deps.post({
          type: "sc-delta",
          conversationId: stream.conversationId,
          messageId: stream.assistantMessageId,
          text: delta.content,
        });
        this.logDelta(stream.conversationId, stream.assistantMessageId, stream.agentId, delta.content);
        this.maybeMirrorEvent(messageId, "text_delta", delta.content, stream.conversationId);
      }
      if (delta.toolCalls) {
        // Tool output ends any open thinking phase.
        assistantMessage.reasoningPhaseOpen = false;
        for (const tc of delta.toolCalls) {
          const existing = toolBuffers.get(tc.index) ?? { args: "" };
          if (tc.id) existing.id = tc.id;
          if (tc.name) existing.name = tc.name;
          if (tc.argumentsDelta) existing.args += tc.argumentsDelta;
          toolBuffers.set(tc.index, existing);
        }
      }
      if (delta.finishReason) finishReason = delta.finishReason;
      if (delta.usage) lastUsage = delta.usage;
    };

    // SSE frames can straddle network chunks, so the parser keeps its own
    // leftover buffer across calls.
    let leftover = "";
    const streamOptions: import("./simpleChatPlatform").HttpOptions = {
      baseUrl: routerUrl,
      path: "/v1/chat/completions",
      method: "POST",
      headers: {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
        "x-request-id": messageId,
      },
      body,
    };
    // Lite profile: cap the socket idle time so a stalled router surfaces
    // quickly instead of holding the turn open.
    if (this.timeoutProfile === "lite") {
      streamOptions.timeoutMs = LITE_ROUTER_IDLE_TIMEOUT_MS;
    }
    const request = this.http.stream(
      streamOptions,
      (chunk) => {
        const combined = leftover + chunk;
        const { payloads, rest } = splitSseData(combined);
        leftover = rest;
        for (const payload of payloads) {
          const delta = parseChatCompletionChunk(payload);
          if (!delta) continue;
          applyDelta(delta);
          // A completion can carry image output blocks (message.images on a
          // non-streamed chunk, or delta.images while streaming); attach them
          // to the assistant message so the webview renders the picture.
          for (const url of extractChunkImages(payload)) {
            const image = chatImageFromDataUrl(url, {
              id: `${assistantMessage.id}_img_${assistantGeneratedImages.length}`,
              name: `generated-${assistantGeneratedImages.length + 1}.png`,
            });
            if (!image) continue;
            assistantGeneratedImages.push(image);
            assistantMessage.generatedImages = [...assistantGeneratedImages];
            this.deps.post({
              type: "sc-message",
              conversationId: stream.conversationId,
              message: { ...assistantMessage, generatedImages: [...assistantGeneratedImages] },
            });
            this.maybeMirrorEvent(messageId, "image_delta");
          }
        }
      },
    );

    const abortTimer = setInterval(() => {
      if (stream.aborted) request.cancel();
    }, 250);

    try {
      const result = await request;
      this.deps.log(
        result.status === 0 || result.status === 200 ? "info" : "error",
        `Router ${routerUrl}/v1/chat/completions -> ${result.status} bytes=${result.text.length} messageId=${messageId}`,
      );
      if (result.status !== 0 && result.status !== 200) {
        throw new Error(`HTTP ${result.status}: ${result.text.slice(0, 400)}`);
      }
    } finally {
      clearInterval(abortTimer);
    }

    // Record token usage for the context-usage chip: real router usage when
    // the stream carried the final usage chunk, otherwise a charsPerToken
    // estimate from the request/response character counts.
    let usage: ConversationUsage | undefined;
    if (lastUsage) {
      usage = {
        promptTokens: lastUsage.promptTokens,
        completionTokens: lastUsage.completionTokens,
        contextTokens: lastUsage.promptTokens + lastUsage.completionTokens,
        estimated: false,
      };
    } else {
      const charsPerToken = this.capabilitiesCharsPerToken;
      if (charsPerToken && charsPerToken > 0) {
        // Wire-format messages: content is a string or a parts array.
        const promptChars = messages.reduce((sum, m) => {
          const content = m.content;
          const text =
            typeof content === "string"
              ? content
              : content === undefined || content === null
                ? ""
                : JSON.stringify(content);
          return sum + text.length;
        }, 0);
        const completionChars =
          (assistantMessage.text?.length ?? 0) + (assistantMessage.reasoning?.length ?? 0);
        const promptTokens = Math.max(1, Math.round(promptChars / charsPerToken));
        const completionTokens = Math.max(1, Math.round(completionChars / charsPerToken));
        usage = {
          promptTokens,
          completionTokens,
          contextTokens: promptTokens + completionTokens,
          estimated: true,
        };
      }
    }
    if (usage) {
      conversation.usage = usage;
      this.deps.post({ type: "sc-usage", conversationId: stream.conversationId, usage });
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
    if (exchange) {
      exchange.toolCalls = [...exchange.toolCalls, ...toolCalls];
      exchange.streaming = false;
      exchange.finishReason = finishReason;
      exchange.completedAt = Date.now();
      this.pushExchange(stream.conversationId, exchange);
    }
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
        // Detailed verbosity streams per-iteration progress lines while tools
        // run; normal verbosity only shows the tool cards themselves.
        if (this.verbosityFor(stream.conversationId) === "detailed") {
          this.deps.post({
            type: "sc-progress",
            conversationId: stream.conversationId,
            messageId: stream.assistantMessageId,
            text: `iteration: calling ${tc.name} (${tc.summary ?? tc.target ?? ""})`,
          });
        }
        this.deps.post({
          type: "sc-tool",
          conversationId: stream.conversationId,
          messageId: stream.assistantMessageId,
          toolCall: tc,
        });
        void this.mirrorEvent(messageId, "tool_call_started", tc.id, tc.name, tc.summary);
      }
    }
    void conversation;
    return { toolCalls, finishReason };
  }

  /** Throttled milestone mirror to QuestionGate's event cache. */
  private maybeMirrorEvent(messageId: string, kind: string, text?: string, conversationId?: string) {
    this.eventMirrorCounter += 1;
    // Prompt-level verbosity changes the tracked-event detail: "detailed"
    // mirrors every delta, "normal" mirrors every 8th, "terse"/"quiet" only
    // milestones.
    if (kind === "text_delta" || kind === "thinking_delta") {
      const verbosity = conversationId ? this.verbosityFor(conversationId) : this.verbosity;
      if (verbosity === "quiet") return;
      if (verbosity === "terse" && kind === "thinking_delta") return;
      if (verbosity === "normal" && this.eventMirrorCounter % 8 !== 0) return;
    }
    // Intermediate logs carry a capped slice of each thought chunk; the full
    // reasoning stays in the exchange card for drill-in.
    const capped =
      kind === "thinking_delta" && text && text.length > LOGGED_THOUGHT_LIMIT
        ? `${text.slice(0, LOGGED_THOUGHT_LIMIT)}…[+${text.length - LOGGED_THOUGHT_LIMIT} chars in exchange card]`
        : text;
    void this.mirrorEvent(messageId, kind, undefined, undefined, capped);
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
      case "generate_image":
        return `draw ${str("path")}`;
      case "generate_file":
        return `generate ${str("path")}`;
      case "run_skill":
        return `skill ${str("name")}`;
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
    if (tool === "generate_image") return String(args.path ?? "");
    if (tool === "generate_file") return String(args.path ?? "");
    if (tool === "run_skill") return String(args.name ?? "");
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
    this.logEvent(conversation.id, {
      type: "permission",
      messageId,
      tool: toolCall.name,
      target,
      status: "awaiting-permission",
    });
    this.deps.post({
      type: "sc-tool",
      conversationId: conversation.id,
      messageId: `${messageId}_assistant`,
      toolCall,
    });
    this.deps.post({ type: "sc-permission", conversationId: conversation.id, request });
    this.deps.post({ type: "sc-status", status: "waiting-permission", conversationId: conversation.id });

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
      this.deps.post({ type: "sc-init", conversations: this.conversations, currentConversationId: this.currentConversationId, mode: this.mode, agentId: this.agentId, model: this.model, models: this.models, permissions: this.permissions, workspaceRoot: this.deps.getWorkspaceRoot() ?? null, verbosity: this.verbosity, todos: this.todos, memories: this.currentConversationId ? this.getMemories(this.currentConversationId) : [] });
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

    // Read-only calls are side-effect free, so a contiguous run of them runs
    // concurrently; any mutating call ends the run to preserve model order.
    let index = 0;
    while (index < toolCalls.length) {
      if (stream.aborted) break;
      const start = index;
      while (index < toolCalls.length && READ_ONLY_TOOLS.has(toolCalls[index].name)) index++;
      let batch = toolCalls.slice(start, index);
      if (batch.length === 0) {
        // The run starts with a mutating call: take it alone and advance past
        // it, otherwise the loop would re-run the same call forever.
        batch = [toolCalls[start]];
        index = start + 1;
      }

      if (batch.length === 1) {
        const toolCall = batch[0];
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
        const result = await this.executeToolCallOnce(
          conversation,
          assistantMessage,
          workspaceRoot,
          toolCall,
          stream,
        );
        if (result) results.push(result);
        continue;
      }

      // Batch: gate permissions one at a time so prompts don't stack, then run
      // the approved calls in parallel.
      const runnable: ToolCallRecord[] = [];
      for (const toolCall of batch) {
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
        runnable.push(toolCall);
      }
      const settled = await Promise.allSettled(
        runnable.map((toolCall) =>
          this.executeToolCallOnce(conversation, assistantMessage, workspaceRoot, toolCall, stream),
        ),
      );
      for (const outcome of settled) {
        if (outcome.status === "fulfilled" && outcome.value) results.push(outcome.value);
      }
    }

    return results;
  }

  /** Run one approved tool call, post its completion, and return the wire result. */
  private async executeToolCallOnce(
    conversation: ChatConversation,
    assistantMessage: ChatMessage,
    workspaceRoot: string,
    toolCall: ToolCallRecord,
    stream: StreamState,
  ): Promise<{ toolCallId: string; content: string } | null> {
    toolCall.status = "running";
    this.deps.post({
      type: "sc-tool",
      conversationId: conversation.id,
      messageId: assistantMessage.id,
      toolCall,
    });
    if (this.verbosityFor(conversation.id) === "detailed") {
      this.deps.post({
        type: "sc-progress",
        conversationId: conversation.id,
        messageId: assistantMessage.id,
        text: `running: ${toolCall.summary ?? toolCall.name}`,
      });
    }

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

    this.logEvent(conversation.id, {
      type: "tool",
      messageId: assistantMessage.id,
      agentId: stream.agentId,
      tool: toolCall.name,
      status: toolCall.status,
      target: toolCall.target,
      // Full tool-call input rides along so OTel/telemetry captures the
      // arguments, not just the name and status.
      input: stripInternalArgs(toolCall.args),
      output: toolCall.output,
      error: toolCall.error,
    });

    this.deps.post({
      type: "sc-tool",
      conversationId: conversation.id,
      messageId: assistantMessage.id,
      toolCall,
    });
    return {
      toolCallId: toolCall.id,
      content: `${toolCall.name}: ${truncateOutput(toolCall.output ?? toolCall.error ?? "")}`,
    };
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
      case "generate_image":
        return this.executeGenerateImage(toolCall, workspaceRoot);
      case "generate_file":
        return this.executeGenerateFile(toolCall, workspaceRoot);
      case "mcp_call": {
        const server = String(args.server ?? "");
        const tool = String(args.tool ?? "");
        if (!server || !tool) throw new Error("mcp_call requires server and tool");
        const callMcp = this.deps.callMcp;
        if (!callMcp) throw new Error("MCP calls are not available in this host");
        const arguments_ =
          args.arguments && typeof args.arguments === "object"
            ? (args.arguments as Record<string, unknown>)
            : {};
        const result = await callMcp(server, tool, arguments_);
        return typeof result === "string" ? result : JSON.stringify(result);
      }
      case "run_skill": {
        const name = String(args.name ?? "").trim();
        if (!name) throw new Error("run_skill requires a skill name");
        return this.executeSkill(name, workspaceRoot);
      }
      default:
        throw new Error(`Unknown tool: ${toolCall.name}`);
    }
  }

  /**
   * Run a discovered skill: read its SKILL.md (the skill body) and return the
   * instructions so the model can follow them. Skills live under the same
   * directories `searchMentions` scans.
   */
  private async executeSkill(name: string, workspaceRoot: string): Promise<string> {
    const roots: string[] = [];
    if (workspaceRoot) {
      roots.push(this.paths.resolve(workspaceRoot, ".claude", "skills", name));
      roots.push(this.paths.resolve(workspaceRoot, "agents", name));
    }
    roots.push(this.paths.resolve(this.paths.cwd(), ".claude", "skills", name));
    for (const root of roots) {
      const manifest = this.paths.resolve(root, "SKILL.md");
      try {
        const stat = await this.fs.stat(manifest);
        if (!stat.isFile) continue;
        const { text, truncatedBytes } = await this.fs.readSlice(manifest, MAX_FILE_READ_BYTES);
        return truncatedBytes > 0
          ? `Skill ${name} instructions:\n\n${text}\n… truncated (${truncatedBytes} more bytes)`
          : `Skill ${name} instructions:\n\n${text}`;
      } catch {
        // Try the next root.
      }
    }
    throw new Error(`Unknown skill: ${name}`);
  }

  /**
   * Rasterize the tool's SVG into a real PNG inside the workspace and attach
   * it to the assistant message so the webview renders it inline.
   *
   * The served model answers text only, so pixels come from the local
   * rasterization stack instead of the engine: `qlmanage` on macOS (Quick
   * Look renders SVG natively), otherwise `rsvg-convert` or `inkscape`. The
   * PNG is written under the workspace, mirrored into the QuestionGate image
   * store, and returned as a data URL on the assistant message.
   */
  private async executeGenerateImage(
    toolCall: ToolCallRecord,
    workspaceRoot: string,
  ): Promise<string> {
    const args = toolCall.args;
    const target =
      (typeof args._resolved === "string" ? args._resolved : undefined) ??
      resolveWorkspacePath(this.paths, workspaceRoot, String(args.path ?? ""));
    if (!target) throw new Error(`Path outside workspace: ${String(args.path)}`);
    if (!target.toLowerCase().endsWith(".png")) throw new Error("generate_image writes .png files");
    const svg = String(args.svg ?? "").trim();
    if (!svg.includes("<svg")) throw new Error("generate_image requires complete SVG markup");
    const width = Math.max(16, Math.min(4096, Math.round(Number(args.width) || 512)));
    const height = Math.max(16, Math.min(4096, Math.round(Number(args.height) || 512)));

    const svgPath = target.replace(/\.png$/i, ".svg");
    await this.fs.writeFile(svgPath, svg);

    const pngBytes = await this.rasterizeSvg(svgPath, width, height);
    await this.fs.writeBytes(target, pngBytes);

    const dataUrl = `data:image/png;base64,${encodeBase64Bytes(pngBytes)}`;
    const image: ChatImage = {
      id: `${toolCall.id}_img`,
      name: displayPath(this.paths, workspaceRoot, target),
      mime: "image/png",
      dataUrl,
      size: pngBytes.length,
    };

    // Attach to the assistant message that carries this tool call so the
    // webview renders the picture under the answer.
    const conversation = this.conversations.find(
      (c) => c.messages.some((m) => m.toolCalls?.some((tc) => tc.id === toolCall.id)),
    );
    if (conversation) {
      for (const message of conversation.messages) {
        if (!message.toolCalls?.some((tc) => tc.id === toolCall.id)) continue;
        message.generatedImages = [...(message.generatedImages ?? []), image];
        this.deps.post({
          type: "sc-message",
          conversationId: conversation.id,
          message: { ...message, generatedImages: [...message.generatedImages] },
        });
        break;
      }
    }

    // Mirror into the QuestionGate image store so the cache and other
    // windows can resolve the same bytes (best effort; the daemon may be down).
    void this.gateRequest(
      "POST",
      "/images",
      {
        id: image.id,
        name: image.name,
        mime: image.mime,
        url: dataUrl,
        size: image.size,
        origin: "incoming",
        messageId: toolCall.id,
      },
      5000,
      this.gateUrl,
    ).catch(() => undefined);

    return `Drew ${displayPath(this.paths, workspaceRoot, target)} (${pngBytes.length} bytes, ${width}x${height})`;
  }

  /**
   * Produce an arbitrary file (PDF, ZIP, or text) locally and attach it to
   * the assistant message. Everything is built by local tools — no external
   * provider or credential is involved — so requests for PDFs, archives, and
   * other file output never depend on an outside image/photo model.
   */
  private async executeGenerateFile(
    toolCall: ToolCallRecord,
    workspaceRoot: string,
  ): Promise<string> {
    const args = toolCall.args;
    const target =
      (typeof args._resolved === "string" ? args._resolved : undefined) ??
      resolveWorkspacePath(this.paths, workspaceRoot, String(args.path ?? ""));
    if (!target) throw new Error(`Path outside workspace: ${String(args.path)}`);
    const kind = resolveFileKind(String(args.type ?? ""), target);
    const text = typeof args.text === "string" ? args.text : "";
    const files = Array.isArray(args.files)
      ? (args.files as Array<Record<string, unknown>>).map((entry) => ({
          name: String(entry.name ?? ""),
          content: typeof entry.content === "string" ? entry.content : "",
        }))
      : [];

    let bytes: Uint8Array;
    let mime: string;
    if (kind === "pdf") {
      bytes = buildPdfBytes(text);
      mime = "application/pdf";
    } else if (kind === "zip") {
      if (files.length === 0) throw new Error("generate_file zip requires a non-empty files array");
      bytes = buildZipBytes(files);
      mime = "application/zip";
    } else {
      bytes = encodeUtf8Bytes(text);
      mime = mimeForExtension(target);
    }
    await this.fs.writeBytes(target, bytes);

    const rel = displayPath(this.paths, workspaceRoot, target);
    const dataUrl = `data:${mime};base64,${encodeBase64Bytes(bytes)}`;
    const image: ChatImage = {
      id: `${toolCall.id}_file`,
      name: rel,
      mime,
      dataUrl,
      size: bytes.length,
    };
    const conversation = this.conversations.find(
      (c) => c.messages.some((m) => m.toolCalls?.some((tc) => tc.id === toolCall.id)),
    );
    this.attachGeneratedFile(toolCall, conversation, image);

    // Mirror into the QuestionGate image store so other windows can resolve
    // the same bytes (best effort; the daemon may be down).
    void this.gateRequest(
      "POST",
      "/images",
      {
        id: image.id,
        name: image.name,
        mime: image.mime,
        url: dataUrl,
        size: image.size,
        origin: "incoming",
        messageId: toolCall.id,
      },
      5000,
      this.gateUrl,
    ).catch(() => undefined);

    return `Generated ${rel} (${kind}, ${bytes.length} bytes)`;
  }

  /**
   * Attach a generated file to the assistant message carrying the tool call
   * so the webview renders it inline.
   */
  private attachGeneratedFile(
    toolCall: ToolCallRecord,
    conversation: ChatConversation | undefined,
    image: ChatImage,
  ) {
    if (!conversation) return;
    for (const message of conversation.messages) {
      if (!message.toolCalls?.some((tc) => tc.id === toolCall.id)) continue;
      message.generatedImages = [...(message.generatedImages ?? []), image];
      this.deps.post({
        type: "sc-message",
        conversationId: conversation.id,
        message: { ...message, generatedImages: [...message.generatedImages] },
      });
      break;
    }
  }

  /**
   * Rasterize an SVG file to PNG bytes with the local toolchain. Tries the
   * platform's native renderers in order and returns the first PNG that
   * comes back.
   */
  private async rasterizeSvg(svgPath: string, width: number, height: number): Promise<Uint8Array> {
    const attempts: Array<{ cmd: string; args: string[]; produced: string }> = [];
    if (this.paths.platform === "darwin") {
      // Quick Look renders SVG through WebKit and writes <source>.svg.png.
      attempts.push({
        cmd: "qlmanage",
        args: ["-t", "-s", `${width}x${height}`, "-o", this.paths.dirname(svgPath), svgPath],
        produced: `${svgPath}.png`,
      });
      // sips converts SVG through CoreGraphics on recent macOS.
      attempts.push({
        cmd: "sips",
        args: ["-s", "format", "png", svgPath, "--out", `${svgPath}.png`],
        produced: `${svgPath}.png`,
      });
    }
    attempts.push({
      cmd: "rsvg-convert",
      args: ["-w", String(width), "-h", String(height), "-o", `${svgPath}.png`, svgPath],
      produced: `${svgPath}.png`,
    });
    attempts.push({
      cmd: "inkscape",
      args: ["--export-type=png", `--export-filename=${svgPath}.png`, "-w", String(width), svgPath],
      produced: `${svgPath}.png`,
    });

    let lastError = "no rasterizer attempted";
    for (const attempt of attempts) {
      const result = await this.run(attempt.cmd, attempt.args, this.paths.dirname(svgPath), 30_000);
      if (result.code !== 0) {
        lastError = `${attempt.cmd}: ${truncateOutput(result.stderr || result.stdout, 400)}`;
        continue;
      }
      try {
        const stat = await this.fs.stat(attempt.produced);
        if (stat.isFile && stat.size > 0) {
          const bytes = await this.fs.readBytes(attempt.produced);
          if (bytes && bytes.length > 0) return bytes;
        }
      } catch {
        /* renderer exited 0 but wrote nothing usable; try the next one */
      }
      lastError = `${attempt.cmd} produced no PNG`;
    }
    throw new Error(`No SVG rasterizer available (${lastError})`);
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
    assistantMessage?: ChatMessage,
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

    // Files touched by write/edit/generate tools this turn (covers non-git
    // dirs and files git ignores).
    const touched = new Set<string>();
    const collectTouched = (message: ChatMessage) => {
      for (const tc of message.toolCalls ?? []) {
        if (tc.name !== "write_file" && tc.name !== "edit_file" && tc.name !== "generate_image" && tc.name !== "generate_file") continue;
        const target =
          typeof tc.args._resolved === "string"
            ? (tc.args._resolved as string)
            : undefined;
        if (!target) continue;
        const rel = displayPath(this.paths, workspaceRoot, target);
        touched.add(rel);
        if (!files.some((f) => f.path === rel)) {
          files.push({ path: rel, status: "modified" });
        }
      }
    };
    for (const message of conversation.messages) collectTouched(message);

    // De-duplicate by path, keeping the first status seen.
    const seen = new Set<string>();
    const deduped = files.filter((f) => {
      if (seen.has(f.path)) return false;
      seen.add(f.path);
      return true;
    });
    void assistantMessage;
    return deduped;
  }

  /**
   * Unified diff for one changed file, computed from git when available.
   * Tracked files diff against HEAD (or the index when newly added); untracked
   * files diff against an empty blob so the whole file shows as added.
   */
  async computeFileDiff(workspaceRoot: string, file: ChangedFile): Promise<string> {
    const run = this.run;
    try {
      if (file.status === "added") {
        const tracked = await run("git", ["ls-files", "--error-unmatch", file.path], workspaceRoot, 10_000);
        if (tracked.code === 0) {
          const staged = await run("git", ["diff", "--unified=3", "--", file.path], workspaceRoot, 10_000);
          if (staged.code === 0 && staged.stdout.trim()) return staged.stdout;
        }
        const empty = await run(
          "git",
          ["diff", "--no-index", "--unified=3", "--", "/dev/null", file.path],
          workspaceRoot,
          10_000,
        );
        if (empty.code === 0 || empty.code === 1) {
          return stripDiffHeaders(empty.stdout);
        }
        return "";
      }
      const result = await run(
        "git",
        ["diff", "--unified=3", "HEAD", "--", file.path],
        workspaceRoot,
        10_000,
      );
      if (result.code === 0) return result.stdout;
      return "";
    } catch (error) {
      this.deps.log("error", `git diff failed for ${file.path}: ${String(error)}`);
      return "";
    }
  }

  /**
   * Compute and post the unified diff for one changed file on demand (the
   * UI requests it when a changed-file card is opened).
   */
  async requestDiff(conversationId: string, path: string) {
    const workspaceRoot = this.deps.getWorkspaceRoot();
    if (!workspaceRoot) return;
    const diff = await this.computeFileDiff(workspaceRoot, { path, status: "modified" });
    this.deps.post({ type: "sc-diff", conversationId, path, diff });
  }

  // -- file helpers ---------------------------------------------------------

  async openFile(target: string, startLine?: number, endLine?: number) {
    await this.deps.openFile(target, startLine, endLine);
  }

  async searchFiles(query: string): Promise<string[]> {
    return this.deps.searchFiles(query);
  }

  // -- @-mentions: skills, slash commands, sub-agents ----------------------

  /**
   * @-mention candidates filtered by query: skills discovered from the
   * workspace/agent directories, the built-in slash commands, and the
   * sub-agent personas. Files stay on the separate `sc-search-files` path so
   * the two dropdown sources never block each other.
   */
  async searchMentions(query: string): Promise<{
    skills: MentionEntry[];
    commands: MentionEntry[];
    subAgents: MentionEntry[];
  }> {
    const lower = query.trim().toLowerCase().replace(/^[@/]/, "");
    const match = (entry: MentionEntry) =>
      lower.length === 0 ||
      entry.id.toLowerCase().includes(lower) ||
      entry.label.toLowerCase().includes(lower);
    const skills = await this.discoverSkills();
    return {
      skills: skills.filter(match).slice(0, 20),
      commands: SLASH_COMMANDS.filter(match).slice(0, 20),
      subAgents: SimpleChatService.AGENTS.map((agent) => ({
        kind: "agent" as const,
        id: agent.id,
        label: agent.label,
        detail: agent.mode === "plan" ? "planning sub-agent" : "sub-agent persona",
      })).filter(match),
    };
  }

  /**
   * Discover skills as `SKILL.md` files under the usual skill directories:
   * the workspace `.claude/skills`, the workspace `agents` directory, and the
   * user-level `~/.claude/skills`. Results are cached for the process
   * lifetime; the name is the directory holding SKILL.md.
   */
  private async discoverSkills(): Promise<MentionEntry[]> {
    if (this.mentionCache.skills.length > 0) return this.mentionCache.skills;
    const workspaceRoot = this.deps.getWorkspaceRoot();
    const roots: string[] = [];
    if (workspaceRoot) {
      roots.push(this.paths.resolve(workspaceRoot, ".claude", "skills"));
      roots.push(this.paths.resolve(workspaceRoot, "agents"));
    }
    roots.push(this.paths.resolve(this.paths.cwd(), ".claude", "skills"));
    const found: MentionEntry[] = [];
    const seen = new Set<string>();
    for (const root of roots) {
      try {
        const entries = await this.fs.readdir(root);
        for (const entry of entries) {
          if (!entry.isDirectory) continue;
          const name = entry.name;
          if (seen.has(name)) continue;
          seen.add(name);
          found.push({ kind: "skill", id: name, label: name, detail: `skill in ${root}` });
        }
      } catch {
        // A missing directory simply contributes no skills.
      }
    }
    this.mentionCache.skills = found;
    return found;
  }

  /**
   * Parse the text of one prompt: expand `@skill` / `@agent` / `@file`
   * mentions and `/command` tokens, and honor the shell mode (`!` prefix or
   * the shell input mode). Returns the effective prompt plus the shell command
   * when the turn should run a command directly instead of asking the model.
   */
  parsePromptDirectives(text: string, mode: ChatInputMode = "chat"): {
    text: string;
    shellCommand?: string;
    commands: string[];
    mentions: MentionEntry[];
  } {
    const commands: string[] = [];
    const mentions: MentionEntry[] = [];
    let body = text;
    if (mode === "shell" || body.trimStart().startsWith("!")) {
      const shellCommand = body.trimStart().replace(/^!+/, "").trim();
      return { text: body, shellCommand: shellCommand || undefined, commands, mentions };
    }
    // Leading slash commands: `/mode agent`, `/verbosity quiet`, …
    const leading = /^\/([a-z-]+)\s*/i.exec(body);
    if (leading) {
      commands.push(`/${leading[1]!.toLowerCase()}`);
      body = body.slice(leading[0].length);
    }
    // Inline @-mentions resolve against the discovered candidate lists.
    const mentionRe = /@([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)/g;
    let match: RegExpExecArray | null;
    while ((match = mentionRe.exec(text)) !== null) {
      const raw = match[1]!;
      const skill = this.mentionCache.skills.find((entry) => entry.id === raw);
      if (skill) {
        mentions.push(skill);
        continue;
      }
      const agent = SimpleChatService.AGENTS.find((entry) => entry.id === raw);
      if (agent) {
        mentions.push({ kind: "agent", id: agent.id, label: agent.label, detail: "sub-agent persona" });
        continue;
      }
      const command = SLASH_COMMANDS.find((entry) => entry.id === `@${raw}`);
      if (command) mentions.push(command);
    }
    return { text: body, commands, mentions };
  }
}