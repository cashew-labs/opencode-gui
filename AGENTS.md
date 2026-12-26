# AGENTS.md

## Commands

- **Build**: `pnpm build` (builds extension + webview)
- **Watch**: `pnpm watch` (dev mode with hot reload)
- **Test**: `pnpm test` (runs vitest)
- **Single test**: `pnpm test -- path/to/file.test.ts`
- **E2E Tests**: `pnpm test:e2e` (runs playwright e2e tests with AI generation)
- **Package**: `pnpm package` (creates .vsix)
- **UI Kit**: `pnpm uikit` (opens component playground)

## Architecture

VSCode extension with SolidJS webview. Two build targets:

- **Extension** (`src/extension.ts`, `SimpleChatViewProvider.ts`, `SimpleChatService.ts`) - VSCode extension host
- **Webview** (`src/webview/`) - SolidJS chat UI, plain signals, no store

### The chat tab (`opencode.chatView`)

The chat tab is a lean, Copilot-style UI. It does **not** use the Opencode
SDK or its event stream; `SimpleChatService` talks straight to the Splash
router's OpenAI-compatible `/v1/chat/completions`, tracked through
QuestionGate:

- `POST /track` → stream → `POST /track/:id/complete`, with milestone events
  mirrored to `POST /track/:id/event` so a retry can replay cached progress.
- Router/model discovery via `GET /connections` on the daemon (:8004), falling
  back to `http://127.0.0.1:8000`.
- An agent loop (max 12 iterations) runs `read_file`, `write_file`,
  `edit_file`, `list_dir`, `search`, `shell`, `plan`, and `generate_image`.
  Permissions are per-workspace; `write_file`/`edit_file`/`shell`/
  `generate_image` ask, the read-only tools auto-allow. Paths outside the
  workspace are always denied.
- Tool continuations must **not** reuse the prompt's messageId — the router
  dedupes on `x-request-id`, so a repeat is answered from cache and the loop
  never sees the tool results. Continuations use `<messageId>_t<n>`.
- Image output: the served Qwen4 model answers text only, so pixels come from
  two real paths. (1) When the model advertises `outputModalities` containing
  `image`, chat completions send `modalities: ["image","text"]`; the Splash
  router (`~/splash-router.js`, `SPLASH_IMAGE_INJECT`) injects an SVG
  instruction, rasterizes the reply locally (`qlmanage`/`sips` on macOS, else
  `rsvg-convert`/`inkscape`), and appends the PNG as OpenAI-style
  `message.images`/`delta.images` data-URL blocks. (2) The `generate_image`
  tool rasterizes the model's SVG into a workspace PNG, mirrors it into the
  QuestionGate image store (`POST :8004/images`), and attaches it to the
  assistant message. Both render inline via `message.generatedImages`.

`SimpleChatService` is platform agnostic: all I/O goes through the injected
`SimpleChatPlatform` (`src/simpleChatPlatform.ts`). The extension host supplies
Node implementations (`src/simpleChatHost.ts`); the webview bundle supplies
fetch-based ones plus a file/process bridge back to the extension
(`src/simpleChatWebHost.ts`). Never import `http`/`fs`/`child_process` in the
service — Vite externalizes them and the webview build breaks.

`src/webview/simpleBridge.ts` is the webview's transport. Inside VS Code it
posts to the extension; in standalone mode (Playwright, or any page setting
`window.OPENCODE_CONFIG`) it runs the same service in-page, which is how
`tests/e2e/simple-chat.spec.ts` drives the real UI against fake servers.

The heavier agent UI (`App.tsx`, providers, store, `OpenCodeViewProvider.ts`)
is no longer registered as a view; it lives in git history and the stash.

### OpenCode-Light (`opencode.liteView` + the OpenCode-Light panel)

OpenCode-Light is the streamlined activity: the same SolidJS chat UI as the
chat tab, registered twice by `SimpleChatViewProvider` (sidebar view
`opencode.liteView` and the reusable `opencode.litePanel` WebviewPanel titled
**OpenCode-Light**, opened beside the editor by `opencode.openLiteWindow`).
Both surfaces share one `SimpleChatService` running the `lite` timeout
profile (QuestionGate calls 800 ms, router stream idle timeout 15 s) so
partial responses surface sooner.

Beyond the chat tab it adds:

- **Agents** — Plan / Agent / Reviewer / Explorer, multi-select; each selected
  agent runs its own parallel loop with its own assistant message.
- **Gear menu** — scope switch (this conversation / all), conversation logging
  toggle, MCP server checkboxes, and agent multi-select.
- **Conversation logging** — JSONL per conversation under
  `<workspace>/.opencode-lite/logs/<id>.jsonl` (globalStorage fallback), with
  prompt / delta / tool / permission / steer / attachment / complete events.
