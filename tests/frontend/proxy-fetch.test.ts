import { expect, it, vi } from "vitest";

const { postMessage } = vi.hoisted(() => ({ postMessage: vi.fn() }));

vi.mock("../../src/webview/utils/vscode", () => ({
  hasVscodeApi: true,
  vscode: { postMessage },
}));

it("resolves proxied no-content responses", async () => {
  const listeners = new Map<string, (event: MessageEvent) => void>();
  vi.stubGlobal("window", {
    addEventListener: (type: string, listener: (event: MessageEvent) => void) => listeners.set(type, listener),
  });
  const { proxyFetch } = await import("../../src/webview/utils/proxyFetch");
  const result = proxyFetch("http://localhost:4196/api/session/ses_1/agent", { method: "POST" });
  const request = postMessage.mock.calls.at(-1)?.[0];

  listeners.get("message")?.({
    data: { type: "proxyFetchResult", id: request.id, ok: true, status: 204, statusText: "No Content", bodyText: "" },
  } as MessageEvent);

  await expect(result).resolves.toMatchObject({ status: 204, ok: true });
});
