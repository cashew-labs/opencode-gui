import * as fs from "fs";
import * as path from "path";
import { GatePermission, GateQuestion } from "./types";

export class HistoryStore {
  private file: string;
  private permissionFile: string;
  private logDirectory: string;

  constructor(baseDir: string, key: string) {
    const safe = key.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
    this.file = path.join(baseDir, `history-${safe}.json`);
    this.permissionFile = path.join(baseDir, `permissions-${safe}.json`);
    this.logDirectory = path.join(baseDir, "conversations");
  }

  load(): GateQuestion[] {
    try {
      const raw = fs.readFileSync(this.file, "utf8");
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (q: any) => q && q.request?.id && q.status && q.status !== "pending"
      ) as GateQuestion[];
    } catch {
      return [];
    }
  }

  loadPermissions(): GatePermission[] {
    try {
      const raw = fs.readFileSync(this.permissionFile, "utf8");
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (permission: any) =>
          permission && permission.request?.id && permission.request?.sessionID && permission.status !== "pending"
      ) as GatePermission[];
    } catch {
      return [];
    }
  }

  save(entries: GateQuestion[], permissions: GatePermission[] = []) {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const settled = entries.filter((q) => q.status !== "pending");
      fs.writeFileSync(this.file, JSON.stringify(settled.slice(0, 30)));
      const settledPermissions = permissions.filter((permission) => permission.status !== "pending");
      fs.writeFileSync(this.permissionFile, JSON.stringify(settledPermissions.slice(0, 30)));
    } catch {
      /* non-fatal */
    }
  }

  writeConversationLog(sessionId: string, messages: unknown[]): string {
    const safeSessionId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 100);
    if (!safeSessionId) throw new Error("Cannot write a conversation log without a session ID");
    fs.mkdirSync(this.logDirectory, { recursive: true });
    const file = path.join(this.logDirectory, `${safeSessionId}.json`);
    fs.writeFileSync(file, JSON.stringify({ sessionId, exportedAt: Date.now(), messages }, null, 2) + "\n");
    return file;
  }
}
