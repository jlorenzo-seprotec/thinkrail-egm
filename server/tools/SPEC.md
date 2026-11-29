---
id: module-tools
type: module-design
status: active
title: Tool registration and slash aliases module
parent: architecture-thinkrail-egm
---

## Responsibility

Register 7 deterministic tools and slash aliases in extensionAPI. Provides user-facing flows and error semantics.

## Boundary

- Owns: `registerTools`, `registerCommands`, `TOOL_NAMES`, alias table.
- `goldfish_review_start` accept explicit `runId`; `goldfish_stage` decision union incl. `conclude`; journaling and status outputs.
- Slash aliases send `/skill:<name>` with `expandPromptTemplates: true` and await `sendUserMessage`.
- Schema validated by TypeBox; run-id validated server-state.
- Scope includes discovery/skip warnings, `driftProgress`.

## Invariants

- No model call.
- Slash command handler must await send.
