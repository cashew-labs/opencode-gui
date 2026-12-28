import { describe, it, expect } from "vitest";
import { GatekeeperHarness } from "../utils/Gatekeeper";
import { fetchBootstrapData, type BootstrapContext } from "../../src/webview/state/bootstrap";
import type {
  Agent as SDKAgent,
  Session as SDKSession,
  Message as SDKMessage,
  Part as SDKPart,
} from "@opencode-ai/sdk/v2/client";

type AppApi = {
  agents(): Promise<{ data?: SDKAgent[] }>;
};

type SessionApi = {
  list(opts?: { directory?: string }): Promise<{ data?: SDKSession[] }>;
  messages(opts: { sessionID: string }): Promise<{ data?: any[] }>;
  get(opts: { sessionID: string }): Promise<{ data?: SDKSession }>;
};

type PermissionApi = {
  list(opts?: { directory?: string }): Promise<{ data?: any[] }>;
};

class MockAppApi implements AppApi {
  async agents(): Promise<{ data?: SDKAgent[] }> {
    return {
      data: [
        {
          name: "test-agent",
          description: "Test agent",
          mode: "primary",
        },
      ] as SDKAgent[],
    };
  }
}

class MockSessionApi implements SessionApi {
  async list(_opts?: { directory?: string }): Promise<{ data?: SDKSession[] }> {
    return {
      data: [
        {
          id: "session-1",
          title: "Test Session",
          projectID: "proj-1",
          directory: "/test",
          parentID: undefined,
          time: { created: Date.now(), updated: Date.now() },
        },
      ] as SDKSession[],
    };
  }

  async messages(_opts: { sessionID: string }): Promise<{ data?: any[] }> {
    return { data: [] };
  }

  async get(_opts: { sessionID: string }): Promise<{ data?: SDKSession }> {
    return {
      data: {
        id: "session-1",
        title: "Test Session",
        projectID: "proj-1",
        directory: "/test",
        parentID: undefined,
        time: { created: Date.now(), updated: Date.now() },
      } as SDKSession,
    };
  }
}

class MockPermissionApi implements PermissionApi {
  async list(_opts?: { directory?: string }): Promise<{ data?: any[] }> {
    return { data: [] };
  }
}

