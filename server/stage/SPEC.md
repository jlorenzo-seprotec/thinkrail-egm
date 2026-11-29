---
id: module-stage
type: module-design
status: active
title: Stage and convergence decision module
parent: architecture-thinkrail-egm
---

## Responsibility

State transitions for stages: advance/proceed, conclusion, resolution, incomplete acceptance. Enforces legal jumps and live-ledger re-checks.

## Boundary

- Owns: `advanceStage`, `resolveFinding`, and related status transitions invoked by tools.
- States: `pending | in_progress | done | skipped` (stages); findings `open | contested | declined | escalated | resolved`.
- `proceed` refuses when target hash changed since clean round; and re-checks live ledger: no Blocker/Major/stale/escalated findings. `notRun` is already part of convergence, which `proceed` requires.
- `resolveFinding` refuses for finalized run; parse-time redaction except reason.
- A stage never moves backward ("is behind the current stage; start a new run").
- Forward jump marks intermediate stages as `skipped` with `stage_skipped` history event, but not `done` stages.
- `conclude` marks `in_progress` and `pending` stages as `skipped`, stages already closed remain `done`.
- `accept_incomplete` requires redacted reason ≥10 chars.

## Invariants

- No reopened backward jumps.
- No live closure against stale ledger.
- Applied fixes persist in ledger until an applied round rules them in.
