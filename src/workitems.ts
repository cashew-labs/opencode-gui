import { execFile } from "child_process";
import { promisify } from "util";

const exec = promisify(execFile);
const organization = "https://dev.azure.com/MadSewer";
const project = "Application Development";

export interface WorkItem {
  id: number;
  title: string;
  state: string;
  type: string;
  url: string;
}

async function boards(args: string[]): Promise<unknown> {
  const { stdout } = await exec("az", [
    "boards", ...args,
    "--organization", organization,
    "--project", project,
    "--output", "json",
    "--only-show-errors"
  ], {
    timeout: 30000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, AZURE_EXTENSION_USE_DYNAMIC_INSTALL: "no" }
  });
  return JSON.parse(stdout);
}

function parseWorkItem(value: unknown): WorkItem {
  if (!value || typeof value !== "object") throw new Error("Azure DevOps returned an invalid work item.");
  const record = value as Record<string, unknown>;
  const fields = record.fields;
  if (typeof record.id !== "number" || !Number.isSafeInteger(record.id) || record.id <= 0 ||
      !fields || typeof fields !== "object") {
    throw new Error("Azure DevOps returned a work item without an ID or fields.");
  }
  const data = fields as Record<string, unknown>;
  if (typeof data["System.Title"] !== "string" || typeof data["System.State"] !== "string" ||
      typeof data["System.WorkItemType"] !== "string") {
    throw new Error(`Azure DevOps returned incomplete fields for work item ${record.id}.`);
  }
  return {
    id: record.id,
    title: data["System.Title"],
    state: data["System.State"],
    type: data["System.WorkItemType"],
    url: `${organization}/${encodeURIComponent(project)}/_workitems/edit/${record.id}`
  };
}

export async function searchWorkItems(text: string): Promise<WorkItem[]> {
  const search = text.trim();
  if (!search) throw new Error("Enter a work item ID or title to search.");
  if (/^\d+$/.test(search) && (!Number.isSafeInteger(Number(search)) || Number(search) <= 0)) {
    throw new Error("Enter a valid work item ID.");
  }
  const predicate = /^\d+$/.test(search)
    ? `[System.Id] = ${Number(search)}`
    : `[System.Title] CONTAINS '${search.replace(/'/g, "''")}'`;
  const query = `SELECT [System.Id], [System.Title], [System.State], [System.WorkItemType] FROM WorkItems WHERE [System.TeamProject] = @project AND ${predicate} ORDER BY [System.ChangedDate] DESC`;
  const result = await boards(["query", "--wiql", query]);
  if (!Array.isArray(result)) throw new Error("Azure DevOps returned an invalid work item search result.");
  return result.map(parseWorkItem);
}

export async function createWorkItem(title: string, description: string): Promise<WorkItem> {
  const trimmed = title.trim();
  if (!trimmed) throw new Error("Work item title cannot be empty.");
  const args = ["work-item", "create", "--type", "Task", "--title", trimmed];
  if (description.trim()) args.push("--description", description);
  return parseWorkItem(await boards(args));
}
