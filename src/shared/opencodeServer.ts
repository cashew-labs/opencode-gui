// Shared OpenCode server constants. QuestionGate owns the server process; the
// OpenCode GUI extension connects to it instead of spawning its own. Keep these
// in sync with QuestionGate's src/opencode-server.ts.
export const OPENCODE_SERVER_PORT = 4096;
export const OPENCODE_SERVER_PASSWORD = "localdev";
export const OPENCODE_SERVER_URL = `http://127.0.0.1:${OPENCODE_SERVER_PORT}`;

// HTTP Basic auth header value for the shared server. The server accepts the
// username "opencode" with the password above.
export function opencodeAuthHeader(): string {
  return `Basic ${Buffer.from(`opencode:${OPENCODE_SERVER_PASSWORD}`).toString("base64")}`;
}