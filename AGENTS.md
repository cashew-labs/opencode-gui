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

### SimpleChat — the Splash-router chat engine (`opencode.liteView`)

The lean, Copilot-style chat UI (`SimpleChat.tsx` + `SimpleChatService`) does
**not** use the Opencode SDK or its event stream; it talks straight to the
Splash router's OpenAI-compatible `/v1/chat/completions`, tracked through
QuestionGate. It powers OpenCode-Light (`opencode.liteView`); the primary
chat tab is the SDK-based OpenCode tab described below.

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

### The OpenCode tab (`opencode.chatView`) — the primary chat tab

The primary chat tab is the SDK-based agent UI: `OpenCodeViewProvider`
(`src/OpenCodeViewProvider.ts`) + `App.tsx` + the `useOpenCode`/`sync` state
layer, talking to the OpenCode server over the SDK and its SSE event stream
(bootstrap, message parts, permissions, questions, session status).

- **Plan / Agent mode toggle** — the composer shows an explicit Plan | Agent
  segmented control (`src/webview/components/ModeToggle.tsx`, logic in
  `src/webview/lib/chatMode.ts`). Switching mode calls
  `POST /session/:id/agent` immediately (`switchSessionAgent` in
  `useOpenCode.tsx`) so a session stuck in Plan mode can always be switched
  out; the toggle stays visible while a turn runs. Per-session agent
  overrides persist in globalState (`opencode.sessionAgents`) and are seeded
  from `init`, so a webview reload keeps the chosen mode. A custom agent
  (e.g. `todoer`) shows as a chip beside the toggle.
- **Working indicator** — the processing indicator above the composer
  ("waiting for response" → "working", with an elapsed clock) appears
  whenever the server reports the session busy (`session.status`), not only
  when this tab submitted the prompt — so turns started elsewhere (Todoer
  workers, CLI) and post-reload turns still show it. The stop button and the
  message-list spinner are busy-aware too
  (`thinking() = sync.isThinking() || sessionBusy()`).
- MessageId retry protocol, permission/question cards, changed-file diffs,
  the context indicator, and session switching all live here.

### OpenCode-Light (`opencode.liteView` + the OpenCode-Light panel)

OpenCode-Light is the streamlined activity: the SimpleChat UI described above,
registered twice by `SimpleChatViewProvider` (sidebar view
`opencode.liteView` and the reusable `opencode.litePanel` WebviewPanel titled
**OpenCode-Light**, opened beside the editor by `opencode.openLiteWindow`).
Both surfaces share one `SimpleChatService` running the `lite` timeout
profile (QuestionGate calls 800 ms, router stream idle timeout 15 s) so
partial responses surface sooner.

Beyond the chat tab it adds:

- **Agents** — Plan / Agent / Reviewer / Explorer, multi-select; each selected
  agent runs its own parallel loop with its own assistant message.
- **Gear menu** — scope switch (this conversation / all), conversation logging
  toggle, MCP server checkboxes, agent multi-select, and the remember-mode
  memory list/form (conversation / workspace / global scopes).
- **Conversation rename** — the ✎ button on a dropdown item renames the
  conversation inline (`sc-rename`).
- **Request/response cards** — each completion gets a drill-in card showing
  the outgoing request, the streamed response, thoughts, and the processing
  steps; card bodies scroll when they exceed the viewport.
- **Changed-file diffs** — the changed-files group opens a unified diff per
  file inline (computed from git) plus an open-in-editor button.
- **Prompt-level verbosity** — the verbosity picker sets a per-prompt
  override that changes the system prompt sent to Splash and the detail
  mirrored to QuestionGate, not just the UI readout.
- **Workspace todos** — todos with their assigned agents render in the chat
  with status toggles; finished agent loops attach themselves to open todos.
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

