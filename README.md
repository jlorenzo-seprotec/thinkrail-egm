# thinkrail-egm

Elephant–Goldfish Model (EGM) reviews for [ThinkRail](https://thinkrail.ai), built on pi's
native skills and subagent API. The extension keeps the Elephant (your chat) in charge of
judgement and edits, and sends Goldfish reviewers into **fresh, read-only child sessions** to
read a document and its source material without the drafting conversation.

It ships four commands and seven deterministic tools:

| Command | What it does |
| --- | --- |
| `/goldfish-review <doc>` | Five-stage review: initial zoom-out, comprehension, design critique, intermediate zoom-out, implementation readiness. Human checkpoints between stages. |
| `/goldfish-review-loop` | Concurrent, resumable review rounds with a finding ledger, two-clean-round convergence, a five-round cap, and churn detection. |
| `/goldfish-resolve` | Work through the open findings: PROPOSE FIX, CONTEST, ESCALATE, or DECLINE. Escalated findings lead every list until you decide them. |
| `/spec-drift-report [scope]` | Read-only spec-versus-code drift report, one document at a time, with every citation re-read from the working tree when its finding is recorded. |

Reports, briefs, raw reviewer output, and state are written under
`.thinkrail/context/goldfish/<runId>/`; the reviewed document is never modified.

## Requirements

- ThinkRail with extension API `1.0` (the SDK version this package targets).
- The **pi-subagents** extension enabled in ThinkRail. This extension delegates through pi's
  native `Agent` tool and refuses to fake a fresh context when it is absent.
- Node.js `>= 22.19` for the installer and tests. ThinkRail supplies pi and typebox at runtime.

## Install

```sh
npm install --omit=peer
npm test
node scripts/install.mjs install
```

The installer:

1. adds this folder to `<data dir>/extensions.json` atomically;
2. copies the eight EGM reviewer definitions into `~/.pi/agent/agents` (or
   `${PI_CODING_AGENT_DIR}/agents`), backing up any definition it would overwrite;
3. touches `package.json` so the running host reloads the extension;
4. prints the host's status entry, including the registered tools.

Open chats receive the tools on their next turn. The commands are also registered then. Use
Settings → Extensions & skills to switch the extension off, change settings, or remove it.
`node scripts/install.mjs doctor` checks Node, the package manifest, the bundled personas,
and whether each one is installed, without changing anything.

### What installation writes

| Path | Purpose |
| --- | --- |
| `<data dir>/extensions.json` | The extension's on/off declaration (host-owned file, edited atomically). |
| `~/.pi/agent/agents/*.md` | The eight read-only persona definitions pi-subagents discovers. |
| `.thinkrail/context/goldfish/` | Per-run state and reports, created in the reviewed workspace. |

The installer never deletes a modified agent definition on uninstall; it keeps it and says so.

## Tools

All model judgement lives in the skill (Elephant) or the reviewer persona (Goldfish). These tools
are deterministic state, evidence, parsing, and rendering:

| Tool | Role |
| --- | --- |
| `goldfish_reviewers` | Lists the installed personas, their `tools:` allowlist, and whether the native `Agent` tool is available. |
| `goldfish_review_start` | Resolves the target, snapshots it, records the reviewer and stage plan, creates a run. |
| `goldfish_round` | Dispatches every reviewer for the current stage concurrently, parses their structured findings, merges duplicates, and records convergence. |
| `goldfish_stage` | Advances or skips a stage, with the required human checkpoint. |
| `goldfish_resolve` | Records PROPOSE FIX / CONTEST / ESCALATE / DECLINE resolutions in the ledger. |
| `goldfish_status` | Reports the latest run, stage, rounds, convergence, open findings, and artifact paths. |
| `spec_drift_scan` | `start` → one `record` per document → `finalize`, plus `status`. |

A reviewer's `tools:` allowlist is validated every round. `*`, `bash`, `write`, `edit`, web, or
delegation tools make the definition unusable; the round records that reviewer as `not_run`
with the reason instead of silently substituting a generic agent.

## Architecture

```mermaid
flowchart LR
  subgraph Chat["ThinkRail chat — Elephant"]
    U["/goldfish-review doc.md"]
    S["SKILL.md\nstage loop + checkpoints"]
    T["Extension tools\nstate · evidence · convergence"]
  end
  subgraph Delegation["Native delegation"]
    A["pi Agent tool\n(pi-subagents)"]
  end
  subgraph Goldfish["Fresh child sessions — read-only"]
    P1["egm-zoom-out"]
    P2["egm-design"]
    P3["egm-implementation-readiness"]
  end
  U --> S --> T --> A
  A --> P1 & P2 & P3
  P1 & P2 & P3 -->|"structured findings"| T
  T -->|"ledger + report"| S
```

The reviewed document is never inlined wholesale: the brief carries its path, the resolved
line range, and an excerpt of that span as a convenience copy the reviewer is told to
re-read, plus the text of the stage's standard and the approved context paths. A reviewer
sees only that brief in a new child session; it never sees the parent conversation. The
extension never calls a model itself. It writes state with a temporary file plus rename so
an interrupted round leaves a readable prior state.

The fuller design, state machine, identity and convergence rules, and security boundaries are in
[`architecture.md`](architecture.md); the product requirements are in
[`goal-and-requirements.md`](goal-and-requirements.md).

## State layout

```text
.thinkrail/context/goldfish/<runId>/
  state.json                  # run, target snapshot, stages, findings, rounds
  round-<n>-<reviewer>.md     # raw reviewer output (secret-redacted)
  round-<n>-<reviewer>-brief.md
  round-<n>_review.md         # that round's report
  zoom_out_report.md          # latest report for each stage
  ...                         # comprehension, critic, intermediate, readiness
  consolidated_review_report.md
.thinkrail/context/drift/
  <scanId>.json               # drift scan: documents, coverage, rejected claims
  <scanId>_DRIFT_REPORT.md    # finalized drift report
```

Runs are addressed by `runId`, so a later chat resumes with no in-memory state. Drift scan ids
carry a UTC stamp and scope slug; an auto id that already exists gains `-2`, `-3`, and so on, while
an explicit id that exists is refused rather than overwritten.

## Security boundaries

- **Read-only reviewers.** A persona is accepted only when its `tools:` list is a subset of
  `read, grep, find, ls, spec_search, spec_grep, spec_get, spec_graph`. Wildcards, `bash`,
  `write`, `edit`, web, and delegation tools are refused.
- **Workspace containment.** Every path is resolved with `realpath` and must stay inside the
  workspace; `..`, absolute paths outside it, backslashes, and escaping symlinks are rejected.
- **Secrets and size.** `.env`-style files, private keys, and common token formats are excluded
  from reads; inputs over the configured size limit are refused rather than truncated silently.
  Reviewer output is redacted before it is persisted.
- **Timeouts and concurrency.** Each reviewer call has a timeout; a round dispatches a bounded
  number of reviewers at once. A failed or timed-out reviewer makes the round not clean.
- **No writes to the reviewed document.** The extension writes only under the artifacts folder.

These are application-level checks, not an OS sandbox. A reviewer definition that the host itself
lets run other tools would still run them; that is why the allowlist is checked before dispatch.

## Evidence rules for drift reports

`spec_drift_scan record` re-reads every citation before storing it:

- the document quote must match the cited line (within ±2 lines);
- every evidence path must exist, be inside the workspace, be non-secret, and contain the quoted
  symbol or text; a quoted span must also sit at the cited lines when lines are given;
- `expectedAbsent` re-searches the named paths and rejects the finding if the symbol is found;
- a `stale_reference` may cite a path that is **absent** — the absence itself is the evidence.

A claim that fails these checks is stored as `rejected`, kept out of the report body, and listed in
`## Appendix: rejected claims`. A document not recorded in a partial finalization is marked
`skipped` and says it was not analyzed; it is never presented as a clean result.

## Testing

```sh
npm test          # node --test tests/*.test.ts (80 tests)
npm run typecheck # tsc --noEmit
```

The suite covers evidence verification and rejection, report placement, partial finalization,
finding identity/dedupe/reopen, two-clean-round convergence, churn, the five-round cap,
unstructured and failed reviewers, path traversal and symlink escape, secret exclusion, size
limits, bounded walking, atomic state writes, tool registration, slash-command expansion, persona
allowlist validation, missing-Agent behavior, credential redaction before state is persisted,
install/uninstall backup behavior, and the nested `executeTool` outcome contract.

## Limitations

- **No native `registerSkill` or `registerAgent` in pi 1.6.1.** Skills are shipped through the
  ThinkRail `skillPackages` manifest and pi's `pi.skills` directories; personas are pi-subagents
  definition files installed on disk. There is no in-memory registration API to use instead.
- **No synthesizer subagent.** pi subagents cannot create their own subagents, so the extension
  does not ship EGM's `synthesizer` or `bootstrap_orchestrator`; the Elephant synthesizes.
- **`Agent` is a hard dependency.** Without pi-subagents, `goldfish_reviewers` reports the tool as
  missing and every round records the reason; no synthetic reviewer is substituted.
- **Drift analysis is sequential by design.** One document at a time keeps each record's evidence
  traceable and avoids a model synthesizing across documents.
- **The extension is deterministic, not a reviewer.** It cannot judge whether a finding is fair;
  the persona and the Elephant do that.
- **Heuristic parsing.** Reviewer output is accepted as a fenced JSON block or a severity-prefixed
  markdown fallback. Prose with neither is recorded as `unstructured`, not guessed at.
- **No UI card.** The extension is server-half only; reports are Markdown artifacts. It does not
  add a ThinkRail panel, menu, or translation.

## Attribution

The reviewer personas and document standards are derived from the
[Elephant-Goldfish Model](https://github.com/google/elephant-goldfish-model), licensed under
Apache-2.0. EGM design credit: Jim Quinn ([@quinnjim](https://github.com/quinnjim)). The upstream
repo's commit history records Oliver Newth as its commit author, and its `LICENSE` still carries
the unmodified `[yyyy] [name of copyright owner]` placeholder; see [`NOTICE`](NOTICE) for exactly
what was copied and what was changed. This package is Apache-2.0; see [`LICENSE`](LICENSE).

## License

Apache-2.0.
