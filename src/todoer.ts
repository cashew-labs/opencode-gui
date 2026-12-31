import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type {
  GateQuestion,
  GateTodoItem,
  LifecycleActor,
  LifecycleEvent,
  LifecycleEventKind,
  LifecycleItem,
  TodoerReport,
  TodoerState,
  TodoItemStatus,
  TodoReference,
  TodoWorker
} from "./types";
import type { WorkItem } from "./workitems";

export const CHECK_IN_STALE_MS = 5 * 60 * 1000;

export interface WorkerSessionProbe {
  exists: boolean;
  busy: boolean;
  title?: string;
}

export type WorkerSessionLookup = (sessionID: string) => Promise<WorkerSessionProbe | undefined>;

export interface TodoerWorkspace {
  directory: string;
  itemsFile: string;
  agentFile: string;
  logsDirectory: string;
  autoRunFile: string;
}

export function prepareTodoer(extensionPath: string, workspaceDirectory: string): TodoerWorkspace {
  const workspaceKey = crypto.createHash("sha256").update(path.resolve(workspaceDirectory)).digest("hex").slice(0, 16);
  const todoDirectory = path.join(os.homedir(), ".myTodoItems", workspaceKey);
  const itemsFile = path.join(todoDirectory, "items.json");
  const logsDirectory = path.join(todoDirectory, "logs");
  const autoRunFile = path.join(todoDirectory, "auto-run.json");
  fs.mkdirSync(todoDirectory, { recursive: true });
  fs.mkdirSync(logsDirectory, { recursive: true });

  if (!fs.existsSync(itemsFile)) {
    const initialData = {
      version: 1,
      workspace: path.resolve(workspaceDirectory),
      items: [] as GateTodoItem[]
    };
    fs.writeFileSync(itemsFile, JSON.stringify(initialData, null, 2) + "\n", { flag: "wx" });
  }

  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const agentDirectory = path.join(configHome, "opencode", "agents");
  const agentFile = path.join(agentDirectory, "todoer.md");
  const bundledAgent = fs.readFileSync(path.join(extensionPath, "agents", "todoer.md"), "utf8");
  fs.mkdirSync(agentDirectory, { recursive: true });
  if (fs.existsSync(agentFile)) {
    const installedAgent = fs.readFileSync(agentFile, "utf8");
    if (installedAgent !== bundledAgent) {
      throw new Error(
        `A different todoer agent already exists at ${agentFile}; QuestionGate did not overwrite it.`
      );
    }
  } else {
    fs.writeFileSync(agentFile, bundledAgent, { flag: "wx" });
  }

  return { directory: todoDirectory, itemsFile, agentFile, logsDirectory, autoRunFile };
}

export function openTodoerCommand(): string {
  return "opencode --agent todoer";
}

