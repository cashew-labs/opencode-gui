import { test, expect, textCompletion } from "./simple-fixtures";

test("debug drain", async ({ openSimpleChat, fakeServers }) => {
  test.setTimeout(60000);
  const page = await openSimpleChat({ completionChunks: textCompletion("alpha", " beta") });
  const logs: string[] = [];
  page.on("console", (m) => logs.push(m.text().slice(0, 250)));
  const hold = fakeServers.holdStreams();
  await page.evaluate(() => { (window as any).__nextMessageId = "dbg_a"; });
  const input = page.getByRole("textbox", { name: "Message input" });
  await input.click();
  await input.fill("prompt A");
  await page.getByRole("button", { name: "Submit" }).click();
  await expect.poll(() => hold.__pending.length).toBeGreaterThan(0);
  await input.fill("prompt B");
  await page.getByRole("button", { name: "Queue message" }).click();
  await expect(page.locator(".queued-message")).toHaveCount(1);
  hold.release();
  await page.waitForTimeout(3000);
  console.log("EFFECTS:", JSON.stringify(logs.filter((l) => l.includes("queue-") || l.includes("[page") || l.includes("error"))));
  console.log("queued:", await page.locator(".queued-message").count(), "completions:", fakeServers.completions().length);
});
