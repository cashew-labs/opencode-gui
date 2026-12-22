import { createOpencodeClient, type OpencodeClient } from "@opencode-ai/sdk/v2/client";
import type { Message } from "@opencode-ai/sdk/v2/client";
import * as vscode from "vscode";
import { getLogger } from "./extension";
import {
  OPENCODE_SERVER_URL,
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

  async initialize(workspaceRoot?: string): Promise<void> {
    if (this.opencode || this.isInitializing) {
      return;
    }

    this.isInitializing = true;
    this.workspaceDir = workspaceRoot;

    try {
      const logger = getLogger();
      const server = getOpenCodeServerProcess();

      // Start (or adopt) the shared OpenCode server process, then wait for it
      // to accept authenticated requests.
      logger.info("Ensuring OpenCode server is running...");
      await server.ensureStarted();
      logger.info(`Connecting to OpenCode server at ${OPENCODE_SERVER_URL}...`);
      await this.waitForServer(20000);

      const auth = opencodeAuthHeader();
      const client = createOpencodeClient({
        baseUrl: OPENCODE_SERVER_URL,
        headers: { Authorization: auth },
        directory: workspaceRoot,
      });

      this.opencode = {
        client,
        server: {
          url: OPENCODE_SERVER_URL,
          close() {
            // The server process is owned by the extension host and stopped on
            // deactivate(); individual clients do not stop it.
          },
        },
      };

      logger.info(`Connected to OpenCode server at ${OPENCODE_SERVER_URL}`);
    } catch (error) {
      getLogger().error("Failed to initialize OpenCode", error);
      await this.showStartupError(error);
      throw error;
    } finally {
      this.isInitializing = false;
    }
  }

  private async waitForServer(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const auth = opencodeAuthHeader();
    while (Date.now() < deadline) {
      const up = await new Promise<boolean>((resolve) => {
        const req = require("http").request(
          `${OPENCODE_SERVER_URL}/session`,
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
      `OpenCode server did not become ready at ${OPENCODE_SERVER_URL}.`,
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
  ): Promise<Message[]> {
    if (!this.opencode) {
      throw new Error("OpenCode not initialized");
    }

    const result = await this.opencode.client.session.messages({
      sessionID: sessionId,
    });

    if (result.error) {
      throw new Error(
        `Failed to get messages: ${JSON.stringify(result.error)}`,
      );
    }

    return result.data || [];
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
