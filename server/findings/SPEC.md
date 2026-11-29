---
id: module-findings
type: module-design
status: active
title: Finding parse, merge, and resolution module
parent: architecture-thinkrail-egm
---

## Responsibility

Normalise checklist findings, merge recurrence across rounds/reviewers, keep or clear the stale flag, and drive identity/uniqueness. Relocation itself is `module-text`'s (`relocateFindings`). No network, no model.

## Boundary

- Owns: severity mappings (`normalizeSeverity`, `SEVERITY_MAP`), scope clamping, `scopeFrom` (quote≥8 chars, lines clamped), `sameFinding`, `mergeFindings`, `resolveFindingRange`, `titleKey`, `titleSimilarity`, `scopeOverlap`, `scopeLabel`, `isOpen`, `severityRank`, `declaresNoFindings`, `declaredEmpty`.
- Merge result includes `newFindingIds`, `reopenedIds`, `mergedIds`; an applied fix that returns reopens (sets status `open`, records reopened id, pushes resolution into `resolutionHistory`).
- A precise scope replaces a coarser one on recurrence, never vice versa.
- A reviewer-invented heading is not a location (heading must exist verbatim).
- `declaresNoFindings` respects negation and short adverbial interruptions; empty JSON array counts clean.

## Invariants

- Findings are not overwritten on merge; fields update/upload only when stronger.
- Severity can escalate (Blocker beats Major beats Minor) when reported.
- Reopened findings count as churn evidence.
