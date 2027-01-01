import { test, expect } from "./fixtures";

test("composer: Shift+Enter inserts a newline", async ({ openWebview }) => {
  const page = await openWebview();
  page.on("console", (msg) => {
    if (msg.text().includes("[Tiptap]")) console.log("[page]", msg.text());
  });
  page.on("pageerror", (err) => console.log("[pageerror]", err.message));
  const editor = page.getByRole("textbox", { name: "Message input" });
  await editor.waitFor({ state: "visible", timeout: 20000 });
  await editor.click();
  await page.keyboard.type("test");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("more");
  // The editor content must hold a line break between the two words.
  const html = await editor.innerHTML();
  expect(html).toContain("test");
  expect(html).toContain("more");
  const hasBreak =
    /<br/i.test(html) || /test\nmore|test<\/p><p>more|test\s*<br/i.test(html) || html.includes("hardBreak");
  expect(hasBreak, `no newline between test and more in: ${html}`).toBe(true);
});