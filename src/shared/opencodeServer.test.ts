import { describe, it, expect, afterEach } from "vitest";
import * as http from "http";
import type { AddressInfo } from "net";
import {
  applyServerOverrides,
  getOpenCodeServerPort,
  getOpenCodeServerUrl,
  getOpenCodeServerOrigin,
  opencodeAuthHeader,
  DEFAULT_OPENCODE_SERVER_PORT,
} from "./opencodeServer";
import { OpenCodeServerProcess } from "./OpenCodeServerProcess";

describe("applyServerOverrides", () => {
  afterEach(() => {
    applyServerOverrides(null);
  });

  it("resets to defaults when given null", () => {
    applyServerOverrides("http://127.0.0.1:9999");
    expect(getOpenCodeServerPort()).toBe(9999);
    applyServerOverrides(null);
    expect(getOpenCodeServerPort()).toBe(DEFAULT_OPENCODE_SERVER_PORT);
  });

  it("parses an override with an explicit port", () => {
    expect(applyServerOverrides("http://127.0.0.1:8123")).toBe(true);
    expect(getOpenCodeServerPort()).toBe(8123);
    expect(getOpenCodeServerOrigin()).toBe("http://127.0.0.1:8123");
    expect(getOpenCodeServerUrl()).toBe("http://127.0.0.1:8123/api");
  });

  it("parses an override that already includes the /api suffix", () => {
    expect(applyServerOverrides("http://127.0.0.1:8124/api")).toBe(true);
    expect(getOpenCodeServerPort()).toBe(8124);
    expect(getOpenCodeServerUrl()).toBe("http://127.0.0.1:8124/api");
  });

  it("ignores a base path in the override and appends /api", () => {
    expect(applyServerOverrides("http://127.0.0.1:8127/opencode")).toBe(true);
    expect(getOpenCodeServerOrigin()).toBe("http://127.0.0.1:8127");
    expect(getOpenCodeServerUrl()).toBe("http://127.0.0.1:8127/api");
  });

  it("defaults to port 80 for http URLs without a port", () => {
    expect(applyServerOverrides("http://example.com")).toBe(true);
    expect(getOpenCodeServerPort()).toBe(80);
  });

  it("honors the full origin (scheme + host), not just the port", () => {
    expect(applyServerOverrides("https://myhost:8443")).toBe(true);
    expect(getOpenCodeServerOrigin()).toBe("https://myhost:8443");
    expect(getOpenCodeServerUrl()).toBe("https://myhost:8443/api");
    expect(getOpenCodeServerPort()).toBe(8443);
  });

  it("rejects non-http protocols", () => {
    expect(applyServerOverrides("ftp://127.0.0.1:4196")).toBe(false);
  });

  it("rejects garbage", () => {
    expect(applyServerOverrides("not a url")).toBe(false);
  });

  it("treats an empty string as a reset to defaults", () => {
    applyServerOverrides("http://127.0.0.1:8126");
    expect(applyServerOverrides("")).toBe(true);
    expect(getOpenCodeServerPort()).toBe(DEFAULT_OPENCODE_SERVER_PORT);
  });

  it("keeps the previous value when the override is invalid", () => {
    applyServerOverrides("http://127.0.0.1:8125");
    expect(applyServerOverrides("garbage")).toBe(false);
    expect(getOpenCodeServerPort()).toBe(8125);
  });

  it("builds the basic auth header from the configured password", () => {
    const header = opencodeAuthHeader();
    const expected = Buffer.from("opencode:localdev").toString("base64");
    expect(header).toBe(`Basic ${expected}`);
  });
});

describe("OpenCodeServerProcess readiness probe", () => {
  let server: http.Server | null = null;
  let port = 0;

  function startServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer(handler);
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const address = srv.address() as AddressInfo;
        srv.removeAllListeners("error");
        resolve(address.port);
      });
      server = srv;
    });
  }

  afterEach(async () => {
    applyServerOverrides(null);
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("adopts a listening server that accepts our credentials", async () => {
    const auth = opencodeAuthHeader();
    port = await startServer((req, res) => {
      if (req.headers.authorization === auth && req.url === "/api/session") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("[]");
      } else {
        res.writeHead(401);
        res.end();
      }
    });
    applyServerOverrides(`http://127.0.0.1:${port}`);

    const logs: string[] = [];
    const proc = new OpenCodeServerProcess((msg) => logs.push(msg));
    await proc.ensureStarted();

    expect(logs.some((l) => l.includes("adopting existing process"))).toBe(true);
    expect(proc.running).toBe(false); // adopted, not spawned
  });

  it("refuses to adopt a listener that rejects our credentials", async () => {
    port = await startServer((_req, res) => {
      // Simulates an orphaned `opencode serve` with its own random password.
      res.writeHead(401);
      res.end();
    });
    applyServerOverrides(`http://127.0.0.1:${port}`);

    const proc = new OpenCodeServerProcess();
    await expect(proc.ensureStarted()).rejects.toThrow(/rejected our credentials/);
  });

  it("treats a dead port as spawn-needed (spawn fails, surfaces error)", async () => {
    // Bind a port, then close it so nothing is listening.
    port = await startServer((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    applyServerOverrides(`http://127.0.0.1:${port}`);

    const logs: string[] = [];
    const proc = new OpenCodeServerProcess((msg) => logs.push(msg));
    // The spawn of `opencode` may or may not succeed in the test environment;
    // either way it must NOT claim adoption, and it must eventually fail or
    // report starting on the free port.
    const result = await proc.ensureStarted().then(
      () => "started" as const,
      (err: Error) => err.message,
    );
    expect(logs.some((l) => l.includes("adopting existing process"))).toBe(false);
    if (result !== "started") {
      expect(result).toMatch(/did not become ready|spawn error|ENOENT/);
    }
    await proc.stop();
  });
});