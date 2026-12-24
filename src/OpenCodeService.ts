import { createOpencodeClient, type OpencodeClient } from "@opencode-ai/sdk/v2/client";
import * as vscode from "vscode";
import { getLogger } from "./extension";
import type { IncomingMessage } from "./shared/messages";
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
        headers: { Authorization: auth },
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
          { method: "GET", headers: { Authorization: auth }, timeout: 1500 },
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

    const t0 = Date.now();
    const result = await this.opencode.client.session.messages({
      sessionID: sessionId,
    });
    const durationMs = Date.now() - t0;

    if (result.error) {
      console.error(`[OpenCodeService] getMessages(${sessionId}) -> error (${durationMs}ms): ${JSON.stringify(result.error)}`);
      throw new Error(
        `Failed to get messages: ${JSON.stringify(result.error)}`,
      );
    }

    const rawCount = result.data?.data?.length ?? 0;
    console.log(`[OpenCodeService] getMessages(${sessionId}) -> ${rawCount} messages (${durationMs}ms)`);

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

    // The SDK returns { info, parts } entries; flatten to the wire format the
    // webview expects (id, role, text, parts).
    return (result.data || []).map((entry) => {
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
        role: entry.info.role,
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
