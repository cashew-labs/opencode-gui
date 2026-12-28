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
- [x] **Evaluating messageId-based dedup vs model-level handling for duplicate requests** (`messageid-dedup-strategy`) — _done 2026-12-27 in the oc-sentinel daemon: the "primary" dedup was dead code (fresh UUID looked up in the sent-map, never matched). `CommandRequest` now carries an optional `messageId`; the prompt/nudge path reuses it (or generates one) and passes the SAME id to `client.message()` as `x-request-id`, so retries are skipped client-side and deduped by the router. Auto-nudge/remedy in the actuator use stable per-attempt ids. Dedup window reduced to 25s. Covered by `daemon/test/otel-bounds.test.js`._
- [x] **Injecting into engine on_progress/on_text callbacks for per-token monologue capture** (`inject-engine-progress-callbacks`) — _done 2026-12-27 in the oc-sentinel daemon: the proxy already captured per-token monologue; the real defect was unbounded re-capture (every busy session's full message list re-fetched every 5s, every reasoning part re-emitted full-text into spans + reasoning store) that OOM-killed the daemon at ~4GB. Fixed with part-level dedup (`seenParts`, 5000/session cap), messages-cache bound (50 sessions), reasoning text truncation (`maxTextChars` 4000), and size rotation for `reasoning-timeline.json` / `tool-calls.jsonl` (`maxFileBytes` 64MB). Also fixed the hard-coded `.slice(0, 500)` tool-capture path to use `cfg.toolCapture.maxInputChars/maxOutputChars`. Daemon rebuilt and running under launchd again._
- [x] ~~**Capturing full tool call input/output in OTel instead of just name+status** (`capture-tool-call-internals`)~~ — _cancelled 2026-12-27: already implemented in the daemon (`tool-calls.jsonl` + OTel spans at `maxInputChars`/`maxOutputChars` = 2000); only leftover is one hard-coded `.slice(0, 500)` path, folded into the `inject-engine-progress-callbacks` work._
- [x] ~~**Detecting when the watcher/sentinel omits conversation audit or inner monologue data** (`detect-watcher-omissions`)~~ — _cancelled 2026-12-27: already implemented and wired in the daemon (`watcher-audit.ts` — coverage %, omission spans, stale-audit and restart-gap detection, full-audit interval)._

## Pending

- [x] ~~**Detecting when an agent becomes sentient — tracked at the data model worker process/thread level** (`detect-agent-sentience`)~~ — _cancelled 2026-12-27: already implemented and wired in the daemon (`sentience-monitor.ts` — baselining, thread/memory/CPU/syscall deviation scoring, notifications; enabled in live config)._

## Dependency Chain

```
detect-nefarious-agent-behavior [done]
├── anomaly-notification-report-purge [done]
├── detect-watcher-omissions [cancelled — already implemented]
│   └── detect-agent-sentience [cancelled — already implemented]
├── capture-full-reasoning-text [done]
│   └── capture-tool-call-internals [cancelled — already implemented; 500-char leftover folded into inject-engine-progress-callbacks]
└── poll-engine-status-metrics [done]
    └── inject-engine-progress-callbacks [done]

limit-external-concurrent-requests [done]
└── defer-duplicate-request-processing [done]
    └── messageid-dedup-strategy [done]
```
