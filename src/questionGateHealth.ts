import * as http from "http";
import * as vscode from "vscode";
import { QUESTIONGATE_API_URL, QUESTIONGATE_TIMEOUT_MS } from "./QuestionGateClient";

export interface QuestionGateHealth {
  connected: boolean;
  healthy: boolean | null;
  detail: string;
}

export function readQuestionGateHealth(url = QUESTIONGATE_API_URL): Promise<QuestionGateHealth> {
  return new Promise((resolve) => {
    const request = http.get(`${url}/health`, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", (error) => resolve({
        connected: true, healthy: null, detail: `Incomplete response: ${error.message}`,
      }));
      response.on("aborted", () => resolve({
        connected: true, healthy: null, detail: "Health response was aborted",
      }));
      response.on("end", () => {
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
          resolve({ connected: true, healthy: false, detail: `HTTP ${response.statusCode ?? "unknown"}` });
          return;
        }
        try {
          const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (typeof value !== "object" || value === null || !("ok" in value) || typeof value.ok !== "boolean") {
            resolve({ connected: true, healthy: null, detail: "Invalid health response" });
            return;
          }
          resolve({
            connected: true,
            healthy: value.ok,
            detail: value.ok ? "Daemon reports healthy" : "Daemon reports unhealthy",
          });
        } catch (error) {
          resolve({ connected: true, healthy: null, detail: `Invalid health response: ${String(error)}` });
        }
      });
    });
    request.setTimeout(QUESTIONGATE_TIMEOUT_MS, () => request.destroy(new Error("Health request timed out")));
    request.on("error", (error) => resolve({ connected: false, healthy: null, detail: error.message }));
  });
}

export class QuestionGateHealthStatus implements vscode.Disposable {
  private readonly link = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  private readonly daemon = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 48);
  private readonly timer: NodeJS.Timeout;
  private disposed = false;
  private polling = false;
  private lastFailure = "";

  constructor(private readonly logger: vscode.LogOutputChannel) {
    this.link.name = "QuestionGate connection";
    this.daemon.name = "QuestionGate health";
    this.link.text = "$(sync~spin) QG link";
    this.daemon.text = "$(sync~spin) QG health";
    this.link.show();
    this.daemon.show();
    void this.update();
    this.timer = setInterval(() => void this.update(), 10_000);
    this.timer.unref();
  }

  private async update(): Promise<void> {
    if (this.polling || this.disposed) return;
    this.polling = true;
    try {
      const state = await readQuestionGateHealth();
      if (this.disposed) return;
      this.link.text = state.connected ? "$(plug) QG link" : "$(debug-disconnect) QG link";
      this.link.tooltip = state.connected ? "VS Code can reach QuestionGate" : `QuestionGate connection failed: ${state.detail}`;
      this.link.color = state.connected ? new vscode.ThemeColor("testing.iconPassed") : undefined;
      this.link.backgroundColor = state.connected ? undefined : new vscode.ThemeColor("statusBarItem.errorBackground");
      this.daemon.text = state.healthy === true ? "$(pass) QG healthy"
        : state.healthy === false ? "$(error) QG unhealthy" : "$(question) QG unknown";
      this.daemon.tooltip = state.detail;
      this.daemon.color = state.healthy === true ? new vscode.ThemeColor("testing.iconPassed") : undefined;
      this.daemon.backgroundColor = state.healthy === true ? undefined
        : new vscode.ThemeColor(state.healthy === false ? "statusBarItem.errorBackground" : "statusBarItem.warningBackground");
      const failure = state.healthy === true ? "" : state.detail;
      if (failure && failure !== this.lastFailure) this.logger.warn(`QuestionGate health: ${failure}`);
      this.lastFailure = failure;
    } finally {
      this.polling = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.timer);
    this.link.dispose();
    this.daemon.dispose();
  }
}
