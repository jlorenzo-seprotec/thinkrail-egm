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

- Owns: `defineServerExtension`, sessionExtensions factory, settings (`showUnverifiedDrift`), `skillPackages: [".."]`.
- Host-facing fields: name, title, server entry, api (1.0) from package, skills.
- No extra process.

## Invariants

- In-process load; no long-running server.
- Tools registered only when Agent tool available; plugin gracefully reports missing Agent.
