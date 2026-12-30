import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Minimal shapes mirrored from the QuestionGate types so this file is
// self-contained within the opencode-vscode extension.
export interface OcQuestionInfo {
  question: string;
  header: string;
  options: { label: string; description: string }[];
  multiple?: boolean;
  custom?: boolean;
}

export interface GateQuestion {
  request: {
    id: string;
    sessionID: string;
    questions: OcQuestionInfo[];
  };
  status: "pending";
  stale: boolean;
  firstSeenAt: number;
  directory?: string;
  sessionActive?: boolean | null;
  provider?: "mcp";
}

export interface GateSession {
  id: string;
  title: string;
  parentID?: string;
  agent?: string;
  active?: boolean | null;
}

const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function workspaceIdentity(directory: string): string {
  const resolved = path.resolve(directory);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function bridgeDirectory(directory: string): string {
  const hash = crypto.createHash("sha256").update(workspaceIdentity(directory)).digest("hex").slice(0, 16);
  return path.join(os.homedir(), ".question-gate", "mcp", hash);
}

export function readCopilotRequests(directory: string, staleAfterMs: number): {
  questions: GateQuestion[];
  sessions: GateSession[];
} {
  const root = path.join(bridgeDirectory(directory), "requests");
  let filenames: string[];
  try {
    filenames = fs.readdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { questions: [], sessions: [] };
    throw error;
  }
  const questions: GateQuestion[] = [];
  const sessions: GateSession[] = [];
  for (const filename of filenames) {
    if (!filename.endsWith(".json") || !requestIdPattern.test(filename.slice(0, -5))) continue;
    const id = filename.slice(0, -5);
    if (fs.existsSync(path.join(bridgeDirectory(directory), "responses", filename))) continue;
    let request: Record<string, unknown>;
    try {
      request = JSON.parse(fs.readFileSync(path.join(root, filename), "utf8")) as Record<string, unknown>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (request.id !== id || typeof request.workspace !== "string" ||
        !path.isAbsolute(request.workspace) || workspaceIdentity(request.workspace) !== workspaceIdentity(directory) ||
        typeof request.createdAt !== "number" || !Number.isFinite(request.createdAt) ||
        !request.question || typeof request.question !== "object") {
      throw new Error(`Invalid Copilot MCP question request: ${filename}`);
    }
    const raw = request.question as Record<string, unknown>;
    if (typeof raw.question !== "string" || typeof raw.header !== "string" ||
        !Array.isArray(raw.options) || raw.options.some((option: unknown) =>
          !option || typeof option !== "object" || typeof (option as Record<string, unknown>).label !== "string" ||
          typeof (option as Record<string, unknown>).description !== "string") ||
        (raw.multiple !== undefined && typeof raw.multiple !== "boolean") ||
        (raw.custom !== undefined && typeof raw.custom !== "boolean")) {
      throw new Error(`Invalid Copilot MCP question contents: ${filename}`);
    }
    const info: OcQuestionInfo = {
      question: raw.question,
      header: raw.header,
      options: raw.options.map((option: { label: string; description: string }) => ({
        label: option.label, description: option.description
      })),
      multiple: raw.multiple as boolean | undefined,
      custom: raw.custom as boolean | undefined
    };
    const context = request.context && typeof request.context === "object"
      ? request.context as Record<string, unknown> : {};
    const sessionId = typeof context.sessionId === "string" && context.sessionId ? context.sessionId : `request-${id}`;
    const gateId = `mcp:${id}`;
    const gateSessionId = `mcp:${sessionId}`;
    questions.push({
      request: { id: gateId, sessionID: gateSessionId, questions: [info] },
      status: "pending",
      stale: Date.now() - request.createdAt > staleAfterMs,
      firstSeenAt: request.createdAt,
      directory,
      sessionActive: null,
      provider: "mcp"
    });
    sessions.push({
      id: gateSessionId,
      title: typeof context.sessionTitle === "string" && context.sessionTitle
        ? context.sessionTitle : "Copilot MCP request",
      agent: typeof context.agent === "string" ? context.agent : undefined,
      active: null
    });
  }
  return { questions, sessions };
}

export function respondToCopilotRequest(
  directory: string,
  requestId: string,
  decision: "respond" | "cancel" | "quit",
  answers?: string[] | string[][],
): void {
  const id = requestId.startsWith("mcp:") ? requestId.slice(4) : "";
  if (!requestIdPattern.test(id)) throw new Error("Invalid Copilot MCP request ID.");
  const root = bridgeDirectory(directory);
  try {
    fs.statSync(path.join(root, "requests", `${id}.json`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("The Copilot request is no longer pending.");
    }
    throw error;
  }
  // The Questions view and inline cards send one answer array per question
  // (string[][]); the MCP response schema expects a flat string[]. Flatten a
  // single level so both surfaces validate.
  const flat =
    Array.isArray(answers) && answers.some((a) => Array.isArray(a))
      ? (answers as unknown as string[][]).flat()
      : answers;
  const responseDirectory = path.join(root, "responses");
  fs.mkdirSync(responseDirectory, { recursive: true, mode: 0o700 });
  const destination = path.join(responseDirectory, `${id}.json`);
  const temp = path.join(responseDirectory, `${id}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, JSON.stringify({ id, decision, ...(flat ? { answers: flat } : {}) }), { flag: "wx", mode: 0o600 });
    fs.linkSync(temp, destination);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}
