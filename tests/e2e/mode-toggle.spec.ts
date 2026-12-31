import { test, expect } from "./fixtures";
import * as path from "path";

/**
 * Regression: the OpenCode tab's composer exposes an explicit Plan | Agent
 * mode toggle. Switching modes moves the session server-side immediately
 * (POST /session/:id/agent) so a conversation stuck in Plan mode can always
 * be switched out without waiting for the next prompt, and the toggle stays
 * visible while a turn runs (with the working indicator above the composer).
 */
test("Plan | Agent toggle switches the session agent and stays visible while working", async ({
  openWebview,
  opencodeServer,
}) => {
  test.setTimeout(120000);
  // The sandbox server's built-in agents have no "plan" agent (this opencode
  // build ships "main" instead of "build"/"plan"), so define one via the
  // workspace config the fixture writes before the page loads. model and
  // permission match the fixture's default sandbox config.
  const page = await openWebview({
    opencodeConfig: {
      model: "anthropic/claude-sonnet-4-5-20250929",
      permission: "ask",
      agent: {
        plan: {
          description: "Planning agent — read-only inspection and plan recording",
          mode: "primary",
        },
      },
    },
  });
  await page.waitForFunction(() => document.body.innerText.includes("server: connected"), {
    timeout: 20000,
  });

  const toggle = page.getByRole("group", { name: "Chat mode" });
  const planButton = toggle.getByRole("button", { name: "Plan" });
  const agentButton = toggle.getByRole("button", { name: "Agent" });
  await expect(toggle).toBeVisible();
  await expect(planButton).toBeVisible();
  await expect(agentButton).toBeVisible();
  // The config hot-reload must land before the toggle can switch modes.
  await expect(planButton).toBeEnabled({ timeout: 15000 });
  await expect(agentButton).toBeEnabled({ timeout: 15000 });

  // A session to switch.
  await page.getByRole("button", { name: "New session" }).click();

  const workspaceRoot =
    process.env.OPENCODE_WORKSPACE_ROOT || path.join(process.cwd(), "tests", "sandbox");
  const auth = { Authorization: `Basic ${Buffer.from("opencode:localdev").toString("base64")}` };
  const currentSession = async (): Promise<string | null> => {
    const res = await fetch(
      `${opencodeServer.url}/api/session?directory=${encodeURIComponent(workspaceRoot)}`,
      { headers: auth },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { data?: unknown };
    const raw = Array.isArray(json.data)
      ? json.data
      : Array.isArray((json.data as { data?: unknown[] })?.data)
        ? ((json.data as { data: unknown[] }).data)
        : [];
    const primaries = (raw as Array<{ id: string; parentID?: string; time?: { updated?: number } }>)
      .filter((s) => !!s.id && !s.parentID)
      .sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0));
    return primaries[0]?.id ?? null;
  };
  const sessionAgent = async (id: string): Promise<string | null> => {
    const res = await fetch(`${opencodeServer.url}/api/session/${id}`, { headers: auth });
    if (!res.ok) return null;
    const json = (await res.json()) as { data?: { agent?: string } };
    return json.data?.agent ?? null;
  };

  let sessionId: string | null = null;
  await expect
    .poll(async () => {
      sessionId = await currentSession();
      return sessionId;
    }, { timeout: 15000 })
    .toBeTruthy();

  // Switch to Plan: the toggle flips and the server session follows at once.
  await planButton.click();
  await expect(planButton).toHaveAttribute("aria-pressed", "true");
  await expect(agentButton).toHaveAttribute("aria-pressed", "false");
  await expect
    .poll(async () => (await sessionAgent(sessionId!)) === "plan", { timeout: 10000 })
    .toBe(true);

  // Switch back to Agent. The target is whichever build-style agent the
  // server exposes ("build" or "main").
  await agentButton.click();
  await expect(agentButton).toHaveAttribute("aria-pressed", "true");
  await expect(planButton).toHaveAttribute("aria-pressed", "false");
  await expect
    .poll(async () => {
      const agent = await sessionAgent(sessionId!);
      return agent === "build" || agent === "main";
    }, { timeout: 10000 })
    .toBe(true);

  // The toggle and the working indicator stay visible while a turn runs.
  const input = page.getByRole("textbox", { name: "Message input" });
  await input.fill("Reply with exactly OK.");
  await page.getByRole("button", { name: "Submit" }).click();
  const indicator = page.locator(".processing-indicator");
  await expect(indicator).toBeVisible({ timeout: 15000 });
  await expect(toggle).toBeVisible();

  // Stop the turn so the test does not wait on the model to finish.
  const stop = page.getByRole("button", { name: "Stop" });
  if (await stop.isVisible().catch(() => false)) {
    await stop.click();
    await expect(indicator).toBeHidden({ timeout: 10000 });
  }
});