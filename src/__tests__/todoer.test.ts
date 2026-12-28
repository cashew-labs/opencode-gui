import { describe, expect, it } from "vitest";
import { nextReadyTodo, normalizeTodoItem, todoerWorkSignature } from "../todoer";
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
