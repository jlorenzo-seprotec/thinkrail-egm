---
id: goal-thinkrail-egm
type: goal-and-requirements
title: ThinkRail EGM review extension
status: active
tags: [egm, review, spec-drift, thinkrail-extension]
---

# ThinkRail EGM review extension

Port the three review workflows of the Elephant-Goldfish Model (EGM) to a ThinkRail
extension built on pi skills and pi subagents, so a reviewer's context is genuinely fresh and
every review decision is evidence-backed, resumable, and auditable.

## Overview

`thinkrail-egm` ships four skills, eight read-only reviewer personas, five document
standards, and one server half that registers deterministic review and drift tools.
The agent (the Elephant) keeps the conversation and the design rationale. Reviewers
(the Goldfish) run as named pi subagents with fresh context and read-only tools.
The tools own state, parsing, convergence, evidence checks, and report rendering;
they never write to the reviewed document and never pretend a reviewer ran.

## Problem

A review done in the drafting conversation inherits the author's assumptions. A
review done by a generic subagent with write access and no persona produces
unfocused findings and can silently change the document. A review run as a
one-shot prompt loses its findings between turns, has no convergence rule, and
cannot prove that a finding is real. Existing EGM skills encode the protocol but
assume another harness's delegation and artifact conventions; they cannot be
installed into ThinkRail as-is. Teams using ThinkRail's spec graph also have no
repeatable way to find specs that no longer match the code.

## What done looks like

- `/skill:goldfish-review <doc>` (also `/goldfish-review <doc>`) runs the five-stage
  protocol with concurrent named reviewers, a human checkpoint after every stage,
  and a consolidated report with severity classes and a traceability matrix.
- `/skill:goldfish-review-loop` runs any named reviewers against any range,
  keeps a finding ledger across rounds, applies PROPOSE FIX / CONTEST /
  ESCALATE / DECLINE decisions in the Elephant context, converges on two
  consecutive clean rounds, stops at five rounds, detects churn, pauses for the
  human between rounds, and resumes in a later session from `.thinkrail/context`.
- `/skill:spec-drift-report [scope]` discovers specs through the spec graph,
  and verifies every quoted line and path against
  the current tree, and writes `<scanId>_DRIFT_REPORT.md` with six drift categories.
- Running the installer adds the extension to ThinkRail and the personas to the
  pi agent directory. `/goldfish-reviewers` reports exactly what is missing.

## Capabilities

1. **Native delegation.** Reviewers are pi subagent definitions. The dispatcher
   calls the native `Agent` tool through `ctx.executeTool`, keeps only the final
   report, and never forks or copies the parent conversation.
2. **Five-stage protocol.** Initial Zoom-Out, Comprehension, Design Critique,
   Intermediate Zoom-Out, Implementation Readiness; each stage selects its
   reviewers, standard, target range, and report file.
3. **Convergence engine.** Stable finding IDs, deduplication, resolved vs. reopened
   findings, clean-round and two-round convergence rules, a five-round cap, and
   scope-overlap churn detection.
4. **Resolution ledger.** PROPOSE FIX, CONTEST, ESCALATE, DECLINE with reasons and
   precise edits; escalated findings are surfaced first; nothing is applied
   without an explicit approval flag.
5. **Drift evidence.** Every finding is expected to name a document quote and a
   code location; the tool re-reads both, rejects mismatches, and labels claims
   it cannot fully verify as unverifiable rather than accepting them.
6. **Pause and resume.** All state is JSON on disk inside the workspace artifacts
   folder. A new chat can continue a run by ID.
7. **Security.** Workspace-confined paths, symlink escape checks, secret-file
   exclusion, quote redaction, read-only reviewer tool allowlists, per-reviewer
   timeouts, bounded concurrency, and output caps.

## Non-goals

- Bootstrapping, brainstorming, drafting, or rewriting the reviewed document.
  The Elephant edits; the extension records and reports.
- A separate orchestration engine, a queue, a database, or a general DAG runner.
- Model-invoked reviews. Every skill is explicit-command only.
- Windows-specific path handling beyond rejecting backslash escapes.
- Reproducing EGM's synthesizer subagent. pi subagents cannot nest; the parent
  consolidates from structured reviewer reports instead.

## Success conditions

- A fresh chat with no prior context can start a run, complete a round, pause,
  and finish it from a later chat.
- Two consecutive clean rounds are required before a loop reports convergence;
  a missing reviewer or an open finding whose location was lost makes the round
  not clean.
- No report body presents a finding whose quoted document text or code evidence
  does not exist in the tree at verification time; claims that cannot be checked
  are marked unverified or rejected, never silently accepted.
- The extension loads in ThinkRail with all seven tools listed and the four
  skills visible as `/skill:` commands.

## Technology

| Aspect | Choice | Rationale |
| --- | --- | --- |
| Host | ThinkRail server extension (`api` 1.0) | Native settings, skills, and session services |
| Language | TypeScript, type-stripped | Host loads `.ts` directly; no build for the server half |
| Tool schemas | TypeBox | The host aliases it for installed extensions |
| Delegation | pi `Agent` / `get_subagent_result` | Isolated child sessions, no new engine |
| Persistence | JSON files under `.thinkrail/context` | Resumable, inspectable, no database |
| Tests | `node --test` | No extra runner; Node 22+ strips types |
| License | Apache-2.0 | Required by the upstream EGM reuse |
