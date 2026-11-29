import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { runRound, startReview } from "../server/review.ts";
import { renderConsolidatedReport } from "../server/reports.ts";
import { advanceStage, resolveFinding } from "../server/stage.ts";
import { jsonBlock, installAgents, reviewerExecute, write } from "./helpers.ts";

const created: string[] = [];

async function workspace(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "thinkrail-egm-review-"));
	created.push(dir);
	return dir;
}

after(async () => {
	await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

const DOC = [
	"# Cache design",
	"",
	"## Overview",
	"",
	"A small cache.",
	"",
	"## Behaviour",
	"",
	"The cache is written on every request.",
].join("\n");

async function setup(): Promise<{ cwd: string; runId: string }> {
	const cwd = await workspace();
	await installAgents(cwd);
	await write(cwd, "README.md", "# Cache project\n\nWe need a cache.\n");
	await write(cwd, "docs/cache.md", DOC);
	const started = await startReview({
		cwd,
		target: "docs/cache.md",
		context: ["README.md"],
		stages: ["1"],
	});
	return { cwd, runId: started.state.id };
}

const CLEAN = (_agent: string) =>
	jsonBlock({ noFindings: true, summary: "Nothing material in this document.", findings: [] });

test("two consecutive clean rounds converge, and the stage can be finalized", async () => {
	const { cwd, runId } = await setup();
	const { execute, calls } = reviewerExecute(CLEAN);

	const first = await runRound({ cwd, runId, execute, tools: ["Agent"], concurrency: 2 });
	assert.equal(first.record.clean, true);
	assert.equal(first.record.converged, false);
	assert.equal(first.state.checkpoint?.kind, "round_complete");
	assert.equal(calls.length, 2);
	assert.deepEqual(calls.map((call) => call.agent).sort(), ["egm-inventive-catalyst", "egm-zoom-out"]);
	assert.deepEqual(first.state.stages.filter((stage) => stage.status !== "skipped").map((stage) => stage.id), [
		"initial_zoom_out",
	]);
	assert.equal(first.briefs.length, 2);

	await assert.rejects(
		() => runRound({ cwd, runId, execute, tools: ["Agent"] }),
		/run is paused at a checkpoint/,
	);
	const second = await runRound({ cwd, runId, execute, tools: ["Agent"], resume: true });
	assert.equal(second.record.clean, true);
	assert.equal(second.record.converged, true);
	assert.equal(second.state.checkpoint?.kind, "converged");

	const done = await advanceStage({ cwd, runId, decision: "proceed", reason: "two clean rounds" });
	assert.equal(done.state.stages[0]?.status, "done");
	assert.equal(done.state.currentStage, 5);
	assert.match(done.report ?? "", /EGM Review Report/);
	assert.match(done.report ?? "", /\*\*Finalized\.\*\*/);
	assert.doesNotMatch(done.report ?? "", /Not finalized/);
	const stored = await readFile(join(cwd, ".thinkrail/context/goldfish", runId, "state.json"), "utf8");
	assert.match(stored, /"converged": true/);
});

test("a concluded run cannot be reopened by starting a skipped stage", async () => {
	const cwd = await workspace();
	await installAgents(cwd);
	await write(cwd, "docs/cache.md", DOC);
	const started = await startReview({ cwd, target: "docs/cache.md", stages: ["1", "2"] });
	const concluded = await advanceStage({ cwd, runId: started.state.id, decision: "conclude" });
	assert.equal(concluded.state.currentStage, 5);
	assert.equal(concluded.state.stages[1]?.status, "skipped");
	await assert.rejects(
		() => advanceStage({ cwd, runId: started.state.id, decision: "start", stage: "2" }),
		/finalized/,
	);
	await assert.rejects(
		() =>
			resolveFinding({
				cwd,
				runId: started.state.id,
				findingId: "zoom_out-r1-1",
				action: "decline",
				reason: "the ledger is closed",
			}),
		/finalized/,
	);
});

test("editing a clean document restarts the clean-round count", async () => {
	const { cwd, runId } = await setup();
	const { execute } = reviewerExecute(CLEAN);

	const first = await runRound({ cwd, runId, execute, tools: ["Agent"] });
	assert.equal(first.record.clean, true);
	assert.equal(first.record.converged, false);

	await write(cwd, "docs/cache.md", `${DOC}\n\nThe cache has no size limit.\n`);
	const second = await runRound({ cwd, runId, execute, tools: ["Agent"], resume: true });
	assert.equal(second.record.clean, true);
	assert.equal(second.record.converged, false, "the prior clean round reviewed different text");
	assert.equal(second.state.checkpoint?.kind, "round_complete");

	const third = await runRound({ cwd, runId, execute, tools: ["Agent"], resume: true });
	assert.equal(third.record.clean, true);
	assert.equal(third.record.converged, true);
});

test("a stage cannot be closed after the document changed since its clean round", async () => {
	const { cwd, runId } = await setup();
	const { execute } = reviewerExecute(CLEAN);

	await runRound({ cwd, runId, execute, tools: ["Agent"] });
	await runRound({ cwd, runId, execute, tools: ["Agent"], resume: true });

	await write(cwd, "docs/cache.md", `${DOC}\n\nA late edit.\n`);
	await assert.rejects(
		() => advanceStage({ cwd, runId, decision: "proceed", reason: "closing the old text" }),
		/changed after its clean round/,
	);

	const again = await runRound({ cwd, runId, execute, tools: ["Agent"], resume: true });
	assert.equal(again.record.converged, false);
	await runRound({ cwd, runId, execute, tools: ["Agent"], resume: true });
	const done = await advanceStage({ cwd, runId, decision: "proceed", reason: "the current text is clean" });
	assert.equal(done.state.stages[0]?.status, "done");
});

test("an applied fix that reappears triggers churn instead of a quiet pass", async () => {
	const { cwd, runId } = await setup();
	const finding = {
		severity: "Major",
		title: "The cache behaviour is asserted without a rule",
		description: "No eviction or size limit is described.",
		suggestion: "Name the bound and the eviction rule.",
		scope: { startLine: 9, quote: "The cache is written on every request." },
	};
	const { execute } = reviewerExecute(jsonBlock({ findings: [finding] }));
	const first = await runRound({ cwd, runId, execute, tools: ["Agent"], concurrency: 2 });
	assert.equal(first.record.clean, false, JSON.stringify({ results: first.record.results, findings: first.state.findings }));
	assert.equal(first.record.openMajor, 1, JSON.stringify({ results: first.record.results, findings: first.state.findings }));
	const id = first.state.findings[0]?.id ?? "";
	assert.match(id, /^zoom_out-r1-\d+$/);

	await resolveFinding({
		cwd,
		runId,
		findingId: id,
		action: "propose_fix",
		reason: "The bound belongs in the behaviour section.",
		proposedEdit: "Add a size bound and the eviction rule.",
		approved: true,
		applied: true,
	});

	const recurring = reviewerExecute(
		jsonBlock({
			findings: [
				{
					...finding,
					title: "Cache growth has no stated bound",
					description: "The behaviour section still gives no cap.",
				},
			],
		}),
	);
	const second = await runRound({ cwd, runId, execute: recurring.execute, tools: ["Agent"], resume: true });
	assert.equal(second.record.churn, true);
	assert.equal(second.state.checkpoint?.kind, "churn");
	assert.match(second.state.checkpoint?.reason ?? "", /overlap a fix applied/);
});

test("churn stops convergence even when every open finding is Minor", async () => {
	const { cwd, runId } = await setup();
	const minor = {
		severity: "Minor",
		title: "The cache behaviour is asserted without a rule",
		description: "No eviction or size limit is described.",
		scope: { startLine: 9, quote: "The cache is written on every request." },
	};
	const first = await runRound({
		cwd,
		runId,
		execute: reviewerExecute(jsonBlock({ findings: [minor] })).execute,
		tools: ["Agent"],
	});
	// Minor findings do not block a clean round; the first round is clean once.
	assert.equal(first.record.clean, true);
	const clean = reviewerExecute(CLEAN);
	const second = await runRound({ cwd, runId, execute: clean.execute, tools: ["Agent"], resume: true });
	assert.equal(second.record.converged, true);

	const id = second.state.findings[0]?.id ?? "";
	await resolveFinding({
		cwd,
		runId,
		findingId: id,
		action: "propose_fix",
		reason: "The bound belongs in the behaviour section.",
		proposedEdit: "Add a size bound and the eviction rule.",
		approved: true,
		applied: true,
	});

	const recurring = reviewerExecute(
		jsonBlock({
			findings: [
				{
					...minor,
					title: "The cache section omits its memory bound",
					description: "The behaviour section still gives no cap.",
				},
			],
		}),
	);
	const third = await runRound({ cwd, runId, execute: recurring.execute, tools: ["Agent"], resume: true });
	assert.equal(third.record.clean, true, "only a new Minor finding is open");
	assert.equal(third.record.churn, true);
	assert.equal(third.record.converged, false, "a fix that did not take prevents a clean pass");
	assert.equal(third.state.checkpoint?.kind, "churn");
});

test("a finding whose quote and heading both moved makes the next round not clean", async () => {
	const { cwd, runId } = await setup();
	const finding = {
		severity: "Major",
		title: "The cache behaviour is asserted without a rule",
		description: "No eviction or size limit is described.",
		scope: { startLine: 9, quote: "The cache is written on every request." },
	};
	const first = reviewerExecute(jsonBlock({ findings: [finding] }));
	const one = await runRound({ cwd, runId, execute: first.execute, tools: ["Agent"] });
	assert.equal(one.record.stale ?? 0, 0);

	// Both the quote and the heading disappear, so relocation has nothing to follow.
	await write(cwd, "docs/cache.md", "# Cache design\n\n## Storage\n\nThe cache has a 10 MB bound.\n");
	const clean = reviewerExecute(CLEAN);
	const second = await runRound({ cwd, runId, execute: clean.execute, tools: ["Agent"], resume: true });
	assert.equal(second.record.stale, 1);
	assert.equal(second.record.clean, false);
	assert.equal(second.record.converged, false);
	assert.equal(second.state.checkpoint?.kind, "round_complete");
	assert.match(second.state.checkpoint?.reason ?? "", /could not be relocated/);
	assert.match(second.report, /Stale: 1/);

	const listed = await advanceStage({ cwd, runId, decision: "resolve" });
	assert.equal(listed.open?.length, 1);
	assert.equal(listed.open?.[0]?.stale, true);
});

test("accepting an incomplete stage requires the user's reason", async () => {
	const { cwd, runId } = await setup();
	const { execute } = reviewerExecute(
		jsonBlock({
			findings: [
				{
					severity: "Major",
					title: "Still open",
					description: "The document is not ready.",
					scope: { startLine: 9, quote: "The cache is written on every request." },
				},
			],
		}),
	);
	await runRound({ cwd, runId, execute, tools: ["Agent"] });
	await assert.rejects(
		() => advanceStage({ cwd, runId, decision: "accept_incomplete" }),
		/reason of at least 10 characters/,
	);
	const accepted = await advanceStage({
		cwd,
		runId,
		decision: "accept_incomplete",
		reason: "The team accepts the remaining draft risk for now.",
	});
	assert.equal(accepted.state.stages[0]?.status, "done");
	assert.match(accepted.report ?? "", /remaining draft risk/);
});

test("a stage stops at its five-round cap and refuses a sixth round", async () => {
	const cwd = await workspace();
	await installAgents(cwd);
	await write(cwd, "README.md", "# P\n\nContext.\n");
	await write(cwd, "docs/plan.md", DOC);
	const started = await startReview({
		cwd,
		target: "docs/plan.md",
		context: ["README.md"],
		stages: ["2"],
	});
	const { execute } = reviewerExecute(
		jsonBlock({
			findings: [
				{
					severity: "Major",
					title: "The reader cannot tell what is cached",
					description: "The term cache is never defined.",
					scope: { startLine: 5, quote: "A small cache." },
				},
			],
		}),
	);
	let round;
	for (let i = 0; i < 5; i++) {
		round = await runRound({
			cwd,
			runId: started.state.id,
			execute,
			tools: ["Agent"],
			resume: i > 0,
		});
	}
	assert.equal(round?.record.capReached, true);
	assert.equal(round?.state.checkpoint?.kind, "cap");
	await assert.rejects(
		() => runRound({ cwd, runId: started.state.id, execute, tools: ["Agent"], resume: true }),
		/already used its 5 rounds/,
	);
});

test("a reviewer that returns prose without the contract makes the round not clean", async () => {
	const { cwd, runId } = await setup();
	const { execute } = reviewerExecute((agent) =>
		agent === "egm-zoom-out" ? "I think it is fine." : (CLEAN(agent) as string),
	);
	const round = await runRound({ cwd, runId, execute, tools: ["Agent"], concurrency: 2 });
	assert.equal(round.record.clean, false);
	assert.deepEqual(round.record.notRun, []);
	assert.deepEqual(round.record.unstructured, ["zoom_out"]);
	assert.equal(round.record.results.find((result) => result.reviewer === "zoom_out")?.status, "unstructured");
});

test("a reviewer-subset override cannot make a stage clean", async () => {
	const { cwd, runId } = await setup();
	const { execute } = reviewerExecute(CLEAN);
	const round = await runRound({
		cwd,
		runId,
		reviewers: ["zoom_out"],
		execute,
		tools: ["Agent"],
	});
	assert.equal(round.record.clean, false);
	assert.deepEqual(round.record.notRun, ["inventive_catalyst"]);
	assert.match(round.report, /inventive_catalyst/);
});

test("a failed reviewer is recorded and does not count as clean", async () => {
	const { cwd, runId } = await setup();
	const { execute } = reviewerExecute(() => ({ text: "network down", isError: true }));
	const round = await runRound({ cwd, runId, execute, tools: ["Agent"], concurrency: 2, timeoutSeconds: 60 });
	assert.equal(round.record.clean, false);
	assert.equal(round.record.notRun.length, 2);
	assert.ok(round.record.results.every((result) => result.status === "failed"));
	assert.match(round.report, /failed/i);
});

test("starting twice never replaces an existing run", async () => {
	const { cwd, runId } = await setup();
	await assert.rejects(
		() => startReview({ cwd, target: "docs/cache.md", stages: ["1"], runId }),
		/already exists/,
	);
	const second = await startReview({ cwd, target: "docs/cache.md", stages: ["1"] });
	assert.notEqual(second.state.id, runId);
	// The auto id is stamped to the second; a same-second collision gains a suffix,
	// while a later start gets a fresh stamp. Both are safe, so assert neither is reused.
	assert.match(second.state.id, /^\d{8}T\d{6}Z-docs-cache(?:-\d+)?$/);
});

test("an aborted round does not retry the reviewer", async () => {
	const cwd = await workspace();
	await installAgents(cwd);
	await write(cwd, "docs/design.md", DOC);
	const started = await startReview({ cwd, target: "docs/design.md" });
	let calls = 0;
	const controller = new AbortController();
	controller.abort();
	const execute = async () => {
		calls++;
		throw new Error("aborted");
	};
	const outcome = await runRound({
		cwd,
		runId: started.state.id,
		execute,
		tools: ["Agent"],
		signal: controller.signal,
	});
	assert.equal(calls, 2, "one attempt per reviewer, no retry");
	assert.ok(outcome.record.results.every((result) => result.status !== "completed"));
});

test("an approved fix can be marked applied without repeating its reason and edit", async () => {
	const { cwd, runId } = await setup();
	const { execute } = reviewerExecute(
		jsonBlock({
			findings: [
				{
					severity: "Blocker",
					title: "The cache has no bound",
					description: "It grows without limit.",
					scope: { startLine: 9, quote: "The cache is written on every request." },
				},
			],
		}),
	);
	const round = await runRound({ cwd, runId, execute, tools: ["Agent"], concurrency: 2 });
	const findingId = round.state.findings[0]?.id ?? "";
	await assert.rejects(
		() =>
			resolveFinding({
				cwd,
				runId,
				findingId,
				action: "propose_fix",
				proposedEdit: "Add a maximum size and an eviction rule.",
				approved: true,
			}),
		/reason of at least 10 characters/,
	);
	const proposed = await resolveFinding({
		cwd,
		runId,
		findingId,
		action: "propose_fix",
		reason: "The bound belongs in the behaviour section.",
		proposedEdit: "Add a maximum size and an eviction rule.",
		approved: true,
	});
	assert.equal(proposed.finding.resolution?.applied, false);
	assert.equal(proposed.finding.status, "open");
	assert.equal(proposed.open, 1);
	await assert.rejects(
		() =>
			resolveFinding({
				cwd,
				runId,
				findingId,
				action: "propose_fix",
				applied: true,
				proposedEdit: "Replace the cache with a Map.",
			}),
		/reuses the approved proposal/,
	);
	const applied = await resolveFinding({
		cwd,
		runId,
		findingId,
		action: "propose_fix",
		applied: true,
	});
	assert.equal(applied.finding.resolution?.applied, true);
	assert.equal(applied.finding.resolution?.approved, true);
	assert.equal(applied.finding.resolution?.reason, "The bound belongs in the behaviour section.");
	assert.equal(applied.finding.resolution?.proposedEdit, "Add a maximum size and an eviction rule.");
	assert.equal(applied.open, 0);
});

test("an escalated finding is surfaced ahead of open severity", async () => {
	const { cwd, runId } = await setup();
	const blocker = {
		severity: "Blocker",
		title: "The document promises invalidation it never defines",
		description: "Nothing in the design describes when a cached entry stops being valid.",
		scope: { startLine: 5, quote: "A small cache." },
	};
	const minor = {
		severity: "Minor",
		title: "The behaviour section has no size bound",
		description: "No eviction or size limit is described.",
		scope: { startLine: 9, quote: "The cache is written on every request." },
	};
	const first = await runRound({
		cwd,
		runId,
		execute: reviewerExecute((agent) =>
			jsonBlock({ findings: [agent === "egm-zoom-out" ? blocker : minor] }),
		).execute,
		tools: ["Agent"],
		concurrency: 1,
	});
	const escalated = first.state.findings.find((finding) => finding.severity === "Minor");
	const open = first.state.findings.find((finding) => finding.severity === "Blocker");
	assert.ok(escalated && open);
	await resolveFinding({
		cwd,
		runId,
		findingId: escalated.id,
		action: "escalate",
		reason: "The bound is a product decision, not a documentation fix.",
	});

	const second = await runRound({
		cwd,
		runId,
		execute: reviewerExecute(CLEAN).execute,
		tools: ["Agent"],
		resume: true,
	});
	const roundReport = await readFile(
		join(cwd, ".thinkrail/context/goldfish", runId, "round-2_review.md"),
		"utf8",
	);
	const openTable = roundReport.split("## Open findings")[1] ?? "";
	assert.ok(openTable.includes(`\`${escalated.id}\``), openTable);
	assert.ok(openTable.includes(`\`${open.id}\``), openTable);
	assert.ok(
		openTable.indexOf(`\`${escalated.id}\``) < openTable.indexOf(`\`${open.id}\``),
		"the escalated Minor leads the open findings table",
	);

	const consolidated = renderConsolidatedReport(second.state);
	const escalatedAt = consolidated.indexOf("## Escalated (awaiting your decision)");
	const blockersAt = consolidated.indexOf("## Blockers");
	assert.ok(escalatedAt >= 0, consolidated);
	assert.ok(escalatedAt < blockersAt, "escalations lead the consolidated report");
	assert.ok(consolidated.slice(escalatedAt, blockersAt).includes(`\`${escalated.id}\``));
	assert.doesNotMatch(consolidated, /## Minor findings/);
});
