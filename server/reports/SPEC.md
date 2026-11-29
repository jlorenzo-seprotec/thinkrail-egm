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

- Owns: `cell`, `quoted`, `plural`, `findingDetail`, `findingTable`, `renderRoundReport`, `renderStatus`, `renderConsolidatedReport`.
- `findingDetail` emits description/rationale/suggestion as quoted prose.
- `renderStatus` counts stale as open subset; includes Accepted incomplete note.
- Report metadata clipped/redacted via `cell`.

## Invariants

- Pure rendering, no FS/check.
- Rewritten atomically by callers.
