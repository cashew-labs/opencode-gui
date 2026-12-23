/**
 * Extract the client-generated messageID from a proxied request body so it can
 * be mirrored as x-request-id for Splash router dedup. The SDK prompt body is
 * JSON with a top-level messageID (or message_id) field.
 *
 * Kept in its own module (no vscode imports) so it can be unit-tested
 * directly and reused by any transport layer.
 */
export function extractMessageIdFromBody(body?: string): string | undefined {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== "object") return undefined;
    const value = parsed.messageID ?? parsed.message_id;
    return typeof value === "string" && value ? value : undefined;
  } catch {
    return undefined;
  }
}