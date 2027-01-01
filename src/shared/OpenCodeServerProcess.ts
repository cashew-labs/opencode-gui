import childProcess from "child_process";
import * as http from "http";
import {
  getOpenCodeServerPort,
  getOpenCodeServerPassword,
  getOpenCodeServerOrigin,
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

// Result of an authenticated health probe against a listening server.
type ProbeResult =
  | { state: "up" }
  | { state: "unauthorized"; status: number }
  | { state: "down" };

export class OpenCodeServerProcess {
  private proc: childProcess.ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private stopping = false;
  /** Origin of the last successful probe/adopt/spawn — used to detect that
   *  opencode.serverUrl moved and the process state must be re-established. */
  private lastOrigin: string | null = null;
  /** True once the first start attempt has been made (surfaces the
   *  "rejected our credentials" error only on that first attempt). */
  private everStarted = false;

  constructor(private readonly log: (msg: string) => void = () => {}) {}

  get running(): boolean {
    return this.proc !== null;
  }

  private async probe(): Promise<ProbeResult> {
    return await new Promise((resolve) => {
      const req = http.request(
        `${getOpenCodeServerOrigin()}/api/session`,
        {
          method: "GET",
          headers: { Authorization: opencodeAuthHeader() ?? "" },
          timeout: 1500,
        },
        (res) => {
          res.resume();
          if (res.statusCode === 200) {
            resolve({ state: "up" });
          } else if (res.statusCode === 401 || res.statusCode === 403) {
            // Something is listening, but it does not accept our password —
            // e.g. an orphaned `opencode serve` that generated its own random
            // password, or a server started by another tool.
            resolve({ state: "unauthorized", status: res.statusCode ?? 0 });
          } else {
            resolve({ state: "down" });
          }
        }
      );
      req.on("error", () => resolve({ state: "down" }));
      req.on("timeout", () => {
        req.destroy();
        resolve({ state: "down" });
      });
      req.end();
    });
  }

  private async isUp(): Promise<boolean> {
    return (await this.probe()).state === "up";
  }

  async ensureStarted(): Promise<void> {
    // If the configured origin changed since the last start (e.g. the user
    // fixed opencode.serverUrl after a failed attempt), drop the settled
    // state so the new origin gets probed/spawned.
    const origin = getOpenCodeServerOrigin();
    if (this.lastOrigin !== null && this.lastOrigin !== origin) {
      this.log(`Server origin changed (${this.lastOrigin} -> ${origin}); re-establishing.`);
      if (this.proc) {
        const proc = this.proc;
        this.proc = null;
        try {
          proc.kill();
        } catch {
          /* already gone */
        }
      }
      this.lastOrigin = null;
      this.everStarted = false;
    }
    if (this.proc) return;
    if (this.starting) return this.starting;
    this.starting = this.doStart().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async doStart(): Promise<void> {
    // If something is already listening on the port (e.g. a server started by
    // hand or a previous window), adopt it instead of fighting for the port —
    // but only when it accepts our credentials. An unauthenticated listener
    // (an orphaned `opencode serve` with a random password, or another tool)
    // would leave every client call failing with 401, so refuse to adopt it
    // and fail with an actionable message instead.
    const probe = await this.probe();
    if (probe.state === "up") {
      this.log("OpenCode server already listening; adopting existing process.");
      this.lastOrigin = getOpenCodeServerOrigin();
      this.everStarted = true;
      return;
    }
    if (probe.state === "unauthorized") {
      // On crash-restart probes a half-dead listener can answer with 401/502
      // before the port is fully released; treat it as "down" and spawn so the
      // retry loop can recover. Only the first attempt surfaces the actionable
      // "occupied by another tool" error.
      if (this.everStarted) {
        this.log(
          `Probe got HTTP ${probe.status} during restart; treating as down and spawning.`,
        );
      } else {
        throw new Error(
          `Port ${getOpenCodeServerPort()} is occupied by an OpenCode server that rejected our credentials (HTTP ${probe.status}). ` +
            `It was likely started by another tool or an older extension version. ` +
            `Stop that process or set "opencode.serverUrl" to point at the correct server.`,
        );
      }
    }

    this.log(`Starting OpenCode server on port ${getOpenCodeServerPort()}...`);
    // Strip any inherited OPENCODE_PASSWORD / OPENCODE_SERVER_PASSWORD so the
    // server uses exactly the password we pin below. `opencode serve` ignores
    // an empty OPENCODE_PASSWORD and generates a random one, which would make
    // every client call fail with 401; deleting the keys guarantees the server
    // picks up getOpenCodeServerPassword() and nothing else.
    const serverEnv: NodeJS.ProcessEnv = { ...process.env };
    delete serverEnv.OPENCODE_PASSWORD;
    delete serverEnv.OPENCODE_SERVER_PASSWORD;
    // Always pin the password we authenticate with. `opencode serve` ignores
    // an empty OPENCODE_PASSWORD and generates a random one, which would make
    // every client call fail with 401, so we never pass an empty value.
    const password = getOpenCodeServerPassword();
    if (password) serverEnv.OPENCODE_PASSWORD = password;
    const proc = childProcess.spawn(
      "opencode",
      ["serve", "--hostname=127.0.0.1", `--port=${getOpenCodeServerPort()}`],
      {
        env: serverEnv,
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    this.proc = proc;
    this.lastOrigin = getOpenCodeServerOrigin();
    this.everStarted = true;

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
      `OpenCode server did not become ready on port ${getOpenCodeServerPort()}.`,
    );
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const proc = this.proc;
    this.proc = null;
    this.lastOrigin = null;
    this.everStarted = false;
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