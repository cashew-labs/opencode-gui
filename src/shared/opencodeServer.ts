// Shared OpenCode server constants. This extension owns the server process
// (see OpenCodeServerProcess.ts); the chat webview and MCP bridge connect to
// it instead of spawning their own.
export const OPENCODE_SERVER_PORT = 4196;
export const OPENCODE_SERVER_PASSWORD = "localdev";
// Base URL for the JSON API. The v2 server serves the web UI at / and the
// JSON API under /api, but the SDK client paths are relative (e.g. "/session"),
// so the baseUrl must include the /api prefix for the SDK to hit the right
// endpoints. Without it, session.list() returns the HTML web UI instead of JSON.
export const OPENCODE_SERVER_URL = `http://127.0.0.1:${OPENCODE_SERVER_PORT}/api`;

// HTTP Basic auth header value for the shared server. The server accepts the
// username "opencode" with the password above.
export function opencodeAuthHeader(): string {
  return `Basic ${Buffer.from(`opencode:${OPENCODE_SERVER_PASSWORD}`).toString("base64")}`;
}