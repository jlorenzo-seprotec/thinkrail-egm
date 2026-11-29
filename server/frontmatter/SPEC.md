---
id: module-frontmatter
type: module-design
status: active
title: YAML frontmatter parsing module
parent: architecture-thinkrail-egm
---

## Responsibility

Parse and validate simple YAML frontmatter for spec-aligned files: persona/agent definitions loaded by `module-assets` and document discovery in `module-drift`. Review target detection does not read frontmatter.

## Boundary

- Owns: `frontmatter.ts` parser exposed via tooling.
- Consumers: `assets.ts` (persona `tools:` allowlist, `description`) and `drift.ts` (document id/type/title).
- Avoids pulling heavy YAML deps not present.

## Invariants

- No model call; deterministic parsing.
