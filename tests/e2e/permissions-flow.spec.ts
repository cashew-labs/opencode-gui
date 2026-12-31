import { test, expect, textCompletion } from "./simple-fixtures";

/**
 * Deterministic permission-flow tests for the SimpleChat engine.
 *
 * permissions.spec.ts covers the same UX on the OpenCode tab but depends on
 * the model deciding to call a tool, so it stays skipped by default. These
 * tests script the router's completion instead: one assistant message with a
 * single tool call, then a closing completion. The permission card, the
 * allow-once / reject replies, and the outside-workspace deny are all
 * exercised without waiting on model behaviour.
 */
const sse = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

const toolCallChunks = (name: string, args: Record<string, unknown>, id: string) => [
  sse({
    tool_calls: [
      { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } },
    ],
  }),
  sse({}, "tool_calls"),
];

test.describe("SimpleChat permission flow", () => {
  test("shows an inline permission card and runs the tool after Allow once", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("ok") });
    fakeServers.queueCompletions([
      ...toolCallChunks("write_file", { path: "perm.txt", content: "hi" }, "call_perm_1"),
      sse({ content: "done" }),
      sse({}, "stop"),
    ]);

    const input = page.getByRole("textbox", { name: "Message input" });
    await input.click();
    await input.fill("write the file");
    await page.getByRole("button", { name: "Submit" }).click();

    const card = page.locator(".tool-permission-prompt");
    await expect(card).toBeVisible({ timeout: 15000 });
    await expect(card).toContainText("Allow write_file");
    await expect(page.getByRole("button", { name: "Allow once" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Reject" })).toBeVisible();

    await page.getByRole("button", { name: "Allow once" }).click();
    await expect(card).toHaveCount(0, { timeout: 10000 });
    // The tool ran and the turn finished with the closing completion.
    await expect(page.locator('[role="log"]')).toContainText("done", { timeout: 15000 });
  });

  test("rejecting the permission skips the tool and clears the card", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("ok") });
    fakeServers.queueCompletions([
      ...toolCallChunks("write_file", { path: "perm2.txt", content: "hi" }, "call_perm_2"),
      sse({ content: "done" }),
      sse({}, "stop"),
    ]);

    const input = page.getByRole("textbox", { name: "Message input" });
    await input.click();
    await input.fill("write the file");
    await page.getByRole("button", { name: "Submit" }).click();

    const card = page.locator(".tool-permission-prompt");
    await expect(card).toBeVisible({ timeout: 15000 });
    await page.getByRole("button", { name: "Reject" }).click();
    await expect(card).toHaveCount(0, { timeout: 10000 });
    await expect(page.locator('[role="log"]')).toContainText("done", { timeout: 15000 });
  });

  test("denies paths outside the workspace without a permission card", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("ok") });
    fakeServers.queueCompletions([
      ...toolCallChunks(
        "write_file",
        { path: "/tmp/outside-perm.txt", content: "x" },
        "call_perm_ext",
      ),
      sse({ content: "done" }),
      sse({}, "stop"),
    ]);

    const input = page.getByRole("textbox", { name: "Message input" });
    await input.click();
    await input.fill("write outside");
    await page.getByRole("button", { name: "Submit" }).click();

    // Outside-workspace paths are denied outright: no card, just the error.
    await expect(page.locator(".tool-permission-prompt")).toHaveCount(0);
    await expect(page.locator('[role="log"]')).toContainText("outside workspace", {
      timeout: 15000,
    });
    await expect(page.locator('[role="log"]')).toContainText("done", { timeout: 15000 });
  });
});