describe("Frontend Bootstrap", () => {
  it("restores the text and parts returned by the SDK for a conversation", async () => {
    const session = new MockSessionApi();
    const ctx: BootstrapContext = {
      client: {
        app: new MockAppApi(),
        session: {
          list: (opts) => session.list(opts),
          get: (opts) => session.get(opts),
          messages: async () => ({
            data: [
              {
                info: { id: "message-1", role: "user", time: { created: 1 } } as SDKMessage,
                parts: [
                  { id: "part-1", type: "text", text: "Actual conversation text" } as SDKPart,
                ],
              },
            ],
          }),
        },
        permission: new MockPermissionApi(),
      },
      sessionId: "session-1",
      workspaceRoot: "/test",
    };

    const result = await fetchBootstrapData(ctx);
    expect(result.messageList).toEqual([
      expect.objectContaining({ id: "message-1", text: "Actual conversation text" }),
    ]);
    expect(result.partMap["message-1"]).toEqual([
      expect.objectContaining({ id: "part-1", text: "Actual conversation text" }),
    ]);
  });

  it("restores conversation text from a paginated server response", async () => {
    const session = new MockSessionApi();
    const ctx: BootstrapContext = {
      client: {
        app: new MockAppApi(),
        session: {
          list: (opts) => session.list(opts),
          get: (opts) => session.get(opts),
          messages: async () => ({
            data: {
              data: [{
                info: {
                  id: "message-2",
                  role: "assistant",
                  time: { created: 1 },
                  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                } as SDKMessage,
                parts: [{ id: "part-2", type: "text", text: "Paginated response" } as SDKPart],
              }],
            },
          }),
        },
        permission: new MockPermissionApi(),
      },
      sessionId: "session-1",
      workspaceRoot: "/test",
    };

    const result = await fetchBootstrapData(ctx);
    expect(result.messageList).toEqual([
      expect.objectContaining({ id: "message-2", text: "Paginated response" }),
    ]);
  });

  it("should fetch agents and sessions", async () => {
    const harness = new GatekeeperHarness()
      .add("appApi", () => new MockAppApi())
      .add("sessionApi", () => new MockSessionApi())
      .add("permissionApi", () => new MockPermissionApi());

    harness.lowerAllGates();

    const ctx: BootstrapContext = {
      client: {
        app: harness.appApi.call,
        session: harness.sessionApi.call,
        permission: harness.permissionApi.call,
      },
      sessionId: null,
      workspaceRoot: "/test",
    };

    const result = await fetchBootstrapData(ctx);

    expect(result.agents).toHaveLength(1);
    expect(result.agents[0].name).toBe("test-agent");
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0].id).toBe("session-1");
  });

  it("should intercept and mock agent list call", async () => {
    const harness = new GatekeeperHarness()
      .add("appApi", () => new MockAppApi())
      .add("sessionApi", () => new MockSessionApi())
      .add("permissionApi", () => new MockPermissionApi());

    harness.raiseAllGates();

    const ctx: BootstrapContext = {
      client: {
        app: harness.appApi.intercept,
        session: harness.sessionApi.intercept,
        permission: harness.permissionApi.intercept,
      },
      sessionId: null,
      workspaceRoot: "/test",
    };

    const resultPromise = fetchBootstrapData(ctx);

    const agentsCall = await harness.appApi.waitForCall("agents");
    await agentsCall.fulfill({
      data: [
        {
          name: "mocked-agent",
          description: "Mocked agent",
          mode: "primary",
          permission: [],
          options: {},
        },
      ],
    });

    const sessionListCall = await harness.sessionApi.waitForCall("list");
    await sessionListCall.fulfill({ data: [] });

    const permissionListCall = await harness.permissionApi.waitForCall("list");
    await permissionListCall.fulfill({ data: [] });

    const result = await resultPromise;

    expect(result.agents).toHaveLength(1);
    expect(result.agents[0].name).toBe("mocked-agent");
    expect(result.sessions).toHaveLength(0);
  });

  it("should filter out hidden agents", async () => {
    const harness = new GatekeeperHarness()
      .add("appApi", () => new MockAppApi())
      .add("sessionApi", () => new MockSessionApi())
      .add("permissionApi", () => new MockPermissionApi());

    harness.raiseAllGates();

    const ctx: BootstrapContext = {
      client: {
        app: harness.appApi.intercept,
        session: harness.sessionApi.intercept,
        permission: harness.permissionApi.intercept,
      },
      sessionId: null,
      workspaceRoot: "/test",
    };

    const resultPromise = fetchBootstrapData(ctx);

    const agentsCall = await harness.appApi.waitForCall("agents");
    await agentsCall.fulfill({
      data: [
        {
          name: "visible-agent",
          description: "Visible",
          mode: "primary",
          permission: [],
          options: {},
        },
        {
          name: "compaction",
          description: "Should be hidden",
          mode: "primary",
          permission: [],
          options: {},
        },
        {
          name: "title",
          description: "Should be hidden",
          mode: "primary",
          permission: [],
          options: {},
        },
      ],
    });

    const sessionListCall = await harness.sessionApi.waitForCall("list");
    await sessionListCall.fulfill({ data: [] });

    const permissionListCall = await harness.permissionApi.waitForCall("list");
    await permissionListCall.fulfill({ data: [] });

    const result = await resultPromise;

    expect(result.agents).toHaveLength(1);
    expect(result.agents[0].name).toBe("visible-agent");
  });

  it("should filter out sessions with parentID", async () => {
    const harness = new GatekeeperHarness()
      .add("appApi", () => new MockAppApi())
      .add("sessionApi", () => new MockSessionApi())
      .add("permissionApi", () => new MockPermissionApi());

    harness.raiseAllGates();

    const ctx: BootstrapContext = {
      client: {
        app: harness.appApi.intercept,
        session: harness.sessionApi.intercept,
        permission: harness.permissionApi.intercept,
      },
      sessionId: null,
      workspaceRoot: "/test",
    };

    const resultPromise = fetchBootstrapData(ctx);

    const agentsCall = await harness.appApi.waitForCall("agents");
    await agentsCall.fulfill({ data: [] });

    const sessionListCall = await harness.sessionApi.waitForCall("list");
    await sessionListCall.fulfill({
      data: [
        {
          id: "session-1",
          title: "Root Session",
          projectID: "proj-1",
          directory: "/test",
          parentID: undefined,
          time: { created: Date.now(), updated: Date.now() },
          version: "1",
        },
        {
          id: "session-2",
          title: "Child Session",
          projectID: "proj-1",
          directory: "/test",
          parentID: "session-1",
          time: { created: Date.now(), updated: Date.now() },
          version: "1",
        },
      ],
    });

    const permissionListCall = await harness.permissionApi.waitForCall("list");
    await permissionListCall.fulfill({ data: [] });

    const result = await resultPromise;

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0].id).toBe("session-1");
  });

  it("should handle API errors gracefully", async () => {
    const harness = new GatekeeperHarness()
      .add("appApi", () => new MockAppApi())
      .add("sessionApi", () => new MockSessionApi())
      .add("permissionApi", () => new MockPermissionApi());

    harness.raiseAllGates();

    const ctx: BootstrapContext = {
      client: {
        app: harness.appApi.intercept,
        session: harness.sessionApi.intercept,
        permission: harness.permissionApi.intercept,
      },
      sessionId: null,
      workspaceRoot: "/test",
    };

    const resultPromise = fetchBootstrapData(ctx);

    const agentsCall = await harness.appApi.waitForCall("agents");
    await agentsCall.fulfill({ data: [] });

    const sessionListCall = await harness.sessionApi.waitForCall("list");
    await sessionListCall.fulfill({ data: [] });

    const permissionListCall = await harness.permissionApi.waitForCall("list");
    await permissionListCall.reject(new Error("Network error"));

    const result = await resultPromise;

    expect(result.agents).toHaveLength(0);
    expect(result.sessions).toHaveLength(0);
    expect(result.permissionMap).toEqual({});
  });

  it("should preserve message time metadata and API order from session.messages", async () => {
    const harness = new GatekeeperHarness()
      .add("appApi", () => new MockAppApi())
      .add("sessionApi", () => new MockSessionApi())
      .add("permissionApi", () => new MockPermissionApi());

    harness.raiseAllGates();

    const ctx: BootstrapContext = {
      client: {
        app: harness.appApi.intercept,
        session: harness.sessionApi.intercept,
        permission: harness.permissionApi.intercept,
      },
      sessionId: "session-1",
      workspaceRoot: "/test",
    };

    const resultPromise = fetchBootstrapData(ctx);

    const agentsCall = await harness.appApi.waitForCall("agents");
    await agentsCall.fulfill({ data: [] });

    const sessionListCall = await harness.sessionApi.waitForCall("list");
    await sessionListCall.fulfill({ data: [] });

    const permissionListCall = await harness.permissionApi.waitForCall("list");
    await permissionListCall.fulfill({ data: [] });

    const messagesCall = await harness.sessionApi.waitForCall("messages");
    await messagesCall.fulfill({
      data: [
        {
          info: {
            id: "msg_ffffffffffffAAA",
            role: "assistant",
            time: { created: 20, completed: 30 },
            tokens: {
              input: 1,
              output: 1,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
          },
          parts: [{ id: "prt_2", type: "text", text: "second" }],
        },
        {
          info: {
            id: "msg_000000000000AAA",
            role: "user",
            time: { created: 10 },
          },
          parts: [{ id: "prt_1", type: "text", text: "first" }],
        },
      ],
    });

    const sessionGetCall = await harness.sessionApi.waitForCall("get");
    await sessionGetCall.fulfill({
      data: {
        id: "session-1",
        title: "Test Session",
        projectID: "proj-1",
        directory: "/test",
        parentID: undefined,
        time: { created: Date.now(), updated: Date.now() },
      },
    });

    const result = await resultPromise;

    expect(result.messageList).toHaveLength(2);
    expect(result.messageList[0].id).toBe("msg_ffffffffffffAAA");
    expect(result.messageList[1].id).toBe("msg_000000000000AAA");
    expect(result.messageList[0].time).toEqual({ created: 20, completed: 30 });
    expect(result.messageList[1].time).toEqual({ created: 10 });
  });
});

