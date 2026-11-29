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
- Discovery: every markdown file under the scope, at most 200 documents (a hard cap; the 201st marks the list truncated). Nothing is dropped for its name or shape: the only exclusions are ignore directories and secret paths. Ordering: specs (frontmatter `id` + `type`), then README, then design-shaped paths, then the rest; each group by path. The directory walk asks for 1,201 markdown files and keeps 1,200, marking truncation only when the 1,201st is returned. Skips over-2MiB/unreadable docs (counted as skips), surfaces in `discovery`.
- `verifyEvidence`: a quote must occur in the file; the occurrence nearest `startLine` outside `start-2`..`end+2` rejects the finding as moved — citations are never relocated. Code evidence without a `quote` that carries a line is rejected (`line-only evidence: no quoted text to re-verify`), even when a symbol is supplied: nothing would be re-read. `startLine`/`endLine` must be ordered and within `1..lineCount` (`endLine` requires `startLine`). An absent path is accepted only for `stale_reference` (its quote is dropped, since an absent file cannot be re-read) and rejected otherwise. A symbol search must find the symbol, except under `stale_reference` where finding it disproves the claim; files it could not search are reported. Reads are capped at `MAX_INPUT_BYTES` (2 MiB).
- Finding status: `rejected` when a citation did not reproduce; `unverifiable` only when the finding's own document citation has no quote (located by line), which keeps the description and scalar evidence and drops confidence to `low`.
- `redactFindingInput`: explicit field copy; caps `expectedAbsent.searched` at 20. Evidence is not capped at copy time — more than 20 evidence entries rejects the finding in `recordDriftFindings`.
- Re-recording a document replaces whole finding set (`replaced`).
- Reports written as `${id}_DRIFT_REPORT.md` with coverage, findings, rejected appendix, findings detail.

## Invariants

- Spec graph is read-only; scan never mutates code.
- Secret paths excluded; VCS excluded.
- Discovery incompleteness surfaced in start, progress, status, and report.
