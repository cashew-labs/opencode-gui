/**
 * Pure git-output parsing / grouping / range logic for the OpenCode Delta
 * view. No vscode (or child_process) imports so every helper here is
 * unit-testable: DeltaViewProvider does the git execution and webview
 * rendering, this module does the text wrangling.
 */

/** A: local vs last push. B: after fetch, local vs live remote. */
export type DeltaMode = "local" | "afterFetch";

/** Group name for commits whose subject has no "prefix:" token. */
export const NO_PREFIX = "(no prefix)";

/**
 * git log format used by the Delta view: fields separated by 0x1f (unit
 * separator, never occurs in the fields we ask for) so parsing is exact.
 * %s (subject) never contains newlines, so records stay line-based.
 */
export const LOG_FIELD_SEP = "\x1f";
export const LOG_FORMAT = `--format=%H${LOG_FIELD_SEP}%h${LOG_FIELD_SEP}%an${LOG_FIELD_SEP}%aI${LOG_FIELD_SEP}%s`;

/** One parsed `git log` record. */
export interface LogEntry {
  sha: string;
  shortSha: string;
  author: string;
  date: string;
  subject: string;
}

/** A file touched by a commit, with its add/delete status and line stats. */
export interface DeltaFileChange {
  /** New path (destination for renames/copies). */
  path: string;
  /** Source path for renames/copies, when detected. */
  oldPath?: string;
  /** Raw name-status token: A, M, D, R<score>, C<score>, T, U, X. */
  status: string;
  additions: number;
  deletions: number;
  /** True for binary files (numstat reports "-"). */
  binary: boolean;
}

/** One commit with its impacted files and todo references. */
export interface DeltaCommit {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  date: string;
  files: DeltaFileChange[];
  additions: number;
  deletions: number;
  /** Todo ids referenced by the subject (`todo_...` / `workitem:...` tokens). */
  todoRefs: string[];
}

/** A subject-prefix group of commits (e.g. "feat", "fix(flow-03, db-01)"). */
export interface DeltaGroup {
  prefix: string;
  commits: DeltaCommit[];
}

/** Remote-tracking facts about the current branch. */
export interface BranchInfo {
  /** `git rev-parse --abbrev-ref HEAD` ("HEAD" when detached). */
  branch: string;
  /** `git rev-parse --abbrev-ref @{u}` — undefined when never pushed. */
  upstream?: string;
  /** Resolved remote default branch (origin/HEAD, else origin/main, else origin/master). */
  remoteDefault?: string;
  /** `origin/<branch>` when that live remote ref exists (mode B, after fetch). */
  liveRemoteBranch?: string;
}

/** Resolved base for a commit range. */
export interface BaseSelection {
  /** Range base ref, or null when there is no base (show all commits). */
  base: string | null;
  /** Human-readable description of the chosen base. */
  label: string;
}

/**
 * Strip C-style quoting git applies to paths with special characters
 * (`"a\tb"` -> `a<TAB>b`). Non-quoted input is returned unchanged.
 */
export function unquoteGitPath(value: string): string {
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) return value;
  const body = value.slice(1, -1);
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = body[++i];
    switch (next) {
      case "n": out += "\n"; break;
      case "t": out += "\t"; break;
      case "r": out += "\r"; break;
      case "b": out += "\b"; break;
      case "f": out += "\f"; break;
      case "v": out += "\v"; break;
      case "\\": out += "\\"; break;
      case '"': out += '"'; break;
      default:
        if (next !== undefined && next >= "0" && next <= "7") {
          const octal = body.slice(i, i + 3);
          const parsed = parseInt(octal, 8);
          if (!Number.isNaN(parsed)) {
            out += String.fromCharCode(parsed);
            i += 2;
            continue;
          }
        }
        out += next ?? "";
    }
  }
  return out;
}

/**
 * Parse `git log` output produced with {@link LOG_FORMAT}. One record per
 * line; fields separated by 0x1f.
 */
export function parseLogOutput(output: string): LogEntry[] {
  const entries: LogEntry[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split(LOG_FIELD_SEP);
    if (parts.length < 5) continue;
    entries.push({
      sha: parts[0],
      shortSha: parts[1],
      author: parts[2],
      date: parts[3],
      subject: parts.slice(4).join(LOG_FIELD_SEP),
    });
  }
  return entries;
}

/**
 * Parse `git log --format=%H%x1f%s` output into sha -> subject pairs
 * (newest first). Used to index todo references across full history.
 */