describe("v2 tool part error normalization", () => {
  it("folds the object-shaped state.error into a string on bootstrap", async () => {
    const ctx: BootstrapContext = {
      client: {
        app: new MockAppApi(),
        session: {
          list: (opts) => new MockSessionApi().list(opts),
          get: (opts) => new MockSessionApi().get(opts),
          messages: async () => ({
            data: [
              {
                id: "msg_v2_1",
                type: "assistant",
                time: { created: 1 },
                content: [
                  {
                    id: "prt_v2_1",
                    type: "tool",
                    name: "edit",
                    state: {
                      status: "error",
                      input: { path: "/tmp/a.ts" },
                      error: {
                        type: "tool.execution",
                        message: "No changes to apply: oldString and newString are identical.",
                      },
                    },
                  },
                ],
              },
            ],
          }),
        },
        permission: new MockPermissionApi(),
      },
      sessionId: "session-1",
      workspaceRoot: "/test",
    };

    const result = await fetchBootstrapData(ctx);
    const parts = result.partMap["msg_v2_1"];
    expect(parts).toHaveLength(1);
    expect((parts[0].state as { error: unknown }).error).toBe(
      "No changes to apply: oldString and newString are identical.",
    );
  });

  it("leaves an already-string state.error untouched", async () => {
    const ctx: BootstrapContext = {
      client: {
        app: new MockAppApi(),
        session: {
          list: (opts) => new MockSessionApi().list(opts),
          get: (opts) => new MockSessionApi().get(opts),
          messages: async () => ({
            data: [
              {
                id: "msg_v2_2",
                type: "assistant",
                time: { created: 1 },
                content: [
                  {
                    id: "prt_v2_2",
                    type: "tool",
                    name: "bash",
                    state: { status: "error", error: "Command interrupted" },
                  },
                ],
              },
            ],
          }),
        },
        permission: new MockPermissionApi(),
      },
      sessionId: "session-1",
      workspaceRoot: "/test",
    };

    const result = await fetchBootstrapData(ctx);
    const parts = result.partMap["msg_v2_2"];
    expect((parts[0].state as { error: unknown }).error).toBe("Command interrupted");
  });
});
