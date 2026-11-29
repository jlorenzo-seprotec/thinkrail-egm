import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
	bundledAgent,
	packageSkillRoots,
	reviewerAvailability,
	standardText,
} from "../server/assets.ts";
import { REVIEWERS, READ_ONLY_TOOLS, STANDARDS } from "../server/catalog.ts";
import { installAgents, workspace, write } from "./helpers.ts";

test("every bundled persona exists and carries only the read-only allowlist", async () => {
	const ids = Object.keys(REVIEWERS);
	assert.equal(ids.length, 8);
	for (const id of ids) {
		const agent = await bundledAgent(id);
		assert.equal(agent.readOnly, true, `${id}: ${agent.problem ?? ""}`);
		assert.equal(agent.source, "bundle");
		assert.ok(agent.tools.length > 0, `${id} has an empty tools allowlist`);
		for (const tool of agent.tools) assert.equal(READ_ONLY_TOOLS.has(tool), true, `${id}: ${tool}`);
		assert.equal(agent.tools.includes("write") || agent.tools.includes("bash"), false);
		assert.match(agent.description, /./);
	}
});

test("every standard the stages reference is shipped verbatim and non-empty", async () => {
	for (const [id, file] of Object.entries(STANDARDS)) {
		const text = await standardText(id);
		assert.ok(text.length > 500, `${file} is suspiciously short`);
	}
	const roots = await packageSkillRoots();
	assert.equal(roots.length, 1);
	assert.match(roots[0] ?? "", /skills$/);
});

test("availability reports missing definitions, then passes once installed", async () => {
	const cwd = await workspace();
	const missing = await reviewerAvailability(cwd);
	assert.equal(missing.length, 8);
	assert.ok(missing.every((entry) => !entry.ok && !entry.installed));
	assert.match(missing[0]?.problems.join(" ") ?? "", /not installed; run the installer/);

	await installAgents(cwd);
	const installed = await reviewerAvailability(cwd);
	assert.ok(installed.every((entry) => entry.ok), JSON.stringify(installed.filter((entry) => !entry.ok)));
	assert.ok(installed.every((entry) => entry.installed));
});

test("a definition with a write tool, a wildcard, or no allowlist is refused", async () => {
	const cwd = await workspace();
	await installAgents(cwd);
	const file = join(cwd, ".pi", "agents", "zoom-out.md");
	for (const tools of ["read, grep, write", "*", "read, bash"]) {
		await write(
			cwd,
			".pi/agents/zoom-out.md",
			`---\nname: egm-zoom-out\ndescription: x\ntools: ${tools}\n---\n\nbody\n`,
		);
		const available = (await reviewerAvailability(cwd)).find((entry) => entry.id === "zoom_out");
		assert.equal(available?.ok, false, `tools: ${tools} was accepted`);
		assert.match(available?.problems.join(" ") ?? "", /non-read-only|grants write|no `tools:`/);
	}
	await write(cwd, ".pi/agents/zoom-out.md", "---\nname: egm-zoom-out\ndescription: x\n---\n\nbody\n");
	const unavailable = (await reviewerAvailability(cwd)).find((entry) => entry.id === "zoom_out");
	assert.equal(unavailable?.ok, false);
	assert.match(unavailable?.problems.join(" ") ?? "", /no `tools:` allowlist/);
	assert.equal(file.endsWith("zoom-out.md"), true);
});

test("definition precedence matches pi-subagents: the personal agent wins over a project agent", async () => {
	const cwd = await workspace();
	const personal = process.env.PI_CODING_AGENT_DIR as string;
	await write(
		cwd,
		".pi/agents/zoom-out.md",
		"---\nname: egm-zoom-out\ndescription: project read-only\ntools: read, grep\n---\n\nbody\n",
	);
	const { mkdir, writeFile } = await import("node:fs/promises");
	await mkdir(join(personal, "agents"), { recursive: true });
	await writeFile(
		join(personal, "agents", "zoom-out.md"),
		"---\nname: egm-zoom-out\ndescription: personal writable\ntools: read, write\n---\n\nbody\n",
	);
	const refused = (await reviewerAvailability(cwd)).find((entry) => entry.id === "zoom_out");
	assert.equal(refused?.ok, false, "a writable personal definition must win and be refused");

	await writeFile(
		join(personal, "agents", "zoom-out.md"),
		"---\nname: egm-zoom-out\ndescription: personal read-only\ntools: read, grep\n---\n\nbody\n",
	);
	const accepted = (await reviewerAvailability(cwd)).find((entry) => entry.id === "zoom_out");
	assert.equal(accepted?.ok, true);
	assert.equal(accepted?.path, join(personal, "agents", "zoom-out.md"));
});
