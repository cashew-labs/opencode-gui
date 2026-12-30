import { test, expect } from "./fixtures";
import * as path from "path";

/**
 * Regression test for the session switcher: selecting another conversation
 * must make that session the current conversation in the OpenCode tab.
 *
 * The bug this guards against lived in the sync layer's "init data" effect:
 * it called bootstrap() inside the effect body, which synchronously read
 * currentSessionId(), so Solid tracked the current session as a dependency.
 * Every selection re-ran the effect, which re-applied the stale
 * initData.currentSessionId and undid the user's switch — the tab kept
 * showing the previous conversation. The effect bodies are untracked now.
 *
 * The standalone harness never sends an `init` message (it skips the VS Code
 * handshake), so the test injects one via window.postMessage to recreate the
 * extension-host restore path, then drives the same handleSessionSelect path
 * the dropdown uses through the `select-session` host message.
 *
 * The switcher marks the current session with a `.current` row carrying
 * data-session-id, and the message list keys off the same currentSessionId
 * signal, so the row id is the observable stand-in for "the conversation on
 * screen is the selected one" (the e2e server persists no run history, so
 * message text cannot be reloaded after a switch in this harness).
 */
test("selecting another session makes it the current conversation", async ({
  openWebview,
  opencodeServer,
}) => {
  test.setTimeout(150_000);

  const page = await openWebview();
  page.on("console", (msg) => {
    const text = msg.text();
    if (msg.type() === "error" || text.includes("init") || text.includes("[Sync]") || text.includes("[App]")) {
      console.log("[webview console]", msg.type(), text.slice(0, 300));
    }
  });
  const input = page.getByRole("textbox", { name: "Message input" });
  const log = page.locator('[role="log"]');
  const switcher = page.getByRole("button", { name: "Switch session" });

  // Session A: the first conversation. Type via the keyboard so Tiptap's
  // input event fires and the composer signal (which gates Submit) updates.
  await input.click();
  await page.keyboard.type("alpha conversation");
  await page.getByRole("button", { name: "Submit" }).click();
  // The processing-duration indicator must appear above the composer while
  // the turn runs.
  await expect(page.locator(".processing-indicator")).toBeVisible({ timeout: 5_000 });
  await expect(log).toContainText("alpha conversation", { timeout: 30_000 });

  // Session B: a fresh session with its own conversation.
  await page.getByRole("button", { name: "New session" }).click();
  await input.click();
  await page.keyboard.type("beta conversation");
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(log).toContainText("beta conversation", { timeout: 30_000 });

  // Resolve the two session ids from the server: B is the most recently
  // updated primary session, A the one before it.
  const workspaceRoot =
    process.env.OPENCODE_WORKSPACE_ROOT || path.join(process.cwd(), "tests", "sandbox");
  const listRes = await fetch(
    `${opencodeServer.url}/api/session?directory=${encodeURIComponent(workspaceRoot)}`,
    { headers: { Authorization: `Basic ${Buffer.from("opencode:localdev").toString("base64")}` } },
  );
  expect(listRes.ok).toBeTruthy();
  const listJson = (await listRes.json()) as { data?: unknown };
  const raw = Array.isArray(listJson.data)
    ? listJson.data
    : Array.isArray((listJson.data as { data?: unknown[] })?.data)
      ? ((listJson.data as { data: unknown[] }).data)
      : [];
  const primaries = (raw as Array<{ id: string; parentID?: string; time?: { updated?: number } }>)
    .filter((s) => !!s.id && !s.parentID)
    .sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0));
  const sessionB = primaries[0]?.id;
  const sessionA = primaries[1]?.id;
  expect(sessionA, "expected two primary sessions on the test server").toBeTruthy();
  expect(sessionB, "expected two primary sessions on the test server").toBeTruthy();

  const currentRowId = () =>
    page.evaluate(
      () => document.querySelector(".session-item.current")?.getAttribute("data-session-id") ?? null,
    );
  const openDropdown = async () => {
    await switcher.click();
    await expect(page.locator(".session-item").first()).toBeVisible({ timeout: 10_000 });
  };

  // Simulate the extension host restoring session A after a webview reload:
  // the init message carries the persisted session id, exactly like
  // OpenCodeViewProvider._handleReady sends inside VS Code.
  await page.evaluate(
    ({ serverUrl, root, sessionId }) => {
      window.postMessage(
        {
          type: "init",
          ready: true,
          serverUrl,
          workspaceRoot: root,
          serverPassword: "localdev",
          currentSessionId: sessionId,
        },
        "*",
      );
    },
    { serverUrl: `${opencodeServer.url}/api`, root: workspaceRoot, sessionId: sessionA },
  );
  await page.waitForTimeout(500);

  // The injected init must have taken effect: A is now the current session.
  await openDropdown();
  await expect(page.locator(".session-item.current")).toHaveCount(1);
  expect(await currentRowId()).toBe(sessionA);
  await switcher.click(); // close the dropdown

  // Select session B through the same path the dropdown's onClick uses
  // (App.tsx handles `select-session` with handleSessionSelect).
  await page.evaluate((sessionId) => {
    window.postMessage({ type: "select-session", sessionId }, "*");
  }, sessionB);
  await page.waitForTimeout(500);

  // B must be the current conversation now; the stale init session must not
  // have been re-applied over the selection.
  await openDropdown();
  await expect(page.locator(".session-item.current")).toHaveCount(1);
  expect(await currentRowId()).toBe(sessionB);
});
