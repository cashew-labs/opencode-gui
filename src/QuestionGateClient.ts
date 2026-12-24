// QuestionGate client — sidecar integration for the messageId retry protocol.
//
// QuestionGate runs as a global daemon (launchd) exposing an HTTP API on
// :8004. This client lets the OpenCode extension:
//   - register/refresh a messageId before sending a prompt (dedup key),
//   - mark a messageId completed/failed when the session goes idle or errors,
//   - fetch cached partial events for a messageId (retry path: instead of
//     duplicating work after a timeout, show what has already happened),
//   - read Splash router capabilities (token limits) for context display.
//
// When the daemon is unreachable the extension falls back to direct Splash
// access: every method fails soft (returns undefined / false) and the caller
// degrades to router-level dedup only.

import * as http from "http";

export const QUESTIONGATE_API_PORT = 8004;
export const QUESTIONGATE_API_URL = `http://127.0.0.1:${QUESTIONGATE_API_PORT}`;
// Short timeout: the sidecar is local and should answer in milliseconds. A
// timeout here must never stall the chat UI.
export const QUESTIONGATE_TIMEOUT_MS = 2500;

export interface SplashCapabilitiesSnapshot {
  ok: boolean;
  url?: string;
  model?: string;
  contextLimit?: number;
  maxOutputTokens?: number;
  charsPerToken?: number;
  maxActive?: number;
  queueMax?: number;
  queueTimeoutMs?: number;
  dedupWindowMs?: number;
  error?: string;
  fetchedAt: number;
}

export interface CachedSplashEvent {
  at: number;
  kind: string;
  partID?: string;
  tool?: string;
  text?: string;
}

export interface CachedMessageSnapshot {
  messageId: string;
  status: "in_flight" | "completed" | "failed";
  events: CachedSplashEvent[];
  startedAt?: number;
  lastEventAt?: number;
  completedAt?: number;
}

function requestJson(
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = QUESTIONGATE_TIMEOUT_MS
): Promise<{ ok: boolean; status: number; body: any }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: QUESTIONGATE_API_PORT,
        path,
        method,
        headers: {
          Accept: "application/json",
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload)
              }
            : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk as Buffer));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const durationMs = Date.now() - t0;
          let parsed: any = null;
          if (text) {
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = text;
            }
          }
          const ok = res.statusCode !== undefined && res.statusCode < 400;
          if (!ok) {
            console.warn(`[QuestionGateClient] ${method} ${path} -> ${res.statusCode} (${durationMs}ms)`);
          }
          resolve({ ok, status: res.statusCode ?? 0, body: parsed });
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("QuestionGate API timeout"));
    });
    req.on("error", (err) => {
      const durationMs = Date.now() - t0;
      console.warn(`[QuestionGateClient] ${method} ${path} -> error (${durationMs}ms): ${err.message}`);
      resolve({ ok: false, status: 0, body: null });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

export class QuestionGateClient {
  private available: boolean | null = null;
  private lastProbeAt = 0;
  private cachedCapabilities: SplashCapabilitiesSnapshot | undefined;
  private capabilitiesFetchedAt = 0;

  constructor(private readonly baseUrl = QUESTIONGATE_API_URL) {
    void baseUrl;
  }

  /** True when the daemon answered a recent probe. */
  isAvailable(): boolean {
    return this.available === true;
  }

  /** Probe the daemon; cheap, cached for 10s. */
  async probe(): Promise<boolean> {
    const now = Date.now();
    if (this.available !== null && now - this.lastProbeAt < 10_000) return this.available;
    this.lastProbeAt = now;
    const res = await requestJson("GET", "/connections");
    this.available = res.ok;
    return this.available;
  }

  /**
   * Register (or refresh) a messageId with QuestionGate. Returns true when the
   * daemon accepted the registration (or is unavailable — the caller then
   * proceeds with direct access).
   */
  async track(messageId: string, meta?: { workspace?: string; sessionID?: string; promptHash?: string }): Promise<boolean> {
    const res = await requestJson("POST", "/track", { messageId, ...meta });
    if (res.ok) this.available = true;
    return res.ok;
  }

  /** Mark a messageId completed or failed at the daemon. */
  async complete(messageId: string, status: "completed" | "failed", detail?: string): Promise<boolean> {
    const res = await requestJson("POST", `/track/${encodeURIComponent(messageId)}/complete`, { status, detail });
    return res.ok;
  }

  /** Fetch cached partial events for a messageId (retry path). */
  async cachedEvents(messageId: string): Promise<CachedMessageSnapshot | undefined> {
    const res = await requestJson("GET", `/cache/${encodeURIComponent(messageId)}`);
    if (!res.ok || !res.body) return undefined;
    const body = res.body as any;
    const events: CachedSplashEvent[] = Array.isArray(body.events) ? body.events : [];
    return {
      messageId,
      status: body.status === "completed" || body.status === "failed" ? body.status : "in_flight",
      events,
      startedAt: typeof body.startedAt === "number" ? body.startedAt : undefined,
      lastEventAt: typeof body.lastEventAt === "number" ? body.lastEventAt : undefined,
      completedAt: typeof body.completedAt === "number" ? body.completedAt : undefined
    };
  }

  /** Fetch Splash router capabilities through the daemon (cached 60s). */
  async capabilities(force = false): Promise<SplashCapabilitiesSnapshot | undefined> {
    const now = Date.now();
    if (!force && this.cachedCapabilities && now - this.capabilitiesFetchedAt < 60_000) {
      return this.cachedCapabilities;
    }
    const res = await requestJson("GET", "/capabilities");
    if (!res.ok || !res.body) return this.cachedCapabilities;
    const body = res.body as any;
    this.capabilitiesFetchedAt = now;
    this.cachedCapabilities = {
      ok: body.ok === true,
      url: typeof body.url === "string" ? body.url : undefined,
      model: typeof body.model === "string" ? body.model : undefined,
      contextLimit: typeof body.contextLimit === "number" ? body.contextLimit : undefined,
      maxOutputTokens: typeof body.maxOutputTokens === "number" ? body.maxOutputTokens : undefined,
      charsPerToken: typeof body.charsPerToken === "number" ? body.charsPerToken : undefined,
      maxActive: typeof body.maxActive === "number" ? body.maxActive : undefined,
      queueMax: typeof body.queueMax === "number" ? body.queueMax : undefined,
      queueTimeoutMs: typeof body.queueTimeoutMs === "number" ? body.queueTimeoutMs : undefined,
      dedupWindowMs: typeof body.dedupWindowMs === "number" ? body.dedupWindowMs : undefined,
      error: typeof body.error === "string" ? body.error : undefined,
      fetchedAt: now
    };
    return this.cachedCapabilities;
  }

  getCapabilities(): SplashCapabilitiesSnapshot | undefined {
    return this.cachedCapabilities;
  }
}