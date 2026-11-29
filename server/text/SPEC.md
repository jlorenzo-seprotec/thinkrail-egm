---
id: module-text
type: module-design
status: active
title: Markdown/text utilities module
parent: architecture-thinkrail-egm
---

## Responsibility

Pure text/Markdown helpers: line splitting, heading blocks, quote search across whitespace, semantic range resolution (full/explicit/heading/quote/fallback), clamping, slicing, and relocation of findings. Used across review and evidence verification.

## Boundary

- Owns: `splitLines`, `lineCount`, `lineAt`, `sliceLines`, `normalizeWhitespace`, `normalizedWithMap`, `findQuoteIndex`, `findQuoteLine`, `headings`, `blockForHeading`, `matchingHeading`, `resolveSemanticRange`, `clampRange`, `relocateFindings`.
- `clampRange` orders reversed ranges rather than rejecting and bounds to document.
- `relocateFindings` skips a finding with a closed decision, so a resolved fix keeps its location. A quote shorter than 8 characters is not used for relocation: the finding falls back to its heading, and is marked `stale` when that fails too. A relocated finding's heading is refreshed from the line it landed on.
- `lineStartIndex` is removed; use buffer lengths for real bytes.

## Invariants

- No filesystem, no model.
- Headings validated against text before use.
