import * as http from "node:http";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

const module = { exports: {} as Record<string, unknown> };
const settings = { QUESTIONGATE_API_URL: "", QUESTIONGATE_TIMEOUT_MS: 2500 };
const items: Array<{ text: string; color?: unknown; backgroundColor?: unknown; dispose: () => void }> = [];
const vscode = {
  StatusBarAlignment: { Left: 1 },
  ThemeColor: class { constructor(public readonly id: string) {} },
  window: {
    createStatusBarItem: () => {
      const item = { text: "", show: vi.fn(), dispose: vi.fn() };
      items.push(item);
      return item;
    },
  },
};
const source = readFileSync("src/questionGateHealth.ts", "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
runInNewContext(js, {
  module, exports: module.exports, Buffer, setInterval, clearInterval,
  require: (id: string) => {
    if (id === "http") return http;
    if (id === "vscode") return vscode;
    if (id === "./QuestionGateClient") return settings;
    throw new Error(id);
  },
});
const readHealth = module.exports.readQuestionGateHealth as typeof import("../questionGateHealth").readQuestionGateHealth;
const HealthStatus = module.exports.QuestionGateHealthStatus as typeof import("../questionGateHealth").QuestionGateHealthStatus;

describe("QuestionGate health probe", () => {
  it("distinguishes communication failures from unhealthy or malformed responses", async () => {
    let status = 200;
    let body = '{"ok":true}';
    const server = http.createServer((_request, response) => {
      response.writeHead(status);
      response.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const url = `http://127.0.0.1:${address.port}`;
    try {
      expect(await readHealth(url)).toMatchObject({ connected: true, healthy: true });
      body = '{"ok":false}';
      expect(await readHealth(url)).toMatchObject({ connected: true, healthy: false });
      body = "not json";
      expect(await readHealth(url)).toMatchObject({ connected: true, healthy: null });
      status = 503;
      expect(await readHealth(url)).toMatchObject({ connected: true, healthy: false });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    expect(await readHealth(url)).toMatchObject({ connected: false, healthy: null });
  });

  it("renders a connected but unhealthy daemon separately from the link", async () => {
    const server = http.createServer((_request, response) => response.end('{"ok":false}'));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    settings.QUESTIONGATE_API_URL = `http://127.0.0.1:${address.port}`;
    items.length = 0;
    const logger = { warn: vi.fn() };
    const indicator = new HealthStatus(logger as never);
    try {
      await vi.waitFor(() => expect(items[1].text).toBe("$(error) QG unhealthy"));
      expect(items[0].text).toBe("$(plug) QG link");
      expect(items[1].backgroundColor).toMatchObject({ id: "statusBarItem.errorBackground" });
      expect(logger.warn).toHaveBeenCalledOnce();
    } finally {
      indicator.dispose();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    expect(items[0].dispose).toHaveBeenCalledOnce();
    expect(items[1].dispose).toHaveBeenCalledOnce();
  });
});
