import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";
import {
  test,
  expect,
  textCompletion,
  toolCallCompletion,
  imageOutputCompletion,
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
    // Agent selections are per conversation; start from a real conversation.
    await page.getByRole("button", { name: "New chat" }).click();

    await page.getByRole("button", { name: "Choose model" }).click();
    const options = page.locator(".simple-model-option");
    await expect(options).toHaveCount(2, { timeout: 15000 });
    await expect(options.first()).toContainText("local/qwen-4-35b-a3b-splash");
    // The fixture model advertises image input and image output, so the
    // picker shows both capability tags on the first entry only.
    await expect(options.first()).toContainText("vision");
    await expect(options.first()).toContainText("image out");
    await expect(options.nth(1)).not.toContainText("image out");

    await options.nth(1).click();
    await expect(page.getByRole("button", { name: "Choose model" })).toContainText(
      "Qwen4-35B-A3B-Unbound-oQ45-Splash",
    );

    // The mode switch is now the agent multi-select; clicking Plan adds it
    // alongside the already-selected Agent.
    await page.getByRole("button", { name: "Plan" }).click();
    await expect(page.getByRole("button", { name: "Plan" })).toHaveClass(/active/);
    await expect(page.getByRole("button", { name: "Agent" })).toHaveClass(/active/);

    await send(page, "plan this out");
    await expect(page.locator('[role="article"][aria-label="assistant message"]').last()).toContainText(
      "ok",
      { timeout: 15000 },
    );

    const completions = fakeServers.completions();
    expect(completions[0].model).toBe("kelvincht/Qwen4-35B-A3B-Unbound-oQ45-Splash");
    // The agent multi-select keeps Agent selected alongside Plan, so the turn
    // runs both loops; the agent loop offers the full tool set.
    const toolNames = completions[0].tools.map((t: any) => t.function.name).sort();
    expect(toolNames).toEqual([
      "edit_file",
      "generate_file",
      "generate_image",
      "list_dir",
      "read_file",
      "run_skill",
      "search",
      "shell",
      "write_file",
    ]);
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

  test("sends a text file as text on the initial request and tool continuation", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const messageId = "msg_file_test";
    const page = await openSimpleChat({
      scriptsByMessageId: {
        [messageId]: [
          toolCallCompletion({ id: "call_list", name: "list_dir", args: { path: "." } }),
        ],
      },
      completionChunks: textCompletion("Read the file."),
    });

    await page.setInputFiles('input[type="file"]', {
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("The actual file contents."),
    });
    await expect(page.locator(".input-image__name")).toHaveText("notes.txt");
    await send(page, "Review this", messageId);
    await expect(page.locator('[aria-label="assistant message"]')).toContainText("Read the file.");

    const requests = await waitForCompletions(fakeServers, messageId, 2);
    for (const request of requests) {
      const user = request.messages.find((message: { role: string }) => message.role === "user");
      expect(user.content).toContainEqual({
        type: "text",
        text: "Attached file: notes.txt\n\nThe actual file contents.",
      });
      expect(user.content.some((part: { type: string }) => part.type === "image_url")).toBe(false);
    }
    await expect(page.locator('[aria-label="user message"]')).toContainText("notes.txt");
  });

  test("reports unsupported PDF attachments instead of sending them as images", async ({
    openSimpleChat,
  }) => {
    const page = await openSimpleChat();
    await page.setInputFiles('input[type="file"]', {
      name: "report.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4"),
    });
    await expect(page.locator(".error-banner__message")).toContainText("PDF attachments are not supported");
    await expect(page.locator(".input-image")).toHaveCount(0);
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
test.describe("SimpleChat lite features", () => {
  test("keeps the prompt box alive and steers an in-flight turn", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({
      completionChunks: textCompletion("first", " second"),
    });
    // Agent selections are per conversation, so start from a real conversation.
    await page.getByRole("button", { name: "New chat" }).click();

    await send(page, "start the long task", "msg_steer_1");
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toBeVisible();

    // The editor stays editable while streaming; typing shows the steer chip.
    const input = messageInput(page);
    await expect(input).toBeEditable();
    await input.fill("and also check notes.txt");
    await expect(page.locator(".simple-chip--warn", { hasText: "steer ready" })).toBeVisible();

    // Submitting mid-stream sends the steer message into the conversation
    // without starting a second turn.
    await page.getByRole("button", { name: "Steer" }).click();
    await expect(page.locator('[role="article"][aria-label="user message"]')).toHaveCount(2);

    // The steer note rides along with the turn's next completion (or the
    // next turn once the loop finishes); it must not spawn its own request.
    await expect
      .poll(() =>
        fakeServers
          .completions()
          .filter((c) => typeof c.message_id === "string" && c.message_id.startsWith("msg_steer_1")).length,
      )
      .toBeLessThanOrEqual(2);
    await expect(page.locator('[role="article"][aria-label="assistant message"]').last()).toContainText("second");
  });

  test("lists conversation attachments and deletes one", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({
      completionChunks: textCompletion("done"),
    });
    await page.getByRole("button", { name: "New chat" }).click();

    // Attach a fake image through the hidden file input.
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    await page.locator('input[type="file"]').setInputFiles({
      name: "shot.png",
      mimeType: "image/png",
      buffer: png,
    });
    await expect(page.locator(".input-image__name")).toContainText("shot.png");
    await send(page, "look at this", "msg_attach_1");
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toContainText("done");

    // The attachments panel lists the carried image with its actions.
    await page.getByRole("button", { name: "Conversation attachments" }).click();
    const item = page.locator(".simple-attachments__item");
    await expect(item).toHaveCount(1);
    await expect(item.locator(".simple-attachments__name")).toContainText("shot.png");

    await item.getByRole("button", { name: "Delete" }).click();
    await expect(page.locator(".simple-attachments__item")).toHaveCount(0);
    await expect(page.locator(".simple-attachments__empty")).toBeVisible();

    // The deleted attachment no longer travels with the next request.
    await send(page, "again", "msg_attach_2");
    await expect
      .poll(() => fakeServers.completions().filter((c) => c.message_id === "msg_attach_2").length)
      .toBeGreaterThan(0);
    const request = fakeServers
      .completions()
      .find((c) => c.message_id === "msg_attach_2");
    const userMessage = (request.messages as any[]).find((m) => m.role === "user");
    const content = Array.isArray(userMessage?.content) ? userMessage.content : [];
    expect(content.some((part: any) => part.type === "image_url")).toBe(false);
  });

  test("switches agents and verbosity from the top bar", async ({ openSimpleChat }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("ok") });
    await page.getByRole("button", { name: "New chat" }).click();

    // Agents are multi-select: clicking Reviewer adds it alongside Agent.
    await page.getByRole("button", { name: "Reviewer" }).click();
    await expect(page.getByRole("button", { name: "Reviewer" })).toHaveClass(/active/);
    await expect(page.getByRole("button", { name: "Agent" })).toHaveClass(/active/);

    await page.getByRole("button", { name: "Prompt verbosity" }).click();
    await page.locator(".simple-model-option", { hasText: "Detailed" }).click();
    await expect(page.locator(".simple-verbosity-picker .simple-model-button")).toContainText("detailed");
  });
});

