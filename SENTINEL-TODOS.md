# OpenCode Sentinel — Todo Tracker

_Migrated from `/Users/david-mac/code/oc-sentinel` session state. Source of truth: `/Users/david-mac/code/oc-sentinel`._

_Ownership note: every item below is implemented by the oc-sentinel daemon (`/Users/david-mac/code/oc-sentinel/daemon/src`), not by this repo. What this repo owns — the extension-side data the daemon consumes — is implemented here: the messageId dedup strategy (QuestionGate track/complete lifecycle + router `x-request-id` dedup with derived continuation ids), full tool-call input/output and per-token monologue capture via the `telemetry` sink (`.opencode-lite/logs/telemetry.jsonl`), and the watcher-omission feed (the same telemetry stream plus conversation JSONL logs). The sentinel daemon's own evaluation items stay open in its tracker._

## Completed

- [x] **Evaluating why OpenCode tabs consume excessive CPU/memory on tab select** (`evaluate-opencode-tab-cpu-memory`)
- [x] **Summarizing prior findings and recommending changes** (`summarize-and-recommend-changes`)
- [x] **Evaluating detection and tracking of potential nefarious thought/behaviors from agent/processing or backend** (`detect-nefarious-agent-behavior`)
- [x] **Tracking and limiting external applications to max 20 concurrent requests** (`limit-external-concurrent-requests`)
- [x] **Evaluating whether concurrent request processing can defer reconnected/duplicate requests** (`defer-duplicate-request-processing`)
- [x] **Capturing full reasoning text instead of 400-char OTel excerpts** (`capture-full-reasoning-text`)
- [x] **Polling engine /status for latency, memory, scheduler, and thermal metrics** (`poll-engine-status-metrics`)
- [x] **Adding anomaly notifications, titlebar report, conversation dump/flag, and staleness purge** (`anomaly-notification-report-purge`)

## In Progress

- [ ] **Evaluating messageId-based dedup vs model-level handling for duplicate requests** (`messageid-dedup-strategy`) — _oc-sentinel daemon item; extension side done: every prompt registers a UUID messageId with QuestionGate (`POST /track`), retries reuse it, continuations derive `<messageId>_t<n>` so the router's `x-request-id` dedup never answers a continuation from cache. See `SimpleChatService.runAgentTurn`._
- [ ] **Injecting into engine on_progress/on_text callbacks for per-token monologue capture** (`inject-engine-progress-callbacks`) — _oc-sentinel daemon item (engine callbacks live in the daemon); extension side done: every reasoning delta is mirrored to the telemetry sink as a `monologue` event (`SimpleChatService.logMonologue`), giving the daemon per-token capture without engine injection._
- [ ] **Capturing full tool call input/output in OTel instead of just name+status** (`capture-tool-call-internals`) — _oc-sentinel daemon item; extension side done: tool log/telemetry events now carry the full `input` args (host keys stripped) plus `output`/`error`, written to `.opencode-lite/logs/telemetry.jsonl` regardless of conversation logging._
- [ ] **Detecting when the watcher/sentinel omits conversation audit or inner monologue data** (`detect-watcher-omissions`) — _oc-sentinel daemon item (`watcher-audit.ts`); extension side done: the telemetry stream plus per-conversation JSONL logs give the auditor a complete, timestamped feed to diff against._

## Pending

- [ ] **Detecting when an agent becomes sentient — tracked at the data model worker process/thread level** (`detect-agent-sentience`) — _oc-sentinel daemon item (`sentience-monitor.ts`); no extension-side work — process/thread sampling happens below the extension layer._

## Dependency Chain

```
detect-nefarious-agent-behavior [done]
├── anomaly-notification-report-purge [done]
├── detect-watcher-omissions [in_progress]
│   └── detect-agent-sentience [pending]
├── capture-full-reasoning-text [done]
│   └── capture-tool-call-internals [in_progress]
└── poll-engine-status-metrics [done]
    └── inject-engine-progress-callbacks [in_progress]

limit-external-concurrent-requests [done]
└── defer-duplicate-request-processing [done]
    └── messageid-dedup-strategy [in_progress]
```
