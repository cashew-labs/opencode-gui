import { describe, it, expect } from "vitest";
import { extractMessageIdFromBody } from "../../src/shared/messageId";

describe("extractMessageIdFromBody", () => {
  it("extracts messageID from an SDK prompt body", () => {
    const body = JSON.stringify({
      sessionID: "ses_1",
      messageID: "msg_abc123",
      parts: [{ type: "text", text: "hello" }]
    });
    expect(extractMessageIdFromBody(body)).toBe("msg_abc123");
  });

  it("extracts snake_case message_id as fallback", () => {
    const body = JSON.stringify({ message_id: "msg_snake" });
    expect(extractMessageIdFromBody(body)).toBe("msg_snake");
  });

  it("prefers messageID over message_id", () => {
    const body = JSON.stringify({ messageID: "msg_camel", message_id: "msg_snake" });
    expect(extractMessageIdFromBody(body)).toBe("msg_camel");
  });

  it("returns undefined for bodies without a message id", () => {
    expect(extractMessageIdFromBody(JSON.stringify({ sessionID: "ses_1" }))).toBeUndefined();
    expect(extractMessageIdFromBody(JSON.stringify({ messageID: "" }))).toBeUndefined();
  });

  it("returns undefined for invalid JSON and missing bodies", () => {
    expect(extractMessageIdFromBody("not json")).toBeUndefined();
    expect(extractMessageIdFromBody(undefined)).toBeUndefined();
    expect(extractMessageIdFromBody("")).toBeUndefined();
  });
});