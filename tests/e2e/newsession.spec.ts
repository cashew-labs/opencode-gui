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
