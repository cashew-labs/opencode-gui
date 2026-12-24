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

- **Extension** (`src/extension.ts`, `OpenCodeService.ts`, `OpenCodeViewProvider.ts`) - VSCode extension host
- **Webview** (`src/webview/`) - SolidJS chat UI communicating via `@opencode-ai/sdk`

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

This extension uses the Opencode SDK. Opencode (https://opencode.ai, https://github.com/anomalyco/opencode) is a coding agent employing a client-server architecture. The frontend for this extension acts as a client. The extension backend spawns the Opencode server as a separate Bun process.

You will frequently find issues where some functionality from the SDK is not wired up correctly. For example, maybe context usage is not showing up properly b/c we're not parsing the right information from the SDK messages.

In these cases, use the Opencode TUI (https://github.com/anomalyco/opencode/tree/dev/packages/console) as the reference. This is a reference client implementation that understands and uses the SDK optimally. Use the librarian task to explore and research the TUI client implementation, getting back references to specific files you can use for your implementation.

## Ecosystem: QuestionGate, Todoer, Splash

Design of record: `../QuestionGate/DESIGN-opencode-questiongate-splash.md` (approved 2026-12-22; implementation pending go-ahead — do not change code until the user gives the go-ahead).

- **Topology:** OpenCode extension ↔ QuestionGate ↔ Splash router (:8000) → engine (:8001). QuestionGate becomes a **global headless daemon** (launchd, HTTP API on **:8004**) owning trackers, the messageId event cache, the workspace registry, and Splash capability fetch; this extension and the QuestionGate extension become thin UI clients.
- **Ports:** OpenCode server :4196 (password `localdev`, owned by QuestionGate, adopted here), Splash router :8000, engine :8001, Ollama :8002, QuestionGate API :8004, oc-sentinel :8787.
- **MessageId protocol:** every prompt gets a UUID messageId carried as `x-request-id` header + `message_id` body field; retries reuse the same messageId; "continue" reuses the last one. QuestionGate caches partial events per messageId (config level 1 = milestones default, level 2 = verbose per-message) so retries return cached progress instead of duplicating work.
- **Timeout sources to respect:** QuestionGate `fetchJson` 8s default, router queue 240s (maxActive=1), engine 120s+. Retry is automatic after N seconds without events plus a manual retry button.
- **Three vertical tabs:** `opencode.chatView` (session view for the current workspace namespace), `opencode.questionView` (Splash connection tracker + event cache), `opencode.todoerView` (task dashboard). Cross-workspace requests (explicit `@workspace-B`) become todo items in the target workspace, picked up when that workspace is active.
- **Splash capabilities:** `GET /v1/capabilities` on the router returns contextLimit/maxOutputTokens/queue settings; surface context usage in the chat view from these live values, not hard-coded constants.
- **HA fallback:** if the daemon is unreachable, fall back to direct Splash access (router-level dedup only) and show an offline indicator.
- **End-state layout:** monorepo (`packages/core|daemon|questiongate|opencode-ext|splash|plugin`), one toolchain, two .vsix outputs.
