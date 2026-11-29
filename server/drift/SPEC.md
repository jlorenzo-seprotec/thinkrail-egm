---
id: module-drift
type: module-design
status: active
title: Spec-drift scan module
parent: architecture-thinkrail-egm
---

## Responsibility

Read-only spec-vs-code drift analysis: discovery, document-by-document recording with evidence re-verification, reporting, and run state.

## Boundary

- Owns: `startDriftScan`, `recordDriftFindings`, `finalizeDriftScan`, `driftProgress`, `verifyEvidence`, `searchSymbol`, `describeDocument`, `redactFindingInput`.
- 6 categories: missing_feature, incomplete_model, logic_shortcut, architectural_divergence, undocumented_logic, stale_reference.
- Discovery: doc walk `maxFiles=200` (asks for 1201, marks truncated), skips over-2MiB/unreadable docs (counted as skips), surfaces in `discovery`.
- `verifyEvidence`: a quote must occur in the file; the occurrence nearest `startLine` outside `start-2`..`end+2` rejects the finding as moved — citations are never relocated. Line-only evidence is marked `unverifiable`. `startLine`/`endLine` must be ordered and within `1..lineCount` (`endLine` requires `startLine`). An absent path is accepted only for `stale_reference` (its quote is dropped, since an absent file cannot be re-read) and rejected otherwise. A symbol search must find the symbol, except under `stale_reference` where finding it disproves the claim; files it could not search are reported. Reads are capped at `MAX_INPUT_BYTES` (2 MiB).
- `redactFindingInput`: explicit field copy, caps 20 evidence entries / 20 searched.
- Re-recording a document replaces whole finding set (`replaced`).
- Reports written as `${id}_DRIFT_REPORT.md` with coverage, findings, rejected appendix, findings detail.

## Invariants

- Spec graph is read-only; scan never mutates code.
- Secret paths excluded; VCS excluded.
- Discovery incompleteness surfaced in start, progress, status, and report.