The Questions tab uses the Opencode SDK. Opencode (https://opencode.ai, https://github.com/anomalyco/opencode) is a coding agent employing a client-server architecture. The frontend for this extension acts as a client. The extension backend spawns the Opencode server as a separate Bun process. The SimpleChat engine (OpenCode-Light) does not — see above.

You will frequently find issues where some functionality from the SDK is not wired up correctly. For example, maybe context usage is not showing up properly b/c we're not parsing the right information from the SDK messages.

In these cases, use the Opencode TUI (https://github.com/anomalyco/opencode/tree/dev/packages/console) as the reference. This is a reference client implementation that understands and uses the SDK optimally. Use the librarian task to explore and research the TUI client implementation, getting back references to specific files you can use for your implementation.

## Ecosystem: QuestionGate, Todoer, Splash

Design of record: `../QuestionGate/DESIGN-opencode-questiongate-splash.md` (approved 2026-12-22; implementation pending go-ahead — do not change code until the user gives the go-ahead).

- **Topology:** OpenCode extension ↔ QuestionGate ↔ Splash router (:8000) → engine (:8001). QuestionGate becomes a **global headless daemon** (launchd, HTTP API on **:8004**) owning trackers, the messageId event cache, the workspace registry, and Splash capability fetch; this extension and the QuestionGate extension become thin UI clients.
- **Ports:** OpenCode server :4196 (password `localdev`, owned by QuestionGate, adopted here), Splash router :8000, engine :8001, Ollama :8002, QuestionGate API :8004, oc-sentinel :8787.
- **MessageId protocol:** every prompt gets a UUID messageId carried as `x-request-id` header + `message_id` body field; retries reuse the same messageId; "continue" reuses the last one. QuestionGate caches partial events per messageId (config level 1 = milestones default, level 2 = verbose per-message) so retries return cached progress instead of duplicating work.
- **Timeout sources to respect:** QuestionGate `fetchJson` 8s default, router queue 240s (maxActive=1), engine 120s+. Retry is automatic after N seconds without events plus a manual retry button.
- **Vertical tabs:** `opencode.chatView` (the SDK-based OpenCode tab described above), `opencode.liteView` (OpenCode-Light, see below), `opencode.questionView` (Splash connection tracker + event cache), `opencode.todoerView` (Todoer sidebar dashboard: high-level todo items/tasks across ALL workspaces under `~/.myTodoItems`, per-item status chips, worker states, open-session/open-log jumps — `src/TodoerViewProvider.ts`). Cross-workspace requests (explicit `@workspace-B`) become todo items in the target workspace, picked up when that workspace is active.
- **Splash capabilities:** `GET /v1/capabilities` on the router returns contextLimit/maxOutputTokens/queue settings; surface context usage in the chat view from these live values, not hard-coded constants.
- **HA fallback:** if the daemon is unreachable, fall back to direct Splash access (router-level dedup only) and show an offline indicator.
- **End-state layout:** monorepo (`packages/core|daemon|questiongate|opencode-ext|splash|plugin`), one toolchain, two .vsix outputs.

### Interplay: extension ↔ QuestionGate daemon ↔ Splash router/engine

The lean chat (`SimpleChatService`) is the reference implementation of the
three-way interplay; every step below maps to code in this repo:

1. **Discovery** — the service asks the QuestionGate daemon
   (`GET http://127.0.0.1:8004/connections`) for the Splash router URL and
   capabilities (model, contextLimit, maxOutputTokens, output modalities).
   When the daemon is down it falls back to `http://127.0.0.1:8000` directly.
2. **Tracking** — before each completion the service registers the messageId
   with the daemon (`POST /track` with messageId, workspace, sessionID,
   promptHash). While the response streams, milestone events are mirrored to
   `POST /track/:id/event` (`thinking_started`, `thinking_delta`,
   `text_delta`, `tool_call_started`, `tool_call_completed`,
   `response_complete`, `image_delta`) so a retry can replay cached progress
   instead of re-running the model. The turn ends with
   `POST /track/:id/complete`.
3. **Completion** — the actual text comes from the Splash router's
   OpenAI-compatible `POST /v1/chat/completions` (SSE stream), routed to the
   engine on :8001. The router dedupes on `x-request-id`, which is why tool
   continuations use derived ids (`<messageId>_t<n>`).
4. **Prompt-level verbosity** — the verbosity chosen in the UI rides along
   with each prompt (`sc-prompt.verbosity`). It changes the wire traffic, not
   just the display: a `verbosityDirective` line is appended to the system
   prompt sent to Splash (quiet/detailed/normal), and the QuestionGate event
   mirror throttles accordingly (quiet skips thinking events, normal mirrors
   every 8th delta, detailed mirrors every delta).
5. **Local image/file generation** — the served model answers text only, so
   pixels and binary files are produced locally. `generate_image` rasterizes
   the model's SVG with the local stack (`qlmanage`/`sips` on macOS, else
   `rsvg-convert`/`inkscape`) into a workspace PNG; `generate_file` builds
   real PDF/ZIP/text bytes in-process. Both attach the artifact to the
   assistant message and mirror it into the QuestionGate image store
   (`POST :8004/images`) so other windows resolve the same bytes. Separately,
   when the model advertises `outputModalities` containing `image`, the
   request sends `modalities: ["image","text"]` and the Splash router itself
   rasterizes the reply into `message.images`/`delta.images` data-URL blocks.
6. **Request/response cards** — every completion is recorded as an
   `ExchangeRecord` (trimmed request messages, streamed response text and
   reasoning, tool calls, finish reason) and rendered as a drill-in card per
   agent-loop iteration.
7. **Changed files + diffs** — after each turn the service runs
   `git status --porcelain` / `git diff --numstat HEAD`, merges in files
   touched by write/edit/generate tools, and pre-computes a unified diff per
   file (`git diff --unified=3 HEAD -- <path>`; untracked files diff against
   `/dev/null`). The UI opens the diff inline and offers open-in-editor.
8. **Remember mode** — memory entries scoped to the conversation, the
   workspace, or globally are stored in globalState and injected into the
   system prompt of future requests.
9. **Workspace todos** — todos with their assigned agents are pushed to the
   chat UI (`sc-todos`); each finished agent loop attaches its id to open
   todos, and the UI can toggle statuses.

## Known gaps

- **"New conversation" affordance (implemented).** The OpenCode tab's `+`
  button (TopBar → `NewSessionButton` → `handleNewSession`) and the command
  palette `opencode.newConversation` both start a brand-new conversation.
  The action resets the composer, queue, in-flight, and edit state up front
  (before the server call), clears the transient `__new__` draft, marks an
  abandoned in-flight run failed at QuestionGate, and retries session
  creation without the persisted default agent when that agent is unknown
  to the server. Failures cannot pass silently: a banner above the TopBar
  shows the error with Retry / Dismiss and survives session switches. The
  editor-restore effect clears the composer when the new session key has no
  saved draft, so stale text never lingers. Covered by
  `tests/e2e/newsession.spec.ts` (happy path, composer reset, and the
  injected-failure banner + recovery).