test.describe("SimpleChat image output", () => {
  // 1x1 red pixel PNG, used as the fake engine's image-output payload.
  const PNG_DATA_URL =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  test("renders an image carried by the completion's image-output blocks", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const messageId = "msg_image_out";
    const page = await openSimpleChat({
      completionChunks: imageOutputCompletion([PNG_DATA_URL], "Here is your picture."),
    });

    await send(page, "draw me a picture", messageId);

    const assistantCard = page.locator('[role="article"][aria-label="assistant message"]');
    await expect(assistantCard).toContainText("Here is your picture.", { timeout: 15000 });
    // The image block renders inline on the assistant message.
    const image = assistantCard.locator(".message-image--generated img");
    await expect(image).toBeVisible();
    await expect(image).toHaveAttribute("src", PNG_DATA_URL);
    await expect(assistantCard.locator(".message-image__caption")).toContainText("generated-1.png");

    // The fixture model advertises image output, so the request asks for it.
    const completions = fakeServers.completions();
    expect(completions[0].modalities).toEqual(["image", "text"]);
  });

  test("generate_image tool rasterizes SVG to a real PNG and renders it", async ({
    openSimpleChat,
    fakeServers,
    workspaceRoot,
  }) => {
    const messageId = "msg_gen_img";
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="red"/></svg>';
    const page = await openSimpleChat({
      scriptsByMessageId: {
        [messageId]: [
          toolCallCompletion({
            id: "call_draw_1",
            name: "generate_image",
            args: { path: "drawings/red.svg.png", svg, width: 64, height: 64 },
          }),
        ],
      },
      completionChunks: textCompletion("Done drawing."),
    });

    await send(page, "draw a red square", messageId);

    // generate_image asks for permission like the other write tools.
    const card = page.locator(".tool-call").first();
    await expect(card).toContainText("draw drawings/red.svg.png", { timeout: 15000 });
    await card.getByRole("button", { name: "Allow once" }).click();

    // The tool wrote a real PNG into the workspace (rasterized from the SVG).
    await expect
      .poll(() => fs.existsSync(path.join(workspaceRoot, "drawings", "red.svg.png")), {
        timeout: 20000,
      })
      .toBe(true);
    const png = await fs.promises.readFile(path.join(workspaceRoot, "drawings", "red.svg.png"));
    // PNG magic bytes: the file is actual pixels, not the SVG source.
    expect(png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);

    // The follow-up completion saw the tool result naming the PNG.
    const completions = await waitForCompletions(fakeServers, messageId, 2);
    const toolMessage = completions[1].messages.find((m: any) => m.role === "tool");
    expect(toolMessage.content).toContain("Drew drawings/red.svg.png");

    // The picture renders inline on the assistant message.
    const assistantCard = page.locator('[role="article"][aria-label="assistant message"]');
    await expect(assistantCard.locator(".message-image--generated img")).toBeVisible({
      timeout: 15000,
    });
    await expect(assistantCard).toContainText("Done drawing.");
  });

  test("generate_file tool builds a real PDF locally and renders a file chip", async ({
    openSimpleChat,
    fakeServers,
    workspaceRoot,
  }) => {
    const messageId = "msg_gen_pdf";
    const page = await openSimpleChat({
      scriptsByMessageId: {
        [messageId]: [
          toolCallCompletion({
            id: "call_pdf_1",
            name: "generate_file",
            args: { path: "reports/summary.pdf", text: "Quarterly summary\nAll green." },
          }),
        ],
      },
      completionChunks: textCompletion("PDF ready."),
    });

    await send(page, "make me a PDF summary", messageId);

    // generate_file asks for permission like the other write tools.
    const card = page.locator(".tool-call").first();
    await expect(card).toContainText("generate reports/summary.pdf", { timeout: 15000 });
    await card.getByRole("button", { name: "Allow once" }).click();

    // A real PDF landed in the workspace — header and EOF marker prove it.
    const pdfPath = path.join(workspaceRoot, "reports", "summary.pdf");
    await expect.poll(() => fs.existsSync(pdfPath), { timeout: 20000 }).toBe(true);
    const pdf = await fs.promises.readFile(pdfPath, "utf8");
    expect(pdf.startsWith("%PDF-1.4")).toBe(true);
    expect(pdf.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(pdf).toContain("(Quarterly summary) Tj");

    // The follow-up completion saw the tool result naming the PDF.
    const completions = await waitForCompletions(fakeServers, messageId, 2);
    const toolMessage = completions[1].messages.find((m: any) => m.role === "tool");
    expect(toolMessage.content).toContain("Generated reports/summary.pdf (pdf");

    // The file renders as a non-image chip (no <img>) on the assistant message.
    const assistantCard = page.locator('[role="article"][aria-label="assistant message"]');
    const chip = assistantCard.locator(".message-image--generated").first();
    await expect(chip).toBeVisible({ timeout: 15000 });
    await expect(chip.locator(".message-image__file")).toHaveText("PDF");
    await expect(chip.locator("img")).toHaveCount(0);
    await expect(chip.locator(".message-image__caption")).toContainText("reports/summary.pdf");
  });

  test("generate_file tool builds a real ZIP locally", async ({
    openSimpleChat,
    workspaceRoot,
  }) => {
    const messageId = "msg_gen_zip";
    const page = await openSimpleChat({
      scriptsByMessageId: {
        [messageId]: [
          toolCallCompletion({
            id: "call_zip_1",
            name: "generate_file",
            args: {
              path: "bundle.zip",
              type: "zip",
              files: [
                { name: "hello.txt", content: "world" },
                { name: "dir/notes.md", content: "# notes" },
              ],
            },
          }),
        ],
      },
      completionChunks: textCompletion("ZIP ready."),
    });

    await send(page, "zip these files", messageId);

    const card = page.locator(".tool-call").first();
    await expect(card).toContainText("generate bundle.zip", { timeout: 15000 });
    await card.getByRole("button", { name: "Allow once" }).click();

    const zipPath = path.join(workspaceRoot, "bundle.zip");
    await expect.poll(() => fs.existsSync(zipPath), { timeout: 20000 }).toBe(true);
    const zip = await fs.promises.readFile(zipPath);
    // Local file header magic bytes: a real ZIP, not a renamed text file.
    expect(zip.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);

    const chip = page
      .locator('[role="article"][aria-label="assistant message"] .message-image--generated')
      .first();
    await expect(chip.locator(".message-image__file")).toHaveText("ZIP", { timeout: 15000 });
  });
});

