/**
 * simpleChatPlatform — the platform-agnostic surface {@link SimpleChatService}
 * runs on.
 *
 * The service does all of its I/O through these four hosts, so the same engine
 * powers the extension host (Node: http/fs/child_process, see
 * `simpleChatHost.ts`) and the webview bundle (browser: fetch, see
 * `simpleChatWebHost.ts`). Nothing in the service imports a Node built-in.
 */

export interface HttpOptions {
  /** Base URL, e.g. `http://127.0.0.1:8000`. */
  baseUrl: string;
  /** Path plus query, e.g. `/v1/chat/completions`. */
  path: string;
  method: string;
  headers?: Record<string, string>;
  /** Serialized request body; omit for bodyless requests. */
  body?: string;
  timeoutMs?: number;
}

export interface HttpResult {
  /** 0 when the request failed or timed out. */
  status: number;
  headers: Record<string, string>;
  /** Everything received so far. */
  text: string;
}

export interface StreamHandle {
  cancel(): void;
}

export interface HttpClient {
  /** Single-shot request; resolves once the whole body has arrived. */
  (options: HttpOptions): Promise<HttpResult>;
  /**
   * Streaming request: `onChunk` fires per network chunk. Resolves when the
   * response ends. The returned promise also carries `cancel()` to abort.
   */
  stream(
    options: HttpOptions,
    onChunk: (chunk: string) => void,
  ): Promise<HttpResult> & StreamHandle;
}

export interface FsHost {
  stat(target: string): Promise<{ isFile: boolean; size: number }>;
  readFile(target: string): Promise<string>;
  writeFile(target: string, content: string): Promise<void>;
  /** Write raw bytes, creating parent directories as needed. */
  writeBytes(target: string, bytes: Uint8Array): Promise<void>;
  /** Read a file as raw bytes (for binary artifacts like generated PNGs). */
  readBytes(target: string): Promise<Uint8Array>;
  /** Read at most `maxBytes`; reports how many bytes were left behind. */
  readSlice(target: string, maxBytes: number): Promise<{ text: string; truncatedBytes: number }>;
  readdir(target: string): Promise<Array<{ name: string; isDirectory: boolean }>>;
}

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ProcessHost = (
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
) => Promise<ProcessResult>;

export type HashHost = (text: string) => string;

export interface PathHost {
  isAbsolute(target: string): boolean;
  normalize(target: string): string;
  resolve(...parts: string[]): string;
  relative(from: string, to: string): string;
  dirname(target: string): string;
  join(...parts: string[]): string;
  sep: string;
  platform: string;
  cwd(): string;
}

export interface SimpleChatPlatform {
  http: HttpClient;
  fs: FsHost;
  run: ProcessHost;
  hash: HashHost;
  path: PathHost;
  /**
   * Optional bridge for hosts that cannot do file or process I/O directly.
   * The webview uses it to ask the extension host to read, write, list, and
   * run commands on its behalf; when present it wins over `fs`/`run`.
   */
  bridge?: FileBridge;
}

/** Round-trip file/process operations delegated to another host. */
export interface FileBridge {
  readFile(target: string): Promise<string>;
  writeFile(target: string, content: string): Promise<void>;
  writeBytes(target: string, bytes: Uint8Array): Promise<void>;
  readBytes(target: string): Promise<Uint8Array>;
  readSlice(target: string, maxBytes: number): Promise<{ text: string; truncatedBytes: number }>;
  stat(target: string): Promise<{ isFile: boolean; size: number }>;
  readdir(target: string): Promise<Array<{ name: string; isDirectory: boolean }>>;
  run(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<ProcessResult>;
}