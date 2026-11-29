---
name: goldfish-review
description: Five-stage Elephant-Goldfish review of a document with fresh, read-only reviewer subagents and a consolidated, severity-classified report.
license: Apache-2.0
disable-model-invocation: true
---

# Goldfish review

Run the five-stage EGM review protocol on one document. You are the **Elephant**: you own the
conversation, the checkpoints, and the decisions. Every reviewer is a **Goldfish**: a fresh child
session that sees only the target, the range, the approved context, the standard, and its persona.

The deterministic part — state, evidence, convergence, reports — lives in the `goldfish_*` tools.
Never reimplement it in prose, and never pretend a reviewer ran when it did not.

## 1. Prepare

1. Identify the target from the arguments. If there is no path, ask for one and stop.
2. Identify the **feature range** when the document contains more than one feature or a plan section:
   a heading (`H2: Detailed Implementation Plan`), a quoted phrase, or `start-end` lines. Pass it as
   `semanticTarget`; the tool re-resolves it against the current file every round.
3. Build the **approved context**: `README.md`, the architecture or goal spec, and any file the
   author names. Follow the target's own links too — a file it references and that lives in the
   workspace belongs in the list. A link that leaves the workspace, or a URL, cannot be attached:
   reviewers read the workspace with no network, so ask for a local copy or leave it out and say
   which. Never include chat history, credentials, `.env` files, or files outside the workspace.
   Keep it to the minimum a new engineer would need; the cap is 20.
4. Call `goldfish_reviewers`. If the native `Agent` tool is missing, or a persona is missing or
   not read-only, stop and say exactly what is missing and how to fix it. Do not substitute a
   generic subagent, a fork of this chat, or your own review. `allowPartial: true` is only for a
   user who explicitly accepts a named gap.
5. Call `goldfish_review_start` with the target, range, context, and stages. All five stages are the
   default. Pass a subset only when the user asks for part of the sequence — stages 1-4 skip the
   implementation check, and stage 5 alone reviews a plan without re-litigating the design — and say
   which stages are skipped and why. Show the user the stage plan, the target excerpt, and the
   context list before the first round.

## 2. Run a stage

The stages are cumulative, not alternatives:

| # | Stage | Reviewers | Question |
|---|-------|-----------|----------|
| 1 | Initial Zoom-Out | zoom-out, inventive-catalyst | Is this the right problem, at the right altitude, without speculative scope or a false compromise? |
| 2 | Comprehension | comprehension | Can a fresh reader understand it without the author's conversation? |
| 3 | Design Critique | design, structural, style | Does the design hold under stress, and is the document structurally sound? |
| 4 | Intermediate Zoom-Out | zoom-out | After the changes, is it still simple and still aimed at the root problem? |
| 5 | Implementation Readiness | implementation-readiness, codebase-details, style | Could an engineer execute this without guessing, and does it match the codebase? |

For each stage:

1. Call `goldfish_round` with the run id. It dispatches all of the stage's reviewers concurrently in
   fresh child sessions, records structured findings, and applies the convergence rules.
2. Read the round report it returns. Summarize for the user: what is new, what blocks, what is
   churn, what did not run. Do not bury a failed or unstructured reviewer; a round with one is not
   clean.
3. If a checkpoint was reached (`paused`, `churn`, cap, or not converged), stop and ask the user
   what to do. Never run the next round silently. The user's answer is the checkpoint.
4. Resolve findings with the `goldfish-resolve` skill (or the same protocol inline). A Blocker needs
   a real decision: fixed, contested with evidence, or escalated. Declining one is allowed only with
   the user's explicit acceptance, and the report records it.
5. When the stage converges, call `goldfish_stage` with `proceed`. If you edited the document after
   the clean rounds, run another round first — the tool refuses to close a stage whose target text
   changed. If the user chooses to stop early, use `accept_incomplete` with their reason — never fake
   convergence.

## 3. Finish

After the last stage, `goldfish_stage` writes `consolidated_review_report.md`. It contains:

- the summary,
- the escalated findings first, in their own section — each one is a decision only you can make,
- the severity sections, then the stale, resolved, and contested-or-declined groups,
- the stage table and the traceability matrix from finding to document location,
- the finding detail and the resolution ledger with reasons,
- the reviewer runs, including any that failed or were not run,
- the finalization line.

Publish the report with `present_files` when that tool is available; always give its path. Tell the
user plainly what remains open and what was declined.

## Rules that do not bend

- **Fresh context or no review.** A reviewer must be a new child session through the native `Agent`
  tool. Never review from this conversation and label it a Goldfish result.
- **Read-only reviewers.** If a persona's `tools:` allowlist includes `*`, `bash`, `write`, `edit`,
  web, or delegation, refuse it. The extension checks; you check too.
- **No invented evidence.** Every finding should name a line or a verbatim quote from the current
  file. When the reviewer gives neither, the tool records it as coarse rather than inventing one. The
  tool locates a quote when no line is given, drops a quote it cannot find rather than showing it as
  evidence, and relocates findings when the document changes.
- **The document is the author's.** This extension never writes to the target. Fixes are proposed by
  reviewers, approved by the user, and applied by you only after approval.
- **One stage at a time.** Parallel reviewers inside a stage, never parallel stages.
- **No synthesizer subagent.** A subagent cannot start another subagent. You consolidate; the tool
  merges duplicate findings and records who else reported them.
