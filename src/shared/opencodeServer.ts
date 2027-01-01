// Shared OpenCode server constants. This extension owns the server process
// (see OpenCodeServerProcess.ts); the chat webview and MCP bridge connect to
// it instead of spawning their own.
//
// The defaults can be overridden (e.g. by the opencode.serverUrl setting or
// tests) via applyServerOverrides() before the first connection is made.
export const DEFAULT_OPENCODE_SERVER_PORT = 4196;
// The shared server is pinned to a fixed password so every client (the chat
// webview, the MCP bridge, the host proxy) can authenticate without any token
// handoff. The server itself always requires Basic auth — `opencode serve`
// generates a random password when none is supplied — so this constant is the
// single source of truth for the credential on both sides of the wire.
export const DEFAULT_OPENCODE_SERVER_PASSWORD = "localdev";
const DEFAULT_ORIGIN = "http://127.0.0.1:4196";

let serverOrigin = DEFAULT_ORIGIN;
let serverPassword = DEFAULT_OPENCODE_SERVER_PASSWORD;

// Base URL for the JSON API. The v2 server serves the web UI at / and the
// JSON API under /api, but the SDK client paths are relative (e.g. "/session"),
// so the baseUrl must include the /api prefix for the SDK to hit the right
// endpoints. Without it, session.list() returns the HTML web UI instead of JSON.
export function getOpenCodeServerPort(): number {
  try {
    const parsed = new URL(serverOrigin);
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    return port;
  } catch {
    return DEFAULT_OPENCODE_SERVER_PORT;
  }
}

export function getOpenCodeServerPassword(): string {
  return serverPassword;
}

export function getOpenCodeServerOrigin(): string {
  return serverOrigin;
}

export function getOpenCodeServerUrl(): string {
  return `${serverOrigin}/api`;
}

// Apply an override such as "http://127.0.0.1:4196" or
// "http://127.0.0.1:4196/api". The full origin (scheme + host + port) is
// honored; any path in the override (e.g. a trailing "/api") is ignored since
// the JSON API prefix is appended here. Returns false when the URL cannot be
// parsed. A null/undefined override resets to the defaults.
export function applyServerOverrides(url: string | null | undefined): boolean {
  if (!url) {
    serverOrigin = DEFAULT_ORIGIN;
    serverPassword = DEFAULT_OPENCODE_SERVER_PASSWORD;
    return true;
  }
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    if (!Number.isFinite(port) || port <= 0 || port > 65535) return false;
    serverOrigin = `${parsed.protocol}//${parsed.host}`;
    serverPassword = DEFAULT_OPENCODE_SERVER_PASSWORD;
    return true;
  } catch {
    return false;
  }
}

// HTTP Basic auth header value for the shared server. The server accepts the
// username "opencode" with the password above. Returns undefined when auth is
// disabled (tests / standalone) so callers can spread it into header maps
// without sending an empty Authorization header.
export function opencodeAuthHeader(): string | undefined {
  if (authDisabled) return undefined;
  return `Basic ${Buffer.from(`opencode:${getOpenCodeServerPassword()}`).toString("base64")}`;
}

// The shared OpenCode server (`opencode serve`) always requires HTTP Basic
// auth — it generates a random password when OPENCODE_PASSWORD is unset — so
// there is no way to truly turn auth off on the server. Instead of letting
// that random password drift away from the credential the clients send (which
// is what produced the intermittent 401s), every request path funnels through
// this one header builder and the server is spawned with exactly this
// password. `authDisabled` is an escape hatch for tests/standalone that want
// to skip the header entirely; it defaults to false so production always
// authenticates.
let authDisabled = false;

export function setAuthDisabled(disabled: boolean): void {
  authDisabled = disabled;
}

export function isAuthDisabled(): boolean {
  return authDisabled;
}
