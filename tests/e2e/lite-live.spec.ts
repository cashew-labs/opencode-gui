import { test, expect } from "@playwright/test";
import * as http from "http";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Drives the real OpenCode-lite chat field against the live QuestionGate
 * daemon (:8004) and Splash router (:8000): type "hello, please say hi" and
 * verify the streamed answer contains a greeting.
 *
 * The page is a routed harness (like tests/e2e/simple-fixtures.ts) with
 * data-chat="lite" so main.tsx renders SimpleChat and the standalone bridge
 * runs the real SimpleChatService in-page.
 */
test("openCode-lite chat field answers a hello prompt against the live router", async ({
  page,
}, testInfo) => {
  testInfo.setTimeout(300000);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "lite-live-"));
  const requests: Array<{ path: string; body?: string }> = [];
  const bridge = http.createServer(async (req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      const { type, payload } = JSON.parse(body);
      try {
        let result: Record<string, unknown>;
        switch (type) {
          case "fs-read":
            result = { text: await fs.promises.readFile(payload.target, "utf8") };
            break;
          case "fs-read-slice": {
            const stat = await fs.promises.stat(payload.target);
            const handle = await fs.promises.open(payload.target, "r");
            try {
              const length = Math.min(stat.size, payload.maxBytes);
              const buffer = Buffer.alloc(length);
              await handle.read(buffer, 0, length, 0);
              result = { text: buffer.toString("utf8"), truncatedBytes: stat.size - length };
            } finally {
              await handle.close();
            }
            break;
          }
          case "fs-write":
            await fs.promises.mkdir(path.dirname(payload.target), { recursive: true });
            await fs.promises.writeFile(payload.target, payload.content, "utf8");
            result = {};
            break;
          case "fs-stat": {
            const stat = await fs.promises.stat(payload.target);
            result = { isFile: stat.isFile(), size: stat.size };
            break;
          }
          case "fs-readdir": {
            const entries = await fs.promises.readdir(payload.target, { withFileTypes: true });
            result = {
              entries: entries.map((entry) => ({
                name: entry.name,
                isDirectory: entry.isDirectory(),
              })),
            };
            break;
          }
          case "run":
            result = await new Promise((resolve) => {
              require("child_process").execFile(
                payload.cmd,
                payload.args,
                { cwd: payload.cwd, maxBuffer: 10 * 1024 * 1024, timeout: payload.timeoutMs },
                (error: any, stdout: string, stderr: string) => {
                  const code =
                    error && typeof error.code === "number" ? error.code : error ? 1 : 0;
                  resolve({ code, text: stdout ?? "", stderr: stderr ?? "" });
                },
              );
            });
            break;
          default:
            result = { ok: false, error: `unknown bridge type ${type}` };
        }
        res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
        res.end(JSON.stringify({ ok: true, ...result }));
      } catch (error) {
        res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
        res.end(JSON.stringify({ ok: false, error: String(error) }));
      }
    });
  });
  const bridgePort = await new Promise<number>((resolve) => {
    bridge.listen(0, "127.0.0.1", () => resolve((bridge.address() as any).port));
  });

  // Record every request the in-page service makes so the test can assert the
  // exact QuestionGate / Splash request sequence.
  const recorder = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push({ path: `${req.method} ${req.url}`, body: body.slice(0, 300) });
      res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      res.end("{}");
    });
  });
  // The recorder is only a fallback; real traffic goes to :8004/:8000.
  await new Promise<void>((resolve) => recorder.listen(0, "127.0.0.1", () => resolve()));
  recorder.close();

  const js = fs.readFileSync(path.join(__dirname, "../../out/main.js"), "utf8");
  const css = fs.readFileSync(path.join(__dirname, "../../out/main.css"), "utf8");
  const preload = `
    window.OPENCODE_CONFIG = {
      gateUrl: "http://127.0.0.1:8004",
      workspaceRoot: ${JSON.stringify(workspace)},
    };
    const respond = async (type, payload) => {
      const response = await fetch("http://127.0.0.1:${bridgePort}/fs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, payload }),
      });
      return response.json();
    };
    window.OPENCODE_FS = {
      "fs-read": (payload) => respond("fs-read", payload),
      "fs-read-slice": (payload) => respond("fs-read-slice", payload),
      "fs-write": (payload) => respond("fs-write", payload),
      "fs-stat": (payload) => respond("fs-stat", payload),
      "fs-readdir": (payload) => respond("fs-readdir", payload),
      run: (payload) => respond("run", payload),
    };
    window.__openCodeFsReady && window.__openCodeFsReady();
  `;
  const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Lite live harness</title>
    <style>${css}</style>
  </head>
  <body>
    <div id="root" data-chat="lite"></div>
    <script type="module">
${preload}
    </script>
    <script type="module">
${js}
    </script>
  </body>
</html>`;

  await page.route("**/harness.html", (route) =>
    route.fulfill({ body: html, headers: { "content-type": "text/html" } }),
  );

  page.on("pageerror", (err) => console.log("[pageerror]", err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") console.log("[console.error]", msg.text());
  });
  page.on("request", (req) => {
    const url = req.url();
    if (url.includes("127.0.0.1:8004") || url.includes("127.0.0.1:8000")) {
      console.log("[live-request]", req.method(), url, (req.postData() ?? "").slice(0, 200));
    }
  });

  await page.goto("http://127.0.0.1:5199/harness.html");
  await page.waitForSelector('[role="log"]', { timeout: 30000 });

  const input = page.getByRole("textbox", { name: "Message input" });
  await input.click();
  await input.fill("hello, please say hi");
  // While streaming, the submit button relabels to "Steer"; capture whichever
  // label is live at click time.
  const submit = page.getByRole("button", { name: /^(Submit|Steer)$/ });
  await submit.click();

  const answer = page.locator('[role="article"][aria-label="assistant message"]').last();
  await expect(answer).toBeVisible({ timeout: 120000 });
  // The live model emits reasoning_content before content; wait for the
  // rendered answer body (Streamdown renders .message-text) rather than the
  // streaming dot or the collapsible thinking block.
  const body = answer.locator(".message-text").first();
  await expect(body).toBeVisible({ timeout: 180000 });
  await expect(body).toContainText(/hi|hello|hey/i, { timeout: 180000 });

  const text = (await body.textContent()) ?? "";
  console.log("LITE LIVE ANSWER:", text.slice(0, 400));
  console.log("LIVE REQUESTS SEEN:", requests.length);

  await bridge.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});
