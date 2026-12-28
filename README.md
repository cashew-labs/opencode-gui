# OpenCode VSCode Extension

[Install for VSCode](https://marketplace.visualstudio.com/items?itemName=TanishqKancharla.opencode-vscode&ssr=false#review-details)

A VSCode sidebar extension for OpenCode - the AI coding agent. Simple chat interface to interact with OpenCode directly from your sidebar.

## Release 0.4.4

Install `opencode-vscode-0.4.4.vsix` from the Extensions view (`...` menu → `Install from VSIX...`) in VS Code or VS Code Insiders. Restart the editor after installation. The package contains the built extension and webview; no build step is required.

## OpenCode-Light

Select OpenCode-lite in the Activity Bar, or run `OpenCode-Lite: Open viewer window` from the Command Palette. In the development host, build the extension and reload the window first.

OpenCode-Light tracks chat requests through QuestionGate and sends them to the configured router. It accepts images and UTF-8 text files up to 200 KB. PDF and other binary document attachments are not supported.

![OpenCode VSCode Extension Preview](media/preview.png)

> **Note**: This is an independent community project and is not officially affiliated with or maintained by the OpenCode team.

## Prerequisites

1. **OpenCode CLI must be installed**:
   ```bash
   curl -fsSL https://opencode.ai/install | bash
   ```

2. **OpenCode must be configured** with API credentials:
   ```bash
   opencode auth login
   ```
   Select your provider (OpenCode Zen, Anthropic, OpenAI, etc.) and add your API key.

## Development Setup

### Install Dependencies
```bash
pnpm install
```

### Build the Extension
```bash
pnpm build
```

This builds both:
- Extension code → `dist/extension.js`
- Webview UI → `out/main.js` and `out/main.css`

### Development Workflow

1. **Start watch mode** (in a terminal):
   ```bash
   pnpm watch
   ```

2. **Launch Extension Development Host**:
   - Press `F5` in VSCode/Cursor
   - Or open Run and Debug panel (`Cmd+Shift+D`) and click "Run Extension"

3. **Use the extension**:
   - Look for the OpenCode icon in the Activity Bar (left side)
   - Click it to open the sidebar
   - Type a message and hit Send or press Enter

### Making Changes

- **Extension code** (src/extension.ts, src/OpenCodeService.ts, src/OpenCodeViewProvider.ts):
  - Save your changes
  - Reload the Extension Development Host window: `Cmd+R` (Mac) or `Ctrl+R` (Windows/Linux)

- **Webview UI** (src/webview/App.tsx, src/webview/App.css, src/webview/hooks/):
  - Changes hot-reload automatically
  - Just save and see updates instantly

## How It Works

### Architecture

```
┌─────────────────────────────────────┐
│  SolidJS Webview (Chat UI)         │
│  - Input box                        │
│  - Message history                  │
│  - Thinking indicator               │
└──────────┬──────────────────────────┘
           │ postMessage
           ▼
┌─────────────────────────────────────┐
│  Extension Host (Node.js)           │
│  - OpenCodeService                  │
│    ├─ Manages OpenCode client      │
│    ├─ Creates sessions              │
│    └─ Sends prompts                 │
└──────────┬──────────────────────────┘
           │ @opencode-ai/sdk
           ▼
┌─────────────────────────────────────┐
│  OpenCode Server (Bun process)      │
│  - Spawned by extension backend     │
│  - Uses workspace opencode.json     │
│  - Handles AI interactions          │
└─────────────────────────────────────┘
```

### Key Components

**Extension Side (TypeScript/ESM):**
- `src/extension.ts`: Entry point, initializes OpenCodeService
- `src/OpenCodeService.ts`: Manages OpenCode client/server, sessions, and prompts
- `src/OpenCodeViewProvider.ts`: Webview provider, handles message passing

**Webview Side (SolidJS):**
- `src/webview/App.tsx`: Chat UI with input, message history, thinking indicator
- `src/webview/App.css`: Styles using VSCode theme variables

**Build System:**
- `vite.config.extension.ts`: Bundles extension (ESM → CJS for VSCode)
- `vite.config.ts`: Bundles webview (SolidJS)

## Configuration

The extension automatically uses:
1. Workspace `opencode.json` (if present in project root)
2. Global OpenCode config at `~/.config/opencode/opencode.json`

Example workspace config:
```json
{
  "model": "anthropic/claude-3-5-sonnet-20241022",
  "mcp": {
    // MCP server configurations
  }
}
```

## Project Structure

```
opencode-gui/
├── src/
│   ├── extension.ts              # Extension entry point
│   ├── OpenCodeService.ts        # OpenCode client/server manager
│   ├── OpenCodeViewProvider.ts   # Webview provider
│   └── webview/                  # SolidJS UI
│       ├── App.tsx               # Chat component
│       ├── App.css               # Styles
│       ├── hooks/                # SolidJS hooks
│       ├── main.tsx              # SolidJS entry point
│       └── vscode.d.ts           # VSCode API types
├── media/
│   └── icon.svg                  # Activity bar icon
├── dist/                         # Compiled extension (Vite output)
├── out/                          # Compiled webview (Vite output)
├── vite.config.extension.ts      # Extension build config
├── vite.config.ts                # Webview build config
├── tsconfig.json                 # TypeScript config
└── package.json
```

## Tech Stack

- **Extension**: TypeScript (ESM), VSCode Extension API, OpenCode SDK
- **Webview**: SolidJS, TypeScript
- **Build**: Vite for both extension and webview
- **Styling**: CSS with VSCode theme variables
- **Server**: Bun (spawned process running OpenCode server)

## Features

✅ Simple chat interface
✅ Send prompts and get AI responses
✅ Thinking indicator during processing
✅ Message history (user and assistant)
✅ Workspace configuration support
✅ Full TypeScript type safety
✅ VSCode theme integration

## Ecosystem: QuestionGate, Todoer, and Splash

This extension is one part of a three-component local ecosystem (full design in
[QuestionGate/DESIGN-opencode-questiongate-splash.md](../QuestionGate/DESIGN-opencode-questiongate-splash.md)):

```
OpenCode extension (this repo, chat webview)
    ↕  SDK / SSE, messageId retry
QuestionGate (global daemon :8004 + per-window extension)
    ↕  poll / SSE / capabilities
Splash router (:8000) → Splash engine (:8001, local Qwen4 35B)
```

The VS Code status bar shows the QuestionGate connection and daemon health
separately. The macOS menu-bar controller in `scripts/splash_menu_bar.py` uses
one icon with model (top), QuestionGate (lower left), and socket (lower right)
health segments. Its menu shows the socket count, which
deduplicates TCP connections involving ports 4196 and 8000–8004, excluding
listeners and closed sockets. Counts above 50 warn, above 100 are very high,
and above 500 blink to request investigation. An unavailable count appears
gray and is reported as unavailable. Hover over the icon for status, listener
CPU and memory, active and queued tasks, first-token latency, and telemetry age.
Splash does not report per-request processing time; the tooltip reports mean
HTTP request duration, including queue time. The menu-bar controller requires
`rumps` and `lsof`.

- **Three vertical tabs** in the activity bar container: **OpenCode** (chat/session
  view for the current workspace namespace), **QuestionGate** (questions,
  permissions, Splash connection tracker, event cache), **Todoer** (task
  dashboard, workers, check-ins, cross-workspace intake).
- **MessageId protocol:** every prompt carries a messageId (`x-request-id` header +
  `message_id` body field). On timeout the client retries with the same messageId;
  QuestionGate dedups and returns cached partial events (thinking/tool-call
  milestones) so the UI shows live activity. "Continue" reuses the last messageId.
- **Cross-workspace requests** (explicit `@workspace-B` targeting) are added as todo
  items in the target workspace's Todoer store and picked up when that workspace is
  active.
- **Splash capabilities:** QuestionGate queries `GET /v1/capabilities` on the router
  for supported input/output token counts and queue settings; the chat view shows
  context usage against those live values.
- **High availability:** if the QuestionGate daemon is down, the extension falls
  back to direct Splash access (router-level dedup only).
- **Local image/file generation:** the served model answers text only, so the
  lean chat produces files locally — `generate_image` rasterizes the model's
  SVG into a workspace PNG with the local `qlmanage`/`sips` (macOS) or
  `rsvg-convert`/`inkscape` stack, and `generate_file` builds real PDF/ZIP/text
  bytes in-process. Artifacts attach to the assistant message and mirror into
  the QuestionGate image store (`POST :8004/images`). When the model advertises
  image output, the router itself rasterizes replies into image blocks.
- **Lean chat interplay:** the chat tab tracks each completion through
  QuestionGate (`POST /track` → streamed milestone events → `/complete`),
  sends the completion to the Splash router's `/v1/chat/completions`, records
  per-turn request/response cards, computes unified diffs for changed files
  from git, supports remember-mode memories (conversation/workspace/global),
  prompt-level thought verbosity that changes the Splash request body and the
  QuestionGate event detail, and shows workspace todos with their agents.

## Future Enhancements

- Real-time streaming responses
- File attachments from workspace
- Markdown rendering in responses
- Code syntax highlighting
- Multi-session support
- Session persistence
- Undo/redo functionality

## Publishing

To publish a new version:

1. Bump the version in `package.json`
2. Set environment variable: `export OVSX_PAT=your_open_vsx_token`
3. Login to VS Code Marketplace: `npx vsce login <publisher>`
4. Run: `pnpm publish`

This publishes to both VS Code Marketplace and Open VSX Registry.

**Note**: You'll need:
- A VS Code Marketplace Personal Access Token (PAT) from Azure DevOps with "Marketplace (Manage)" scope
- An Open VSX token set as `OVSX_PAT` environment variable

## Troubleshooting

**"Failed to start OpenCode"**
- Install OpenCode CLI: https://opencode.ai/install
- Make sure OpenCode CLI is installed and on PATH:
  - macOS/Linux: `which opencode`
  - Windows: `where opencode`
- Configure authentication: `opencode auth login`
- If you installed OpenCode recently, fully restart VS Code so the extension host gets the updated PATH

**"No response received"**
- Check API credentials are valid
- Verify workspace has internet connection
- Check VSCode Developer Console for errors (Help → Toggle Developer Tools)
