import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

test("inline pagination preserves distinct answers and resets for another request", async ({ page }) => {
  await page.goto("/tests/e2e/question-prompt.html");
  await page.getByRole("button", { name: "A", exact: true }).click();
  await page.getByRole("button", { name: "Next ›" }).click();
  await page.getByRole("button", { name: "B", exact: true }).click();
  await page.getByRole("button", { name: "‹ Previous" }).click();
  await expect(page.getByRole("button", { name: "A", exact: true })).toHaveClass(/question-option--selected/);
  await page.getByRole("button", { name: "Respond" }).click();
  await expect(page.locator("output")).toHaveText('{"id":"request-1","answers":[["A"],["B"]]}');
  await page.getByRole("button", { name: "Next ›" }).click();
  await page.getByRole("button", { name: "Replace" }).click();
  await expect(page.getByText("First question")).toBeVisible();
  await expect(page.getByRole("button", { name: "Respond" })).toBeDisabled();
  await page.getByRole("button", { name: "Empty" }).click();
  await expect(page.getByRole("button", { name: "Respond" })).toBeDisabled();
});

test("sidebar pagination keeps answers separate and preserves focus on age updates", async ({ page }) => {
  const source = readFileSync("src/QuestionViewProvider.ts", "utf8");
  const html = source.match(/return `(<\!DOCTYPE html>[\s\S]*?)`;/)?.[1];
  if (!html) throw new Error("Questions view HTML not found");
  await page.goto("/tests/e2e/question-prompt.html");
  await page.evaluate(() => {
    (window as unknown as { sent: unknown[] }).sent = [];
    (window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
      postMessage: (msg: unknown) => (window as unknown as { sent: unknown[] }).sent.push(msg),
    });
  });
  await page.setContent(html);
  const entry = {
    id: "request", source: "opencode", sessionID: "session", sessionTitle: "Session",
    stale: false, ageLabel: "0s ago",
    questions: [
      { header: "First", question: "First question", options: [{ label: "A" }] },
      { header: "Second", question: "Second question", options: [{ label: "B" }] },
    ],
  };
  await page.evaluate((q) => window.postMessage({ type: "questions", questions: [q] }, "*"), entry);
  await page.getByRole("button", { name: "A", exact: true }).click();
  await page.getByRole("button", { name: "Next ›" }).click();
  await page.getByRole("button", { name: "B", exact: true }).click();
  const input = page.locator(".qg-custom");
  await input.fill("typed");
  await page.evaluate((q) => window.postMessage({ type: "questions", questions: [{ ...q, ageLabel: "1s ago" }] }, "*"), entry);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("typed");
  await page.getByRole("button", { name: "Respond" }).click();
  const sent = await page.evaluate(() => (window as unknown as { sent: unknown[] }).sent);
  expect(sent).toContainEqual({ type: "question-answer", requestID: "request", answers: [["A"], ["B", "typed"]] });
  const second = { ...entry, id: "another", questions: [entry.questions[0]] };
  await page.evaluate(([first, other]) => window.postMessage({ type: "questions", questions: [first, other] }, "*"), [entry, second]);
  await page.locator("#qg-select").selectOption("another");
  await expect(page.getByText("First question", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Respond" })).toBeDisabled();
  await page.locator("#qg-select").selectOption("request");
  await expect(page.getByText("First question", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "A", exact: true })).toHaveClass(/qg-option--selected/);
});