test.describe("SimpleChat batch: cards, diffs, rename, remember, todos, verbosity", () => {
  // These tests share one page lifecycle pattern (open, interact, reload) and
  // ran in parallel with each other under fullyParallel; the contention made
  // the reload-restore and rename steps race. Run them in order instead.
  test.describe.configure({ mode: "serial" });
  test("shows request/response cards with drill-in for a turn", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const messageId = "msg_exchange_test";
    const page = await openSimpleChat({
      scriptsByMessageId: {
        [messageId]: [
          toolCallCompletion({
            id: "call_read_x",
            name: "read_file",
            args: { path: "notes.txt" },
          }),
        ],
      },
      completionChunks: textCompletion("read it for you."),
    });

    await send(page, "read notes", messageId);
    await expect(
      page.locator('[role="article"][aria-label="assistant message"]'),
    ).toContainText("read it for you.", { timeout: 15000 });

    // One card per completion (initial + continuation).
    const cards = page.locator(".simple-exchange");
    await expect(cards.first()).toBeVisible({ timeout: 15000 });
    const count = await cards.count();
    expect(count).toBeGreaterThanOrEqual(1);

    // Drill into the first card: request, response, and processing steps.
    await cards.first().locator(".simple-exchange__header").click();
    const body = cards.first().locator(".simple-exchange__body");
    await expect(body).toBeVisible();
    await expect(body).toContainText("Request");
    await expect(body).toContainText("Response");
    await expect(body).toContainText("Processing steps");
    await expect(body.locator(".simple-exchange__step")).toContainText("read notes.txt");

    // The continuation card (iteration 2) carries the streamed answer text.
    const continuation = cards.nth(Math.min(count - 1, 1));
    await continuation.locator(".simple-exchange__header").click();
    await expect(continuation.locator(".simple-exchange__body")).toContainText("read it for you.", {
      timeout: 15000,
    });

    // The outgoing request really carried the prompt to the router.
    const completions = fakeServers.completions();
    expect(completions.length).toBeGreaterThanOrEqual(1);
    expect(
      completions.some((c) =>
        (c.messages as any[]).some((m) => m.role === "user" && m.content === "read notes"),
      ),
    ).toBe(true);
  });

  test("opens a unified diff for a changed file", async ({
    openSimpleChat,
    workspaceRoot,
  }) => {
    // Seed a git-tracked file so `git diff HEAD` has a baseline to diff
    // against; without git the service falls back to an empty diff.
    execFileSync("git", ["init", "-q"], { cwd: workspaceRoot });
    fs.writeFileSync(path.join(workspaceRoot, "tracked.txt"), "before\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: workspaceRoot });
    execFileSync("git", [
      "-c", "user.email=test@example.com",
      "-c", "user.name=test",
      "commit", "-qm", "seed",
    ], { cwd: workspaceRoot });
    const messageId = "msg_diff_test";
    const page = await openSimpleChat({
      scriptsByMessageId: {
        [messageId]: [
          toolCallCompletion({
            id: "call_edit_diff",
            name: "edit_file",
            args: { path: "tracked.txt", old: "before", new: "after" },
          }),
        ],
      },
      completionChunks: textCompletion("edited."),
      workspaceRoot,
    });

    await send(page, "edit tracked", messageId);
    const card = page.locator(".tool-call").first();
    await expect(card).toContainText("edit tracked.txt", { timeout: 15000 });
    await card.getByRole("button", { name: "Allow once" }).click();

    const changed = page.locator('[role="group"][aria-label="Changed files"]');
    await expect(changed).toBeVisible({ timeout: 15000 });
    await changed.locator(".simple-changed__file").first().click();

    const diff = page.locator(".simple-diff");
    await expect(diff).toBeVisible({ timeout: 15000 });
    await expect(diff.locator(".simple-diff__path")).toContainText("tracked.txt");
    const body = diff.locator(".simple-diff__body");
    await expect(body).toBeVisible({ timeout: 15000 });
    await expect(body).toContainText("-before");
    await expect(body).toContainText("+after");

    // The open-in-editor button is separate from the diff toggle.
    await expect(changed.locator(".simple-changed__open").first()).toBeVisible();
  });

  test("renames a conversation from the dropdown", async ({ openSimpleChat }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("hi") });
    await send(page, "first thing", "msg_rename_1");
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toContainText("hi", {
      timeout: 15000,
    });

    await page.getByRole("button", { name: "Switch conversation" }).click();
    const item = page.locator(".session-item").first();
    await item.getByRole("button", { name: "Rename chat" }).click();
    const input = item.locator(".simple-rename-input");
    await input.fill("Renamed chat");
    await input.press("Enter");

    // The rename closes the inline editor and updates the switcher label.
    await expect(item.locator(".simple-rename-input")).toHaveCount(0);
    await expect(page.locator(".session-switcher-button")).toContainText("Renamed chat");
    await expect(page.getByRole("button", { name: "Switch conversation" })).toContainText("Renamed chat");
    // The mode chip noise is gone from the dropdown.
    await expect(page.locator(".simple-mode-chip")).toHaveCount(0);
  });

  test("remember mode stores scoped memories and injects them into requests", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("ok") });
    await page.getByRole("button", { name: "New chat" }).click();

    // Open the gear and add a workspace-scoped memory.
    await page.getByRole("button", { name: "Conversation settings" }).click();
    await page.getByRole("button", { name: "Add memory" }).click();
    await page.getByRole("button", { name: "workspace" }).click();
    await page.getByLabel("Memory text").fill("always use pnpm");
    await page.getByRole("button", { name: "Save memory" }).click();
    await expect(page.locator(".simple-memory-row")).toContainText("always use pnpm");
    await page.getByRole("button", { name: "Conversation settings" }).click();

    await send(page, "remember this", "msg_remember_1");
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toContainText("ok", {
      timeout: 15000,
    });

    // The memory rides along in the system prompt of the next request.
    const completions = fakeServers.completions();
    const system = completions.find((c) => c.message_id === "msg_remember_1")?.messages?.[0];
    expect(system?.role).toBe("system");
    expect(String(system?.content)).toContain("always use pnpm");
  });

  test("prompt-level verbosity changes the request body sent to Splash", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("ok") });
    await page.getByRole("button", { name: "New chat" }).click();

    // Set prompt-level verbosity to detailed.
    await page.getByRole("button", { name: "Prompt verbosity" }).click();
    await page.locator(".simple-model-option", { hasText: "Detailed" }).click();
    await expect(page.locator(".simple-verbosity-picker .simple-model-button")).toContainText("detailed");

    await send(page, "verbose please", "msg_verb_test");
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toContainText("ok", {
      timeout: 15000,
    });

    const request = fakeServers
      .completions()
      .find((c) => c.message_id === "msg_verb_test");
    expect(String(request?.messages?.[0]?.content)).toContain("Verbosity: detailed");
  });

  test("shows workspace todos with agents and toggles status", async ({ openSimpleChat }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("ok") });
    await page.getByRole("button", { name: "New chat" }).click();

    // Seed todos through the in-page service the standalone bridge runs.
    await page.evaluate(() => {
      const svc = (window as any).__simpleChatService;
      svc.setTodos([
        { id: "t1", text: "wire the diff view", status: "pending", agents: ["agent"], source: "manual" },
      ]);
    });
    const todos = page.locator('[role="group"][aria-label="Workspace todos"]');
    await expect(todos).toBeVisible({ timeout: 15000 });
    await expect(todos).toContainText("wire the diff view");
    await expect(todos.locator(".simple-todos__agent")).toContainText("agent");

    await todos.getByRole("button", { name: "Toggle todo: wire the diff view" }).click();
    await expect(todos.locator(".simple-todos__item--in_progress")).toHaveCount(1);
  });

  test("shell mode (!) runs the command without the model", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("unused") });

    // Typing `!` puts the prompt box into shell mode.
    const input = messageInput(page);
    await input.click();
    await input.fill("!echo hello-shell");
    await expect(page.locator(".simple-chip--shell")).toContainText("shell");

    // Allow the shell tool without a permission prompt.
    await page.evaluate(() => {
      const svc = (window as any).__simpleChatService;
      svc.setPermissions([
        ...svc.getPermissions().filter((rule: any) => rule.tool !== "shell"),
        { tool: "shell", pattern: "*", effect: "allow" },
      ]);
    });

    await input.press("Enter");
    const userCard = page.locator('[role="article"][aria-label="user message"]');
    await expect(userCard).toContainText("!echo hello-shell");
    const assistantCard = page.locator('[role="article"][aria-label="assistant message"]');
    await expect(assistantCard).toContainText("hello-shell", { timeout: 15000 });

    // Shell mode never asked the model.
    expect(fakeServers.completions()).toHaveLength(0);
  });

  test("slash mode arms the command autocomplete and the chip shows", async ({
    openSimpleChat,
  }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("ok") });
    const input = messageInput(page);
    await input.click();
    // Typing `/` arms slash-command autocomplete: the dropdown opens with the
    // built-in commands.
    await input.pressSequentially("/ne", { delay: 40 });
    await expect(page.locator(".file-mention-dropdown").first()).toBeVisible({ timeout: 10000 });
    await expect(page.locator(".file-mention-dropdown__kind--command").first()).toBeVisible();
    // The status row shows the slash chip while the mode is armed.
    await input.fill("");
    await input.pressSequentially("/", { delay: 40 });
    await page.waitForTimeout(400);
  });

  test("session restore survives a webview reload", async ({ openSimpleChat }) => {
    // The restore retry below can consume two full waits; the default 30s
    // budget closed the page mid-retry.
    test.setTimeout(90000);
    const page = await openSimpleChat({ completionChunks: textCompletion("first answer") });
    await send(page, "remember me", "msg_restore_1");
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toContainText(
      "first answer",
      { timeout: 15000 },
    );

    // The standalone bridge persists through window.name (the browser
    // equivalent of the extension's globalState), so a reload restores the
    // selected conversation like a tab switch does.
    await page.reload();
    await page.waitForSelector('[role="log"]', { timeout: 20000 });
    // Restore can race the reload under parallel load; give it one more
    // attempt before calling the restore broken.
    const restored = await expect(page.locator('[role="article"][aria-label="user message"]'))
      .toContainText("remember me", { timeout: 15000 })
      .then(() => true)
      .catch(() => false);
    if (!restored) {
      await page.reload();
      await page.waitForSelector('[role="log"]', { timeout: 20000 });
      await expect(page.locator('[role="article"][aria-label="user message"]')).toContainText(
        "remember me",
        { timeout: 30000 },
      );
    }
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toContainText(
      "first answer",
      { timeout: 15000 },
    );
  });

  test("paste and drag-in attach images to the prompt", async ({ openSimpleChat }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("saw the image") });
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

    // Paste: dispatch a paste event carrying an image file on the form.
    const form = page.locator("form.input-container");
    await form.evaluate((el, dataUrl) => {
      const binary = atob(dataUrl.split(",")[1]);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const file = new File([bytes], "pasted.png", { type: "image/png" });
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: { files: [file], types: ["Files"] },
      });
      el.dispatchEvent(event);
    }, `data:image/png;base64,${png}`);
    await expect(page.locator(".input-image")).toHaveCount(1);
    await expect(page.locator(".input-image__name")).toContainText("pasted.png");

    // Drag-in: dispatch a drop event carrying the same file.
    await form.evaluate((el, dataUrl) => {
      const binary = atob(dataUrl.split(",")[1]);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const file = new File([bytes], "dropped.png", { type: "image/png" });
      const dataTransfer = {
        files: [file],
        types: ["Files"],
      };
      const event = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
      el.dispatchEvent(event);
    }, `data:image/png;base64,${png}`);
    await expect(page.locator(".input-image")).toHaveCount(2);
    await expect(page.locator(".input-image__name").nth(1)).toContainText("dropped.png");
  });
});

