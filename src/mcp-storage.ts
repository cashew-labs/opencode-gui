import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod/v3";

const nonBlank = z.string().refine((value) => value.trim().length > 0, "Must not be blank");

export const questionSchema = z.object({
  question: nonBlank,
  header: z.string().optional(),
  options: z.array(z.object({
    label: nonBlank,
    description: z.string().optional()
  }).strict()).optional(),
  multiple: z.boolean().optional(),
  custom: z.boolean().optional()
}).strict();

export const contextSchema = z.object({
  sessionId: nonBlank.optional(),
  sessionTitle: nonBlank.optional(),
  agent: nonBlank.optional()
}).strict();

export const askInputSchema = questionSchema.extend({
  workspace: nonBlank.refine(path.isAbsolute, "Workspace must be an absolute path"),
  context: contextSchema.optional()
}).strict();

const responseSchema = z.object({
  id: z.string().uuid(),
  decision: z.enum(["respond", "cancel", "quit"]),
  // Surfaces that answer per-question send string[][]; accept both and
  // normalize to the flat string[] the rest of the protocol uses.
  answers: z
    .array(z.union([z.string(), z.array(z.string())]))
    .optional()
    .transform((answers) => (answers ? (answers.flat() as string[]) : answers)),
}).strict();

export type AskInput = z.infer<typeof askInputSchema>;
export type QuestionGateRequest = {
  id: string;
  workspace: string;
  createdAt: number;
  question: z.infer<typeof questionSchema> & { header: string; options: { label: string; description: string }[] };
  context?: z.infer<typeof contextSchema>;
};
export type QuestionGateResponse = z.infer<typeof responseSchema>;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function workspaceDirectory(workspace: string): string {
  if (!path.isAbsolute(workspace)) {
    throw new Error("Workspace must be an absolute path");
  }
  const resolved = path.resolve(workspace);
  const hash = createHash("sha256").update(process.platform === "win32" ? resolved.toLowerCase() : resolved).digest("hex").slice(0, 16);
  return path.join(homedir(), ".question-gate", "mcp", hash);
}

export function exchangePaths(workspace: string, id: string): { request: string; response: string } {
  if (!uuidPattern.test(id)) {
    throw new Error("Invalid request ID");
  }
  const root = workspaceDirectory(workspace);
  return {
    request: path.join(root, "requests", `${id}.json`),
    response: path.join(root, "responses", `${id}.json`)
  };
}

