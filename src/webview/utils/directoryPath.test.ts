import { describe, expect, it } from "vitest";
import { isSameDirectory, relativeToDirectory } from "./directoryPath";

describe("isSameDirectory", () => {
  it("ignores the drive-letter case on Windows", () => {
    expect(isSameDirectory("D:\\User\\Git\\repo", "d:\\User\\Git\\repo")).toBe(true);
  });

  it("ignores the case of the whole Windows path", () => {
    expect(isSameDirectory("D:\\User\\Git\\Repo", "d:\\user\\git\\repo")).toBe(true);
  });

  it("ignores the slash direction on Windows", () => {
    expect(isSameDirectory("D:\\User\\Git\\repo", "d:/User/Git/repo")).toBe(true);
  });

  it("ignores trailing slashes", () => {
    expect(isSameDirectory("D:\\User\\Git\\repo\\", "D:\\User\\Git\\repo")).toBe(true);
    expect(isSameDirectory("/home/user/repo/", "/home/user/repo")).toBe(true);
  });

  it("matches UNC paths regardless of case", () => {
    expect(isSameDirectory("\\\\Server\\Share\\repo", "\\\\server\\share\\repo")).toBe(true);
  });

  it("tells different Windows directories apart", () => {
    expect(isSameDirectory("D:\\User\\Git\\repo", "D:\\User\\Git\\repo-worktree")).toBe(false);
    expect(isSameDirectory("D:\\User\\Git\\repo", "C:\\User\\Git\\repo")).toBe(false);
  });

  it("keeps POSIX paths case-sensitive", () => {
    expect(isSameDirectory("/work/Repo", "/work/repo")).toBe(false);
  });

  it("keeps backslashes in POSIX paths", () => {
    expect(isSameDirectory("/work/a\\b", "/work/a/b")).toBe(false);
  });

  it("matches the file system root only with itself", () => {
    expect(isSameDirectory("/", "/")).toBe(true);
    expect(isSameDirectory("/", "/home/user/repo")).toBe(false);
    expect(isSameDirectory("/", "")).toBe(false);
  });
});

describe("relativeToDirectory", () => {
  it("returns the path below a POSIX directory", () => {
    expect(relativeToDirectory("/home/user/repo/src/App.tsx", "/home/user/repo")).toBe("src/App.tsx");
    expect(relativeToDirectory("/home/user/repo/src/App.tsx", "/home/user/repo/")).toBe("src/App.tsx");
  });

  it("returns the path below a Windows directory with forward slashes", () => {
    expect(relativeToDirectory("D:\\User\\Git\\repo\\src\\App.tsx", "D:\\User\\Git\\repo")).toBe("src/App.tsx");
  });

  it("ignores the drive-letter case and the slash direction on Windows", () => {
    expect(relativeToDirectory("D:\\User\\Git\\repo\\src\\App.tsx", "d:\\User\\Git\\repo")).toBe("src/App.tsx");
    expect(relativeToDirectory("D:/User/Git/repo/src/App.tsx", "d:\\User\\Git\\repo\\")).toBe("src/App.tsx");
  });

  it("keeps the case of the relative part", () => {
    expect(relativeToDirectory("D:\\REPO\\Src\\App.tsx", "d:\\repo")).toBe("Src/App.tsx");
  });

  it("returns an empty string for the directory itself", () => {
    expect(relativeToDirectory("/home/user/repo", "/home/user/repo")).toBe("");
    expect(relativeToDirectory("D:\\User\\Git\\repo\\", "d:\\User\\Git\\repo")).toBe("");
  });

  it("rejects a sibling directory that shares the prefix", () => {
    expect(relativeToDirectory("/home/user/repo-worktree/a.ts", "/home/user/repo")).toBeUndefined();
    expect(relativeToDirectory("D:\\Git\\repo-worktree\\a.ts", "D:\\Git\\repo")).toBeUndefined();
  });

  it("rejects a path outside of the directory", () => {
    expect(relativeToDirectory("/etc/hosts", "/home/user/repo")).toBeUndefined();
    expect(relativeToDirectory("C:\\Windows\\system.ini", "D:\\Git\\repo")).toBeUndefined();
    expect(relativeToDirectory("src/App.tsx", "/home/user/repo")).toBeUndefined();
  });

  it("keeps POSIX paths case-sensitive", () => {
    expect(relativeToDirectory("/work/Repo/a.ts", "/work/repo")).toBeUndefined();
  });

  it("handles a root directory", () => {
    expect(relativeToDirectory("/home/user", "/")).toBe("home/user");
    expect(relativeToDirectory("C:\\Users\\dev", "c:\\")).toBe("Users/dev");
  });

  it("rejects an empty directory", () => {
    expect(relativeToDirectory("/home/user", "")).toBeUndefined();
  });
});
