# Logging: OpenCode Extension Layer

**Last updated:** 2026-12-24
**Source files:** `src/extension.ts`, `src/OpenCodeService.ts`, `src/OpenCodeViewProvider.ts`, `src/shared/OpenCodeServerProcess.ts`, `src/QuestionGateClient.ts`
**Log output:** VS Code Output channel ("OpenCode"), console
**Port:** :4196 (OpenCode server)

## What this layer does

The VS Code extension manages the OpenCode server lifecycle, provides the
chat webview, and communicates with the QuestionGate daemon for retry
protocol support.

## Current logging

### Extension activation (`extension.ts`)
- `logger.info("OpenCode extension activated", { workspaceFolder, extensionPath })`
- `logger.info("OpenCode service initialized successfully")`
- `logger.error("Failed to initialize OpenCode service", error)`
- `logger.info("MCP server definition provider registered")`
- `logger.info("OpenCode webview provider registered")`
- `logger.warn("Todoer could not prepare workspace: <msg>")`

### OpenCodeService (`OpenCodeService.ts`)
- `logger.info("Using configured OpenCode server at <url>")`
- `logger.info("Ensuring OpenCode server is running...")`
- `logger.info("Connecting to OpenCode server at <url>...")`
- `logger.info("Connected to OpenCode server at <url>")`
- `console.log("[opencode-server] <msg>")` — server stderr passthrough
- **Gap:** No logging of SDK calls (session.list, session.messages, prompt, etc.).
  No logging of errors from SDK calls. No logging of message counts or response sizes.

### OpenCodeViewProvider (`OpenCodeViewProvider.ts`)
- `console.error("Error loading session messages:", error)`
- `console.error("Error handling ready:", error)`
- **Gap:** No logging of webview message handling, proxy fetch calls, or SSE subscriptions.

### OpenCodeServerProcess (`shared/OpenCodeServerProcess.ts`)
- `this.log()` → `console.log("[opencode-server] <msg>")`:
  - `"OpenCode server already listening; adopting existing process."`
  - `"Starting OpenCode server on port <N>..."`
  - `"Server origin changed (<old> -> <new>); re-establishing."`
  - `"[server] <stdout line>"` — server stdout passthrough
  - `"[server:err] <stderr line>"` — server stderr passthrough
  - `"OpenCode server exited (code <N>)."`
  - `"OpenCode server spawn error: <msg>"`
  - `"OpenCode server is up."`
  - `"OpenCode server stopped."`
- **Gap:** No logging of the health probe requests/responses. No logging of
  credential mismatch details.

### QuestionGateClient (`QuestionGateClient.ts`)
- **No logging at all.**
- **Gap:** No logging of daemon API calls (register, complete, fetch cache),
  errors, or timeouts.

## How to diagnose extension issues

1. Open VS Code Output panel → select "OpenCode" channel.
2. Check for startup errors, server lifecycle messages.
3. If the webview is blank, check for "Error loading session messages" or "Error handling ready".
4. If the server won't start, check for "OpenCode server spawn error" or port conflicts.
5. If QuestionGate integration fails, check the daemon log at `~/MyTools/QuestionGate/logs/`.

## Gaps to fill

1. **OpenCodeService:** Log SDK calls with method, sessionID, duration, response size.
2. **OpenCodeViewProvider:** Log webview messages (type, payload size), proxy fetch results.
3. **QuestionGateClient:** Log every daemon API call with method, status, duration.
4. **OpenCodeServerProcess:** Log health probe results, credential check details.
5. **Error context:** Include sessionID, messageId, URL in error logs.