import { describe, expect, it } from "vitest";
import {
  type DeltaCommit,
  LOG_FIELD_SEP,
  NO_PREFIX,
  buildFiles,
  buildTodoRefIndex,
  extractTodoRefs,
  groupByPrefix,
  parseLogOutput,
  parseLogRefs,
  parseNameStatus,
  parseNumstat,
  pickBase,
  prefixOf,
  splitRenamePath,
  unquoteGitPath,
} from "../delta";

function commit(subject: string, sha = shaFor(subject)): DeltaCommit {
  return {
    sha,
    shortSha: sha.slice(0, 7),
    subject,
    author: "Dev",
    date: "2026-12-31T10:00:00+01:00",
    files: [],
    additions: 0,
    deletions: 0,
    todoRefs: extractTodoRefs(subject),
  };
}

function shaFor(subject: string): string {
  let hash = 0;
  for (const ch of subject) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  return hash.toString(16).padStart(40, "0");
}

describe("unquoteGitPath", () => {
  it("unescapes C-style quoted paths and passes plain paths through", () => {
    expect(unquoteGitPath('"src/a\\tb.ts"')).toBe("src/a\tb.ts");
    expect(unquoteGitPath('"say \\"hi\\""')).toBe('say "hi"');
    expect(unquoteGitPath("src/plain.ts")).toBe("src/plain.ts");
    expect(unquoteGitPath('""')).toBe("");
  });
});

describe("parseNameStatus", () => {
  it("parses add/modify/delete lines", () => {
    const output = ["A\tsrc/new.ts", "M\tsrc/old.ts", "D\tsrc/gone.ts"].join("\n");
    expect(parseNameStatus(output)).toEqual([
      { status: "A", path: "src/new.ts" },
      { status: "M", path: "src/old.ts" },
      { status: "D", path: "src/gone.ts" },
    ]);
  });

  it("parses rename and copy lines with similarity scores", () => {
    const output = ["R100\told.ts\tnew.ts", "C75\ta.ts\tb.ts"].join("\n");
    expect(parseNameStatus(output)).toEqual([
      { status: "R100", path: "new.ts", oldPath: "old.ts" },
      { status: "C75", path: "b.ts", oldPath: "a.ts" },
    ]);
  });

  it("unquotes paths and skips malformed lines", () => {
    const output = ['A\t"src/a\\tb.ts"', "garbage-without-tab", ""].join("\n");
    expect(parseNameStatus(output)).toEqual([{ status: "A", path: "src/a\tb.ts" }]);
  });

  it("returns an empty list for empty output", () => {
    expect(parseNameStatus("")).toEqual([]);
    expect(parseNameStatus("\n\n")).toEqual([]);
  });
});

describe("splitRenamePath", () => {
  it("splits plain arrow renames", () => {
    expect(splitRenamePath("old.ts => new.ts")).toEqual({ path: "new.ts", oldPath: "old.ts" });
  });

  it("splits brace renames and keeps the surrounding path", () => {
    expect(splitRenamePath("src/{a.ts => b.ts}")).toEqual({ path: "src/b.ts", oldPath: "src/a.ts" });
    expect(splitRenamePath("pre/{a => b}/mid/{c => d}/post")).toEqual({
      path: "pre/b/mid/d/post",
      oldPath: "pre/a/mid/c/post",
    });
  });

  it("returns the path unchanged when there is no rename", () => {
    expect(splitRenamePath("src/plain.ts")).toEqual({ path: "src/plain.ts" });
  });
});

describe("parseNumstat", () => {
  it("parses additions/deletions", () => {
    const output = ["3\t1\tsrc/a.ts", "10\t0\tsrc/b.ts"].join("\n");
    expect(parseNumstat(output)).toEqual([
      { path: "src/a.ts", additions: 3, deletions: 1, binary: false },
      { path: "src/b.ts", additions: 10, deletions: 0, binary: false },
    ]);
  });

  it("marks binary files and zeroes their stats", () => {
    expect(parseNumstat("-\t-\timg.png")).toEqual([
      { path: "img.png", additions: 0, deletions: 0, binary: true },
    ]);
  });

  it("parses rename and brace forms", () => {
    const plain = parseNumstat("5\t0\told.ts => new.ts");
    expect(plain).toEqual([{ path: "new.ts", oldPath: "old.ts", additions: 5, deletions: 0, binary: false }]);
    const brace = parseNumstat("2\t2\tsrc/{a.ts => b.ts}");
    expect(brace).toEqual([{ path: "src/b.ts", oldPath: "src/a.ts", additions: 2, deletions: 2, binary: false }]);
  });

  it("skips malformed lines", () => {
    expect(parseNumstat("no-tabs-here\n")).toEqual([]);
  });
});