export function readTodoerState(workspace: TodoerWorkspace, workspaceDirectory: string): TodoerState {
  const parsed = JSON.parse(fs.readFileSync(workspace.itemsFile, "utf8")) as {
    workspace?: unknown;
    items?: unknown;
  };
  if (!Array.isArray(parsed.items)) {
    throw new Error(`Todo file must contain an items array: ${workspace.itemsFile}`);
  }
  if (
    typeof parsed.workspace === "string" &&
    path.resolve(parsed.workspace) !== path.resolve(workspaceDirectory)
  ) {
    throw new Error(`Todo file belongs to a different workspace: ${workspace.itemsFile}`);
  }
  const items = parsed.items.map(normalizeTodoItem);
  validateTodoDependencies(items);
  const now = Date.now();
  const workers: TodoWorker[] = items
    .filter(
      (item): item is GateTodoItem & { workerSessionID: string } =>
        item.status === "inProgress" && Boolean(item.workerSessionID)
    )
    .map((item) => {
      const startedAt = item.workerStartedAt ?? item.updatedAt;
      const checkInFile = path.join(workspace.directory, "checkins", `${safeTodoId(item.id)}.json`);
      let checkIn: { at: number; message?: string } | undefined;
      if (fs.existsSync(checkInFile)) {
        const data: unknown = JSON.parse(fs.readFileSync(checkInFile, "utf8"));
        if (!data || typeof data !== "object" || typeof (data as Record<string, unknown>).sessionID !== "string") {
          throw new Error(`Invalid worker check-in: ${checkInFile}`);
        }
        const record = data as Record<string, unknown>;
        if (record.sessionID === item.workerSessionID) {
          if (typeof record.at !== "number" || !Number.isFinite(record.at) ||
              record.at < startedAt || record.at > Date.now() ||
              (record.message !== undefined && typeof record.message !== "string")) {
            throw new Error(`Invalid worker check-in: ${checkInFile}`);
          }
          checkIn = { at: record.at, message: record.message as string | undefined };
        }
      }
      const lastActivity = checkIn?.at ?? startedAt;
      const checkInStatus: TodoWorker["checkInStatus"] =
        now - lastActivity >= CHECK_IN_STALE_MS ? "stale" : checkIn ? "recent" : "waiting";
      const attempt = item.workerAttempt ?? 1;
      const base: TodoWorker = {
        sessionID: item.workerSessionID,
        itemID: item.id,
        startedAt,
        lastCheckInAt: checkIn?.at,
        checkInMessage: checkIn?.message,
        checkInStatus,
        status: "running",
        reason: "",
        attempt
      };
      return base;
    });
  // readTodoerState stays synchronous; async classification lands via classifyWorkers.
  return {
    workspace: path.resolve(workspaceDirectory),
    items,
    workers,
    now
  };
}

export async function classifyWorkers(
  state: TodoerState,
  lookupSession: WorkerSessionLookup
): Promise<TodoerState> {
  if (state.workers.length === 0) return state;
  const workers = await Promise.all(
    state.workers.map(async (worker) => classifyWorker(worker, lookupSession))
  );
  return { ...state, workers };
}

export async function classifyWorker(
  worker: TodoWorker,
  lookupSession: WorkerSessionLookup
): Promise<TodoWorker> {
  const stale = worker.checkInStatus === "stale";
  try {
    const probe = await lookupSession(worker.sessionID);
    if (!probe || !probe.exists) {
      return {
        ...worker,
        status: "dead",
        reason: `OpenCode session ${worker.sessionID} no longer exists (404 or missing from the session list).`,
        ...(probe?.title ? { sessionTitle: probe.title } : {})
      };
    }
    if (probe.busy) {
      return {
        ...worker,
        status: "running",
        reason: "Session is busy; the worker is actively processing.",
        ...(probe.title ? { sessionTitle: probe.title } : {})
      };
    }
    if (stale) {
      return {
        ...worker,
        status: "hung",
        reason: worker.lastCheckInAt === undefined
          ? `Session is idle and has never checked in (started ${new Date(worker.startedAt).toLocaleString()}).`
          : `Session is idle and its last check-in is ${Math.round((Date.now() - worker.lastCheckInAt) / 1000)}s old (stale after ${CHECK_IN_STALE_MS / 1000}s).`,
        ...(probe.title ? { sessionTitle: probe.title } : {})
      };
    }
    return {
      ...worker,
      status: "idle",
      reason: "Session is idle with a fresh check-in; workers batch check-ins, so this is normal.",
      ...(probe.title ? { sessionTitle: probe.title } : {})
    };
  } catch {
    return {
      ...worker,
      status: "running",
      reason: "Session state could not be verified; assuming the worker is still running."
    };
  }
}

export function nextReadyTodo(state: TodoerState): GateTodoItem | undefined {
  const done = new Set(state.items.filter((item) => item.status === "done").map((item) => item.id));
  return state.items.find(
    (item) => item.status === "open" && item.dependsOn.every((dependencyId) => done.has(dependencyId))
  );
}

