import childProcess from "child_process";
import * as http from "http";
import {
  OPENCODE_SERVER_PORT,
  OPENCODE_SERVER_PASSWORD,
  opencodeAuthHeader,
} from "./opencodeServer";

// The OpenCode server process is owned by this extension. Every client
// (the chat webview, the MCP bridge) connects to this same process instead
// of spawning their own. We pin a fixed port and a fixed password so clients
// can connect without any discovery or token handoff.
//
// The base URL used by clients includes the /api prefix (see
// opencodeServer.ts); the health probe here uses the bare origin because the
// v2 server serves the JSON API under /api.
const SERVER_ORIGIN = `http://127.0.0.1:${OPENCODE_SERVER_PORT}`;

export class OpenCodeServerProcess {
  private proc: childProcess.ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private stopping = false;

  constructor(private readonly log: (msg: string) => void = () => {}) {}

  get running(): boolean {
    return this.proc !== null;
  }

  private async isUp(): Promise<boolean> {
    return await new Promise((resolve) => {
      const req = http.request(
        `${SERVER_ORIGIN}/api/session`,
        {
          method: "GET",
          headers: { Authorization: opencodeAuthHeader() },
          timeout: 1500,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        }
      );
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    });
  }

  async ensureStarted(): Promise<void> {
    if (this.proc) return;
    if (this.starting) return this.starting;
    this.starting = this.doStart().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async doStart(): Promise<void> {
    // If something is already listening on the port (e.g. a server started by
    // hand or a previous window), adopt it instead of fighting for the port.
    if (await this.isUp()) {
      this.log("OpenCode server already listening; adopting existing process.");
      return;
    }

    this.log(`Starting OpenCode server on port ${OPENCODE_SERVER_PORT}...`);
    const proc = childProcess.spawn(
      "opencode",
      ["serve", "--hostname=127.0.0.1", `--port=${OPENCODE_SERVER_PORT}`],
      {
        env: { ...process.env, OPENCODE_PASSWORD: OPENCODE_SERVER_PASSWORD },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    this.proc = proc;

    proc.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      for (const line of text.split("\n")) {
        if (line.trim()) this.log(`[server] ${line.trim()}`);
      }
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      for (const line of text.split("\n")) {
        if (line.trim()) this.log(`[server:err] ${line.trim()}`);
      }
    });

    proc.on("exit", (code) => {
      this.log(`OpenCode server exited (code ${code}).`);
      if (this.proc === proc) this.proc = null;
      if (!this.stopping) {
        // Restart after a short delay so a crash doesn't take the whole
        // session down.
        setTimeout(() => {
          if (!this.stopping) void this.ensureStarted().catch(() => {});
        }, 2000);
      }
    });
    proc.on("error", (err) => {
      this.log(`OpenCode server spawn error: ${err.message}`);
      if (this.proc === proc) this.proc = null;
    });

    // Wait for the server to accept authenticated requests.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (await this.isUp()) {
        this.log("OpenCode server is up.");
        return;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(
      `OpenCode server did not become ready on port ${OPENCODE_SERVER_PORT}.`,
    );
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    await new Promise<void>((resolve) => {
      proc.once("exit", () => resolve());
      try {
        proc.kill();
      } catch {
        resolve();
      }
      // Force-kill if it ignores SIGTERM.
      setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        resolve();
      }, 3000);
    });
    this.log("OpenCode server stopped.");
  }
}