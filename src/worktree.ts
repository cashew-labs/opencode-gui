import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { promisify } from "util";

const exec = promisify(execFile);

async function git(directory: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", directory, ...args], {
    timeout: 60000,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  });
  return stdout.trim();
}

export async function prepareWorkItemWorktree(
  repository: string,
  worktreesDirectory: string,
  id: number,
  title: string
): Promise<{ directory: string; branch: string }> {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("A valid work item ID is required.");
  const root = await git(repository, "rev-parse", "--show-toplevel");
  const directory = path.join(worktreesDirectory, String(id));
  const existing = (await git(root, "branch", "--list", `workitem/${id}-*`, "--format=%(refname:short)"))
    .split("\n").filter(Boolean);
  if (existing.length > 1) throw new Error(`More than one branch exists for work item ${id}.`);
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "task";
  const branch = existing[0] ?? `workitem/${id}-${slug}`;

  if (fs.existsSync(directory)) {
    const activeBranch = await git(directory, "branch", "--show-current");
    const common = await git(directory, "rev-parse", "--git-common-dir");
    const originalCommon = await git(root, "rev-parse", "--git-common-dir");
    if (activeBranch !== branch || path.resolve(directory, common) !== path.resolve(root, originalCommon)) {
      throw new Error(`The worktree path ${directory} is not the expected work item branch.`);
    }
    return { directory, branch };
  }

  fs.mkdirSync(worktreesDirectory, { recursive: true });
  if (existing.length) {
    await git(root, "worktree", "add", directory, branch);
  } else {
    await git(root, "fetch", "origin", "develop");
    const latest = await git(root, "rev-parse", "FETCH_HEAD");
    await git(root, "worktree", "add", "-b", branch, directory, latest);
  }
  return { directory, branch };
}
