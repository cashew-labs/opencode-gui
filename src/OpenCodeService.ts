import { createOpencodeClient, type OpencodeClient } from "@opencode-ai/sdk/v2/client";
import type { Message } from "@opencode-ai/sdk/v2/client";
import * as http from "http";
import * as vscode from "vscode";
import { getLogger } from "./extension";
import {
  OPENCODE_SERVER_URL,
  opencodeAuthHeader,
} from "./shared/opencodeServer";

interface OpencodeInstance {
  client: OpencodeClient;
  server: {
    url: string;
    close(): void;
  };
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
      logger.info(`Connecting to shared OpenCode server at ${OPENCODE_SERVER_URL}...`);

      // Wait for QuestionGate's shared server to accept authenticated requests.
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
            // The server is owned by QuestionGate; we do not stop it here.
          },
        },
      };

      logger.info(`Connected to shared OpenCode server at ${OPENCODE_SERVER_URL}`);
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
        const req = http.request(
          `${OPENCODE_SERVER_URL}/api/session`,
          { method: "GET", headers: { Authorization: auth }, timeout: 1500 },
          (res) => {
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
      `OpenCode server did not become ready at ${OPENCODE_SERVER_URL}. Is QuestionGate enabled?`,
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

  isReady(): boolean {
    return this.opencode !== null && !this.isInitializing;
  }

  getWorkspaceRoot(): string | undefined {
    return this.workspaceDir;
  }

  getServerUrl(): string | undefined {
    return this.opencode?.server.url;
  }
}
