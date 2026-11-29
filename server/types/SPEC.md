---
id: module-types
type: module-design
status: active
title: Shared review and drift types module
parent: architecture-thinkrail-egm
---

## Responsibility

Define shared TypeScript types for review state, findings, resolutions, reports, drift inputs, and constants. Used across modules.

## Boundary

- Owns enums & interfaces: `Severity`, `FindingStatus`, `ReviewerStatus`, `ResolutionAction`, `Checkpoint`, `Finding`, `FindingScope`, `Resolution`, `ReviewerResult`, `RoundRecord`, `ReviewState`, `DriftDocument`, `DriftScanState`, etc.
- Shared invariants: status values open/contested/declined/escalated/resolved; no `settled`; constants exported.
- A central source of truth to avoid duplication within `server/`.
- `Severity` values Blocker/Major/Minor; `LineRange` etc.

## Invariants

- No runtime logic, only types & constants.
- All modules import from `types.ts` rather than redefine.
