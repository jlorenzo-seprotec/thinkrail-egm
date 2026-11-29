---
name: goldfish-resolve
description: Work through a Goldfish review's open findings with PROPOSE FIX, CONTEST, ESCALATE, or DECLINE, keeping an auditable resolution ledger.
license: Apache-2.0
disable-model-invocation: true
---

# Resolve Goldfish findings

The finding ledger is the review's memory. Every open finding gets exactly one decision, with a
reason. This skill records decisions; it does not decide for the user and it does not write to the
document without an approved edit.

## 1. Load

Call `goldfish_status` with the run id from the arguments. With none, use the latest run. Show:

- the target and stage,
- escalated findings first in the open list — each one is a decision the run is waiting on,
- each open finding: id, severity, title, location, excerpt, rationale,
- which findings have multiple reporters (`Also reported by`),
- which open findings a recurrence reopened — the last round report lists them under
  `## Reopened after an applied fix`,
- any finding that is stale because the document changed.

If there are no open findings, say so and offer `goldfish_stage` to advance or run one more clean
round. Do not invent work.

## 2. Decide, one finding at a time

| Action | Use when | What to record |
|---|---|---|
| `propose_fix` | The finding is real and the right change is clear. | `proposedEdit`: the smallest concrete edit, with the exact text or a precise description. |
| `contest` | The finding is wrong, out of the standard's scope, or already addressed elsewhere. | `reason`: the evidence that defeats it — the line, the spec decision, or the existing code. |
| `escalate` | The fix needs a product, design, or priority decision only the user can make, or the finding looks wrong and the evidence lives outside anything a reviewer could read (a team convention, a verbal decision). | `reason`: the decision, the options, and what each changes. |
| `decline` | The user accepts the risk or defers the work. | `reason`: that acceptance, in their words. |

`reason` is mandatory and at least 10 characters for a new decision. The report carries it as a
block quotation, with credential-shaped text redacted. A Blocker cannot be declined silently: if the
user declines one, say what remains unsafe.

## 3. Apply an approved fix

1. Call `goldfish_resolve` with `action: "propose_fix"`, the reason, the proposed edit, and
   `approved: true` only after the user approves that exact edit.
2. Apply it to the target with the normal editing tool. Keep the change minimal and preserve the
   document's structure. This extension never edits the target; you do.
3. Call `goldfish_resolve` again with the same `findingId`, `action: "propose_fix"`, and
   `applied: true`. Omit `reason`, `proposedEdit`, and `approved`; the ledger reuses the approved
   proposal already recorded. The tool records the fix against the latest recorded round; it cannot
   verify the edit for you.
4. The next round re-reads the file. If the finding returns, it reopens; an applied fix is not
   automatically resolved.

If the user rejects the proposed edit, record `contest`, `escalate`, or `decline` — never leave an
approved proposal unapplied while treating the finding as settled.

## 4. Close

When no findings are open:

- if the stage has converged, call `goldfish_stage` with `proceed`;
- if it has not, run one more round — the ledger being empty is not the same as convergence;
- at the five-round cap, use `accept_incomplete` with the reason the user gives.

Report the final counts: resolved, contested, escalated, declined. Then point at the run's
`consolidated_review_report.md` when the last stage closes.

## Rules

- One decision per call; no batching that hides which finding got which reason.
- A contest must be checkable. "This was intentional" is not evidence; if you cannot cite something
  the reviewer could read, escalate it instead.
- Severity is the reviewer's call and the ledger has no severity edit. If you think a Blocker is a
  Minor, contest it and say why.
- Do not contest a comprehension gap. If a fresh reader could not follow the document, the document
  is missing context.
- Do not add context only to satisfy a reviewer. Add it when a human reader needs it; when only a
  zero-context reviewer needed it, escalate.
- You wrote the document under review. Wanting to contest a finding is not evidence that it is wrong.
- Never mark `applied` before the edit is actually in the file.
- Never rewrite the reviewer's finding text to make it easier to dismiss. Quote it, then answer it.
- A reopened finding keeps its id. Do not create a duplicate.
- If `goldfish_resolve` refuses a transition, read the error and fix the ledger — do not bypass it by
  editing `state.json`.
