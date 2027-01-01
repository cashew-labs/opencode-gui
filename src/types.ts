import type { WorkItem } from "./workitems";

// --- Question / Permission shapes (shared with the webview via copilot-bridge) ---

export interface OcOption {
  label: string;
  description: string;
}

export interface OcQuestionInfo {
  question: string;
  header: string;
  options: OcOption[];
  multiple?: boolean;
  custom?: boolean;
}

export interface OcQuestionRequest {
  id: string;
  sessionID: string;
  questions: OcQuestionInfo[];
  tool?: {
    messageID: string;
    callID: string;
  };
}

export interface OcPermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  save?: string[];
  metadata?: Record<string, unknown>;
  message?: string;
  source?: {
    type: "tool";
    messageID: string;
    id: string;
  };
}

export type GateStatus = "pending" | "answered" | "cancelled" | "quit" | "settled";

export interface GateQuestion {
  request: OcQuestionRequest;
  provider?: "mcp";
  status: GateStatus;
  stale: boolean;
  firstSeenAt: number;
  settledAt?: number;
  answers?: string[][];
  outcome?: string;
  directory?: string;
  sessionActive?: boolean | null;
  workerAlert?: WorkerAlertInfo;
  closedAt?: number;
  sourceUrl?: string;
}

export interface WorkerAlertInfo {
  itemID: string;
  itemTitle: string;
  sessionID: string;
  sessionTitle?: string;
  startedAt: number;
  lastCheckInAt?: number;
  checkInMessage?: string;
  reason: string;
  attempt: number;
  logTail: string[];
}

export type PermissionStatus = "pending" | "once" | "always" | "rejected" | "settled";

export interface GatePermission {
  request: OcPermissionRequest;
  status: PermissionStatus;
  firstSeenAt: number;
  settledAt?: number;
  sessionActive?: boolean | null;
  directory?: string;
  sourceUrl?: string;
}

export interface GateSession {
  id: string;
  title: string;
  parentID?: string;
  agent?: string;
  active?: boolean | null;
}

// --- Todoer types ---

export type TodoItemStatus =
  | "open"
  | "inProgress"
  | "done"
  | "blocked"
  | "canceled"
  | "obsolete";

export interface TodoReference {
  type: "file" | "url" | "session";
  value: string;
  label?: string;
}

export interface GateTodoItem {
  id: string;
  title: string;
  status: TodoItemStatus;
  details: string;
  dependsOn: string[];
  references: TodoReference[];
  createdAt: number;
  updatedAt: number;
  workerSessionID?: string;
  workerStartedAt?: number;
  workerAttempt?: number;
  workItem?: WorkItem;
}

export type WorkerStatus = "running" | "idle" | "hung" | "dead";

export interface TodoWorker {
  sessionID: string;
  itemID: string;
  startedAt: number;
  lastCheckInAt?: number;
  checkInMessage?: string;
  checkInStatus: "waiting" | "recent" | "stale";
  status: WorkerStatus;
  reason: string;
  sessionTitle?: string;
  attempt: number;
}

export interface TodoerState {
  workspace: string;
  items: GateTodoItem[];
  workers: TodoWorker[];
  now: number;
  error?: string;
}

export type LifecycleEventKind =
  | "created"
  | "status"
  | "worker-started"
  | "checkin"
  | "question-asked"
  | "question-answered"
  | "takeover"
  | "crash-suspected";

export type LifecycleActor = "user" | "todoer" | "copilot-mcp" | "unknown";

export interface LifecycleEvent {
  at: number;
  kind: LifecycleEventKind;
  sessionID?: string;
  agent: LifecycleActor;
  who?: string;
  text: string;
  crash?: boolean;
  retryBand?: number;
}

export interface LifecycleItem {
  item: GateTodoItem;
  worker?: TodoWorker;
  events: LifecycleEvent[];
  retries: number;
  crashSuspected: boolean;
}

export interface TodoerReport {
  workspace: string;
  items: LifecycleItem[];
  now: number;
  error?: string;
}

// --- Gate state (used by the webview panels) ---

export type ConnectionState = "connecting" | "connected" | "error";

export interface GateState {
  connection: ConnectionState;
  serverUrl?: string;
  serverUrls?: string[];
  directory?: string;
  error?: string;
  questions: GateQuestion[];
  permissions: GatePermission[];
  permissionSupport?: boolean | null;
  sessions: GateSession[];
  now: number;
  lastCheckInAt?: number;
  monitorStartedAt?: number;
}

export type ActionDecision =
  | "respond"
  | "cancel"
  | "quit"
  | "stop"
  | "reopen"
  | "rediscover"
  | "permissionOnce"
  | "permissionAlways"
  | "permissionReject"
  | "openLog"
  | "close";

// --- Archive types ---

export interface ArchiveEntryInfo {
  id: string;
  name: string;
  size: number;
  mtime: number;
}

export interface ArchiveInfo {
  name: string;
  path: string;
  mtime: number;
  count: number;
  format: "zip" | "jsonl";
  entries: ArchiveEntryInfo[];
}

// --- Webview protocol ---

export interface HostToWebview {
  type: "state";
  state: GateState;
}

export interface HostToast {
  type: "toast";
  message: string;
  kind: "info" | "success" | "error";
}

export interface HostFocus {
  type: "focus";
  requestId?: string;
}

export interface HostTodoerState {
  type: "todoer-state";
  state: TodoerState;
}

export interface HostTodoerReport {
  type: "todoer-report";
  report: TodoerReport;
}

export interface HostArchiveState {
  type: "archive-state";
  archives: ArchiveInfo[];
  error?: string;
}

export interface HostArchiveEntry {
  type: "archive-entry";
  archive: string;
  entryId: string;
  question?: GateQuestion;
  error?: string;
}

export type HostMessage = HostToWebview | HostToast | HostFocus | HostTodoerState | HostTodoerReport | HostArchiveState | HostArchiveEntry;

export interface ActionMessage {
  type: "action";
  requestId: string;
  decision: ActionDecision;
  answers?: string[][];
  directory?: string;
  sessionId?: string;
}

export interface ReadyMessage {
  type: "ready";
}

export interface TodoerActionMessage {
  type: "todoer-action";
  action: "refresh" | "setStatus" | "addItem" | "linkWorkItem" | "openLog" | "openChat" | "openReport";
  itemId?: string;
  status?: TodoItemStatus;
  title?: string;
  details?: string;
  dependsOn?: string[];
}

export interface ArchiveActionMessage {
  type: "archive-action";
  action: "refresh" | "openEntry";
  archive?: string;
  entryId?: string;
  directory?: string;
}

export type WebviewToHost = ActionMessage | ReadyMessage | TodoerActionMessage | ArchiveActionMessage;

export const CANCEL_ANSWER =
  "No preference — the user chose not to answer; proceed with your best judgment.";