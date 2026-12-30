import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock("solid-js", async (importOriginal) => ({
  ...await importOriginal<typeof import("solid-js")>(),
  onMount: (callback: () => void) => callback(),
  onCleanup: () => {},
}));
vi.mock("@opencode-ai/sdk/v2/client", () => ({
  createOpencodeClient: () => ({}),
}));
vi.mock("../../src/webview/utils/proxyFetch", () => ({ proxyFetch: fetchMock }));
vi.mock("../../src/webview/utils/proxyEventSource", () => ({ proxyEventSource: vi.fn() }));
vi.mock("../../src/webview/utils/vscode", () => ({
  hasVscodeApi: false,
  vscode: { postMessage: vi.fn() },
}));
vi.mock("../../src/webview/utils/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import { createOpenCode } from "../../src/webview/hooks/useOpenCode";

describe("OpenCode agent selection", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("window", { OPENCODE_CONFIG: { serverUrl: "http://localhost:4196/api", workspaceRoot: "/workspace" } });
  });

  it("switches the session agent before sending the prompt", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { id: "msg_1" } })));
    const client = createOpenCode();

    await client.sendPrompt("ses_1", "hello", "main", [], "msg_1");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenNthCalledWith(1, "http://localhost:4196/api/session/ses_1/agent", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ agent: "main" }),
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, "http://localhost:4196/api/session/ses_1/model", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ model: { providerID: "splash", id: "local/qwen-4-35b-a3b-splash" } }),
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(3, "http://localhost:4196/api/session/ses_1/prompt", expect.objectContaining({
      body: JSON.stringify({ text: "hello", id: "msg_1" }),
    }));
  });

  it("does not send a prompt when switching the agent fails", async () => {
    fetchMock.mockResolvedValueOnce(new Response("agent unavailable", { status: 400 }));
    const client = createOpenCode();

    await expect(client.sendPrompt("ses_1", "hello", "main")).rejects.toThrow("Failed to switch agent to main: HTTP 400");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("creates a session with the selected agent", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: { id: "ses_1" } })));
    const client = createOpenCode();

    await client.createSession("main");

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:4196/api/session",
      expect.objectContaining({ body: JSON.stringify({ agent: "main", location: { directory: "/workspace" } }) }),
    );
  });

  it("sends without changing the agent when none is selected", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { id: "msg_1" } })));
    const client = createOpenCode();

    await client.sendPrompt("ses_1", "hello");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:4196/api/session/ses_1/model");
    expect(fetchMock.mock.calls[1][0]).toBe("http://localhost:4196/api/session/ses_1/prompt");
  });
});
