import { execFile } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";
import { ArchiveEntryInfo, ArchiveInfo, GateQuestion } from "./types";

const pexec = promisify(execFile);

// Archive rule (documented in README): closed questions land in an inbox
// directory (open/<id>.json). When the inbox is non-empty and its oldest file
// is less than an hour old, closes append to the current batch; otherwise the
// inbox is drained into a new questions-<UTC timestamp>.zip (or a .jsonl
// fallback when no `zip` binary exists).
export const ARCHIVE_BATCH_WINDOW_MS = 60 * 60 * 1000;

export function archiveWorkspaceKey(directory: string): string {
  const resolved = path.resolve(directory);
  const identity = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return crypto.createHash("sha256").update(identity).digest("hex").slice(0, 16);
}

function safeFileName(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 120);
  return safe || "question";
}

function entryIdFromFileName(name: string): string {
  return name.replace(/\.json$/, "").replace(/_/g, ":");
}

function utcStamp(date: Date): string {
  return date.toISOString().replace(/[:]/g, "-").replace(/\.\d{3}Z$/, "Z");
}

function parseZipStamp(date: string, time: string): number {
  // unzip -ZT prints dates as YYYYMMDD and times as HHMMSS (UTC).
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(4, 6)) - 1;
  const day = Number(date.slice(6, 8));
  const hour = Number(time.slice(0, 2));
  const minute = Number(time.slice(2, 4));
  const second = Number(time.slice(4, 6));
  const parsed = Date.UTC(year, month, day, hour, minute, second);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function isZipName(name: string): boolean {
  return name.endsWith(".zip");
}

function isJsonlName(name: string): boolean {
  return name.endsWith(".jsonl");
}

export class QuestionArchiveStore {
  private readonly root: string;
  private readonly inbox: string;

  constructor(baseDir: string, directory: string) {
    this.root = path.join(baseDir, "archive", archiveWorkspaceKey(directory));
    this.inbox = path.join(this.root, "open");
  }

  archiveRoot(): string {
    return this.root;
  }

  inboxDirectory(): string {
    return this.inbox;
  }

  private ensureInbox(): void {
    fs.mkdirSync(this.inbox, { recursive: true });
  }

