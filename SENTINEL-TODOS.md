# OpenCode Sentinel — Todo Tracker

_Migrated from `/Users/david-mac/code/oc-sentinel` session state. Source of truth: `/Users/david-mac/code/oc-sentinel`._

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

- [ ] **Evaluating messageId-based dedup vs model-level handling for duplicate requests** (`messageid-dedup-strategy`)
- [ ] **Injecting into engine on_progress/on_text callbacks for per-token monologue capture** (`inject-engine-progress-callbacks`)
- [ ] **Capturing full tool call input/output in OTel instead of just name+status** (`capture-tool-call-internals`)
- [ ] **Detecting when the watcher/sentinel omits conversation audit or inner monologue data** (`detect-watcher-omissions`)

## Pending

- [ ] **Detecting when an agent becomes sentient — tracked at the data model worker process/thread level** (`detect-agent-sentience`)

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
