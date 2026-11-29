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

## Provenance

The reference is the upstream plugin ([`google/elephant-goldfish-model`](https://github.com/google/elephant-goldfish-model)),
not the [launch announcement](https://opensource.googleblog.com/2026/10/introducing-elephant-goldfish-model.html),
which summarizes the Goldfish Protocol as three checks: a comprehension test, an
antagonistic review by "multiple Goldfish instances", and an implementation
readiness go/no-go. The plugin runs those three checks inside five stages: the
antagonistic review became a critic stage staffed with three distinct personas,
a zoom-out pass opens the sequence, and a second one precedes the readiness
check. Comprehension is stage 2 here,
antagonistic review is stage 3, implementation readiness is stage 5, and the
article describes no equivalent of the zoom-out stages 1 and 4. The count of
eight reviewers is upstream's: `agents/` there holds eight reviewer personas plus
an orchestrator and a synthesizer, and `server/catalog.ts` mirrors the eight
rosters one-for-one (stages 1-5 here are upstream's stages 5-9). This port
invents no reviewer and drops none.

The skills port four of upstream's eight: `egm-review`, `egm-review-loop`,
`egm-resolve`, and `egm-drift-report`. The other four author files —
`egm-bootstrap` writes README contracts across a tree, `egm-brainstorm` and
`egm-draft` author the document, `egm-lite` drives drafting, repair, and code
edits — and authoring is the Elephant's job here, so none of them is ported. The
protocol the ported skills encode is kept: stage order and rosters, the target
range and standard per stage, two consecutive clean rounds, the five-round cap,
churn detection, the four resolution decisions, and the drift categories — with
`stale_reference` split out of upstream's "missing features", so a moved file is
not reported as a missing capability. What upstream asks the Elephant to do by
hand, the tools do — resolution, evidence checks, and report rendering — so the
skills instruct and the tools record.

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
- `/skill:spec-drift-report [scope]` discovers specs by walking the scope
  (files whose frontmatter carries `id` and `type` rank first), and verifies every quoted line and path against
  the current tree, and writes `<scanId>_DRIFT_REPORT.md` with six drift categories.
- Running the installer adds the extension to ThinkRail and the personas to the
  pi agent directory. The `goldfish_reviewers` tool reports exactly what is missing.

## Capabilities

1. **Native delegation.** Reviewers are pi subagent definitions. The dispatcher
   calls the native `Agent` tool through `ctx.executeTool`, keeps only the final
   report, and never forks or copies the parent conversation.
2. **Five-stage protocol.** Initial Zoom-Out, Comprehension, Design Critique,
   Intermediate Zoom-Out, Implementation Readiness; each stage selects its
   reviewers, target range, and report file, and a document standard where one
   applies (Comprehension reads the document alone, with no standard and no
   context).
3. **Convergence engine.** Stable finding IDs, deduplication, resolved vs. reopened
   findings, clean-round and two-round convergence rules, a five-round cap, and
   scope-overlap churn detection.
4. **Resolution ledger.** PROPOSE FIX, CONTEST, ESCALATE, DECLINE with reasons and
   precise edits; escalated findings are surfaced first; nothing is applied
   without an explicit approval flag.
5. **Drift evidence.** Every finding is expected to name a document quote and a
   code location; the tool re-reads both and rejects mismatches. A claim it can
   locate only by document line is marked unverifiable rather than accepted, and
   code evidence that carries only a line is rejected outright.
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
  a missing reviewer, an open finding whose location was lost, or a finding
  awaiting an escalate decision makes the round not clean.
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
| Delegation | pi `Agent` subagent tool, called with `ctx.executeTool` | Isolated child sessions, no new engine |
| Persistence | JSON files under `.thinkrail/context` | Resumable, inspectable, no database |
| Tests | `node --test` | No extra runner; Node 22+ strips types |
| License | Apache-2.0 | Required by the upstream EGM reuse |