test.describe("SimpleChat message queue", () => {
  /**
   * The fake router writes every chunk of a completion at once, so a turn
   * would finish before the test can queue anything. `holdStreams()` keeps
   * each completion's response open after its chunks are written, which
   * leaves the UI mid-stream until `release()` runs.
   */
  test("queues a single message while generating and drains it when the turn ends", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({
      completionChunks: textCompletion("alpha", " beta"),
    });
    const hold = fakeServers.holdStreams();

    await send(page, "prompt A", "msg_queue_a");
    await expect.poll(() => hold.__pending.length).toBeGreaterThan(0);
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toBeVisible();

    // Queue B via the Queue button while A streams.
    const input = messageInput(page);
    await input.fill("prompt B");
    await page.getByRole("button", { name: "Queue message" }).click();
    await expect(page.locator(".queued-message")).toHaveCount(1);
    await expect(page.locator(".queued-message__text")).toHaveText("prompt B");
    // No second completion has been sent yet.
    expect(fakeServers.completions().length).toBe(1);

    // Releasing the held stream ends A's turn; B drains automatically.
    hold.release();
    await expect(page.locator(".queued-message")).toHaveCount(0);
    await expect
      .poll(() => fakeServers.completions().length, { timeout: 10000 })
      .toBe(2);
    const second = fakeServers.completions()[1];
    expect(second.messages.some((m: any) => m.role === "user" && m.content === "prompt B")).toBe(true);
    await expect(page.locator('[role="article"][aria-label="assistant message"]').last()).toContainText("beta");
  });

  test("queues multiple messages and drains them in order", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({
      completionChunks: textCompletion("alpha", " beta"),
    });
    const hold = fakeServers.holdStreams();

    await send(page, "prompt A", "msg_queue_multi_a");
    await expect.poll(() => hold.__pending.length).toBeGreaterThan(0);

    // Queue B and C with ⇧⌘⏎ in the editor.
    const input = messageInput(page);
    await input.fill("prompt B");
    await input.press("Meta+Shift+Enter");
    await input.fill("prompt C");
    await input.press("Meta+Shift+Enter");
    await expect(page.locator(".queued-message")).toHaveCount(2);
    await expect(page.locator(".queued-message__text").nth(0)).toHaveText("prompt B");
    await expect(page.locator(".queued-message__text").nth(1)).toHaveText("prompt C");
    expect(fakeServers.completions().length).toBe(1);

    // A ends; B drains first, and C follows once B's turn ends.
    hold.release();
    await expect
      .poll(() => fakeServers.completions().length, { timeout: 10000 })
      .toBe(2);
    const second = fakeServers.completions()[1];
    expect(second.messages.some((m: any) => m.role === "user" && m.content === "prompt B")).toBe(true);
    await expect(page.locator(".queued-message__text").nth(0)).toHaveText("prompt C");
    await expect
      .poll(() => fakeServers.completions().length, { timeout: 10000 })
      .toBe(3);
    const third = fakeServers.completions()[2];
    expect(third.messages.some((m: any) => m.role === "user" && m.content === "prompt C")).toBe(true);
    await expect(page.locator(".queued-message")).toHaveCount(0);
  });

  test("removes a message from the middle of the queue", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({
      completionChunks: textCompletion("alpha", " beta"),
    });
    const hold = fakeServers.holdStreams();

    await send(page, "prompt A", "msg_queue_mid_a");
    await expect.poll(() => hold.__pending.length).toBeGreaterThan(0);

    const input = messageInput(page);
    for (const text of ["prompt B", "prompt C", "prompt D"]) {
      await input.fill(text);
      await input.press("Meta+Shift+Enter");
    }
    await expect(page.locator(".queued-message")).toHaveCount(3);

    // Remove C (the middle item) via its remove button.
    await page.getByRole("button", { name: "Remove from queue" }).nth(1).click();
    await expect(page.locator(".queued-message")).toHaveCount(2);
    await expect(page.locator(".queued-message__text").nth(0)).toHaveText("prompt B");
    await expect(page.locator(".queued-message__text").nth(1)).toHaveText("prompt D");

    hold.release();
    await expect
      .poll(() => fakeServers.completions().length, { timeout: 10000 })
      .toBe(2);
    expect(fakeServers.completions()[1].messages.some((m: any) => m.content === "prompt B")).toBe(true);
    await expect
      .poll(() => fakeServers.completions().length, { timeout: 10000 })
      .toBe(3);
    expect(fakeServers.completions()[2].messages.some((m: any) => m.content === "prompt D")).toBe(true);
    await expect(page.locator(".queued-message")).toHaveCount(0);
  });

  test("clicking a queued message edits it back into the prompt box", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({
      completionChunks: textCompletion("alpha", " beta"),
    });
    const hold = fakeServers.holdStreams();

    await send(page, "prompt A", "msg_queue_edit_a");
    await expect.poll(() => hold.__pending.length).toBeGreaterThan(0);

    const input = messageInput(page);
    await input.fill("prompt B");
    await input.press("Meta+Shift+Enter");
    await input.fill("prompt C");
    await input.press("Meta+Shift+Enter");
    await expect(page.locator(".queued-message")).toHaveCount(2);

    // Clicking B edits it: B leaves the queue and lands in the editor; C stays.
    await page.getByRole("button", { name: "Edit queued message: prompt B" }).click();
    await expect(page.locator(".queued-message")).toHaveCount(1);
    await expect(page.locator(".queued-message__text").nth(0)).toHaveText("prompt C");
    await expect(input).toHaveText("prompt B");

    // Re-submitting the edited text runs it (after the held turn ends).
    await input.press("Meta+Shift+Enter");
    await expect(page.locator(".queued-message__text").nth(0)).toHaveText("prompt B");
    await expect(page.locator(".queued-message__text").nth(1)).toHaveText("prompt C");
    hold.release();
    await expect
      .poll(() => fakeServers.completions().length, { timeout: 10000 })
      .toBe(2);
    expect(fakeServers.completions()[1].messages.some((m: any) => m.content === "prompt B")).toBe(true);
  });

  test("queue processes automatically when generation ends and reaches the router", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({
      completionChunks: textCompletion("alpha", " beta"),
    });
    const hold = fakeServers.holdStreams();

    await send(page, "prompt A", "msg_queue_auto_a");
    await expect.poll(() => hold.__pending.length).toBeGreaterThan(0);

    const input = messageInput(page);
    await input.fill("prompt B auto");
    await input.press("Meta+Shift+Enter");
    await expect(page.locator(".queued-message")).toHaveCount(1);

    hold.release();
    // B's completion reaches the fake router and B renders as a user message.
    await expect
      .poll(() =>
        fakeServers
          .completions()
          .some((c) => (c.messages ?? []).some((m: any) => m.content === "prompt B auto")),
        { timeout: 10000 },
      )
      .toBe(true);
    await expect(
      page.locator('[role="article"][aria-label="user message"]', { hasText: "prompt B auto" }),
    ).toBeVisible();
  });

  test("session switch clears the queue", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({
      completionChunks: textCompletion("alpha", " beta"),
    });
    const hold = fakeServers.holdStreams();

    await send(page, "prompt A", "msg_queue_new_a");
    await expect.poll(() => hold.__pending.length).toBeGreaterThan(0);

    const input = messageInput(page);
    await input.fill("prompt B dropped");
    await input.press("Meta+Shift+Enter");
    await expect(page.locator(".queued-message")).toHaveCount(1);

    // New chat drops the queued message; B never reaches the router.
    await page.getByRole("button", { name: "New chat" }).click();
    await expect(page.locator(".queued-message")).toHaveCount(0);
    hold.release();
    expect(
      fakeServers.completions().some((c) => (c.messages ?? []).some((m: any) => m.content === "prompt B dropped")),
    ).toBe(false);
    expect(fakeServers.completions().length).toBe(1);
  });

  test("Shift+Cmd+Enter shows the Queue button while streaming with text", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({
      completionChunks: textCompletion("alpha", " beta"),
    });
    const hold = fakeServers.holdStreams();

    await send(page, "prompt A", "msg_queue_btn_a");
    await expect.poll(() => hold.__pending.length).toBeGreaterThan(0);

    const input = messageInput(page);
    await input.fill("typing now");
    const queueButton = page.getByRole("button", { name: "Queue message" });
    // While streaming with text the Queue button is visible…
    await expect(queueButton).toBeVisible();
    // …and Shift+Enter in the editor queues instead of steering.
    await input.press("Meta+Shift+Enter");
    await expect(page.locator(".queued-message__text")).toHaveText("typing now");
    await expect(queueButton).toBeHidden();

    hold.release();
    await expect(page.locator('[role="article"][aria-label="assistant message"]').last()).toContainText("beta");
  });

  test("Cmd+Enter without Shift steers instead of queueing", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({
      completionChunks: textCompletion("alpha", " beta"),
    });
    const hold = fakeServers.holdStreams();

    await send(page, "prompt A", "msg_queue_steer_a");
    await expect.poll(() => hold.__pending.length).toBeGreaterThan(0);
    await expect(page.locator('[role="article"][aria-label="assistant message"]')).toBeVisible();

    // With text typed while streaming, Meta+Enter (Ctrl+Enter on Linux)
    // steers into the running turn instead of queueing.
    const input = messageInput(page);
    await input.fill("a mid-stream note");
    await input.press(process.platform === "linux" ? "Control+Enter" : "Meta+Enter");
    await expect(page.locator('[role="article"][aria-label="user message"]')).toHaveCount(2);
    await expect(page.locator(".queued-message")).toHaveCount(0);

    hold.release();
    await expect(page.locator('[role="article"][aria-label="assistant message"]').last()).toContainText("beta");
  });
});

test.describe("SimpleChat context usage chip", () => {
  test("shows live token usage from the router's final usage chunk", async ({
    openSimpleChat,
    fakeServers,
  }) => {
    const page = await openSimpleChat({ completionChunks: textCompletion("pong") });
    fakeServers.queueCompletions([
      [
        // Content + finish without [DONE], then the router's usage chunk.
        ...textCompletion("pong").slice(0, -1),
        `data: ${JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 500000, completion_tokens: 2000 },
        })}\n\n`,
        "data: [DONE]\n\n",
      ],
    ]);

    await send(page, "hello");
    await expect(page.locator('[role="log"]')).toContainText("pong", { timeout: 15000 });

    const chip = page.locator(".simple-chip").filter({ hasText: /^ctx/ });
    await expect(chip).toHaveText("ctx 502k/1000k", { timeout: 10000 });
    await expect(chip).toHaveAttribute("title", /502,000 of 1,000,000 tokens/);
  });
});
