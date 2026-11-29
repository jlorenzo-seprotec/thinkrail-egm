---
name: spec-drift-report
description: Evidence-backed, read-only spec-versus-code drift analysis, one document at a time, with every citation re-verified before it enters the report.
license: Apache-2.0
disable-model-invocation: true
---

# Spec drift report

Find where the documents claim something the code no longer does. This is **read-only**: no edits, no
fixes, no migrations. The output is a `<scanId>_DRIFT_REPORT.md` report under `.thinkrail/context/`.

The scan is deliberately sequential. A one-shot "read everything and list drift" prompt skips
documents and invents citations; this protocol records one document at a time, and the tool re-reads
every quote and symbol before accepting a finding.

## 1. Start

Call `spec_drift_scan` with `action: "start"` and the scope from the arguments (a file or directory;
default the workspace root). A directory contributes every `.md` file the walk reaches, bounded at 200
documents and ordered specs first (frontmatter with `id` + `type`), then README, then design-shaped
paths, then the rest. Ignore directories (`.git`, `node_modules`, `.thinkrail`, …) and secret paths are
never walked. If the list is large or contains a document the user did not intend, confirm the scope
before analyzing.

Show the document list and the order. Do not batch the analysis to save calls.

## 2. Analyze one document

For the next pending document:

1. **Read the document.** It is a claim about the system, not a description of the code you assume.
2. **Follow its claims into the code.** Read the implementation, specs, and tests it names. Prefer
   `spec_search` / `spec_get` for linked decisions before raw grep.
3. **Look for these six categories only:**

   | Category | What it means |
   |---|---|
   | `missing_feature` | The document promises a capability the code does not implement (search for the symbol; prove absence). |
   | `incomplete_model` | A concept, state, or edge case the document treats as handled that the code does not model. |
   | `logic_shortcut` | The code implements a simpler rule than the document specifies, silently changing behavior. |
   | `architectural_divergence` | The code's structure or dependency direction contradicts a recorded architecture decision. |
   | `undocumented_logic` | Code with meaningful behavior that no document explains; the docs are behind, not wrong. |
   | `stale_reference` | The document points at a file, symbol, command, or config that no longer exists or moved. |

4. **Write each finding with evidence:**
   - `doc`: the line and a short verbatim quote. No quote means the finding is unverifiable.
   - `evidence`: one or more `{ path, startLine, endLine, quote, symbol }` entries. Quote the code at
     the line you cite. The tool re-reads it and rejects a mismatch; code evidence that carries only a
     line, with no quoted text, is rejected rather than verified.
   - `expectedAbsent`: for `missing_feature`, the symbol and the paths searched. The tool repeats the
     search; if the symbol exists, the claim is rejected.
   - `description`, `expected`, `actual`, `suggestion`, and an honest severity.
   - A `stale_reference` may cite a path that no longer exists: the absence is the evidence.
5. **Record only this document** with `action: "record"`, `docPath`, and `findings` (an empty array is
   a valid "no drift" result). Read the accepted/rejected result:
   - **rejected** — the evidence did not reproduce. Fix the citation and re-record, or drop the
     claim. A re-record replaces that document's earlier findings, so send the corrected full set,
     not only the changed finding. Never argue a rejected finding into the report by hand.
   - **unverifiable** — the *document* citation is line-only or has no quote, so it stays marked as
     such. Code evidence is not treated that way: a citation with only a line is rejected outright,
     because there is no quoted text to re-read. Prefer fixing the evidence.
6. Move to the next pending document.

Do not summarize several documents into one `record` call, and do not analyze a document you have
not read in full.

## 3. Finalize

When no document is pending, call `action: "finalize"`. If documents were skipped, the tool refuses
unless `allowPartial: true`; only pass that if the user accepts the gap, and say which documents were
not analyzed.

The report is `<scanId>_DRIFT_REPORT.md` under `.thinkrail/context/`, next to the scan state. It contains:

- the summary counts by category,
- one section per document with the verified findings, locations, evidence, and suggestions,
- a coverage table,
- an appendix of rejected claims, kept out of the body because their evidence did not reproduce,
- unverifiable findings in place, or a separate section when the setting keeps them out of the body.

Publish it with `present_files` when available, and give its path. State the limitations: a clean
document means the tool reproduced no drift, not that the code is correct; a skipped document is not
a clean one.

## Rules

- **Read-only.** Do not edit the document or the code, even to fix an obvious stale path. Propose it.
- **No citation, no finding.** The tool is the arbiter; do not route around it.
- **One document at a time.** This is what keeps a long scan honest and resumable.
- **The code wins on facts, the document wins on intent.** A divergence is a question for the author,
  not automatically a bug.
- **Never delete a rejected finding from the record.** It belongs in the appendix.
