---
id: module-index
type: module-design
status: active
title: Extension entry and wiring module
parent: architecture-thinkrail-egm
---

## Responsibility

Export a `ServerExtension` define manifest; wire tools, commands, and skillPackages for host, define settings.

## Boundary

- Owns: `ServerExtension` descriptor, sessionExtensions factory, settings (`showUnverifiedDrift`), `skillPackages: [".."]`.
- Host-facing fields: name, title, server entry, api (1.0) from package, skills.
- No extra process.

## Invariants

- In-process load; no long-running server.
- All seven tools register unconditionally at load; missing Agent is a call-time condition.
  `goldfish_reviewers` reports the native `Agent` tool as unavailable, and `goldfish_round`
  refuses with an error naming the missing tool instead of faking a fresh-context review.