- **Session-level MCP** — `src/simpleChatMcp.ts` enumerates extension-
  contributed MCP servers and exposes an `mcp_call` tool executed over stdio
  JSON-RPC when a conversation enables a server.
- **Live prompt box** — the editor stays editable while streaming; submitting
  mid-run steers the in-flight turn.

## Code Style

- TypeScript with strict mode, no `any` types
- SolidJS for webview components (signals, createMemo, Show/For)
- Functional components with hooks in `src/webview/hooks/`
- CSS files colocated with components (App.css, uikit.css)
- Use VSCode API types from `@types/vscode`
- Prefer explicit imports, avoid barrel files
- Error handling: use VSCode's `window.showErrorMessage` and `LogOutputChannel`

## SolidJS Store Pitfall: createMemo + store proxy

**NEVER wrap a store property lookup in `createMemo` if downstream consumers need to react to in-place mutations (e.g. `produce`, `push`, `splice`).**

`createMemo` compares values with `===`. A store proxy reference stays the same after in-place mutations, so the memo silently swallows the update. Use a plain function instead:

```ts
// ❌ BAD — createMemo returns same proxy ref, suppresses downstream updates
const messages = createMemo(() => store.message[sessionId()] ?? []);

// ✅ GOOD — plain function, consumers track the store proxy directly
const messages = () => store.message[sessionId()] ?? [];
```

`createMemo` is fine for derived computations that produce new values (e.g. `.map()`, `new Map(...)`, arithmetic).

## Publishing

Use the `pnpm run publish` script to publish the extension to the VSCode and OVSX marketplaces.

## Logging into gcloud

CRITICAL: If you try to run a command get an error related to the user not being logged into Gcloud e.g. `{"error":"invalid_grant","error_description":"reauth related error (invalid_rapt)","error_uri":"https://support.google.com/a/answer/9368756","error_subtype":"invalid_rapt"}`, then you MUST instruct the user to log into gcloud before you can continue.

## Opencode SDK

The Questions and Todoer tabs still use the Opencode SDK. Opencode (https://opencode.ai, https://github.com/anomalyco/opencode) is a coding agent employing a client-server architecture. The frontend for this extension acts as a client. The extension backend spawns the Opencode server as a separate Bun process. The chat tab does not — see above.

You will frequently find issues where some functionality from the SDK is not wired up correctly. For example, maybe context usage is not showing up properly b/c we're not parsing the right information from the SDK messages.

In these cases, use the Opencode TUI (https://github.com/anomalyco/opencode/tree/dev/packages/console) as the reference. This is a reference client implementation that understands and uses the SDK optimally. Use the librarian task to explore and research the TUI client implementation, getting back references to specific files you can use for your implementation.

## Ecosystem: QuestionGate, Todoer, Splash

Design of record: `../QuestionGate/DESIGN-opencode-questiongate-splash.md` (approved 2026-12-22; implementation pending go-ahead — do not change code until the user gives the go-ahead).

- **Topology:** OpenCode extension ↔ QuestionGate ↔ Splash router (:8000) → engine (:8001). QuestionGate becomes a **global headless daemon** (launchd, HTTP API on **:8004**) owning trackers, the messageId event cache, the workspace registry, and Splash capability fetch; this extension and the QuestionGate extension become thin UI clients.
- **Ports:** OpenCode server :4196 (password `localdev`, owned by QuestionGate, adopted here), Splash router :8000, engine :8001, Ollama :8002, QuestionGate API :8004, oc-sentinel :8787.
- **MessageId protocol:** every prompt gets a UUID messageId carried as `x-request-id` header + `message_id` body field; retries reuse the same messageId; "continue" reuses the last one. QuestionGate caches partial events per messageId (config level 1 = milestones default, level 2 = verbose per-message) so retries return cached progress instead of duplicating work.
- **Timeout sources to respect:** QuestionGate `fetchJson` 8s default, router queue 240s (maxActive=1), engine 120s+. Retry is automatic after N seconds without events plus a manual retry button.
- **Vertical tabs:** `opencode.chatView` (the lean chat described above), `opencode.liteView` (OpenCode-Light, see below), `opencode.questionView` (Splash connection tracker + event cache), `opencode.todoerView` (task dashboard). Cross-workspace requests (explicit `@workspace-B`) become todo items in the target workspace, picked up when that workspace is active.
- **Splash capabilities:** `GET /v1/capabilities` on the router returns contextLimit/maxOutputTokens/queue settings; surface context usage in the chat view from these live values, not hard-coded constants.
- **HA fallback:** if the daemon is unreachable, fall back to direct Splash access (router-level dedup only) and show an offline indicator.
- **End-state layout:** monorepo (`packages/core|daemon|questiongate|opencode-ext|splash|plugin`), one toolchain, two .vsix outputs.
