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

- Owns: definition discovery (`discoverInstalledAgents`, `bundledAgent`), read-only enforcement (`toolsProblem`, checked against the catalog's `READ_ONLY_TOOLS`), `reviewerAvailability`, `requireReviewer`, `agentSearchDirs`, `userAgentsDir`, `packageRoot`, `packageSkillRoots`, standard discovery (`standardPath`, `standardText`).
- The `REVIEWERS` and `STANDARDS` catalogs are owned by `module-catalog`; this module only reads them.
- Paths not in allowlist (`*`, bash, write, edit, web, delegation) => definition refused.
- Personal agent dirs win over project-wide dirs (pi-subagents precedence).
- Missing agents errors, never synthesizes.
- Runtime default to personal agents dir: `~/.pi/agent/agents`.
- Bundled personas are upstream's text (`google/elephant-goldfish-model`,
  `agents/*.md`) verbatim, plus a `# ThinkRail adapter` block that states the
  read-only allowlist, the absent `Mode` parameter, the `Blocker | Major | Minor`
  vocabulary, and the JSON output contract. Upstream's `Nit` stays in its prose;
  the adapter maps it to `Minor`.
- The adapter block is identical across the eight personas except where a body
  names something the port renumbers: `inventive-catalyst` labels its REVIEW
  branch "Step 5", upstream's numbering, so its block adds one bullet placing
  that branch at stage 1. Upstream prose is never edited to match the port.

## Invariants

- No synthesis fallback.
- No network.
