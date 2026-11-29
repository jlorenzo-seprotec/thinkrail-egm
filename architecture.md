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
    P["N fresh child sessions (read-only): N = number of reviewers in that stage's roster; dispatched up to concurrency at a time"]
  end

  subgraph Disk["Workspace artifacts"]
    ST[".thinkrail/context/goldfish/<run>/state.json"]
    RP["reports + raw reviewer outputs"]
    DR[".thinkrail/context/<scanId>_DRIFT_REPORT.md"]
  end

  U --> S
  S --> T
  T -->|"ctx.executeTool('Agent')"| A
  A -->|"fresh session, task = brief only"| P
  P -->|"report text"| A
  A -->|"final text, no transcript"| T
  T --> ST
  T --> RP
  T --> DR
  S -->|"human checkpoint"| U
  T -->|"findings, convergence, evidence"| S
```



## Platform

The runtime host is **pi** (this ThinkRail extension loads into a pi session through
Tools, slash commands, and skill packages). Agents are discovered from pi's agent
search dirs; skills (`disable-model-invocation: true`) become slash commands via
`skillPackages`; telemetry never leaves the local run. Pi and ThinkRail define how
slash commands, skills, Agent tool, and read-only tool subsets surface. Loading is gated by the host
manifest in this extension's `package.json` (`thinkrail.api: "1.0"`). The seven extension tools are
`goldfish_reviewers`, `goldfish_review_start`, `goldfish_round`, `goldfish_stage`,
`goldfish_resolve`, `goldfish_status`, and `spec_drift_scan`, plus four slash aliases.

## Review stages

SKILL.md is the authoritative roster; `module-catalog` (`server/catalog.ts`) mirrors it as the extension's runtime definition and keeps reviewers, stages, and standard paths aligned.

| Stage | Reviewers |
| --- | --- |
| 1. Initial Zoom-Out | `zoom_out`, `inventive_catalyst` |
| 2. Comprehension | `comprehension` |
| 3. Design Critique | `design`, `structural`, `style` |
| 4. Intermediate Zoom-Out | `zoom_out` |
| 5. Implementation Readiness | `implementation_readiness`, `codebase_details`, `style` |

## Layers

`server/` is fourteen modules; each has one row below and one child spec at
`server/<file-stem>/SPEC.md` (for example, `server/security/SPEC.md` for
`server/security.ts`), so those specs extend this table rather than restate it.

| Module | File | Layer | Owns | Does not own |
| --- | --- | --- | --- | --- |
| `module-index` | `server/index.ts` | Registration | extension entry, settings, session wiring, skill-package mount | tool schemas, review or drift logic |
| `module-tools` | `server/tools.ts` | Registration | seven tool schemas, argument and error surface, slash aliases | verdicts, state transitions, report prose |
| `module-catalog` | `server/catalog.ts` | Configuration | reviewer and stage catalog, standards map, read-only tool allowlist | persona prose, dispatch |
| `module-assets` | `server/assets.ts` | Configuration | persona and standard file resolution, agent search dirs, availability gating | review decisions, fallback for a missing agent |
| `module-review` | `server/review.ts` | Review engine | round orchestration: briefs, dispatch, ingest, clean/churn/convergence, persistence | stage legality, report prose, persona contents |
| `module-findings` | `server/findings.ts` | Review engine | output parsing, severity normalization, finding identity, merge, reopen, stale flag | dispatch, convergence rules |
| `module-stage` | `server/stage.ts` | Review engine | legal stage transitions, resolution decisions, accept_incomplete, conclude | dispatch, rendering, persona contents |
| `module-drift` | `server/drift.ts` | Drift engine | document discovery, evidence verification, per-document recording, drift report write | deciding what counts as drift (skill/persona), editing code |
| `module-state` | `server/state.ts` | State | run and scan layout, id validation, atomic JSON load/save, run enumeration | state interpretation, transitions |
| `module-security` | `server/security.ts` | Security | path confinement, secret exclusion, redaction, byte caps, atomic write primitives, workspace walk | state schemas, tool permissions |
| `module-types` | `server/types.ts` | Foundation | shared types and exported constants (`Severity`, `ReviewState`, `DriftScanState`, `STAGE_IDS`,…) | behaviour of any kind |
| `module-text` | `server/text.ts` | Foundation | line and heading helpers, quote search, semantic range resolution, clamping, relocation | filesystem, finding identity |
| `module-frontmatter` | `server/frontmatter.ts` | Foundation | minimal frontmatter parsing and field accessors | document judgement, a YAML dependency |
| `module-reports` | `server/reports.ts` | Rendering | pure markdown renderers for round, consolidated, and status reports | writing files, deciding outcomes |

The instruction layer (`skills/*/SKILL.md`: protocol, checkpoints, judgement) and
the persona layer (`agents/*.md`: role, audit vectors, tone) are prose, not
modules: no table row, no server spec. They are ports of upstream's: four of its
eight skills (`egm-review`, `egm-review-loop`, `egm-resolve`,
`egm-drift-report`), all eight personas, and all five standards. The four skills
not ported (bootstrap, brainstorm, draft, lite) author or repair files, which
is the Elephant's job here.

## Delegation seam

`goldfish_round` calls `ctx.executeTool("Agent", { subagent_type, task })` once per
reviewer, up to `concurrency` at a time. This is the native pi-subagents tool:
it creates a hidden child session, passes `task` verbatim, and returns only the
child's final text. The brief carries the target path, the resolved absolute line
range, an excerpt of that span as a convenience copy the reviewer is told to
re-read, the stage's document standard (its path under
`resources/document_standards/`, e.g. `zoom-out-standard.md`, and its text, so
judgement does not depend on another read — see module-catalog for the
stage->standard mapping), the approved context *paths* only (the explicit
allowlist of at most 20 files), the declared `extraContext` report paths of an
earlier stage, the rules, and the output contract. It never contains the parent
conversation, raw reviewer transcripts, or the run history:
the only earlier-stage material a brief can carry is a report file whose path
the stage declares in `extraContext` (stage 4 reads stage 1's
`zoom_out_report.md`), and that path is added to the allowlist rather than
replacing it.

The excerpt is never a substitute for the file: it is `truncate`d to 0.55 ×
`MAX_BRIEF_CHARS` (120 000, so 66 000 characters) with a 20 000-character floor,
and it is introduced by an instruction to re-read the target, because the file
wins if the two differ. The standard's text is capped separately at
`MAX_STANDARD_CHARS` (40 000).

Before dispatch the tool re-reads every persona definition and requires its
`tools` allowlist to be a subset of `read, grep, find, ls, spec_search,
spec_grep, spec_get, spec_graph`. The spec_* entries are the project's spec-graph
lookup tools (search, grep, get, and graph traversal of spec ids, ids, links), so
a read-only reviewer can read both filesystem and spec files. A definition that
can write, run bash, fetch the web, or delegate is refused. A missing definition is an error, never a
generic fallback: an unnamed child is not a Goldfish.

Each call carries an `AbortSignal`; on timeout the tool aborts the Agent call
(pi forwards the signal to the child run), records `timeout`, and leaves the
reviewer timed out — a timeout is final, not retried. A failed call is retried
once. A failed, timed-out, or missing reviewer makes the round not clean.

## State

Operations `accept_incomplete` (early stop with a ≥10-character reason) and `conclude` (finalize and mark in-progress stages skipped) are owned by `module-stage` (`server/stage/SPEC.md`). A run is one directory:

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
without any in-memory state. A checkpoint records a pause (kinds: `start`,
`round_complete`, `converged`, `cap` when the fifth round is spent, `churn`,
`manual_edit`, `stage_complete`) with reason and stage,
and offers `goldfish_round` (resume, next round) only after explicit confirmation;
the state diagram models it as RoundRecorded -> Checkpoint.
The target's SHA-256 is stored with every round; a changed hash re-resolves
the semantic range (a heading- or anchor-bounded line span, resolved by `module-text` at
`server/text/SPEC.md` via quote, heading, explicit, or full-file resolution, then clamped) and
relocates each open or escalated finding by its quoted text, then by its heading; if neither relocation succeeds,
it marks that finding stale. A finding with a closed decision keeps the location
the reviewer saw.
A `report inventory` is the per-stage set of reports and raw outputs produced from run
state; the report inventory is generated per stage from that same state, each stage report is
backed up via `module-security` (`backupFile`) before it is rewritten, and raw reviewer outputs are retained
alongside. Report filenames map by stage: `round-<n>_review.md` per round,
`zoom_out_report.md`, `comprehension_report.md`, `critic_report.md`,
`intermediate_zoom_out_report.md`, `implementation_readiness_report.md`, and
`consolidated_review_report.md` (final).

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
  StageDone --> Finalized: last non-skipped stage closed
  Checkpoint --> Finalized: conclude
  Finalized --> [*]
```

## Findings

`PROPOSE FIX` is the Elephant-Skill first-pass resolution state: the reviewer
proposes a small concrete edit; the skill asks the user to approve it; the
Elephant applies the edit to the author's document and then calls `resolveFinding`
with `applied: true`, which terminal-stamps it `resolved`. Approval alone records
a proposal and leaves the finding open; applied alone reuses the prior approval
and edit. The same state taxonomy applies to `contested`, `declined`, and
`escalated` (all terminal; escalation still blocks convergence).

Reviewers return prose plus one fenced JSON block. The parser also accepts a
markdown finding layout when the JSON is absent, and records `unstructured`
(never "zero findings") when neither yields a finding. Severities normalize to
`Blocker | Major | Minor`; an upstream `Nit` becomes `Minor` with the original
kept in `sourceSeverity`.

Raw finding identity, occurrence tracking, merge, reopen, and stale-flag mechanics
are owned by `module-findings` (`server/findings/SPEC.md`); relocation itself
(`relocateFindings`) belongs to `module-text` (`server/text/SPEC.md`).

A finding stays open after a PROPOSE FIX until the approved edit is applied; it
becomes `resolved` only on `applied: true`. `contested`, `declined`, and
`escalated` are terminal decision states (an escalation still blocks convergence).
An applied fix is not final either: if the same finding returns at the same scope,
it reopens as `open`. An open finding that cannot be relocated is marked `stale`:
it stays open and makes the round not clean until it is located or decided. A
clean round has no open Blocker or Major, no stale finding, no finding awaiting an
`escalate` decision, and no failed/unstructured reviewer. An escalated finding leads
every open-findings list and gets its own section at the top of the consolidated
report. Convergence requires two consecutive clean rounds. Churn is flagged when a new finding's scope
overlaps an applied fix from the previous round; the loop stops and asks.

## Drift evidence

`spec_drift_scan` is a four-action state machine: `start`, `record`, `finalize`,
`status`. `start` discovers documents — every markdown file under the scope, with
files whose header carries a recognised spec frontmatter (`id` plus `type`) ranked
first, then README, design-shaped paths, and the rest — bounded at 200 discovered
documents, with the directory walk asking for 1,201 markdown files and keeping
1,200 (the 1,201st marks it truncated), symlink-checked, and freezes the list.
Only ignore directories (`.git`, `node_modules`, `.thinkrail`, `dist`, …) and secret
paths are excluded: a document is never dropped for its name or its shape.
`record` accepts exactly one document's findings and re-reads every citation;
re-recording a document replaces that document's earlier findings, so a correction
must carry the full set:

- document quote must occur within ±2 lines of the cited line (normalized whitespace);
- every evidence path must stay inside the workspace and must not be a secret
  file (a `stale_reference` may cite an absent path — its absence is the
  evidence), and every quoted span must occur within ±2 lines of the cited line;
- `expectedAbsent` findings must name a symbol that is absent from every
  searched file, and that search is repeated by the tool.

Failures become `rejected` (false — the citation did not reproduce, so the claim is dropped
but retained in the appendix). `unverifiable` is reserved for a finding whose own
citation is line-only: the description and scalar evidence values survive without a
quoted span. Code evidence is verified or rejected, never half-verified — a
citation that carries only a line has nothing to re-read, so it rejects the finding. Rejected
findings never enter the report body; they appear in an appendix. Six
categories: `missing_feature`, `incomplete_model`, `logic_shortcut`,
`architectural_divergence`, `undocumented_logic`, `stale_reference`.

`finalize` writes `<scanId>_DRIFT_REPORT.md` in the workspace artifacts folder,
one `## path` section per document, or an explicit no-verified-drift summary
when nothing reproduces.

## Security boundaries

- Every input path resolves lexically and by `realpath` inside the session
  `cwd`; `.git`-style repository directories, secret files, and symlinks leaving
  the workspace are refused. The exact excluded patterns and precedence are
  owned by `module-security` (`server/security/SPEC.md`).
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
