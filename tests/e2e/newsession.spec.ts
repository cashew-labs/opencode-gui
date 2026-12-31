import { test, expect } from "./fixtures";

test("OpenCode tab new session button starts a fresh conversation", async ({ openWebview }) => {
  const page = await openWebview();
  const input = page.getByRole("textbox", { name: "Message input" });
  await input.fill("first conversation");
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.locator('[role="article"][aria-label="user message"]')).toContainText("first conversation", { timeout: 20000 });
  await page.getByRole("button", { name: "New session" }).click();
  await expect(page.locator('[role="log"] [role="article"]')).toHaveCount(0, { timeout: 20000 });
  await input.fill("second conversation");
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.locator('[role="article"][aria-label="user message"]')).toContainText("second conversation", { timeout: 20000 });
  await expect(page.locator('[role="article"][aria-label="user message"]')).toHaveCount(1);
});

test("new session button clears the composer up front", async ({ openWebview }) => {
  const page = await openWebview();
  const input = page.getByRole("textbox", { name: "Message input" });
  await input.fill("draft that must not survive the plus button");
  await page.getByRole("button", { name: "New session" }).click();
  // The composer must not keep the previous conversation's text.
  await expect(input).not.toContainText("draft that must not survive", { timeout: 5000 });
  await expect(page.locator('[role="log"] [role="article"]')).toHaveCount(0);
  // And the fresh composer works.
  await input.fill("fresh message");
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.locator('[role="article"][aria-label="user message"]')).toContainText("fresh message", { timeout: 20000 });
});

test("failed session creation shows a retryable banner and recovers", async ({ openWebview }) => {
  const page = await openWebview();

  // Fail every session creation; leave reads alone.
  await page.route("**/session", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "injected failure" }),
      });
      return;
    }
    await route.fallback();
  });

  await page.getByRole("button", { name: "New session" }).click();
  const banner = page.locator(".new-conversation-error");
  await expect(banner).toBeVisible({ timeout: 15000 });
  await expect(banner).toContainText("Failed to start a new conversation");
  await expect(banner).toContainText("HTTP 500");

  // Dismiss clears the banner.
  await banner.getByRole("button", { name: "Dismiss new conversation error" }).click();
  await expect(banner).toHaveCount(0);

  // Triggering again while still failing brings the banner back.
  await page.getByRole("button", { name: "New session" }).click();
  await expect(banner).toBeVisible({ timeout: 15000 });

  // Un-fail; the Retry button now starts the conversation.
  await page.unroute("**/session");
  await banner.getByRole("button", { name: "Retry new conversation" }).click();
  await expect(banner).toHaveCount(0, { timeout: 15000 });
  const input = page.getByRole("textbox", { name: "Message input" });
  await input.fill("recovered conversation");
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.locator('[role="article"][aria-label="user message"]')).toContainText("recovered conversation", { timeout: 20000 });
});
