---
id: module-security
type: module-design
status: active
title: Security and containment module
parent: architecture-thinkrail-egm
---

## Responsibility

All workspace path containment, secret redaction, VCS exclusion, and atomic/limited reads. Every tool that touches the filesystem goes through this module.

## Boundary

- Owns: `resolveInsideWorkspace`, `isInside`, `readWorkspaceText` (byte-limit enforced), `atomicWriteJson/atomicWriteText`, `backupFile`, `walkFiles` (+ `onSkip`), `redactSecrets`, `VCS_DIRS`, `SECRET_*`.
- Does not own: review state JSON semantics (`module-state`), target document semantics (`module-review`).
- Callers: `module-review`, `module-drift`, `module-state`, tools. 
- Outward contract: a non-contained path raises, never escapes workspace; a secret path raises even after `realpath`; `walkFiles` uses `lstat` and skips symlinks, VCS dirs, and non-regular files; a file swapped race is skipped via `onSkip`.
- Security: `MAX_INPUT_BYTES=2MiB`, `MAX_REVIEWER_OUTPUT_BYTES=256KiB`, `MAX_CONTEXT_FILES=20`; VCS internals treated as secret-level excluded; secret-directory membership beats `.env.example` allowlist; redaction covers keys, quoted values, `Authorization`, bare `Bearer`, URL credentials.

## Invariants

- No model call; deterministic only.
- Byte limits enforced on bytes actually read (not prior stat).
- Atomic writes use `wx` and remove temp in `finally`.
- Redacting model-supplied finding text belongs to the caller that stores it: `module-drift` copies explicit fields in its own `redactFindingInput`, and `module-security` supplies `redactSecrets`.