async function atomicWrite(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export async function createRequest(input: AskInput): Promise<QuestionGateRequest> {
  const { workspace, context, ...question } = askInputSchema.parse(input);
  if (question.custom === false && !question.options?.length) {
    throw new Error("At least one option is required when custom answers are disabled");
  }
  const labels = question.options?.map((option) => option.label) ?? [];
  if (new Set(labels).size !== labels.length) {
    throw new Error("Option labels must be unique");
  }
  const request: QuestionGateRequest = {
    id: randomUUID(),
    workspace: path.resolve(workspace),
    createdAt: Date.now(),
    question: {
      ...question,
      header: question.header ?? "",
      options: (question.options ?? []).map(({ label, description }) => ({ label, description: description ?? "" }))
    },
    ...(context === undefined ? {} : { context })
  };
  const paths = exchangePaths(request.workspace, request.id);
  await fs.mkdir(path.dirname(paths.response), { recursive: true, mode: 0o700 });
  const owner = path.join(workspaceDirectory(request.workspace), "owners", `${request.id}.json`);
  await atomicWrite(owner, { id: request.id, workspace: request.workspace, pid: process.pid });
  try {
    await atomicWrite(paths.request, request);
  } catch (error) {
    await deleteExchange(request.workspace, request.id);
    throw error;
  }
  return request;
}

export async function readResponse(workspace: string, id: string): Promise<QuestionGateResponse | undefined> {
  const file = exchangePaths(workspace, id).response;
  let contents: string;
  try {
    contents = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let response: QuestionGateResponse;
  try {
    response = responseSchema.parse(JSON.parse(contents));
  } catch (error) {
    throw new Error(`Invalid response for request ${id}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (response.id !== id) {
    throw new Error(`Invalid response for request ${id}: ID does not match`);
  }
  return response;
}

export async function writeResponse(workspace: string, response: QuestionGateResponse): Promise<boolean> {
  const validated = responseSchema.parse(response);
  const file = exchangePaths(workspace, validated.id).response;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, JSON.stringify(validated), { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      await fs.link(temporary, file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export function validateResponse(response: QuestionGateResponse, question: QuestionGateRequest["question"]): void {
  if (response.decision !== "respond") return;
  // Surfaces that answer per-question send string[][]; normalize to the flat
  // string[] the schema expects before validating.
  const answers =
    Array.isArray(response.answers) && response.answers.some((a) => Array.isArray(a))
      ? (response.answers as unknown as string[][]).flat()
      : response.answers;
  if (!answers?.length || answers.some((answer) => !answer.trim())) {
    throw new Error("A response must contain at least one non-blank answer");
  }
  const labels = new Set(question.options.map((option) => option.label));
  const customAllowed = question.custom !== false;
  if (!question.multiple) {
    if (answers.length > (customAllowed ? 2 : 1) ||
        (answers.length === 2 && !answers.some((answer) => labels.has(answer))) ||
        (answers.length === 2 && answers[0] !== answers[1] && answers.every((answer) => labels.has(answer))) ||
        (!customAllowed && answers.some((answer) => !labels.has(answer)))) {
      throw new Error("Response must contain at most one option and, if allowed, one custom answer");
    }
    return;
  }
  const selected = new Set<string>();
  let customCount = 0;
  for (const answer of answers) {
    if (labels.has(answer) && !selected.has(answer)) selected.add(answer);
    else customCount++;
  }
  if (customCount > (customAllowed ? 1 : 0)) {
    throw new Error("Response contains invalid or repeated options or too many custom answers");
  }
}

export async function deleteExchange(workspace: string, id: string): Promise<void> {
  const paths = exchangePaths(workspace, id);
  const results = await Promise.allSettled([
    fs.rm(paths.request, { force: true }),
    fs.rm(paths.response, { force: true })
  ]);
  const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed) throw failed.reason;
  await fs.rm(path.join(workspaceDirectory(workspace), "owners", `${id}.json`), { force: true });
}

export async function cleanupAbandonedRequests(): Promise<void> {
  const root = path.join(homedir(), ".question-gate", "mcp");
  const workspaces = await fs.readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of workspaces) {
    if (!entry.isDirectory() || !/^[0-9a-f]{16}$/.test(entry.name)) continue;
    const owners = path.join(root, entry.name, "owners");
    const stat = await fs.lstat(owners).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat?.isDirectory()) continue;
    for (const file of await fs.readdir(owners, { withFileTypes: true })) {
      if (!file.name.endsWith(".json")) continue;
      const id = file.name.slice(0, -5);
      if (!file.isFile() || !uuidPattern.test(id)) {
        throw new Error(`Invalid request owner file: ${path.join(owners, file.name)}`);
      }
      const ownerPath = path.join(owners, file.name);
      let contents: string;
      try {
        contents = await fs.readFile(ownerPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      let owner: { id?: unknown; workspace?: unknown; pid?: unknown };
      try {
        owner = JSON.parse(contents);
      } catch {
        throw new Error(`Invalid request owner JSON: ${ownerPath}`);
      }
      if (!owner || owner.id !== id || typeof owner.workspace !== "string" ||
          !path.isAbsolute(owner.workspace) || workspaceDirectory(owner.workspace) !== path.join(root, entry.name) ||
          typeof owner.pid !== "number" || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
        throw new Error(`Invalid request owner contents: ${ownerPath}`);
      }
      let dead = false;
      try {
        process.kill(owner.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") {
          dead = true;
        } else if ((error as NodeJS.ErrnoException).code !== "EPERM") {
          throw error;
        }
        // EPERM means the process may exist but cannot be inspected.
      }
      if (dead) await deleteExchange(owner.workspace, id);
    }
  }
}

export async function waitForResponse(workspace: string, id: string, signal: AbortSignal): Promise<QuestionGateResponse> {
  for (;;) {
    signal.throwIfAborted();
    const response = await readResponse(workspace, id);
    signal.throwIfAborted();
    if (response) return response;
    await delay(250, undefined, { signal });
  }
}
