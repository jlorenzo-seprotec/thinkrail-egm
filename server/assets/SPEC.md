---
id: module-assets
type: module-design
status: active
title: Agent discovery and persona catalog module
parent: architecture-thinkrail-egm
---

## Responsibility

Resolve installed read-only reviewer agent definitions and surface their availability (read-only subsets). Includes package resources and agent search dirs, mirroring pi-subagents precedence.

## Boundary

- Owns: `REVIEWERS` catalog mapping, `REVIEWER_TOOLS`, read-only enforcement (`safeTools`), `reviewerAvailability`, `agentSearchDirs`, `userAgentsDir`, `packageSkillRoots`, standard discovery.
- Paths not in allowlist (`*`, bash, write, edit, web, delegation) => definition refused.
- Personal agent dirs win over project-wide dirs (pi-subagents precedence).
- Missing agents errors, never synthesizes.
- Runtime default to personal agents dir: `~/.pi/agent/agents`.

## Invariants

- No synthesis fallback.
- No network.