describe("buildFiles", () => {
  it("merges name-status and numstat by path", () => {
    const nameStatus = ["A\tsrc/new.ts", "R100\told.ts\tnew.ts", "M\tsrc/mod.ts"].join("\n");
    const numstat = ["4\t0\tsrc/new.ts", "1\t2\tsrc/mod.ts"].join("\n");
    const files = buildFiles(nameStatus, numstat);
    expect(files).toEqual([
      { path: "src/new.ts", status: "A", additions: 4, deletions: 0, binary: false },
      { path: "new.ts", oldPath: "old.ts", status: "R100", additions: 0, deletions: 0, binary: false },
      { path: "src/mod.ts", status: "M", additions: 1, deletions: 2, binary: false },
    ]);
  });

  it("keeps numstat-only entries with a best-guess status", () => {
    const files = buildFiles("", "7\t3\tsrc/only-numstat.ts");
    expect(files).toEqual([
      { path: "src/only-numstat.ts", status: "M", additions: 7, deletions: 3, binary: false },
    ]);
  });

  it("propagates the binary flag", () => {
    const files = buildFiles("M\timg.png", "-\t-\timg.png");
    expect(files[0]).toMatchObject({ status: "M", binary: true, additions: 0, deletions: 0 });
  });
});

describe("parseLogOutput", () => {
  it("splits unit-separated fields into log entries", () => {
    const line = ["sha1", "sha1short", "Ada", "2026-12-31T10:00:00+01:00", "feat: thing"].join(LOG_FIELD_SEP);
    const entries = parseLogOutput(line + "\n");
    expect(entries).toEqual([
      {
        sha: "sha1",
        shortSha: "sha1short",
        author: "Ada",
        date: "2026-12-31T10:00:00+01:00",
        subject: "feat: thing",
      },
    ]);
  });

  it("skips blank and short lines", () => {
    expect(parseLogOutput("\nonly\ttwo\tfields\n")).toEqual([]);
  });
});

describe("parseLogRefs", () => {
  it("pairs sha with subject from %H%x1f%s output", () => {
    const output = [
      "aaa" + LOG_FIELD_SEP + "feat: todo_0123456789abcdef",
      "bbb" + LOG_FIELD_SEP + "chore: nothing",
    ].join("\n");
    expect(parseLogRefs(output)).toEqual([
      { sha: "aaa", subject: "feat: todo_0123456789abcdef" },
      { sha: "bbb", subject: "chore: nothing" },
    ]);
  });
});

describe("prefixOf", () => {
  it("takes the text before the first colon", () => {
    expect(prefixOf("feat: add thing")).toBe("feat");
    expect(prefixOf("fix(flow-03, db-01): repair")).toBe("fix(flow-03, db-01)");
    expect(prefixOf("workitem:todo_abc")).toBe("workitem");
    expect(prefixOf("chore: a: b: c")).toBe("chore");
  });

  it("falls back to the no-prefix marker", () => {
    expect(prefixOf("no colon here")).toBe(NO_PREFIX);
    expect(prefixOf(": leading colon")).toBe(NO_PREFIX);
    expect(prefixOf("feat : trimmed")).toBe("feat");
    expect(prefixOf("  : spaces only")).toBe(NO_PREFIX);
  });
});

