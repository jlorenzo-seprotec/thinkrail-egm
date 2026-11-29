import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionSessionServices } from "@thinkrail/extension-sdk/server";
import { registerCommands, registerTools, TOOL_NAMES } from "../server/tools.ts";
import { installAgents, workspace, write } from "./helpers.ts";

interface CapturedTool {
	name: string;
	execute: (...args: unknown[]) => Promise<{ content: { type: string; text: string }[]; details: unknown }>;
}
interface CapturedCommand {
	name: string;
	description?: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

function harness() {
	const tools: CapturedTool[] = [];
	const commands: CapturedCommand[] = [];
	const messages: { content: string; options?: unknown }[] = [];
	const pi = {
		registerTool(definition: CapturedTool) {
			tools.push(definition);
		},
		registerCommand(name: string, options: Omit<CapturedCommand, "name">) {
			commands.push({ name, ...options });
		},
		sendUserMessage(content: string, options?: unknown) {
			messages.push({ content, options });
		},
	};
	const services = {
		workspaceFiles: {
			artifactsDir: ".thinkrail/context",
			ensureArtifactsDir: async (cwd: string) => {
				const { mkdir } = await import("node:fs/promises");
				await mkdir(join(cwd, ".thinkrail/context"), { recursive: true });
			},
		},
		setting: () => true,
	};
	registerTools(pi as unknown as ExtensionAPI, services as unknown as ExtensionSessionServices);
	registerCommands(pi as unknown as ExtensionAPI);
	return { tools, commands, messages };
}

function context(cwd: string, tools: string[] = ["Agent"]) {
	return {
		cwd,
		tools: tools.map((name) => ({ name })),
		executeTool: async () => ({ isError: false, result: { content: [] } }),
	};
}

async function callTool(tool: CapturedTool, cwd: string, params: unknown, tools = ["Agent"]) {
	const execute = tool.execute as (
		id: string,
		params: unknown,
		signal: AbortSignal | undefined,
		update: undefined,
		ctx: unknown,
	) => Promise<{ content: { type: string; text: string }[]; details: unknown }>;
	return execute("call-1", params, undefined, undefined, context(cwd, tools));
}

test("registers the seven tools and four slash aliases", () => {
	const { tools, commands } = harness();
	assert.deepEqual(tools.map((tool) => tool.name).sort(), [...TOOL_NAMES].sort());
	assert.deepEqual(
		commands.map((command) => command.name),
		["goldfish-review", "goldfish-review-loop", "goldfish-resolve", "spec-drift-report"],
	);
});

test("slash aliases expand to the packaged skill and pass the arguments through", async () => {
	const { commands, messages } = harness();
	const review = commands.find((command) => command.name === "goldfish-review");
	assert.ok(review);
	await review.handler("docs/plan.md", {});
	await review.handler("", {});
	await commands.find((command) => command.name === "spec-drift-report")?.handler("src", {});
	assert.deepEqual(
		messages.map((message) => message.content),
		["/skill:goldfish-review docs/plan.md", "/skill:goldfish-review", "/skill:spec-drift-report src"],
	);
	assert.deepEqual(messages[0]?.options, { expandPromptTemplates: true });
});

test("goldfish_reviewers reports missing tools and missing definitions honestly", async () => {
	const cwd = await workspace();
	const { tools } = harness();
	const tool = tools.find((entry) => entry.name === "goldfish_reviewers");
	assert.ok(tool);
	const withoutAgent = await callTool(tool, cwd, {}, []);
	assert.match(withoutAgent.content[0]?.text ?? "", /Native Agent tool: \*\*missing\*\*/);
	assert.match(withoutAgent.content[0]?.text ?? "", /8 reviewer\(s\) need attention/);
	assert.match(withoutAgent.content[0]?.text ?? "", /not installed/);
	assert.equal((withoutAgent.details as { agentTool: boolean }).agentTool, false);

	await installAgents(cwd);
	const ready = await callTool(tool, cwd, {}, ["Agent"]);
	assert.match(ready.content[0]?.text ?? "", /Native Agent tool: available/);
	assert.doesNotMatch(ready.content[0]?.text ?? "", /need attention/);
	assert.equal((ready.details as { agentTool: boolean }).agentTool, true);
});

test("goldfish_status is useful before any run exists", async () => {
	const cwd = await workspace();
	const { tools } = harness();
	const status = tools.find((entry) => entry.name === "goldfish_status");
	assert.ok(status);
	const result = await callTool(status, cwd, {});
	assert.match(result.content[0]?.text ?? "", /No Goldfish review runs/);
	assert.deepEqual(result.details, {});
});

test("spec_drift_scan start returns the document list and writes state", async () => {
	const cwd = await workspace();
	await installAgents(cwd);
	await write(cwd, "docs/cache.md", "---\nid: module-cache\ntype: module-design\ntitle: Cache\n---\n# Cache\n");
	const { tools } = harness();
	const drift = tools.find((entry) => entry.name === "spec_drift_scan");
	assert.ok(drift);
	const started = await callTool(drift, cwd, { action: "start", scope: "docs" });
	const text = started.content[0]?.text ?? "";
	assert.match(text, /Drift scan started/);
	assert.match(text, /docs\/cache\.md/);
	const { loadDriftState } = await import("../server/state.ts");
	const id = (started.details as { scanId?: string }).scanId;
	assert.ok(id);
	const state = await loadDriftState(cwd, ".thinkrail/context", id as string);
	assert.equal(state.documents.length, 1);

	const status = await callTool(drift, cwd, { action: "status", scanId: id });
	assert.match(status.content[0]?.text ?? "", /Documents: 0\/1 recorded/);
});
