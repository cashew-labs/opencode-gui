import { test, expect } from "./fixtures";

test("debug: hello flow long wait", async ({ openWebview }) => {
  // The observation window below polls for up to 45s; the default 30s test
  // timeout cut it off mid-poll.
  test.setTimeout(60000);
  const page = await openWebview();
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));

  await page.waitForFunction(() => document.body.innerText.includes("server: connected"), { timeout: 20000 });
  await page.waitForTimeout(1500);

  const textarea = page.getByRole("textbox", { name: "Message input" });
  await textarea.fill("hello");
  await page.getByRole("button", { name: "Submit" }).click();

  // Poll for up to 45s
  for (let i = 0; i < 45; i++) {
    await page.waitForTimeout(1000);
    const info = await page.evaluate(() => ({
      user: !!document.querySelector('article[aria-label="user message"]'),
      asst: !!document.querySelector('article[aria-label="assistant message"]'),
      loading: !!document.querySelector(".loading-indicator"),
    }));
    if (info.user || info.asst || !info.loading) {
      console.log(`T+${i + 1}s`, JSON.stringify(info));
    }
    if (info.asst && !info.loading) break;
  }

  const final = await page.evaluate(() => ({
    user: !!document.querySelector('article[aria-label="user message"]'),
    asst: !!document.querySelector('article[aria-label="assistant message"]'),
    loading: !!document.querySelector(".loading-indicator"),
    body: document.body.innerText.replace(/\n/g, "|").slice(0, 400),
  }));
  console.log("FINAL", JSON.stringify(final));
});
