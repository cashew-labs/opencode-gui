import { createOpencodeClient, type OpencodeClient } from "@opencode-ai/sdk/v2/client";
import * as vscode from "vscode";
import { getLogger } from "./extension";
import type { IncomingMessage } from "./shared/messages";
import { unwrapList } from "./shared/listResponse";
import {
  applyServerOverrides,
  getOpenCodeServerUrl,
  getOpenCodeServerOrigin,
  opencodeAuthHeader,
} from "./shared/opencodeServer";
import { OpenCodeServerProcess } from "./shared/OpenCodeServerProcess";

interface OpencodeInstance {
  client: OpencodeClient;
  server: {
    url: string;
    close(): void;
  };
}

// Normalize a configured serverUrl to its origin for change detection.
// Returns the default origin when unset/invalid so the comparison is stable.
function normalizeOrigin(configuredUrl: string | null | undefined): string {
  if (!configuredUrl || !configuredUrl.trim()) {
    return getOpenCodeServerOrigin();
  }
  try {
    const parsed = new URL(configuredUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return getOpenCodeServerOrigin();
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return getOpenCodeServerOrigin();
  }
}

// Singleton server process shared by all clients in this extension host.
let serverProcess: OpenCodeServerProcess | null = null;

export function getOpenCodeServerProcess(): OpenCodeServerProcess {
  if (!serverProcess) {
    serverProcess = new OpenCodeServerProcess((msg) => {
      try {
        getLogger().info(`[opencode-server] ${msg}`);
      } catch {
        console.log(`[opencode-server] ${msg}`);
      }
    });
  }
  return serverProcess;
}

export class OpenCodeService {
  private opencode: OpencodeInstance | null = null;
  private currentSessionId: string | null = null;
  private currentSessionTitle: string = "New Session";
  private isInitializing = false;
  private workspaceDir?: string;
  /** The origin the current client/process state was established against. */
  private connectedOrigin: string | null = null;
  private configListener: vscode.Disposable | null = null;

  async initialize(workspaceRoot?: string): Promise<void> {
    if (this.isInitializing) {
      return;
    }
    // Re-initialize when the configured server URL changed since the last
    // successful connect (e.g. the user fixed a bad opencode.serverUrl after
    // a failed start, or pointed the extension at a different server).
    const configuredUrl = vscode.workspace
      .getConfiguration("opencode")
      .get<string | null>("serverUrl", null);
    const desiredOrigin = normalizeOrigin(configuredUrl);
    if (this.opencode && this.connectedOrigin === desiredOrigin) {
      return;
    }
    if (this.opencode) {
      getLogger().info(
        `opencode.serverUrl changed (${this.connectedOrigin} -> ${desiredOrigin}); reconnecting...`,
      );
      this.opencode = null;
      this.currentSessionId = null;
      await getOpenCodeServerProcess().stop();
    }

    this.isInitializing = true;
    this.workspaceDir = workspaceRoot;

    try {
      const logger = getLogger();
      const server = getOpenCodeServerProcess();

      // Honor the opencode.serverUrl setting: when set, connect to that
      // server instead of spawning/adopting one on the default port.
      if (configuredUrl && configuredUrl.trim()) {
        if (!applyServerOverrides(configuredUrl)) {
          throw new Error(`Invalid opencode.serverUrl setting: ${configuredUrl}`);
        }
        logger.info(`Using configured OpenCode server at ${configuredUrl.trim()}`);
      } else {
        applyServerOverrides(null);
      }
      const serverUrl = getOpenCodeServerUrl();

      // Start (or adopt) the shared OpenCode server process, then wait for it
      // to accept authenticated requests.
      logger.info("Ensuring OpenCode server is running...");
      await server.ensureStarted();
      logger.info(`Connecting to OpenCode server at ${serverUrl}...`);
      await this.waitForServer(20000);

      const auth = opencodeAuthHeader();
      const client = createOpencodeClient({
        baseUrl: serverUrl,
        headers: auth ? { Authorization: auth } : undefined,
        directory: workspaceRoot,
      });

      this.opencode = {
        client,
        server: {
          url: serverUrl,
          close() {
            // The server process is owned by the extension host and stopped on
            // deactivate(); individual clients do not stop it.
          },
        },
      };
      this.connectedOrigin = getOpenCodeServerOrigin();

      logger.info(`Connected to OpenCode server at ${serverUrl}`);
    } catch (error) {
      getLogger().error("Failed to initialize OpenCode", error);
      await this.showStartupError(error);
      throw error;
    } finally {
      this.isInitializing = false;
    }
  }

  /**
   * Watch opencode.serverUrl for changes and re-initialize when it moves.
   * Returns a disposable the caller must register for cleanup.
   */
  watchServerUrlSetting(): vscode.Disposable {
    if (this.configListener) return this.configListener;
    this.configListener = vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("opencode.serverUrl")) return;
      void this.initialize(this.workspaceDir).catch(() => {
        /* error already surfaced by initialize() */
      });
    });
    return this.configListener;
  }

  private async waitForServer(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const auth = opencodeAuthHeader();
    const url = getOpenCodeServerUrl();
    while (Date.now() < deadline) {
      const up = await new Promise<boolean>((resolve) => {
        const req = require("http").request(
          `${url}/session`,
          { method: "GET", headers: { Authorization: auth ?? "" }, timeout: 1500 },
          (res: import("http").IncomingMessage) => {
            res.resume();
            resolve(res.statusCode === 200);
          },
        );
        req.on("error", () => resolve(false));
        req.on("timeout", () => {
          req.destroy();
          resolve(false);
        });
        req.end();
      });
      if (up) return;
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error(
      `OpenCode server did not become ready at ${url}.`,
    );
  }

  private async showStartupError(error: unknown): Promise<void> {
    const errorMessage =
      error instanceof Error ? error.message : "Unknown startup error";
    await vscode.window.showErrorMessage(`Failed to connect to OpenCode: ${errorMessage}`);
  }

  getCurrentSessionId(): string | null {
    return this.currentSessionId;
  }

  getCurrentSessionTitle(): string {
    return this.currentSessionTitle;
  }

  async getMessages(
    sessionId: string,
  ): Promise<IncomingMessage[]> {
    if (!this.opencode) {
      throw new Error("OpenCode not initialized");
    }

    const logger = getLogger();
    const t0 = Date.now();
    const result = await this.opencode.client.session.messages({
      sessionID: sessionId,
    });
    const durationMs = Date.now() - t0;

    if (result.error) {
      logger.error(`[OpenCodeService] getMessages(${sessionId}) error (${durationMs}ms)`, result.error);
      throw new Error(
        `Failed to get messages: ${JSON.stringify(result.error)}`,
      );
    }

    // The v2 server (verified against opencode v2.6.7) returns
    // { data: Session.Message.Info[], cursor } — flat message records with a
    // `type` discriminator (user | assistant | idle | synthetic | ...), NOT
    // the v1 { info, parts } entries the old code assumed. Reading
    // entry.info.role on the v2 shape threw "Cannot read properties of
    // undefined (reading 'role')" and killed the whole init handshake.
    const rawMessages = unwrapList<Record<string, unknown>>(result.data);
    const rawCount = rawMessages.length;
    logger.info(`[OpenCodeService] getMessages(${sessionId}) -> ${rawCount} messages (${durationMs}ms)`);

    const V2_MESSAGE_TYPES: ReadonlySet<string> = new Set([
      "user", "assistant", "idle", "synthetic", "system", "skill", "shell",
      "agent-switched", "model-switched", "location-switched", "compaction",
    ]);
    const isV2Shape = rawMessages.some(
      (m) => typeof m?.type === "string" && V2_MESSAGE_TYPES.has(m.type as string),
    );

    if (isV2Shape) {
      return rawMessages
        .filter(
          (m): m is Record<string, unknown> =>
            typeof m?.id === "string" &&
            (m.type === "user" || m.type === "assistant"),
        )
        .map((m) => {
          const isUser = m.type === "user";
          const text = typeof m.text === "string" ? (m.text as string) : "";
          const parts: WirePart[] = [];
          if (text) {
            parts.push({ id: `${m.id}:text`, type: "text", text });
          }
          if (!isUser && Array.isArray(m.content)) {
            for (const item of m.content as Array<Record<string, unknown>>) {
              if (item.type === "text" && typeof item.text === "string") {
                parts.push({ id: `${m.id}:text:${parts.length}`, type: "text", text: item.text as string });
              } else if (item.type === "reasoning" && typeof item.text === "string") {
                parts.push({ id: `${m.id}:reasoning:${parts.length}`, type: "reasoning", text: item.text as string });
              } else if (item.type === "tool") {
                parts.push({
                  id: String(item.id ?? `${m.id}:tool:${parts.length}`),
                  type: "tool",
                  tool: typeof item.name === "string" ? (item.name as string) : undefined,
                  callID: typeof item.id === "string" ? (item.id as string) : undefined,
                  state: item.state as WirePart["state"],
                });
              }
            }
          }
          if (isUser && Array.isArray(m.files)) {
            for (const file of m.files as Array<Record<string, unknown>>) {
              const uri = typeof file.uri === "string" ? (file.uri as string) : undefined;
              if (!uri) continue;
              parts.push({
                id: `${m.id}:file:${parts.length}`,
                type: "file",
                url: uri,
                filename: typeof file.name === "string" ? (file.name as string) : undefined,
                mime: typeof file.mime === "string" ? (file.mime as string) : undefined,
              });
            }
          }
          return {
            id: String(m.id),
            role: isUser ? ("user" as const) : ("assistant" as const),
            text,
            parts,
          };
        });
    }

    // The webview part schema only covers a subset of SDK part types;
    // drop the rest (agent, subtask, retry, compaction, ...).
    const WEBVIEW_PART_TYPES: ReadonlySet<string> = new Set([
      "text", "reasoning", "tool", "file", "step-start", "step-finish", "snapshot", "patch",
    ]);
    type WirePart = {
      id: string;
      type: "text" | "reasoning" | "tool" | "file" | "step-start" | "step-finish" | "snapshot" | "patch";
      text?: string;
      tool?: string;
      callID?: string;
      state?: import("./shared/messages").ToolState;
      // File-part fields the webview renders as attachment chips/links.
      url?: string;
      filename?: string;
      mime?: string;
      // Snapshot/patch payload carried through for completeness.
      snapshot?: string;
      // Synthetic/ignored text parts are hidden from user messages by the
      // webview (bootstrap.ts filters them too); carry the flags so restored
      // messages render identically to live ones.
      synthetic?: boolean;
      ignored?: boolean;
    };

    // Legacy v1 shape: { info, parts } entries.
    type LegacyEntry = {
      info: { id: string; role: string };
      parts: Array<{
        id: string;
        type: string;
        text?: string;
        tool?: string;
        callID?: string;
        state?: import("./shared/messages").ToolState;
        url?: string;
        filename?: string;
        mime?: string;
        snapshot?: string;
        synthetic?: boolean;
        ignored?: boolean;
      }>;
    };
    return rawMessages
      .filter((entry): entry is LegacyEntry => {
        const candidate = entry as { info?: unknown; parts?: unknown };
        return (
          !!entry &&
          typeof entry === "object" &&
          !!candidate.info &&
          Array.isArray(candidate.parts)
        );
      })
      .map((entry) => {
      const isUser = entry.info.role === "user";
      const parts: WirePart[] = [];
      let text = "";
      for (const part of entry.parts) {
        if (!WEBVIEW_PART_TYPES.has(part.type)) continue;
        // Match bootstrap.ts: user messages hide synthetic/ignored text parts.
        if (isUser && part.type === "text" && (part.synthetic || part.ignored)) continue;
        if (part.type === "text") {
          text += part.text;
          parts.push({
            id: part.id,
            type: "text",
            text: part.text,
            synthetic: part.synthetic,
            ignored: part.ignored,
          });
        } else if (part.type === "tool") {
          parts.push({ id: part.id, type: "tool", tool: part.tool, callID: part.callID, state: part.state });
        } else if (part.type === "file") {
          parts.push({
            id: part.id,
            type: "file",
            url: part.url,
            filename: part.filename,
            mime: part.mime,
          });
        } else if (part.type === "snapshot") {
          parts.push({ id: part.id, type: "snapshot", snapshot: part.snapshot });
        } else if (part.type === "patch") {
          parts.push({ id: part.id, type: "patch" });
        } else {
          parts.push({ id: part.id, type: part.type as WirePart["type"] });
        }
      }
      return {
        id: entry.info.id,
        role: entry.info.role === "user" ? ("user" as const) : ("assistant" as const),
        text,
        parts,
      };
    });
  }

  dispose(): void {
    if (this.opencode) {
      this.opencode.server.close();
      this.opencode = null;
      this.currentSessionId = null;
    }
  }

  /** Stop the shared server process. Called on extension deactivate(). */
  static async stopServer(): Promise<void> {
    if (serverProcess) {
      await serverProcess.stop();
      serverProcess = null;
    }
  }

  isReady(): boolean {
    return this.opencode !== null && !this.isInitializing;
  }

  getWorkspaceRoot(): string | undefined {
    return this.workspaceDir;
  }

  getServerUrl(): string | undefined {
    return this.opencode?.server.url;
  }

  getClient(): OpencodeClient | undefined {
    return this.opencode?.client;
  }
}
