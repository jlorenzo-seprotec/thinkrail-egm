---
id: module-frontmatter
type: module-design
status: active
title: YAML frontmatter parsing module
parent: architecture-thinkrail-egm
---

## Responsibility

Parse and validate simple YAML frontmatter for spec-aligned files (design inputs) used in review target detection.

## Boundary

- Owns: `frontmatter.ts` parser exposed via tooling.
- Generic lightweight parser for spec frontmatter in reviewed docs.
- Avoids pulling heavy YAML deps not present.

## Invariants

- No model call; deterministic parsing.