export function parseLogRefs(output: string): Array<{ sha: string; subject: string }> {
  const entries: Array<{ sha: string; subject: string }> = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const sep = line.indexOf(LOG_FIELD_SEP);
    if (sep < 0) continue;
    entries.push({ sha: line.slice(0, sep), subject: line.slice(sep + 1) });
  }
  return entries;
}

/** One `git show --name-status` line. */
export interface NameStatusEntry {
  /** Raw status token: A, M, D, T, U, X, or R<score>/C<score>. */
  status: string;
  path: string;
  oldPath?: string;
}

/**
 * Parse `git show --format= --name-status -M <sha>` output. Lines look like
 * `A\tpath`, `M\tpath`, `R100\told\tnew`; paths may be C-quoted by git.
 */
export function parseNameStatus(output: string): NameStatusEntry[] {
  const entries: NameStatusEntry[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t").map((part) => unquoteGitPath(part));
    if (parts.length < 2) continue;
    const status = parts[0];
    if (!/^[A-Z]/.test(status)) continue;
    if (/^[RC]\d+$/.test(status) && parts.length >= 3) {
      entries.push({ status, path: parts[2], oldPath: parts[1] });
      continue;
    }
    entries.push({ status, path: parts[1] });
  }
  return entries;
}

/** One `git show --numstat` line. */
export interface NumstatEntry {
  path: string;
  oldPath?: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

/**
 * Expand git's brace rename form (`pre/{a => b}/post`, possibly with
 * several groups) into the old and new full paths.
 */
function expandBraces(value: string): { oldPath: string; newPath: string } {
  const open = value.indexOf("{");
  const close = value.indexOf("}", open + 1);
  if (open < 0 || close < 0 || !value.slice(open + 1, close).includes(" => ")) {
    return { oldPath: value, newPath: value };
  }
  const inside = value.slice(open + 1, close);
  const arrow = inside.indexOf(" => ");
  const prefix = value.slice(0, open);
  const suffix = value.slice(close + 1);
  const oldSide = expandBraces(prefix + inside.slice(0, arrow) + suffix);
  const newSide = expandBraces(prefix + inside.slice(arrow + " => ".length) + suffix);
  return { oldPath: oldSide.oldPath, newPath: newSide.newPath };
}

/**
 * Split a numstat rename path (`old => new`, `dir/{a => b}/f`, or a mix)
 * into its old and new paths. Returns the path unchanged when it is not a
 * rename.
 */
export function splitRenamePath(raw: string): { path: string; oldPath?: string } | null {
  const value = unquoteGitPath(raw);
  if (value.includes("{")) {
    const { oldPath, newPath } = expandBraces(value);
    if (oldPath !== newPath) return { path: newPath, oldPath };
    return { path: value };
  }
  const arrow = value.indexOf(" => ");
  if (arrow < 0) return { path: value };
  const oldPath = unquoteGitPath(value.slice(0, arrow).trim());
  const newPath = unquoteGitPath(value.slice(arrow + " => ".length).trim());
  return { path: newPath, oldPath };
}

/**
 * Parse `git show --format= --numstat -M <sha>` output. Lines look like
 * `3\t1\tpath`, `-\t-\tbin.dat` (binary), or rename forms handled by
 * {@link splitRenamePath}.
 */
export function parseNumstat(output: string): NumstatEntry[] {
  const entries: NumstatEntry[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const firstTab = line.indexOf("\t");
    if (firstTab < 0) continue;
    const secondTab = line.indexOf("\t", firstTab + 1);
    if (secondTab < 0) continue;
    const addText = line.slice(0, firstTab);
    const delText = line.slice(firstTab + 1, secondTab);
    const rawPath = line.slice(secondTab + 1);
    const binary = addText === "-" || delText === "-";
    const additions = binary ? 0 : Number.parseInt(addText, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(delText, 10) || 0;
    const rename = splitRenamePath(rawPath);
    entries.push({
      path: rename?.path ?? unquoteGitPath(rawPath),
      ...(rename?.oldPath ? { oldPath: rename.oldPath } : {}),
      additions,
      deletions,
      binary,
    });
  }
  return entries;
}

/**
 * Merge name-status and numstat output for one commit into file changes
 * keyed by new path, preserving name-status order. Files only present in
 * numstat are kept with status "M" (best guess); files only in name-status
 * get zero stats.
 */
export function buildFiles(nameStatusOutput: string, numstatOutput: string): DeltaFileChange[] {
  const nameStatus = parseNameStatus(nameStatusOutput);
  const numstat = parseNumstat(numstatOutput);
  const statsByPath = new Map<string, NumstatEntry>();
  for (const entry of numstat) statsByPath.set(entry.path, entry);

  const files: DeltaFileChange[] = [];
  const seen = new Set<string>();
  for (const entry of nameStatus) {
    const stats = statsByPath.get(entry.path);
    seen.add(entry.path);
    files.push({
      path: entry.path,
      ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
      status: entry.status,
      additions: stats?.additions ?? 0,
      deletions: stats?.deletions ?? 0,
      binary: stats?.binary ?? false,
    });
  }
  for (const entry of numstat) {
    if (seen.has(entry.path)) continue;
    files.push({
      path: entry.path,
      ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
      status: "M",
      additions: entry.additions,
      deletions: entry.deletions,
      binary: entry.binary,
    });
  }
  return files;
}

/**
 * The subject prefix: text before the first ":" (e.g. "feat",
 * "fix(flow-03, db-01)", "workitem"), or {@link NO_PREFIX} when the subject
 * has no colon or nothing precedes it.
 */
export function prefixOf(subject: string): string {
  const colon = subject.indexOf(":");
  if (colon <= 0) return NO_PREFIX;
  const prefix = subject.slice(0, colon).trim();
  return prefix.length ? prefix : NO_PREFIX;
}

/**
 * Group commits by subject prefix. Groups are ordered alphabetically with
 * the no-prefix group last; commits keep their input order (newest first)
 * inside each group. When `enabled` is false every commit lands in a single
 * group with an empty prefix so callers can render a flat list uniformly.
 */
export function groupByPrefix(commits: DeltaCommit[], enabled: boolean): DeltaGroup[] {
  if (!enabled) {
    return commits.length ? [{ prefix: "", commits: [...commits] }] : [];
  }
  const byPrefix = new Map<string, DeltaCommit[]>();
  for (const commit of commits) {
    const prefix = prefixOf(commit.subject);
    const bucket = byPrefix.get(prefix);
    if (bucket) bucket.push(commit);
    else byPrefix.set(prefix, [commit]);
  }
  const groups: DeltaGroup[] = [];
  for (const [prefix, groupCommits] of byPrefix) {
    if (prefix === NO_PREFIX) continue;
    groups.push({ prefix, commits: groupCommits });
  }
  groups.sort((a, b) => a.prefix.localeCompare(b.prefix));
  const noPrefix = byPrefix.get(NO_PREFIX);
  if (noPrefix) groups.push({ prefix: NO_PREFIX, commits: noPrefix });
  return groups;
}

/**
 * Pick the commit-range base for a view mode.
 *
 * - Mode A (local vs last push): upstream when it exists, else the remote
 *   default branch, else no base (never-pushed branches show ALL commits).
 * - Mode B (after fetch, vs live remote): `origin/<current-branch>` when
 *   that live ref exists, else the remote default, else no base.
 */
export function pickBase(branch: BranchInfo, mode: DeltaMode): BaseSelection {
  if (mode === "afterFetch") {
    if (branch.liveRemoteBranch) {
      return { base: branch.liveRemoteBranch, label: `live remote ${branch.liveRemoteBranch}` };
    }
    if (branch.remoteDefault) {
      return { base: branch.remoteDefault, label: `remote default ${branch.remoteDefault}` };
    }
    return { base: null, label: "no remote base — showing all commits" };
  }
  if (branch.upstream) {
    return { base: branch.upstream, label: `upstream ${branch.upstream}` };
  }
  if (branch.remoteDefault) {
    return { base: branch.remoteDefault, label: `remote default ${branch.remoteDefault}` };
  }
  return { base: null, label: "never pushed — showing all commits" };
}

const TODO_REF_PATTERN = /todo_[0-9a-f]{16}/g;
const WORKITEM_REF_PATTERN = /workitem:[A-Za-z0-9_-]+/g;

/**
 * Todo references in a commit subject: `todo_<16 hex>` ids and
 * `workitem:<id>` tokens, deduplicated, first-seen order.
 */
export function extractTodoRefs(subject: string): string[] {
  const refs: string[] = [];
  for (const match of subject.matchAll(TODO_REF_PATTERN)) {
    if (!refs.includes(match[0])) refs.push(match[0]);
  }
  for (const match of subject.matchAll(WORKITEM_REF_PATTERN)) {
    if (!refs.includes(match[0])) refs.push(match[0]);
  }
  return refs;
}

/**
 * Index todo references across log entries (newest first): ref -> sha of
 * the newest commit referencing it.
 */
export function buildTodoRefIndex(
  entries: Array<{ sha: string; subject: string }>,
): Map<string, string> {
  const index = new Map<string, string>();
  for (const entry of entries) {
    for (const ref of extractTodoRefs(entry.subject)) {
      if (!index.has(ref)) index.set(ref, entry.sha);
    }
  }
  return index;
}