  private oldestInboxFile(): { file: string; mtimeMs: number } | undefined {
    let names: string[];
    try {
      names = fs.readdirSync(this.inbox);
    } catch {
      return undefined;
    }
    let oldest: { file: string; mtimeMs: number } | undefined;
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(this.inbox, name);
      try {
        const mtimeMs = fs.statSync(file).mtimeMs;
        if (!oldest || mtimeMs < oldest.mtimeMs) oldest = { file, mtimeMs };
      } catch {
        /* file vanished mid-scan */
      }
    }
    return oldest;
  }

  private async zipAvailable(): Promise<boolean> {
    try {
      await pexec("zip", ["-v"]);
      return true;
    } catch {
      return false;
    }
  }

  private async drainInbox(): Promise<ArchiveInfo | undefined> {
    const oldest = this.oldestInboxFile();
    if (!oldest) return undefined;
    const names = fs
      .readdirSync(this.inbox)
      .filter((name) => name.endsWith(".json"))
      .sort();
    if (names.length === 0) return undefined;

    const stamp = utcStamp(new Date());
    if (await this.zipAvailable()) {
      const archiveName = `questions-${stamp}.zip`;
      const archivePath = path.join(this.root, archiveName);
      // zip stores paths relative to the cwd, so run it inside the inbox.
      await pexec("zip", ["-rq", archivePath, "."], { cwd: this.inbox });
      for (const name of names) fs.unlinkSync(path.join(this.inbox, name));
      const entries = await this.readZipEntries(archivePath);
      return {
        name: archiveName,
        path: archivePath,
        mtime: fs.statSync(archivePath).mtimeMs,
        count: entries.length || names.length,
        format: "zip",
        entries: entries.length ? entries : names.map((name) => ({
          id: name.slice(0, -5),
          name,
          size: 0,
          mtime: fs.statSync(archivePath).mtimeMs
        }))
      };
    }

    // Fallback: no zip binary — store the batch as a single .jsonl file.
    const archiveName = `questions-${stamp}.jsonl`;
    const archivePath = path.join(this.root, archiveName);
    const lines: string[] = [];
    for (const name of names) {
      const raw = fs.readFileSync(path.join(this.inbox, name), "utf8");
      lines.push(raw.trimEnd());
      fs.unlinkSync(path.join(this.inbox, name));
    }
    fs.writeFileSync(archivePath, lines.join("\n") + "\n");
    const entries: ArchiveEntryInfo[] = names.map((name, index) => ({
      id: name.slice(0, -5),
      name,
      size: Buffer.byteLength(lines[index]),
      mtime: fs.statSync(archivePath).mtimeMs
    }));
    return {
      name: archiveName,
      path: archivePath,
      mtime: fs.statSync(archivePath).mtimeMs,
      count: entries.length,
      format: "jsonl",
      entries
    };
  }

  private async readZipEntries(archivePath: string): Promise<ArchiveEntryInfo[]> {
    let stdout: string;
    try {
      ({ stdout } = await pexec("unzip", ["-ZT", archivePath]));
    } catch {
      return [];
    }
    const entries: ArchiveEntryInfo[] = [];
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.endsWith(".json")) continue;
      // unzip -ZT lines look like:
      // -rw-r--r--  3.0 unx     1234 tx stor 20261215.153013 ./q-1.json
      const match = trimmed.match(/^(\S+)\s+(\S+)\s+(\S+)\s+(\d+)\s+\S+\s+\S+\s+(\d{8})\.(\d{6})\s+(.+)$/);
      if (!match) continue;
      const entryName = match[7];
      entries.push({
        id: entryIdFromFileName(entryName),
        name: entryName.replace(/^\.\//, ""),
        size: Number(match[4]),
        mtime: parseZipStamp(match[5], match[6]) || fs.statSync(archivePath).mtimeMs
      });
    }
    return entries;
  }

  async close(question: GateQuestion): Promise<ArchiveInfo | undefined> {
    this.ensureInbox();
    const oldest = this.oldestInboxFile();
    const batchOpen = oldest !== undefined && Date.now() - oldest.mtimeMs < ARCHIVE_BATCH_WINDOW_MS;
    const id = safeFileName(question.request.id);
    const file = path.join(this.inbox, `${id}.json`);
    const record: GateQuestion = { ...question, closedAt: Date.now() };
    fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
    if (batchOpen) return undefined;
    return this.drainInbox();
  }

  async listArchives(): Promise<ArchiveInfo[]> {
    let names: string[];
    try {
      names = fs.readdirSync(this.root);
    } catch {
      return [];
    }
    const archives: ArchiveInfo[] = [];
    for (const name of names) {
      if (!isZipName(name) && !isJsonlName(name)) continue;
      const archivePath = path.join(this.root, name);
      try {
        const stat = fs.statSync(archivePath);
        const format: ArchiveInfo["format"] = isZipName(name) ? "zip" : "jsonl";
        const entries = format === "zip" ? await this.readZipEntries(archivePath) : this.readJsonlEntries(archivePath);
        archives.push({
          name,
          path: archivePath,
          mtime: stat.mtimeMs,
          count: entries.length,
          format,
          entries
        });
      } catch {
        /* unreadable archive — skip */
      }
    }
    return archives.sort((a, b) => b.mtime - a.mtime);
  }

  private readJsonlEntries(archivePath: string): ArchiveEntryInfo[] {
    const entries: ArchiveEntryInfo[] = [];
    let raw: string;
    try {
      raw = fs.readFileSync(archivePath, "utf8");
    } catch {
      return entries;
    }
    const mtime = fs.statSync(archivePath).mtimeMs;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as GateQuestion;
        const id = parsed?.request?.id;
        if (!id) continue;
        entries.push({ id, name: `${safeFileName(id)}.json`, size: Buffer.byteLength(trimmed), mtime });
      } catch {
        /* skip malformed line */
      }
    }
    return entries;
  }

  async readEntry(archiveName: string, entryId: string): Promise<GateQuestion | undefined> {
    const safeArchive = path.basename(archiveName);
    const archivePath = path.join(this.root, safeArchive);
    if (isZipName(safeArchive)) {
      if (!fs.existsSync(archivePath)) return undefined;
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "questiongate-archive-"));
      try {
        await pexec("unzip", ["-oq", archivePath, `${safeFileName(entryId)}.json`, "-d", tempRoot]);
        const file = path.join(tempRoot, `${safeFileName(entryId)}.json`);
        if (!fs.existsSync(file)) return undefined;
        return JSON.parse(fs.readFileSync(file, "utf8")) as GateQuestion;
      } catch {
        return undefined;
      } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    }
    if (isJsonlName(safeArchive)) {
      if (!fs.existsSync(archivePath)) return undefined;
      const raw = fs.readFileSync(archivePath, "utf8");
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as GateQuestion;
          if (parsed?.request?.id === entryId) return parsed;
        } catch {
          /* skip malformed line */
        }
      }
    }
    return undefined;
  }
}