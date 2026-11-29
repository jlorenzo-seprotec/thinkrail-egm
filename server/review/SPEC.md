---
id: module-review
type: module-design
status: active
title: Review round engine module
parent: architecture-thinkrail-egm
---

## Responsibility

Orchestrate one review round: prepare artifact dir, execute read-only reviewer subagents with fresh context, parse structured output, merge findings, assess clean/churn/convergence, render reports, persist state. Runs are resumable and atomic.

## Boundary

- Owns: `startReview`, `runRound`, artifact naming, `stageContext` dedup, briefs, `checkpoint`, `outputContract`.
- Dispatch is through `ctx.executeTool("Agent", {subagent_type,task})`; no nested synthesizers.
- Only `status === "completed"` reviewer runs contribute evidence.
- `notRun` becomes a set and is persisted, including stage reviewers not requested (a subset cannot make a stage clean).
- `escalatedOpen` keeps round from clean.
- A claimed run directory that fails to save is deleted, so a later explicit id cannot collide.
- Report writes are atomic; the stage report is also backed up (`backupFile` + `atomicWriteText`) because each round rewrites it. A round report (`round-<n>_review.md`) is written once, so it is only atomic.
- `MAX_CONTEXT_FILES=20`, timeout `[60,1800]`, stage cap `5`.

## Invariants

- No model call inside tool; judgement in personas or Elephant.
- Hash-bound clean rounds; target hash from `readWorkspaceText`.
- Convergence needs two consecutive clean rounds on same target hash.
- A churn round does not seed the clean pair (`priorClean` requires `!prior.churn`).
