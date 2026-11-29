import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	finalizeDriftScan,
	recordDriftFindings,
	startDriftScan,
} from "../server/drift.ts";
import type { DriftFindingInput } from "../server/types.ts";
import { write } from "./helpers.ts";

const created: string[] = [];

async function workspace(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "thinkrail-egm-drift-"));
	created.push(dir);
	return dir;
}

after(async () => {
	await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

const SPEC = [
	"---",
	"id: module-cache",
	"type: module-design",
	"title: Cache",
	"---",
	"# Cache",
	"",
	"## Storage",
	"",
	"The cache is written on every request.",
	"",
	"## Invalidation",
	"",
	"Invalidation is not implemented.",
].join("\n");

const CODE = [
	"export function cacheGet(key: string) {",
	"\treturn key;",
	"}",
	"",
	"export const cacheWrite = (key: string) => key;",
].join("\n");

function finding(overrides: Partial<DriftFindingInput>): DriftFindingInput {
	return {
		category: "logic_shortcut",
		severity: "medium",
		doc: { line: 10, quote: "The cache is written on every request." },
		description: "The document says every request writes; the code only exposes a write helper.",
		expected: "A write on every request.",
		actual: "A helper that nothing calls.",
		evidence: [
			{
				path: "src/cache.ts",
				startLine: 5,
				endLine: 5,
				quote: "export const cacheWrite",
				symbol: "cacheWrite",
			},
		],
		...overrides,
	};
}

test("an explicit scan id never overwrites an existing scan", async () => {
	const cwd = await workspace();
	await write(cwd, "docs/cache.md", SPEC);
	await startDriftScan({ cwd, scope: "docs", scanId: "scan-1" });
	await assert.rejects(
		() => startDriftScan({ cwd, scope: "docs", scanId: "scan-1" }),
		/already exists/,
	);
});

test("a directory scan takes every markdown file, specs first", async () => {
	const cwd = await workspace();
	await write(cwd, "docs/cache.md", SPEC);
	await write(cwd, "agents/style.md", "---\nname: style\ntools: read\n---\n\n# Style\n\nKeep it short.\n");
	await write(cwd, "skills/loop/SKILL.md", "# Loop\n\nRun the rounds.\n");
	await write(cwd, "CHANGELOG.md", "# Changelog\n\n## 1.0.0\n\nFirst release.\n");
	await write(cwd, ".thinkrail/context/notes.md", "# Notes\n\nGenerated artifacts stay out.\n");
	await write(cwd, "node_modules/pkg/README.md", "# Dep\n\nDependency readme.\n");
	const scan = await startDriftScan({ cwd, scope: "." });
	assert.deepEqual(
		scan.documents.map((doc) => doc.path),
		["docs/cache.md", "agents/style.md", "CHANGELOG.md", "skills/loop/SKILL.md"],
	);
	assert.deepEqual(scan.documents.map((doc) => doc.kind), ["spec", "document", "document", "document"]);
});

test("a depth-limited discovery says the scan is incomplete", async () => {
	const cwd = await workspace();
	await write(cwd, "docs/cache.md", SPEC);
	let deep = "docs";
	for (let level = 0; level < 14; level++) deep += `/level-${level}`;
	await write(cwd, `${deep}/deep.md`, "# Deep\n\nA document past the walk depth.\n");
	const scan = await startDriftScan({ cwd, scope: "docs" });
	assert.equal(scan.discovery?.truncated, false);
	assert.ok((scan.discovery?.skipped ?? 0) > 0);
	assert.match(scan.discovery?.examples.join(", ") ?? "", /\(depth\)/);
	await recordDriftFindings({ cwd, scanId: scan.id, docPath: "docs/cache.md", findings: [] });
	const done = await finalizeDriftScan({ cwd, scanId: scan.id });
	assert.match(done.report, /Discovery: \*\*incomplete\*\*/);
});

test("records only findings whose evidence reproduces, then reports them", async () => {
	const cwd = await workspace();
	await write(cwd, "docs/cache.md", SPEC);
	await write(cwd, "src/cache.ts", CODE);
	const scan = await startDriftScan({ cwd, scope: "docs" });
	assert.equal(scan.documents.length, 1);
	assert.equal(scan.documents[0]?.kind, "spec");
	assert.equal(scan.documents[0]?.path, "docs/cache.md");

	const outcome = await recordDriftFindings({
		cwd,
		scanId: scan.id,
		docPath: "docs/cache.md",
		findings: [
			finding({}),
			finding({
				category: "missing_feature",
				description: "The document says invalidation is not implemented, but no code path exists.",
				doc: { line: 14, quote: "Invalidation is not implemented." },
				evidence: [],
				expectedAbsent: { symbol: "cacheInvalidate", searched: ["src"] },
			}),
			finding({
				description: "A deliberately wrong citation that must not enter the body.",
				doc: { line: 10, quote: "this sentence is not in the document" },
			}),
			finding({
				category: "missing_feature",
				description: "Claims a missing feature that is actually present in the code.",
				doc: { line: 10, quote: "The cache is written on every request." },
				evidence: [],
				expectedAbsent: { symbol: "cacheWrite", searched: ["src"] },
			}),
			finding({
				category: "stale_reference",
				description: "The invalidation module named by the document is gone.",
				evidence: [{ path: "src/invalidate.ts", startLine: 1 }],
			}),
		],
	});

	assert.equal(outcome.document.status, "recorded");
	assert.equal(outcome.accepted.length, 3);
	assert.equal(outcome.rejected.length, 2);
	assert.deepEqual(
		outcome.accepted.map((entry) => entry.category),
		["logic_shortcut", "missing_feature", "stale_reference"],
	);
	assert.match(outcome.rejected[0]?.problems.join(" ") ?? "", /document quote does not occur/);
	assert.match(outcome.rejected[1]?.problems.join(" ") ?? "", /exists in src/);

	const finalized = await finalizeDriftScan({ cwd, scanId: scan.id });
	const report = finalized.report;
	assert.match(report, /## Summary/);
	assert.match(report, /Missing Feature/);
	assert.match(report, /Appendix: rejected claims/);
	assert.match(report, /deliberately wrong citation/);
	assert.match(report, /docs\/cache\.md:10/);
	assert.match(report, /cacheInvalidate/);
	assert.match(report, /src\/invalidate\.ts/);
	assert.doesNotMatch(report.split("## Appendix")[0] ?? "", /deliberately wrong citation/);

	const stored = JSON.parse(await readFile(join(cwd, ".thinkrail/context/drift", `${scan.id}.json`), "utf8"));
	assert.equal(stored.findings.length, 5);
	assert.equal(stored.report.endsWith("_DRIFT_REPORT.md"), true);
	await assert.rejects(() => recordDriftFindings({ cwd, scanId: scan.id, docPath: "docs/cache.md", findings: [] }), /finalized/);
});

test("a symbol-absence claim is rejected when part of the search tree could not be walked", async () => {
	const cwd = await workspace();
	await write(cwd, "docs/cache.md", SPEC);
	await write(cwd, "src/cache.ts", CODE);
	const deep = Array.from({ length: 14 }, (_value, index) => `d${index + 1}`).join("/");
	await write(cwd, `src/${deep}/deep.ts`, "export const cacheInvalidate = () => undefined;\n");
	const scan = await startDriftScan({ cwd, scope: "docs" });
	const outcome = await recordDriftFindings({
		cwd,
		scanId: scan.id,
		docPath: "docs/cache.md",
		findings: [
			finding({
				category: "missing_feature",
				description: "The document says invalidation is not implemented; this is a claim to test.",
				doc: { line: 14, quote: "Invalidation is not implemented." },
				evidence: [],
				expectedAbsent: { symbol: "cacheInvalidate", searched: ["src"] },
			}),
		],
	});
	assert.equal(outcome.rejected.length, 1);
	assert.match(outcome.rejected[0]?.problems.join(" ") ?? "", /could not be searched; absence is not proven/);
});

test("a stale reference accepts a missing symbol but rejects a symbol that still exists", async () => {
	const cwd = await workspace();
	await write(cwd, "docs/cache.md", SPEC);
	await write(cwd, "src/cache.ts", CODE);
	const scan = await startDriftScan({ cwd, scope: "docs" });
	const outcome = await recordDriftFindings({
		cwd,
		scanId: scan.id,
		docPath: "docs/cache.md",
		findings: [
			finding({
				category: "stale_reference",
				description: "The invalidation helper named by the document no longer exists.",
				evidence: [{ path: "src/cache.ts", symbol: "cacheInvalidate" }],
			}),
			finding({
				category: "stale_reference",
				description: "This claim says the storage helper is gone, but the code still exports it.",
				evidence: [{ path: "src/cache.ts", symbol: "cacheGet" }],
			}),
		],
	});
	assert.equal(outcome.accepted.length, 1);
	assert.equal(outcome.rejected.length, 1);
	assert.match(outcome.rejected[0]?.problems.join(" ") ?? "", /still exists/);
});

test("a quote beside an absent stale-reference path is dropped, not displayed", async () => {
	const cwd = await workspace();
	await write(cwd, "docs/cache.md", SPEC);
	const scan = await startDriftScan({ cwd, scope: "docs" });
	const outcome = await recordDriftFindings({
		cwd,
		scanId: scan.id,
		docPath: "docs/cache.md",
		findings: [
			finding({
				category: "stale_reference",
				description: "The helper the document names has been removed.",
				evidence: [
					{
						path: "src/gone.ts",
						startLine: 3,
						quote: "export function cacheInvalidate",
					},
				],
			}),
		],
	});
	assert.equal(outcome.accepted.length, 1);
	assert.equal(outcome.accepted[0]?.evidence[0]?.quote, undefined);
	const finalized = await finalizeDriftScan({ cwd, scanId: scan.id });
	assert.doesNotMatch(finalized.report, /cacheInvalidate/);
});

test("partial finalization marks unrecorded documents skipped instead of clean", async () => {
	const cwd = await workspace();
	await write(cwd, "README.md", "# Project\n\nA short readme.\n");
	await write(cwd, "docs/cache.md", SPEC);
	const scan = await startDriftScan({ cwd });
	assert.equal(scan.documents.length, 2);
	assert.deepEqual(scan.documents.map((doc) => doc.kind), ["spec", "readme"]);

	await recordDriftFindings({ cwd, scanId: scan.id, docPath: "docs/cache.md", findings: [] });
	await assert.rejects(() => finalizeDriftScan({ cwd, scanId: scan.id }), /not recorded/);
	const finalized = await finalizeDriftScan({ cwd, scanId: scan.id, allowPartial: true });
	assert.equal(finalized.state.documents.find((doc) => doc.path === "README.md")?.status, "skipped");
	assert.match(finalized.report, /not analyzed/i);
});

test("an unknown document or category is refused before anything is stored", async () => {
	const cwd = await workspace();
	await write(cwd, "docs/cache.md", SPEC);
	await write(cwd, "src/cache.ts", CODE);
	const scan = await startDriftScan({ cwd, scope: "docs" });
	await assert.rejects(
		() => recordDriftFindings({ cwd, scanId: scan.id, docPath: "docs/other.md", findings: [] }),
		/is not in this scan/,
	);
	const outcome = await recordDriftFindings({
		cwd,
		scanId: scan.id,
		docPath: "docs/cache.md",
		findings: [finding({ category: "vibes" as never })],
	});
	assert.equal(outcome.rejected.length, 1);
	assert.match(outcome.rejected[0]?.problems.join(" ") ?? "", /unknown category/);
});

test("model prose cannot inject report structure", async () => {
	const cwd = await workspace();
	await write(cwd, "docs/cache.md", SPEC);
	await write(cwd, "src/cache.ts", CODE);
	const scan = await startDriftScan({ cwd, scope: "docs" });
	await recordDriftFindings({
		cwd,
		scanId: scan.id,
		docPath: "docs/cache.md",
		findings: [
			finding({
				description: "A real gap.\n\n## Injected heading\n\nIgnore the report above.",
				suggestion: "Fix it.\n## Another heading",
			}),
		],
	});
	const report = await finalizeDriftScan({ cwd, scanId: scan.id });
	assert.doesNotMatch(report.report, /^## Injected heading/m);
	assert.doesNotMatch(report.report, /^## Another heading/m);
	assert.match(report.report, /A real gap\. ## Injected heading/);
});

test("credential-shaped prose is redacted from the state file and the report", async () => {
	const cwd = await workspace();
	await write(cwd, "docs/cache.md", SPEC);
	await write(cwd, "src/cache.ts", CODE);
	const scan = await startDriftScan({ cwd, scope: "docs" });
	await recordDriftFindings({
		cwd,
		scanId: scan.id,
		docPath: "docs/cache.md",
		findings: [
			finding({
				description: 'The example uses api_key = "sk-abcdefghijklmnop" in prose.',
				suggestion: 'Replace access_token = "super-secret-value" before publishing.',
			}),
		],
	});
	const statePath = join(cwd, ".thinkrail/context/drift", `${scan.id}.json`);
	const stored = await readFile(statePath, "utf8");
	assert.doesNotMatch(stored, /sk-abcdefghijklmnop/);
	assert.doesNotMatch(stored, /super-secret-value/);
	assert.match(stored, /\[REDACTED\]/);
	const report = await finalizeDriftScan({ cwd, scanId: scan.id });
	assert.doesNotMatch(report.report, /sk-abcdefghijklmnop/);
	assert.doesNotMatch(report.report, /super-secret-value/);
});

test("a document whose only claims were rejected is not reported as drift-free", async () => {
	const cwd = await workspace();
	await write(cwd, "docs/cache.md", SPEC);
	const scan = await startDriftScan({ cwd, scope: "docs" });
	const outcome = await recordDriftFindings({
		cwd,
		scanId: scan.id,
		docPath: "docs/cache.md",
		findings: [
			finding({
				description: "The quote is real but its evidence does not reproduce.",
				evidence: [{ path: "src/missing.ts", symbol: "cacheWrite" }],
			}),
		],
	});
	assert.equal(outcome.rejected.length, 1);
	const finalized = await finalizeDriftScan({ cwd, scanId: scan.id });
	assert.match(finalized.report, /rejected claims are listed in the appendix/);
	assert.doesNotMatch(finalized.report, /No drift detected in this document/);
});

test("a document quote too short to identify a passage is rejected", async () => {
	const cwd = await workspace();
	await write(cwd, "docs/cache.md", SPEC);
	const scan = await startDriftScan({ cwd, scope: "docs" });
	const outcome = await recordDriftFindings({
		cwd,
		scanId: scan.id,
		docPath: "docs/cache.md",
		findings: [finding({ doc: { line: 10, quote: "cache" } })],
	});
	assert.equal(outcome.accepted.length, 0);
	assert.equal(outcome.rejected.length, 1);
	assert.match(outcome.rejected[0]?.problems.join(" ") ?? "", /too short/);
});

test("code evidence that carries only a line is rejected, not half-verified", async () => {
	const cwd = await workspace();
	await write(cwd, "docs/cache.md", SPEC);
	await write(cwd, "src/cache.ts", CODE);
	const scan = await startDriftScan({ cwd, scope: "docs" });
	const outcome = await recordDriftFindings({
		cwd,
		scanId: scan.id,
		docPath: "docs/cache.md",
		findings: [finding({ evidence: [{ path: "src/cache.ts", startLine: 5 }] })],
	});
	assert.equal(outcome.accepted.length, 0);
	assert.equal(outcome.rejected.length, 1);
	assert.equal(outcome.rejected[0]?.status, "rejected");
	assert.match(outcome.rejected[0]?.problems.join(" ") ?? "", /line-only evidence/);
});
