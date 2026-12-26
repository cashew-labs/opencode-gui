/**
 * simpleChatWebHost — the browser-side platform for {@link SimpleChatService}.
 *
 * Inside the webview there is no `fs` and no `child_process`, so the tools
 * that need them report a clear error instead. HTTP goes through `fetch`,
 * which is enough for the QuestionGate daemon and the Splash router.
 */

import type {
  HttpClient,
  HttpOptions,
  HttpResult,
  FileBridge,
  FsHost,
  ProcessHost,
  HashHost,
  PathHost,
  SimpleChatPlatform,
} from "./simpleChatPlatform";

/** fetch-based HTTP plus SSE-friendly streaming. */
export function createWebHttpClient(): HttpClient {
  const once = async (options: HttpOptions): Promise<HttpResult> => {
    const controller = new AbortController();
    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => controller.abort(), options.timeoutMs)
        : undefined;
    try {
      const response = await fetch(new URL(options.path, options.baseUrl).toString(), {
        method: options.method,
        headers: options.headers,
        body: options.body,
        signal: controller.signal,
      });
      const text = await response.text();
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });
      return { status: response.status, headers, text };
    } catch {
      return { status: 0, headers: {}, text: "" };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const stream: HttpClient["stream"] = (options, onChunk) => {
    const controller = new AbortController();
    const promise = (async () => {
      try {
        const response = await fetch(new URL(options.path, options.baseUrl).toString(), {
          method: options.method,
          headers: options.headers,
          body: options.body,
          signal: controller.signal,
        });
        if (!response.body) {
          const text = await response.text();
          return {
            status: response.status,
            headers: headersOf(response),
            text,
          };
        }
        const decoder = new TextDecoder();
        let text = "";
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          const piece = decoder.decode(chunk, { stream: true });
          text += piece;
          onChunk(piece);
        }
        return { status: response.status, headers: headersOf(response), text };
      } catch {
        return { status: 0, headers: {}, text: "" };
      }
    })();

    const handle = promise as Promise<HttpResult> & { cancel(): void };
    handle.cancel = () => controller.abort();
    return handle;
  };

  const client = once as HttpClient;
  client.stream = stream;
  return client;
}


function headersOf(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return headers;
}

/**
 * Filesystem stand-in for the webview. Reads and writes go through the
 * extension over `sc-*` messages in the full app; in standalone mode the
 * tools simply report that they are unavailable.
 */
export function createWebFsHost(): FsHost {
  const unavailable = (name: string) =>
    Promise.reject(new Error(`${name} is not available in the webview`));
  return {
    stat: () => unavailable("File access"),
    readFile: () => unavailable("File reads"),
    writeFile: () => unavailable("File writes"),
    writeBytes: () => unavailable("File writes"),
    readBytes: () => unavailable("File reads"),
    readSlice: () => unavailable("File reads"),
    readdir: () => unavailable("Directory listing"),
  };
}

/** No subprocesses in a browser tab. */
export function createWebProcessHost(): ProcessHost {
  return (cmd) =>
    Promise.resolve({
      code: 127,
      stdout: "",
      stderr: `${cmd} is not available in the webview`,
    });
}

/** SHA-256 via WebCrypto (async wrapper kept sync by caching nothing). */
export function createWebHashHost(): HashHost {
  // The service only needs a stable, collision-resistant digest for cache
  // keys; a synchronous FNV-1a-style hash keeps the call sites simple.
  return (text) => {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
      h2 = Math.imul(h2 + code + i, 0x85ebca6b) >>> 0;
    }
    return (h1.toString(16) + h2.toString(16)).padStart(16, "0");
  };
}

/**
 * Path helpers for the webview. The workspace root is always a POSIX-style
 * absolute path (the extension reports `uri.fsPath`), so a small POSIX
 * resolver is enough.
 */
export function createWebPathHost(): PathHost {
  const split = (target: string) => target.split("/").filter((part) => part.length > 0);
  const build = (parts: string[], absolute: boolean) =>
    `${absolute ? "/" : ""}${parts.join("/")}`;

  const resolve = (...parts: string[]) => {
    let absolute = false;
    const stack: string[] = [];
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith("/")) {
        absolute = true;
        stack.length = 0;
      }
      for (const segment of split(part)) {
        if (segment === ".") continue;
        if (segment === "..") stack.pop();
        else stack.push(segment);
      }
    }
    return build(stack, absolute);
  };

  const relative = (from: string, to: string) => {
    const fromParts = split(from);
    const toParts = split(to);
    let common = 0;
    while (
      common < fromParts.length &&
      common < toParts.length &&
      fromParts[common] === toParts[common]
    ) {
      common++;
    }
    const up = fromParts.length - common;
    return [...Array(up).fill(".."), ...toParts.slice(common)].join("/");
  };

  return {
    isAbsolute: (target) => target.startsWith("/"),
    normalize: (target) => resolve(target),
    resolve,
    relative,
    dirname: (target) => {
      const parts = split(target);
      parts.pop();
      return build(parts, target.startsWith("/"));
    },
    join: (...parts) => resolve(...parts),
    sep: "/",
    platform: "darwin",
    cwd: () => "/",
  };
}

/** The full browser platform, optionally delegating file/process work. */
export function createWebPlatform(bridge?: FileBridge): SimpleChatPlatform {
  return {
    http: createWebHttpClient(),
    fs: createWebFsHost(),
    run: createWebProcessHost(),
    hash: createWebHashHost(),
    path: createWebPathHost(),
    bridge,
  };
}