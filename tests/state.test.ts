import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import {
	artifactsRoot,
	assertRunId,
	driftStatePath,
	latestReviewState,
	listReviewRuns,
	loadReviewState,
	newRunId,
	reviewRoot,
	runDir,
	saveReviewState,
} from "../server/state.ts";
import { SecurityError } from "../server/security.ts";
import type { ReviewState } from "../server/types.ts";

const created: string[] = [];

async function workspace(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "thinkrail-egm-state-"));
	created.push(dir);
	return dir;
}

after(async () => {
	await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

function state(id: string, target: string): ReviewState {
	return {
		schemaVersion: 1,
		kind: "review",
		id,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		mode: "interactive",
		target: { path: target, absPath: `/tmp/${target}`, hash: "abc", lines: 10 },
		semanticTarget: "full file",
		range: { startLine: 1, endLine: 10 },
		context: [],
		stages: [],
		currentStage: 0,
		checkpoint: null,
		paused: true,
		rounds: [],
		findings: [],
		history: [],
	};
}

test("run ids are a single safe path segment", () => {
	assert.equal(assertRunId("20260101T000000Z-design-md"), "20260101T000000Z-design-md");
	for (const bad of ["../escape", "a/b", ".hidden", "", "x".repeat(161)]) {
		assert.throws(() => assertRunId(bad), SecurityError);
	}
	assert.match(newRunId("docs/My Design.md"), /^\d{8}T\d{6}Z-docs-my-design$/);
	assert.equal(runDir("/w", ".thinkrail/context", "run-1"), resolve("/w/.thinkrail/context/goldfish/run-1"));
	assert.equal(reviewRoot("/w"), resolve("/w/.thinkrail/context/goldfish"));
	assert.equal(artifactsRoot("/w"), resolve("/w/.thinkrail/context"));
});

test("state round-trips through the run directory and lists as the newest", async () => {
	const cwd = await workspace();
	const dir = runDir(cwd, ".thinkrail/context", "run-a");
	await saveReviewState(dir, state("run-a", "a.md"));
	const loaded = await loadReviewState(cwd, ".thinkrail/context", "run-a");
	assert.equal(loaded.state.target.path, "a.md");

	const list = await listReviewRuns(cwd, ".thinkrail/context");
	assert.deepEqual(list.map((entry) => entry.id), ["run-a"]);
	const latest = await latestReviewState(cwd, ".thinkrail/context");
	assert.equal(latest?.state.id, "run-a");
	assert.equal(await latestReviewState(cwd, ".thinkrail/context-missing"), undefined);
});

test("an unreadable or foreign state file is an error, not a silent empty run", async () => {
	const cwd = await workspace();
	const { mkdir, writeFile } = await import("node:fs/promises");
	const dir = runDir(cwd, ".thinkrail/context", "bad");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "state.json"), '{"schemaVersion":1,"kind":"drift","id":"bad"}\n');
	await assert.rejects(() => loadReviewState(cwd, ".thinkrail/context", "bad"), /unreadable or unsupported/);
});

test("drift state path stays inside the artifacts folder", () => {
	const cwd = "/w";
	assert.equal(
		driftStatePath(cwd, ".thinkrail/context", "scan-1"),
		resolve("/w/.thinkrail/context/drift/scan-1.json"),
	);
	assert.throws(() => driftStatePath(cwd, ".thinkrail/context", "../scan"), SecurityError);
});
