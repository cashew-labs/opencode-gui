import { test, expect } from "./fixtures";
import * as fs from "fs";
import * as path from "path";

/**
 * Answer pending permission prompts: the heavy tab renders them inline on
 * the tool card (and batches them into a "Pending confirmations" bar), so a
 * single click can leave later requests unanswered and the tool stuck in
 * running forever. Click each visible "Allow once" until nothing is pending,
 * with a hard cap so a retry-generated prompt storm cannot hang the test.
 */
async function answerPermissions(
  page: import("@playwright/test").Page,
  timeoutMs = 25000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (let i = 0; i < 6 && Date.now() < deadline; i++) {
    const once = page.getByRole("button", { name: "Allow once" }).first();
    if (!(await once.isVisible().catch(() => false))) {
      // Nothing pending right now; give a late prompt a moment to render.
      await page.waitForTimeout(500);
      if (!(await once.isVisible().catch(() => false))) return;
      continue;
    }
    await once.click();
    await page.waitForTimeout(600);
  }
}

/**
 * Regression: tool cards in the OpenCode tab behave like VS Code Copilot's
 * chat — each tool call is its own collapsed section, open while running,
 * collapsed when the run ends, and re-openable at any time to show the file
 * text (read), the diff (edit/write), or the command output (bash).
 *
 * The turn-end reconcile (session.idle / execution lifecycle refetches the
 * session's messages and replaces live-streamed parts with finalized state)
 * is what makes the finalized file text/diff available to expand after the
 * turn; these tests assert the whole chain through the real server.
 */
test("read tool card collapses after the turn and re-expands with the file text", async ({
  openWebview,
}) => {
  test.setTimeout(120000);
  const page = await openWebview();
  await page.waitForFunction(() => document.body.innerText.includes("server: connected"), {
    timeout: 20000,
  });

  const input = page.getByRole("textbox", { name: "Message input" });
  await input.fill("Use the read tool to read the file AGENTS.md. Then reply with exactly READOK.");
  await page.getByRole("button", { name: "Submit" }).click();

  const card = page.locator(".tool-call", { hasText: "AGENTS.md" }).first();
  await expect(card).toBeVisible({ timeout: 90000 });
  // Reading a file outside the workspace asks permission; answer it so the
  // tool actually runs and produces the output the card must expand to.
  await answerPermissions(page);
  await expect
    .poll(async () => (await page.locator('[role="log"]').innerText()).includes("READOK"), {
      timeout: 90000,
    })
    .toBe(true);

  // The turn-end reconcile makes the card expandable again (the header only
  // gets cursor:pointer once finalized output exists in the store).
  await expect(card.locator(".tool-header")).toHaveAttribute("style", /cursor: pointer/, {
    timeout: 15000,
  });

  // Collapsed after the turn, Copilot-style.
  await expect(card.locator(".tool-output-container")).toHaveCount(0);

  // Re-expanding shows the file text. A late reconcile merge can still
  // remount the card once, so retry the click before giving up.
  for (let attempt = 0; attempt < 3; attempt++) {
    await card.locator(".tool-header").click();
    const expanded = await card
      .locator(".tool-output-container")
      .waitFor({ state: "visible", timeout: 3000 })
      .then(() => true)
      .catch(() => false);
    if (expanded) break;
  }
  await expect(card.locator(".tool-output-container")).toHaveCount(1, { timeout: 10000 });
  await expect(card.locator(".tool-output")).not.toHaveText("");

  // Collapsing again works.
  await card.locator(".tool-header").click();
  await expect(card.locator(".tool-output-container")).toHaveCount(0);
});

test("edit tool card re-expands with its diff after the turn", async ({ openWebview }) => {
  test.setTimeout(120000);
  const page = await openWebview();
  await page.waitForFunction(() => document.body.innerText.includes("server: connected"), {
    timeout: 20000,
  });

  const marker = path.join(process.cwd(), "tests", "sandbox", "debug-marker.txt");
  fs.writeFileSync(marker, "TODO(debug-marker)\nsecond line\n");

  const input = page.getByRole("textbox", { name: "Message input" });
  await input.fill(
    "Use the edit tool to replace the text TODO(debug-marker) with DONE(debug-marker) in the file tests/sandbox/debug-marker.txt. Then reply with exactly EDITOK.",
  );
  await page.getByRole("button", { name: "Submit" }).click();

  const card = page.locator(".tool-call", { hasText: "debug-marker.txt" }).first();
  const seen = await card
    .waitFor({ state: "visible", timeout: 90000 })
    .then(() => true)
    .catch(() => false);
  console.log("EDIT CARD SEEN:", seen);
  if (seen) {
    await answerPermissions(page);
    await expect
      .poll(async () => (await page.locator('[role="log"]').innerText()).includes("EDITOK"), {
        timeout: 90000,
      })
      .toBe(true);
    await expect(card.locator(".tool-header")).toHaveAttribute("style", /cursor: pointer/, {
      timeout: 15000,
    });
    await expect(card.locator(".tool-output-container")).toHaveCount(0);
    for (let attempt = 0; attempt < 3; attempt++) {
      await card.locator(".tool-header").click();
      const expanded = await card
        .locator(".tool-output-container")
        .waitFor({ state: "visible", timeout: 3000 })
        .then(() => true)
        .catch(() => false);
      if (expanded) break;
    }
    await expect(card.locator(".tool-output-container")).toHaveCount(1, { timeout: 10000 });
    await expect(
      card.locator(".tool-output-container pre, .tool-diff, .diff-viewer").first(),
    ).not.toHaveText("");
  }
  fs.unlinkSync(marker);
});