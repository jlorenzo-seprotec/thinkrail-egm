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
- `relocateFindings` rewrites heading for relocated finding; non-integer or <8-char quoted quote rejects.
- `lineStartIndex` is removed; use buffer lengths for real bytes.

## Invariants

- No filesystem, no model.
- Headings validated against text before use.
