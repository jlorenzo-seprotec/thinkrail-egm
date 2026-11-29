---
id: module-reports
type: module-design
status: active
title: Review and drift report rendering module
parent: architecture-thinkrail-egm
---

## Responsibility

Pure renderers: round/report markdown, finding detail, consolidated report, status display, escape/redact cell text.

## Boundary

- Owns: `cell`, `quoted`, `plural`, `findingDetail`, `findingTable`, `findingOrder`, `renderRoundReport`, `renderStatus`, `renderConsolidatedReport`.
- `findingDetail` emits description/rationale/suggestion as quoted prose.
- `findingOrder` sorts escalated findings ahead of severity, then severity, then id; the round report's open and stale tables, `goldfish_status` and `goldfish_stage` all use it.
- `renderConsolidatedReport` leads with an `## Escalated (awaiting your decision)` section and keeps escalated findings out of their severity section, so nothing is listed twice.
- `renderStatus` counts stale as open subset; includes Accepted incomplete note.
- Report metadata clipped/redacted via `cell`.

## Invariants

- Pure rendering, no FS/check.
- Rewritten atomically by callers.
