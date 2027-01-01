import { describe, expect, it } from "vitest";
import { nextReadyTodo, normalizeTodoItem, openTodoerSession, todoerWorkSignature } from "../todoer";
import type { TodoerState } from "../types";

describe("terminal todo statuses", () => {
  it.each(["canceled", "obsolete"] as const)("preserves %s without scheduling it", (status) => {
    const item = normalizeTodoItem({ id: "terminal", title: "Terminal", status });
    const state: TodoerState = { workspace: "/workspace", items: [item], workers: [], now: 0 };

    expect(item.status).toBe(status);
    expect(nextReadyTodo(state)).toBeUndefined();
    expect(todoerWorkSignature(state)).toBe("");
  });

  it("does not start a task whose dependency was canceled", () => {
    const canceled = normalizeTodoItem({ id: "first", title: "First", status: "canceled" });
    const dependent = normalizeTodoItem({
      id: "second",
      title: "Second",
      status: "open",
      dependsOn: ["first"],
    });
    const state: TodoerState = { workspace: "/workspace", items: [canceled, dependent], workers: [], now: 0 };

    expect(nextReadyTodo(state)).toBeUndefined();
    expect(todoerWorkSignature(state)).toBe("");
  });
});

describe("Todoer panel open-session jump", () => {
  it("focuses the chat view before pushing the select-session message", async () => {
    const order: string[] = [];
    await openTodoerSession("ses_42", {
      focusChatView: () => {
        order.push("focus");
      },
      sendSelectSession: (sessionId) => {
        order.push(`select:${sessionId}`);
      },
    });
    expect(order).toEqual(["focus", "select:ses_42"]);
  });

  it("awaits an async focus before selecting", async () => {
    const order: string[] = [];
    await openTodoerSession("ses_7", {
      focusChatView: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push("focus");
      },
      sendSelectSession: (sessionId) => {
        order.push(`select:${sessionId}`);
      },
    });
    expect(order).toEqual(["focus", "select:ses_7"]);
  });

  it("passes the session id through unchanged", async () => {
    let received: string | null = null;
    await openTodoerSession("ses_with-dots_and:colons", {
      focusChatView: () => undefined,
      sendSelectSession: (sessionId) => {
        received = sessionId;
      },
    });
    expect(received).toBe("ses_with-dots_and:colons");
  });
});
