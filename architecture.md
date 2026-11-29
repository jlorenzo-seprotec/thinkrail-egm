---
id: architecture-thinkrail-egm
type: architecture-design
title: thinkrail-egm architecture
status: active
parent: goal-thinkrail-egm
tags: [egm, review, drift, extension]
---

# Architecture

The extension is a thin, deterministic server half under a native pi delegation layer.
The Elephant (the parent chat) owns judgement and file edits. Goldfish (named pi
subagents) own fresh-context reading and critique. The extension owns state,
evidence, convergence, and rendering. Nothing else is invented.

```mermaid
flowchart LR
  subgraph Chat["ThinkRail chat (Elephant context)"]
    U["User: /skill:goldfish-review doc.md"]
    S["SKILL.md\nfive stages / loop / drift"]
    T["Extension tools\nstart, round, resolve, stage, status,\nreviewers, drift scan"]
    A["Native Agent tool\n(pi-subagents)"]
  end

  subgraph Child["Fresh child sessions (Goldfish)"]
    P1["egm-zoom-out\nread-only"]
    P2["egm-design\nread-only"]
    P3["egm-implementation-readiness\nread-only"]
  end

  subgraph Disk["Workspace artifacts"]
    ST[".thinkrail/context/goldfish/<run>/state.json"]
    RP["reports + raw reviewer outputs"]
    DR[".thinkrail/context/<scanId>_DRIFT_REPORT.md"]
  end

  U --> S
  S --> T
  T -->|"ctx.executeTool('Agent')"| A
  A -->|"fresh session, task = brief only"| P1
  A --> P2
  A --> P3
  P1 -->|"report text"| A
  P2 --> A
  P3 --> A
  A -->|"final text, no transcript"| T
  T --> ST
  T --> RP
  T --> DR
  S -->|"human checkpoint"| U
  T -->|"findings, convergence, evidence"| S
```

## Layers

| Layer | Files | Owns | Does not own |
| --- | --- | --- | --- |
| Registration | `server/index.ts` | tool schemas, commands, session wiring | review logic |
| Review engine | `server/review.ts`, `server/findings.ts` | stages, briefs, ledger, convergence | spawning or editing |
| Drift engine | `server/drift.ts` | discovery, evidence verification, report | deciding what drift is |
| State | `server/state.ts` | atomic JSON, schema version, resume | interpretation |
| Security | `server/security.ts` | confinement, secrets, redaction, caps | tool permissions |
| Instructions | `skills/*/SKILL.md` | protocol, checkpoints, judgement | parsing and arithmetic |
| Personas | `agents/*.md` | role, audit vectors, tone | history and state |

## Delegation seam

`goldfish_round` calls `ctx.executeTool("Agent", { subagent_type, task })` once per
reviewer, up to `concurrency` at a time. This is the native pi-subagents tool:
it creates a hidden child session, passes `task` verbatim, and returns only the
child's final text. The brief contains the target path, absolute line range,
standard path, approved context paths, rules, and output contract. It never
contains the parent conversation, earlier reviewer output, or the run history.

Before dispatch the tool re-reads every persona definition and requires its
`tools` allowlist to be a subset of `read, grep, find, ls, spec_search,
spec_grep, spec_get, spec_graph`. A definition that can write, run bash, fetch
the web, or delegate is refused. A missing definition is an error, never a
generic fallback: an unnamed child is not a Goldfish.

Each call carries an `AbortSignal`; on timeout the tool aborts the Agent call
(pi forwards the signal to the child run), records `timeout`, retries once, then
leaves the reviewer timed out. A failed, timed-out, or missing reviewer makes
the round not clean.

## State

A run is one directory:

```text
.thinkrail/context/goldfish/<runId>/
  state.json                 # ReviewState, schemaVersion 1
  round-<n>-<reviewer>-brief.md
  round-<n>-<reviewer>.md    # raw final text
  round-<n>_review.md        # round findings, status, failed reviewers
  zoom_out_report.md
  comprehension_report.md
  critic_report.md
  intermediate_zoom_out_report.md
  implementation_readiness_report.md
  consolidated_review_report.md
```

State is written with write-temp-then-rename. A run is addressed by `runId`;
`goldfish_status` and every mutating tool accept it, so a later chat resumes
without any in-memory state. The target's SHA-256 is stored with every round;
a changed hash re-resolves the semantic range and relocates each finding by
its quoted text, falling back to its heading, then marks it stale.