export function todoerWorkSignature(state: TodoerState): string {
  const readyItems = state.items
    .filter(
      (item) =>
        item.status === "open" &&
        item.dependsOn.every((dependencyId) =>
          state.items.some((dependency) => dependency.id === dependencyId && dependency.status === "done")
        )
    )
    .map(({ id, title, details, dependsOn, references, workItem }) => ({ id, title, details, dependsOn, references, workItem }));
  if (readyItems.length === 0) return "";
  return crypto.createHash("sha256").update(JSON.stringify(readyItems)).digest("hex");
}

export function todoerRunAlreadyAttempted(workspace: TodoerWorkspace, signature: string): boolean {
  if (!signature || !fs.existsSync(workspace.autoRunFile)) return false;
  const saved = JSON.parse(fs.readFileSync(workspace.autoRunFile, "utf8")) as { signature?: unknown };
  return saved.signature === signature;
}

export function recordTodoerRunAttempt(
  workspace: TodoerWorkspace,
  signature: string,
  sessionID: string
): void {
  fs.writeFileSync(
    workspace.autoRunFile,
    JSON.stringify({ signature, sessionID, attemptedAt: Date.now() }, null, 2) + "\n"
  );
}

export function addTodoItem(
  workspace: TodoerWorkspace,
  workspaceDirectory: string,
  title: string,
  details: string,
  dependsOn: string[] = [],
  workItem?: WorkItem
): GateTodoItem {
  const state = readTodoerState(workspace, workspaceDirectory);
  const item: GateTodoItem = {
    id: `todo_${crypto.randomBytes(8).toString("hex")}`,
    title: title.trim(),
    status: "open",
    details: details.trim(),
    dependsOn: [...new Set(dependsOn)],
    references: [],
    workItem,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  if (!item.title) throw new Error("Todo title cannot be empty.");
  const next = [...state.items, item];
  validateTodoDependencies(next);
  writeItems(workspace, workspaceDirectory, next);
  appendTodoLog(workspace, item.id, { type: "created", at: item.createdAt, title: item.title });
  return item;
}

export function updateTodoStatus(
  workspace: TodoerWorkspace,
  workspaceDirectory: string,
  itemId: string,
  status: TodoItemStatus
): void {
  const state = readTodoerState(workspace, workspaceDirectory);
  const item = state.items.find((candidate) => candidate.id === itemId);
  if (!item) throw new Error(`Todo item not found: ${itemId}`);
  if (status === "inProgress") {
    const incompleteDependencies = item.dependsOn.filter(
      (dependencyId) => state.items.find((dependency) => dependency.id === dependencyId)?.status !== "done"
    );
    if (incompleteDependencies.length > 0) {
      throw new Error(`Todo is blocked by unfinished dependencies: ${incompleteDependencies.join(", ")}`);
    }
  }
  item.status = status;
  item.updatedAt = Date.now();
  if (status !== "inProgress") {
    delete item.workerSessionID;
    delete item.workerStartedAt;
  }
  writeItems(workspace, workspaceDirectory, state.items);
  appendTodoLog(workspace, item.id, { type: "status", at: item.updatedAt, status });
}

export function linkTodoWorkItem(
  workspace: TodoerWorkspace,
  workspaceDirectory: string,
  itemId: string,
  workItem: WorkItem
): void {
  const state = readTodoerState(workspace, workspaceDirectory);
  const item = state.items.find((candidate) => candidate.id === itemId);
  if (!item) throw new Error(`Todo item not found: ${itemId}`);
  if (item.status === "inProgress") throw new Error("Cannot change a work item while the todo is in progress.");
  item.workItem = workItem;
  item.updatedAt = Date.now();
  writeItems(workspace, workspaceDirectory, state.items);
  appendTodoLog(workspace, item.id, { type: "work-item-linked", at: item.updatedAt, workItem });
}

export function assignTodoWorker(
  workspace: TodoerWorkspace,
  workspaceDirectory: string,
  itemId: string,
  sessionID: string,
  options: { attempt?: number; previousSessionID?: string; reason?: string } = {}
): void {
  const state = readTodoerState(workspace, workspaceDirectory);
  const item = state.items.find((candidate) => candidate.id === itemId);
  if (!item) throw new Error(`Todo item not found: ${itemId}`);
  if (item.status !== "open") throw new Error(`Todo item is not open: ${itemId}`);
  const incompleteDependencies = item.dependsOn.filter(
    (dependencyId) => state.items.find((dependency) => dependency.id === dependencyId)?.status !== "done"
  );
  if (incompleteDependencies.length > 0) {
    throw new Error(`Todo is blocked by unfinished dependencies: ${incompleteDependencies.join(", ")}`);
  }
  item.status = "inProgress";
  item.workerSessionID = sessionID;
  item.updatedAt = Date.now();
  item.workerStartedAt = item.updatedAt;
  item.workerAttempt = options.attempt ?? 1;
  writeItems(workspace, workspaceDirectory, state.items);
  appendTodoLog(workspace, item.id, {
    type: "worker-started",
    at: item.updatedAt,
    sessionID,
    attempt: item.workerAttempt,
    ...(options.previousSessionID ? { previousSessionID: options.previousSessionID } : {}),
    ...(options.reason ? { reason: options.reason } : {})
  });
}

export function addTodoReference(
  workspace: TodoerWorkspace,
  workspaceDirectory: string,
  itemId: string,
  reference: TodoReference
): void {
  const state = readTodoerState(workspace, workspaceDirectory);
  const item = state.items.find((candidate) => candidate.id === itemId);
  if (!item) throw new Error(`Todo item not found: ${itemId}`);
  if (item.references.some((existing) => existing.type === reference.type && existing.value === reference.value)) {
    return;
  }
  item.references = [...item.references, reference];
  item.updatedAt = Date.now();
  writeItems(workspace, workspaceDirectory, state.items);
  appendTodoLog(workspace, item.id, {
    type: "reference-added",
    at: item.updatedAt,
    reference
  });
}

export function readTodoLogTail(workspace: TodoerWorkspace, itemId: string, lines = 10): string[] {
  const file = path.join(workspace.logsDirectory, `${safeTodoId(itemId)}.jsonl`);
  if (!fs.existsSync(file)) return [];
  const contents = fs.readFileSync(file, "utf8");
  const rows = contents.split("\n").filter((line) => line.trim().length > 0);
  return rows.slice(-lines);
}

// Inputs the report needs beyond the raw log files: questions/permissions the
// gate has seen for this workspace (from the tracker plus the copilot-bridge
// MCP requests) so question events can be attributed to workers or the user.
export interface TodoerReportSources {
  questions?: GateQuestion[];
  copilotQuestions?: GateQuestion[];
}

export function readTodoerReport(
  workspace: TodoerWorkspace,
  state: TodoerState,
  sources: TodoerReportSources = {}
): TodoerReport {
  const now = Date.now();
  const workerSessions = new Map<string, string>();
  for (const worker of state.workers) workerSessions.set(worker.sessionID, worker.itemID);
  const copilotSessions = new Set<string>();
  for (const question of sources.copilotQuestions ?? []) {
    copilotSessions.add(question.request.sessionID);
  }
  const items: LifecycleItem[] = state.items.map((item) => {
    const worker = state.workers.find((candidate) => candidate.itemID === item.id);
    const events = collectItemEvents(workspace, item, worker, sources, workerSessions, copilotSessions, now);
    let retryRuns = 0;
    const retries = events.filter((event) => event.kind === "worker-started").length;
    events.forEach((event, index) => {
      event.retryBand = event.kind === "worker-started" ? retryRuns++ : undefined;
    });
    const crashSuspected = events.some((event) => event.crash);
    return { item, worker, events, retries, crashSuspected };
  });
  return { workspace: path.resolve(state.workspace), items, now };
}

function collectItemEvents(
  workspace: TodoerWorkspace,
  item: GateTodoItem,
  worker: TodoWorker | undefined,
  sources: TodoerReportSources,
  workerSessions: Map<string, string>,
  copilotSessions: Set<string>,
  now: number
): LifecycleEvent[] {
  const events: LifecycleEvent[] = [];
  const sessions = new Set<string>();

  for (const line of readTodoLogRows(workspace, item.id)) {
    const record = parseLogRow(line);
    if (!record) continue;
    const at = typeof record.at === "number" && Number.isFinite(record.at) ? record.at : undefined;
    if (at === undefined) continue;
    const sessionID = typeof record.sessionID === "string" ? record.sessionID : undefined;
    if (sessionID) sessions.add(sessionID);
    switch (record.type) {
      case "created":
        events.push({
          at, kind: "created", agent: "user",
          text: typeof record.title === "string" ? `Created todo: ${record.title}` : "Created todo item"
        });
        break;
      case "status":
        events.push({
          at, kind: "status", sessionID, agent: "todoer",
          text: `Status -> ${typeof record.status === "string" ? record.status : "unknown"}`
        });
        break;
      case "worker-started":
        events.push({
          at, kind: "worker-started", sessionID, agent: "todoer",
          text:
            `Worker started (attempt ${typeof record.attempt === "number" ? record.attempt : 1})` +
            (typeof record.previousSessionID === "string" ? ` — takeover of ${record.previousSessionID}` : "") +
            (typeof record.reason === "string" ? `: ${record.reason}` : "")
        });
        break;
      case "worker-failed":
        events.push({
          at, kind: "crash-suspected", sessionID, agent: "todoer",
          text: `Worker failed: ${typeof record.reason === "string" ? record.reason : "no reason recorded"}`
        });
        break;
      case "reference-added": {
        const reference = record.reference as Record<string, unknown> | undefined;
        events.push({
          at, kind: "status", sessionID, agent: "todoer",
          text: reference
            ? `Reference added: ${String(reference.type ?? "?")}: ${String(reference.value ?? "?")}`
            : "Reference added"
        });
        break;
      }
      case "work-item-linked": {
        const workItem = record.workItem as Record<string, unknown> | undefined;
        events.push({
          at, kind: "status", sessionID, agent: "user",
          text: workItem
            ? `Work item linked: #${String(workItem.id ?? "?")} ${String(workItem.title ?? "")}`
            : "Work item linked"
        });
        break;
      }
      default:
        events.push({
          at, kind: "status", sessionID, agent: "unknown",
          text: `Log event: ${String(record.type ?? "unknown")}`
        });
        break;
    }
  }

  // Latest check-in for the item's current worker session (checkins hold one
  // record per item, only valid when its sessionID matches a worker session).
  const checkIn = readItemCheckIn(workspace, item);
  if (checkIn && worker && checkIn.sessionID === worker.sessionID) {
    sessions.add(checkIn.sessionID);
    events.push({
      at: checkIn.at, kind: "checkin", sessionID: checkIn.sessionID, agent: "todoer",
      text: checkIn.message ? `Check-in: ${checkIn.message}` : "Check-in (no message)"
    });
  }

  // Question events: any gate question whose session belongs to a worker of
  // this item, or to the copilot-bridge MCP requests.
  const questionSources: Array<{ questions: GateQuestion[]; agent: LifecycleActor }> = [
    { questions: sources.questions ?? [], agent: "todoer" },
    ...(sources.copilotQuestions?.length
      ? [{ questions: sources.copilotQuestions, agent: "copilot-mcp" as const }]
      : [])
  ];
  for (const { questions, agent } of questionSources) {
    for (const question of questions) {
      const sessionID = question.request.sessionID;
      const belongs = workerSessions.get(sessionID) === item.id || copilotSessions.has(sessionID);
      if (!belongs) continue;
      sessions.add(sessionID);
      const askedAt = question.firstSeenAt;
      const label = question.request.questions
        .map((info) => info.question)
        .join(" | ")
        .slice(0, 300);
      const isCopilot = agent === "copilot-mcp" || sessionID.startsWith("mcp:");
      events.push({
        at: askedAt, kind: "question-asked", sessionID, agent,
        text: `Question asked${label ? `: ${label}` : ""}`
      });
      if (question.status !== "pending" && question.settledAt !== undefined) {
        const answeredByUser = !isCopilot;
        const answers = question.answers?.flat().filter(Boolean).join("; ");
        events.push({
          at: question.settledAt, kind: "question-answered", sessionID,
          agent: answeredByUser ? "user" : agent,
          who: answeredByUser ? "user" : isCopilot ? "copilot-mcp" : "todoer agent",
          text:
            (question.status === "answered" ? "Question answered" : `Question ${question.status}`) +
            (answers ? `: ${answers}` : question.outcome ? `: ${question.outcome}` : "")
        });
      }
    }
  }

  events.sort((a, b) => a.at - b.at);
  markCrashSuspected(events, item, worker, now);
  return events;
}

function readTodoLogRows(workspace: TodoerWorkspace, itemId: string): string[] {
  const file = path.join(workspace.logsDirectory, `${safeTodoId(itemId)}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter((line) => line.trim().length > 0);
}

function parseLogRow(line: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(line) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function readItemCheckIn(
  workspace: TodoerWorkspace,
  item: GateTodoItem
): { sessionID: string; at: number; message?: string } | undefined {
  const file = path.join(workspace.directory, "checkins", `${safeTodoId(item.id)}.json`);
  if (!fs.existsSync(file)) return undefined;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (typeof data.sessionID !== "string" || typeof data.at !== "number") return undefined;
    return {
      sessionID: data.sessionID,
      at: data.at,
      message: typeof data.message === "string" ? data.message : undefined
    };
  } catch {
    return undefined;
  }
}

function markCrashSuspected(
  events: LifecycleEvent[],
  item: GateTodoItem,
  worker: TodoWorker | undefined,
  now: number
): void {
  // Crash indication (task 36 reuse): a worker session that never reached a
  // final 'done' status is flagged when its gap to the next event exceeds the
  // stale threshold — the worker died mid-flight. The flag lands on the last
  // event of that session so the timeline row renders with the crash icon.
  // Takeover retries clear the earlier worker's suspicion: the next
  // worker-started event is its "next event".
  const bySession = new Map<string, LifecycleEvent[]>();
  for (const event of events) {
    if (!event.sessionID) continue;
    const list = bySession.get(event.sessionID);
    if (list) list.push(event);
    else bySession.set(event.sessionID, [event]);
  }
  const finalDone = events.some((event) => event.kind === "status" && event.text === "Status -> done");
  for (const [sessionID, sessionEvents] of bySession) {
    sessionEvents.sort((a, b) => a.at - b.at);
    const lastEvent = sessionEvents[sessionEvents.length - 1];
    const nextEvent = events.find((event) => event.at > lastEvent.at && event.kind === "worker-started");
    if (nextEvent) continue;
    const workerSession = worker?.sessionID === sessionID;
    const gap = now - lastEvent.at;
    const stale = workerSession
      ? worker!.checkInStatus === "stale" || worker!.status === "dead" || worker!.status === "hung"
      : gap >= CHECK_IN_STALE_MS;
    if (!stale) continue;
    if (workerSession && (worker!.status === "dead" || worker!.status === "hung") && finalDone) continue;
    lastEvent.crash = true;
    events.push({
      at: now,
      kind: "crash-suspected",
      sessionID,
      agent: "unknown",
      text:
        `No activity for ${Math.round(gap / 1000)}s (stale after ${CHECK_IN_STALE_MS / 1000}s)` +
        `${workerSession && worker ? ` — worker classified ${worker.status}` : ""}; item ${item.id} never reached a final done.`
    });
    events.sort((a, b) => a.at - b.at);
  }
}

export function appendTodoLog(
  workspace: TodoerWorkspace,
  itemId: string,
  event: Record<string, unknown>
): string {
  const safeId = safeTodoId(itemId);
  if (!safeId) throw new Error("Cannot write a todo log without an item ID.");
  const file = path.join(workspace.logsDirectory, `${safeId}.jsonl`);
  fs.appendFileSync(file, JSON.stringify(event) + "\n");
  return file;
}

function safeTodoId(itemId: string): string {
  return itemId.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function writeItems(workspace: TodoerWorkspace, workspaceDirectory: string, items: GateTodoItem[]) {
  fs.writeFileSync(
    workspace.itemsFile,
    JSON.stringify({ version: 1, workspace: path.resolve(workspaceDirectory), items }, null, 2) + "\n"
  );
}

export function normalizeTodoItem(value: any): GateTodoItem {
  if (!value || typeof value.id !== "string" || typeof value.title !== "string") {
    throw new Error("Each todo item must have a string id and title.");
  }
  const statuses: TodoItemStatus[] = [
    "open",
    "inProgress",
    "done",
    "blocked",
    "canceled",
    "obsolete",
  ];
  if (!statuses.includes(value.status)) {
    throw new Error(`Todo item ${value.id} has an invalid status.`);
  }
  const now = Date.now();
  return {
    id: value.id,
    title: value.title,
    status: value.status,
    details: typeof value.details === "string" ? value.details : "",
    dependsOn: Array.isArray(value.dependsOn)
      ? value.dependsOn.filter((id: unknown): id is string => typeof id === "string")
      : [],
    references: Array.isArray(value.references)
      ? value.references.filter(
          (reference: any) =>
            reference &&
            ["file", "url", "session"].includes(reference.type) &&
            typeof reference.value === "string"
        )
      : [],
    createdAt: typeof value.createdAt === "number" ? value.createdAt : now,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : now,
    workerSessionID: typeof value.workerSessionID === "string" ? value.workerSessionID : undefined,
    workerStartedAt: typeof value.workerStartedAt === "number" && Number.isFinite(value.workerStartedAt)
      ? value.workerStartedAt
      : undefined,
    workerAttempt:
      typeof value.workerAttempt === "number" && Number.isSafeInteger(value.workerAttempt) && value.workerAttempt > 0
        ? value.workerAttempt
        : undefined,
    workItem: normalizeWorkItem(value.workItem)
  };
}

function normalizeWorkItem(value: unknown): WorkItem | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") throw new Error("Todo work item is invalid.");
  const item = value as Record<string, unknown>;
  if (!Number.isSafeInteger(item.id) || (item.id as number) <= 0 ||
      typeof item.title !== "string" || typeof item.state !== "string" ||
      typeof item.type !== "string" || typeof item.url !== "string") {
    throw new Error("Todo work item is invalid.");
  }
  return {
    id: item.id as number,
    title: item.title,
    state: item.state,
    type: item.type,
    url: item.url
  };
}

function validateTodoDependencies(items: GateTodoItem[]) {
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const item of items) {
    for (const dependencyId of item.dependsOn) {
      if (dependencyId === item.id) throw new Error(`Todo ${item.id} cannot depend on itself.`);
      if (!byId.has(dependencyId)) {
        throw new Error(`Todo ${item.id} references missing dependency ${dependencyId}.`);
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw new Error(`Todo dependency cycle includes ${id}.`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependencyId of byId.get(id)?.dependsOn ?? []) visit(dependencyId);
    visiting.delete(id);
    visited.add(id);
  };
  for (const item of items) visit(item.id);
}

/**
 * Host-side handling of a Todoer panel "Open session" click. Focuses the
 * chat view first, then pushes the session selection to its webview via the
 * select-session HostMessage — the message the chat webview listens for —
 * so the conversation actually switches instead of only revealing the view.
 */
export async function openTodoerSession(
  sessionID: string,
  deps: {
    focusChatView: () => Promise<unknown> | void;
    sendSelectSession: (sessionId: string) => void;
  },
): Promise<void> {
  await deps.focusChatView();
  deps.sendSelectSession(sessionID);
}
