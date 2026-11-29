---
id: module-catalog
type: module-design
status: active
title: Reviewer and stage catalog module
parent: architecture-thinkrail-egm
---

## Responsibility

Declarative catalog of the eight reviewers and five stages: reviewer ids, stages reviewer composition, ranges, standards, context. Drives defaults and tool arguments.

## Boundary

- Owns: `REVIEWERS`, `STAGES`, stage reviewers, range strategy.
- The roster mirrors the upstream plugin's `egm-review` stages 5-9
  (`google/elephant-goldfish-model`) one-for-one. The launch announcement
  summarizes the same protocol as three checks and fixes no persona count, so
  eight reviewers here is upstream's number, not an extension of it.
- Defaults: stage 1 `[zoom_out, inventive_catalyst]` full; stage 2 `[comprehension]` feature; stage 3 `[design, structural, style]`; stage 4 `[zoom_out]` full; stage 5 `[implementation_readiness, codebase_details, style]`.
- Range accepted as full, H2 heading, quoted phrase, or numeric "10-42".
- `heilmeier-standard` and `re-implementation-standard` ship with the package but
  no reviewer attaches them: the brainstorm and draft flows that used them are not
  ported.

## Invariants

- Only review flows controlled through catalog.
- Surfaces reviewers as pi subagents, not embedded prompts.
