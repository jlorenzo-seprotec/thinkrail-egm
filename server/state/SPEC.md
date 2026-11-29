---
id: module-state
type: module-design
status: active
title: Review and drift state persistence module
parent: architecture-thinkrail-egm
---

## Responsibility

File-system layout of runs/scans, atomic JSON load/save, path-safety id validation, and enumeration. Provides query helpers for latest runs and ids.

## Boundary

- Owns: `DEFAULT_ARTIFACTS_DIR`, `REVIEW_ROOT`, `DRIFT_ROOT`, `RUN_ID`, `assertRunId`, `runDir`, `saveReviewState`, `loadReviewState`, `latestReviewState`, `listReviewRuns`, `loadDriftState`, `saveDriftState`, `latestDriftState`.
- Run dirs under `.thinkrail/context/goldfish/<runId>/`, state in `state.json`.
- Never silently reuses an id; an existing id is a hard error; run dir claimed atomically via `mkdir`.
- Scan id error messages and path-escape guards.

## Invariants

- Ids are a single safe path segment (letters/digits/dot/dash/underscore).
- `saveReviewState` stamps `updatedAt`.
- A missing/unreadable/foreign state file is an error, not silent empty.
