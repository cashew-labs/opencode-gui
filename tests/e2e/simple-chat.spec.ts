import * as fs from "fs";
import * as path from "path";
import {
  test,
  expect,
  textCompletion,
  toolCallCompletion,
} from "./simple-fixtures";

/**
 * End-to-end coverage for the lean Copilot-style OpenCode tab, driven through
 * the standalone bridge against a fake Splash router and fake QuestionGate.
 */

const messageInput = (page: import("@playwright/test").Page) =>
  page.getByRole("textbox", { name: "Message input" });

async function send(
  page: import("@playwright/test").Page,
  text: string,
  messageId?: string,
) {
  await messageInput(page).click();
  await messageInput(page).fill(text);
  if (messageId) {
    // Pin the message id so the fake router can answer this exact prompt.
    await page.evaluate(
      (id) => {
        (window as any).__nextMessageId = id;
      },
      messageId,
    );
  }
  await page.getByRole("button", { name: "Submit" }).click();
}

/**
 * Wait until the fake router has seen at least `count` completions whose
 * `message_id` starts with `messageId`. The agent loop derives continuation
 * ids (`<id>_t1`, `<id>_t2`, …), so a prefix match covers the whole turn.
 */
async function waitForCompletions(
  fakeServers: { completions(): Array<Record<string, any>> },
  messageId: string,
  count: number,
  timeoutMs = 15000,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const seen = fakeServers
      .completions()
      .filter((c) => typeof c.message_id === "string" && c.message_id.startsWith(messageId));
    if (seen.length >= count) return seen;
    if (Date.now() > deadline) {
      throw new Error(`Only ${seen.length} of ${count} completions for ${messageId}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test.describe("SimpleChat tab", () => {
  test("posts a prompt and streams the answer back", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({
      completionChunks: textCompletion("Hello", " from", " Splash."),
    });

    await expect(page.locator(".simple-empty")).toBeVisible();

    await send(page, "hello");

    // The user's own message renders immediately.
    const userCard = page.locator('[role="article"][aria-label="user message"]');
    await expect(userCard).toBeVisible();
    await expect(userCard).toContainText("hello");

    // The streamed answer arrives in full.
    const assistantCard = page.locator('[role="article"][aria-label="assistant message"]');
    await expect(assistantCard).toContainText("Hello from Splash.", { timeout: 15000 });

    // The prompt reached the router with the QuestionGate messageId header.
    const completions = fakeServers.completions();
    expect(completions).toHaveLength(1);
    expect(completions[0].model).toBe("local/qwen-4-35b-a3b-splash");
    expect(completions[0].messages[0].role).toBe("system");
    expect(completions[0].messages).toContainEqual({ role: "user", content: "hello" });
    // The QuestionGate messageId lifecycle: track, then complete.
    await expect
      .poll(() => fakeServers.requests().some((r) => r.url === "gate/track"), { timeout: 15000 })
      .toBe(true);
    await expect
      .poll(() => fakeServers.requests().some((r) => r.url.includes("/complete")), {
        timeout: 15000,
      })
      .toBe(true);
  });

  test("asks for permission before a write and applies it", async ({
    openSimpleChat,
    fakeServers,
    workspaceRoot,
  }) => {
    const writeArgs = { path: "hello.md", content: "# hello\n" };
    const messageId = "msg_write_test";
    const page = await openSimpleChat({
      scriptsByMessageId: {
        [messageId]: [
          toolCallCompletion({ id: "call_write_1", name: "write_file", args: writeArgs }),
        ],
      },
      completionChunks: textCompletion("Wrote it."),
    });

    await send(page, "write hello.md", messageId);

    // write_file defaults to "ask", so the card blocks on a permission row.
    const card = page.locator(".tool-call").first();
    await expect(card).toContainText("write hello.md", { timeout: 15000 });
    await expect(card).toContainText("needs permission");
    await expect(card.locator(".tool-permission-message")).toContainText("hello.md");

    await card.getByRole("button", { name: "Allow once" }).click();

    // The tool ran and the follow-up completion saw the tool result. The card
    // is replaced by the next assistant turn once the loop continues, so watch
    // the file and the follow-up request rather than the card's status text.
    await expect
      .poll(() => fs.existsSync(path.join(workspaceRoot, "hello.md")), { timeout: 15000 })
      .toBe(true);
    await expect(fs.promises.readFile(path.join(workspaceRoot, "hello.md"), "utf8")).resolves.toBe(
      "# hello\n",
    );

    const completions = await waitForCompletions(fakeServers, messageId, 2);
    const toolMessage = completions[1].messages.find((m: any) => m.role === "tool");
    expect(toolMessage.content).toContain("Wrote hello.md");
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toContainText(
      "Wrote it.",
    );
  });

  test("reads a file without asking, then answers", async ({ openSimpleChat, fakeServers }) => {
    const messageId = "msg_read_test";
    const page = await openSimpleChat({
      scriptsByMessageId: {
        [messageId]: [
          toolCallCompletion({ id: "call_read_1", name: "read_file", args: { path: "notes.txt" } }),
        ],
      },
      completionChunks: textCompletion("Two lines."),
    });

    await send(page, "what is in notes.txt", messageId);

    const card = page.locator(".tool-call").first();
    await expect(card).toContainText("read notes.txt", { timeout: 15000 });
    // read_file is auto-allowed, so no permission row appears.
    await expect(card.locator(".tool-permission-prompt")).toHaveCount(0);
    await expect(card).toContainText("first line", { timeout: 15000 });

    const completions = await waitForCompletions(fakeServers, messageId, 2);
    expect(completions[1].messages.find((m: any) => m.role === "tool").content).toContain(
      "second line",
    );
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toContainText(
      "Two lines.",
    );
  });

  test("lists models, switches model, and switches mode", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("ok") });

    await page.getByRole("button", { name: "Choose model" }).click();
    const options = page.locator(".simple-model-option");
    await expect(options).toHaveCount(2, { timeout: 15000 });
    await expect(options.first()).toContainText("local/qwen-4-35b-a3b-splash");

    await options.nth(1).click();
    await expect(page.locator(".simple-model-button")).toContainText(
      "Qwen4-35B-A3B-Unbound-oQ45-Splash",
    );

    await page.getByRole("button", { name: "Plan" }).click();
    await expect(page.getByRole("button", { name: "Plan" })).toHaveClass(/active/);

    await send(page, "plan this out");
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toContainText(
      "ok",
      { timeout: 15000 },
    );

    const completions = fakeServers.completions();
    expect(completions[0].model).toBe("kelvincht/Qwen4-35B-A3B-Unbound-oQ45-Splash");
    // Plan mode offers only the read-only tools plus plan.
    const toolNames = completions[0].tools.map((t: any) => t.function.name).sort();
    expect(toolNames).toEqual(["list_dir", "plan", "read_file", "search"]);
  });

  test("keeps conversations separate and switchable", async ({ openSimpleChat }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("first answer") });

    await send(page, "first question");
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toContainText(
      "first answer",
      { timeout: 15000 },
    );

    await page.getByRole("button", { name: "New chat" }).click();
    await expect(page.locator(".simple-empty")).toBeVisible();

    await send(page, "second question");
    await expect(page.locator('[role="article"][aria-label="user message"]')).toContainText(
      "second question",
    );
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toContainText(
      "first answer",
      { timeout: 15000 },
    );

    // The switcher lists both, newest first.
    await page.getByRole("button", { name: "Switch conversation" }).click();
    const items = page.locator(".session-item");
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toContainText("second question");
    await expect(items.nth(1)).toContainText("first question");

    await items.nth(1).click();
    await expect(page.locator('[role="article"][aria-label="user message"]')).toContainText(
      "first question",
    );
    await expect(page.locator('[role="article"][aria-label="user message"]')).not.toContainText(
      "second question",
    );
  });

  test("accepts a dropped image on the input bar", async ({ openSimpleChat, workspaceRoot }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("Got the drop.") });

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
      "base64",
    );
    const imagePath = path.join(workspaceRoot, "dropped.png");
    fs.writeFileSync(imagePath, png);

    // Drag-and-drop onto the input form (not just the message list).
    await page.locator(".input-container").dispatchEvent("dragover", {
      dataTransfer: await page.evaluateHandle(() => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], "dropped.png", { type: "image/png" }));
        return dt;
      }),
    });
    await page.locator(".input-container").dispatchEvent("drop", {
      dataTransfer: await page.evaluateHandle(() => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], "dropped.png", { type: "image/png" }));
        return dt;
      }),
    });

    await expect(page.locator(".input-image__name")).toContainText("dropped.png", {
      timeout: 10000,
    });

    await send(page, "look at this");
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toContainText(
      "Got the drop.",
      { timeout: 15000 },
    );
  });

  test("attaches an image and sends it as an image_url part", async ({
    openSimpleChat,
    fakeServers,
    workspaceRoot,
  }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("I see it.") });

    // 1x1 red pixel PNG.
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
      "base64",
    );
    const imagePath = path.join(workspaceRoot, "pixel.png");
    fs.writeFileSync(imagePath, png);

    await page.setInputFiles('input[type="file"]', imagePath);
    await expect(page.locator(".input-image__thumb")).toBeVisible();

    await send(page, "what is this");
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toContainText(
      "I see it.",
      { timeout: 15000 },
    );

    const completions = fakeServers.completions();
    const userMessage = completions[0].messages.find((m: any) => m.role === "user");
    expect(Array.isArray(userMessage.content)).toBe(true);
    expect(userMessage.content[0]).toMatchObject({ type: "text", text: "what is this" });
    expect(userMessage.content[1].type).toBe("image_url");
    expect(userMessage.content[1].image_url.url).toContain("data:image/png;base64,");

    // The thumbnail is also shown on the user's own card.
    await expect(
      page.locator('[role="article"][aria-label="user message"] .message-image__thumb'),
    ).toBeVisible();
  });

  test("shows the changed-files group after an agent write", async ({
    openSimpleChat,
    fakeServers,
    workspaceRoot,
  }) => {
    const messageId = "msg_changed_test";
    const page = await openSimpleChat({
      scriptsByMessageId: {
        [messageId]: [
          toolCallCompletion({
            id: "call_write_2",
            name: "write_file",
            args: { path: "changed.txt", content: "changed\n" },
          }),
        ],
      },
      completionChunks: textCompletion("Done."),
    });

    await send(page, "change a file", messageId);

    // write_file asks for permission inside the workspace.
    const card = page.locator(".tool-call").first();
    await expect(card).toContainText("write changed.txt", { timeout: 15000 });
    await card.getByRole("button", { name: "Allow once" }).click();

    await waitForCompletions(fakeServers, messageId, 2);
    await expect(
      page.locator('[role="group"][aria-label="Changed files"]'),
    ).toBeVisible({ timeout: 15000 });
    await expect(page.locator(".simple-changed__file")).toContainText("changed.txt");
    expect(fs.existsSync(path.join(workspaceRoot, "changed.txt"))).toBe(true);
  });

  test("surfaces a router error with a retry button", async ({ openSimpleChat, fakeServers }) => {
    const messageId = "msg_error_test";
    fakeServers.failCompletionsFor(messageId, 500, JSON.stringify({ error: { message: "engine down" } }));
    const page = await openSimpleChat({ completionChunks: textCompletion("recovered") });

    await send(page, "boom", messageId);

    // The failure shows up both on the assistant card and in the banner.
    await expect(page.locator(".simple-error").first()).toContainText("engine down", {
      timeout: 15000,
    });
    await expect(page.locator(".error-banner__message")).toContainText("engine down");
    await expect(page.getByRole("button", { name: "Retry" }).first()).toBeVisible();

    // Retry re-issues the same messageId; the fake router now succeeds.
    await page.getByRole("button", { name: "Retry" }).first().click();
    await expect(
      page.locator('[role="article"][aria-label="assistant message"]'),
    ).toContainText("recovered", { timeout: 15000 });
  });
});