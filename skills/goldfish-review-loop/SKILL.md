---
name: goldfish-review-loop
description: Resumable concurrent review loop with genuine fresh-context reviewers, structured findings, convergence and churn rules, and a persistent resolution ledger.
license: Apache-2.0
disable-model-invocation: true
---

# Goldfish review loop

A reusable loop for any document in this workspace. It is the engine behind a Goldfish review, and
it can also be pointed at an existing run to continue it in a later chat.

**The loop is deterministic and lives in the tools.** A round is not "ask the reviewers again"; it
is `goldfish_round`, which loads state from disk, dispatches each reviewer in a new child session,
parses structured output, merges duplicates, detects churn, and decides clean/converged/cap. Your job
is the judgement around it: what to review, when to stop, and what to do with each finding.

## Inputs

From the arguments: a target path, or a run id (the `goldfish_status` output) to resume. With neither, call
`goldfish_status` and offer the latest run or a new one.

For a new run, use the same preparation as `goldfish-review`: target, feature range, approved
context, then `goldfish_reviewers` and `goldfish_review_start`. If the user only wants one stage,
pass that stage in `stages`; the loop still runs rounds, not a single prompting.

## The loop

Repeat until the stage converges or the user stops it:

1. **Dispatch.** Call `goldfish_round` with the run id. It runs the current stage's reviewers in
   parallel. Do not add reviewers that the stage does not name unless the user asks; record the
   override when you do.
2. **Read the report.** It lists reviewer status, new findings, churn, reopened findings, and the
   open counts. A reviewer that failed, timed out, or returned unstructured output makes the round
   **not clean**; say so.
3. **Checkpoint.** If the tool paused, stop and show the user:
   - the round's new findings, with severity and location,
   - any finding that overlaps a fix applied after the previous round (churn),
   - what did not run and why.
   Ask whether to continue. Pass `resume: true` only after an explicit yes. In `uninterrupted` mode
   the tool does not pause; you still report each round before starting the next.
4. **Resolve.** For each open finding choose one action and record it with `goldfish_resolve`:
   - **PROPOSE FIX** — the smallest edit that closes the issue. Record the edit text, get user
     approval, apply it to the document, then mark `applied: true`.
   - **CONTEST** — the finding is wrong or the standard does not apply. Give evidence, not
     preference. A contested Blocker needs the user's explicit agreement.
   - **ESCALATE** — the issue needs a design or product decision the loop cannot make. Record the
     decision needed and stop for the user.
   - **DECLINE** — accepted as out of scope for this review, with a reason and the user's agreement.
5. **Repeat.** Run another round only after the resolution ledger is current. The loop's convergence
   rules are:

   | Rule | Meaning |
   |---|---|
   | Clean round | no open Blocker or Major, no stale finding, no finding awaiting an `escalate` decision, and every reviewer completed with structured output |
   | Converged | two consecutive clean rounds |
   | Round cap | five rounds per stage; the tool refuses a sixth |
   | Churn | a new finding overlaps the scope of a fix applied after the previous round — stop and ask |
   | Reopened | an applied fix whose finding returns is reopened, not treated as resolved |

6. **Advance.** When converged, `goldfish_stage` with `proceed`. At the cap, either resolve and
   accept the remaining findings or `accept_incomplete` with the user's reason. The final stage
   writes the consolidated report.

## State and resumption

All state is JSON under `.thinkrail/context/goldfish/<runId>/`. There is no in-memory state to lose.
In a later chat, call `goldfish_status` with the run id; it returns the stage, rounds, checkpoint,
open findings, and the run directory. Continue from the current round — do not restart the stage, and do
not renumber findings.

The source of truth is the run directory; never edit `state.json` by hand.

## Failure handling

- **No `Agent` tool** — stop. There is no fresh child session, so there is no Goldfish. Tell the user
  to enable the subagents extension.
- **Reviewer missing or writable** — stop, or run only the reviewers that pass if the user accepts a
  partial round. The report records what was not run.
- **Timeout** — the reviewer is marked `timeout`, the round is not clean, and the raw output (if any)
  is kept. A timeout is final and is not retried; only a failed call is retried once. Ask before
  another round rather than retrying in a loop.
- **Unstructured output** — the run is not clean; the tool does not parse prose into findings. Tell
  the user, inspect the saved raw output, and re-run the whole stage in a later round if it is worth
  another attempt. A `reviewers` override can gather evidence, but its omissions always make the
  round not clean, so it can never converge on its own. Do not hand-parse the prose.
- **Document changed** — the next round re-resolves the range and relocates each open or escalated
  finding by quote, then heading, then marks it stale; a finding with a closed decision keeps the
  location the reviewer saw. A stale finding is still open and makes the round not clean; show
  it in `goldfish_status` and decide it explicitly.

## Anti-patterns

- Forking the conversation instead of starting a child session. That is not isolation.
- Running two stages at once. Stages are cumulative.
- Treating one clean round as convergence.
- Editing the document before the user approves the exact change.
- Hiding a failed reviewer in a summary that says "the reviewers found no issues".
