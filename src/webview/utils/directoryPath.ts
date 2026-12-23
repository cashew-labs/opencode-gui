/** Drive path (`C:\`, `C:/`) or UNC path (`\\server\share`). */
function isWindowsPath(path: string): boolean {
  return /^[a-zA-Z]:([\\/]|$)/.test(path) || path.startsWith("\\\\");
}

function toForwardSlashes(path: string): string {
  return path.replace(/\\/g, "/");
}

/** Strip trailing slashes, but keep a lone root (`/`) intact. */
function stripTrailingSlashes(path: string): string {
  return path.replace(/(?!^)\/+$/, "");
}

/**
 * Whether two directory paths point to the same directory.
 *
 * The OpenCode server and VSCode can spell the same Windows directory
 * differently (`D:\repo` vs `d:\repo`), so a plain string comparison is not
 * enough. Windows paths are compared case-insensitively and with either slash
 * direction. POSIX paths keep their case and their backslashes, because both
 * are significant there.
 */
export function isSameDirectory(a: string, b: string): boolean {
  return relativeToDirectory(a, b) === "";
}

/**
 * Path of `path` relative to `directory`.
 *
 * Returns `""` if both are the same directory and `undefined` if `path` is
 * not inside `directory` or `directory` is empty. Whether Windows rules apply
 * (case-insensitive, either slash direction) is decided by `directory`; the
 * result of a Windows path uses forward slashes.
 */
export function relativeToDirectory(path: string, directory: string): string | undefined {
  if (directory === "") return undefined;

  const windows = isWindowsPath(directory);
  const base = stripTrailingSlashes(windows ? toForwardSlashes(directory) : directory);
  const target = stripTrailingSlashes(windows ? toForwardSlashes(path) : path);

  // Compare the original strings piece by piece: Lowercasing can change the
  // length of a string, so the cut position must come from the original
  const head = target.slice(0, base.length);
  const matches = windows ? head.toLowerCase() === base.toLowerCase() : head === base;
  if (!matches) return undefined;

  const rest = target.slice(base.length);
  if (rest === "") return "";

  // A base that ends with a slash is the file system root
  if (base.endsWith("/")) return rest;

  // "/repo-worktree" starts with "/repo", but is not inside it
  if (!rest.startsWith("/")) return undefined;

  return rest.replace(/^\/+/, "");
}