```mermaid
stateDiagram-v2
  [*] --> StageReady
  StageReady --> RoundRunning: dispatch
  RoundRunning --> RoundRecorded: record / ingest
  RoundRecorded --> Checkpoint: not clean, or clean once
  Checkpoint --> RoundRunning: user proceeds
  Checkpoint --> Resolution: user resolves
  Resolution --> StageDone: fixes applied or declined
  RoundRecorded --> StageDone: two consecutive clean rounds
  RoundRecorded --> Capped: 5 rounds
  Capped --> StageDone: user accepts
  StageDone --> StageReady: next stage (confirmed)
  StageDone --> Finalized: stage 5 complete + confirmed
  Finalized --> [*]
```

## Findings

Reviewers return prose plus one fenced JSON block. The parser also accepts a
markdown finding layout when the JSON is absent, and records `unstructured`
(never "zero findings") when neither yields a finding. Severities normalize to
`Blocker | Major | Minor`; an upstream `Nit` becomes `Minor` with the original
kept in `sourceSeverity`.

Raw reviewer finding IDs are `<reviewer>-r<round>-<n>`. A repeated finding keeps
the first ID and records `occurrences`, `lastRound`, and `aliases`. Identity is
`reviewer + normalized scope overlap + normalized title similarity`; this is
deliberately conservative, because merging two real findings is worse than
showing both.

A finding stays open after a PROPOSE FIX until the approved edit is applied; it
becomes `resolved` only on `applied: true`. `contested`, `declined`, and
`escalated` are terminal decision states (an escalation still blocks convergence).
An applied fix is not final either: if the same finding returns at the same scope,
it reopens as `open`. An open finding that cannot be relocated is marked `stale`:
it stays open and makes the round not clean until it is located or decided. A
clean round has no open Blocker or Major, no stale finding, and no
failed/unstructured reviewer. Convergence requires two consecutive clean rounds. Churn is flagged when a new finding's scope
overlaps an applied fix from the previous round; the loop stops and asks.

## Drift evidence

`spec_drift_scan` is a four-action state machine: `start`, `record`, `finalize`,
`status`. `start` discovers documents (files with spec frontmatter rank first,
then README and design documents, bounded and symlink-checked) and freezes the
list. `record` accepts exactly one document's findings and re-reads every citation;
re-recording a document replaces that document's earlier findings, so a correction
must carry the full set:

- document quote must occur within ±2 lines of the cited line (normalized whitespace);
- every evidence path must stay inside the workspace and must not be a secret
  file (a `stale_reference` may cite an absent path — its absence is the
  evidence), and every quoted span must occur within ±2 lines of the cited line;
- `expectedAbsent` findings must name a symbol that is absent from every
  searched file, and that search is repeated by the tool.

Failures become `rejected` (false) or `unverifiable` (line-only). Rejected
findings never enter the report body; they appear in an appendix. Six
categories: `missing_feature`, `incomplete_model`, `logic_shortcut`,
`architectural_divergence`, `undocumented_logic`, `stale_reference`.

`finalize` writes `<scanId>_DRIFT_REPORT.md` in the workspace artifacts folder,
one `## path` section per document, or an explicit no-verified-drift summary
when nothing reproduces.

## Security boundaries

- Every input path resolves lexically and by `realpath` inside the session
  `cwd`; `.git`-style repository directories, secret files, and symlinks leaving
  the workspace are refused.
- Context is an explicit allowlist of at most 20 files; directories are not
  passed to reviewers.
- Reviewer definitions are resolved from pi's agent search dirs and refused
  unless read-only; the tool never copies or synthesizes one.
- Child output is capped at 256 KiB and written under the run directory.
- Reports redact assignments that look like credentials before writing.
- Reviewer timeouts default to 10 minutes (max 30), concurrency to 3 (max 8).

## Decisions

1. **No synthesizer subagent.** pi subagents cannot nest and a synthesizer would
   hide reviewer status. The parent consolidates from stored structured output.
2. **Artifacts, not the working tree.** Reports go under `.thinkrail/context`;
   the reviewed document is never written by the extension.
3. **Skills are explicit-only.** `disable-model-invocation: true` prevents an
   automatic expensive review and keeps the human in the loop.
4. **Slash aliases are real commands.** `/goldfish-review` registers a pi
   command that expands to `/skill:goldfish-review`, so the requested UX works
   without duplicating the skill text.
5. **No model calls in tools.** The deterministic engine never calls a model;
   all judgement is in the skill (Elephant) or a persona (Goldfish).