describe("groupByPrefix", () => {
  it("groups by prefix with multi-token scopes, alphabetically, no-prefix last", () => {
    const commits = [
      commit("feat: first"),
      commit("fix(flow-03, db-01): scoped"),
      commit("feat: second"),
      commit("workitem:todo_0123456789abcdef"),
      commit("just a note"),
      commit("chore: tidy"),
    ];
    const groups = groupByPrefix(commits, true);
    expect(groups.map((g) => g.prefix)).toEqual(["chore", "feat", "fix(flow-03, db-01)", "workitem", NO_PREFIX]);
    expect(groups[1].commits.map((c) => c.subject)).toEqual(["feat: first", "feat: second"]);
    expect(groups.find((g) => g.prefix === NO_PREFIX)?.commits).toHaveLength(1);
  });

  it("keeps commit order inside each group", () => {
    const commits = [commit("feat: newer"), commit("fix: other"), commit("feat: older")];
    const groups = groupByPrefix(commits, true);
    expect(groups.find((g) => g.prefix === "feat")?.commits.map((c) => c.subject)).toEqual([
      "feat: newer",
      "feat: older",
    ]);
  });

  it("returns one flat group when disabled", () => {
    const commits = [commit("feat: a"), commit("no prefix b")];
    const groups = groupByPrefix(commits, false);
    expect(groups).toHaveLength(1);
    expect(groups[0].prefix).toBe("");
    expect(groups[0].commits).toHaveLength(2);
  });

  it("returns nothing for empty input", () => {
    expect(groupByPrefix([], true)).toEqual([]);
    expect(groupByPrefix([], false)).toEqual([]);
  });
});

describe("pickBase", () => {
  const branch = { branch: "main", upstream: "origin/main", remoteDefault: "origin/main" };

  it("mode A prefers upstream, then remote default, then no base", () => {
    expect(pickBase(branch, "local")).toEqual({ base: "origin/main", label: "upstream origin/main" });
    expect(pickBase({ branch: "feature", remoteDefault: "origin/main" }, "local")).toEqual({
      base: "origin/main",
      label: "remote default origin/main",
    });
    expect(pickBase({ branch: "feature" }, "local")).toEqual({
      base: null,
      label: "never pushed — showing all commits",
    });
  });

  it("mode B prefers the live remote branch, then remote default, then no base", () => {
    expect(
      pickBase({ branch: "feature", liveRemoteBranch: "origin/feature", remoteDefault: "origin/main" }, "afterFetch"),
    ).toEqual({ base: "origin/feature", label: "live remote origin/feature" });
    expect(pickBase({ branch: "feature", remoteDefault: "origin/main" }, "afterFetch")).toEqual({
      base: "origin/main",
      label: "remote default origin/main",
    });
    expect(pickBase({ branch: "feature" }, "afterFetch")).toEqual({
      base: null,
      label: "no remote base — showing all commits",
    });
  });

  it("mode B ignores a stale upstream when the live branch is gone", () => {
    // Never pushed locally: upstream undefined even though mode A would use remote default.
    const info = { branch: "fresh", upstream: undefined, remoteDefault: "origin/main" };
    expect(pickBase(info, "local").base).toBe("origin/main");
    expect(pickBase({ ...info, liveRemoteBranch: undefined }, "afterFetch").base).toBe("origin/main");
  });
});

describe("extractTodoRefs", () => {
  it("finds todo ids and workitem tokens", () => {
    expect(extractTodoRefs("feat: fix for todo_0123456789abcdef")).toEqual(["todo_0123456789abcdef"]);
    expect(extractTodoRefs("workitem:42 and todo_aaaabbbbccccdddd")).toEqual([
      "todo_aaaabbbbccccdddd",
      "workitem:42",
    ]);
  });

  it("requires exactly 16 lowercase hex chars for todo ids", () => {
    expect(extractTodoRefs("todo_0123456789abcde")).toEqual([]);
    expect(extractTodoRefs("todo_0123456789abcdef0")).toEqual(["todo_0123456789abcdef"]);
    expect(extractTodoRefs("TODO_0123456789ABCDEF")).toEqual([]);
  });

  it("deduplicates repeated refs", () => {
    expect(extractTodoRefs("todo_aaaabbbbccccdddd plus todo_aaaabbbbccccdddd")).toEqual([
      "todo_aaaabbbbccccdddd",
    ]);
  });

  it("accepts word characters in workitem ids", () => {
    expect(extractTodoRefs("workitem:ABC-123_x")).toEqual(["workitem:ABC-123_x"]);
  });
});

describe("buildTodoRefIndex", () => {
  it("maps each ref to the newest commit referencing it", () => {
    const index = buildTodoRefIndex([
      { sha: "new", subject: "feat: todo_aaaabbbbccccdddd" },
      { sha: "old", subject: "fix: todo_aaaabbbbccccdddd and workitem:7" },
    ]);
    expect(index.get("todo_aaaabbbbccccdddd")).toBe("new");
    expect(index.get("workitem:7")).toBe("old");
  });

  it("returns an empty index for no refs", () => {
    expect(buildTodoRefIndex([{ sha: "a", subject: "chore: nothing" }]).size).toBe(0);
  });
});
