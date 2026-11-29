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
- Defaults: stage 1 `[zoom_out, inventive_catalyst]` full; stage 2 `[comprehension]` feature; stage 3 `[design, structural, style]`; stage 4 `[zoom_out]` full; stage 5 `[implementation_readiness, codebase_details, style]`.
- Range accepted as full, H2 heading, quoted phrase, or numeric "10-42".

## Invariants

- Only review flows controlled through catalog.
- Surfaces reviewers as pi subagents, not embedded prompts.
