import assert from "node:assert/strict";
import { test } from "node:test";
import { findingTable } from "../server/reports.ts";
import {
	mergeFindings,
	parseReviewerOutput,
	scopeLabel,
	severityRank,
} from "../server/findings.ts";
import type { Finding, LineRange } from "../server/types.ts";
import { jsonBlock } from "./helpers.ts";

const TEXT = [
	"# Plan",
	"",
	"## Storage",
	"",
	"The cache lives in SQLite and is written on every request.",
	"",
	"## Errors",
	"",
	"Errors are retried three times.",
].join("\n");
const range: LineRange = { startLine: 1, endLine: 9 };
const context = { reviewer: "design", round: 1, text: TEXT, range };

test("parses the fenced JSON contract and maps Nit to Minor", () => {
	const output = `Some prose.\n\n\`\`\`json\n${JSON.stringify({
		summary: "read it",
		findings: [
			{
				severity: "Nit",
				title: "Retry count has no source",
				description: "Three is asserted without a link.",
				rationale: "An implementer cannot tell if it is a cap or a default.",
				suggestion: "Cite the retry policy.",
				scope: { startLine: 9, quote: "Errors are retried three times." },
			},
		],
	})}\n\`\`\``;
	const parsed = parseReviewerOutput(output, context);
	assert.equal(parsed.structured, true);
	assert.equal(parsed.findings.length, 1);
	assert.equal(parsed.findings[0]?.severity, "Minor");
	assert.equal(parsed.findings[0]?.sourceSeverity, "Nit");
	assert.equal(parsed.findings[0]?.scope.heading, "Errors");
	assert.equal(parsed.findings[0]?.scope.startLine, 9);
});

test("drops a quote that does not occur in the reviewed text", () => {
	const output = jsonBlock({
		findings: [
			{
				severity: "Major",
				title: "Retry policy is unsourced",
				description: "No policy is cited.",
				scope: { startLine: 9, quote: "Errors are retried five times." },
			},
		],
	});
	const parsed = parseReviewerOutput(output, context);
	assert.equal(parsed.findings.length, 1);
	assert.equal(parsed.findings[0]?.scope.quote, undefined);
	assert.equal(parsed.findings[0]?.scope.startLine, 9);
});

test("a verbatim quote outside the cited range moves the finding to the quote", () => {
	const output = jsonBlock({
		findings: [
			{
				severity: "Major",
				title: "Retry policy is unsourced",
				description: "No policy is cited.",
				scope: { startLine: 5, quote: "Errors are retried three times." },
			},
		],
	});
	const parsed = parseReviewerOutput(output, context);
	assert.equal(parsed.findings.length, 1);
	assert.equal(parsed.findings[0]?.scope.startLine, 9);
	assert.equal(parsed.findings[0]?.scope.heading, "Errors");
});

test("an empty JSON array is a clean no-findings result", () => {
	const parsed = parseReviewerOutput("```json\n[]\n```", context);
	assert.equal(parsed.findings.length, 0);
	assert.equal(parsed.structured, true);
	assert.equal(parsed.noFindings, true);
});

test("an empty findings array without the flag is still a clean result", () => {
	const parsed = parseReviewerOutput('```json\n{"findings": []}\n```', context);
	assert.equal(parsed.findings.length, 0);
	assert.equal(parsed.noFindings, true);
	assert.equal(parsed.structured, true);
});

test("accepts an explicit no-findings statement without inventing findings", () => {
	const parsed = parseReviewerOutput(
		`I read the whole plan and cross-checked the storage section.\n\n\`\`\`json\n{"noFindings": true, "findings": []}\n\`\`\``,
		context,
	);
	assert.equal(parsed.findings.length, 0);
	assert.equal(parsed.noFindings, true);
	assert.equal(parsed.structured, true);
});

test("a claimed heading and a too-short quote are not treated as evidence", () => {
	const output = jsonBlock({
		findings: [
			{
				severity: "Major",
				title: "Retry policy is unsourced",
				description: "No policy is cited.",
				scope: { startLine: 50, endLine: 60, heading: "Imaginary section", quote: "three" },
			},
		],
	});
	const parsed = parseReviewerOutput(output, context);
	assert.equal(parsed.findings.length, 1);
	assert.equal(parsed.findings[0]?.scope.heading, "Errors");
	assert.equal(parsed.findings[0]?.scope.quote, undefined);
	assert.equal(parsed.findings[0]?.scope.startLine, 9);
	assert.equal(parsed.findings[0]?.scope.endLine, 9);
});

test("does not call prose structured", () => {
	const parsed = parseReviewerOutput(
		"### Major: storage\n\nScope: line 5\n\nThe cache is written on every request.",
		context,
	);
	assert.equal(parsed.findings.length, 1);
	assert.equal(parsed.findings[0]?.severity, "Major");
	assert.equal(parsed.structured, false);
});

test("falls back to severity-prefixed markdown headings", () => {
	const output = [
		"### Blocker: Missing failure mode",
		"",
		"Scope: lines 8-9",
		'Quote: "Errors are retried three times."',
		"Description: There is no terminal failure path.",
		"Suggestion: Name the give-up condition.",
	].join("\n");
	const parsed = parseReviewerOutput(output, context);
	assert.equal(parsed.structured, false);
	assert.equal(parsed.findings.length, 1);
	assert.equal(parsed.findings[0]?.severity, "Blocker");
	assert.equal(parsed.findings[0]?.title, "Missing failure mode");
	assert.equal(parsed.findings[0]?.scope.startLine, 8);
	assert.equal(parsed.findings[0]?.scope.endLine, 9);
	assert.match(parsed.findings[0]?.description ?? "", /terminal failure/);
});

test("merges the same issue from two reviewers instead of duplicating it", () => {
	const findings: Finding[] = [];
	const first = parseReviewerOutput(
		`\`\`\`json\n{"findings":[{"severity":"Major","title":"Retry count has no source","description":"Three is asserted.","scope":{"startLine":9,"quote":"Errors are retried three times."}}]}\n\`\`\``,
		context,
	).findings;
	const second = parseReviewerOutput(
		`\`\`\`json\n{"findings":[{"severity":"Blocker","title":"Retry count is unsourced","description":"No policy is cited.","scope":{"startLine":9,"quote":"Errors are retried three times."}}]}\n\`\`\``,
		{ ...context, reviewer: "comprehension" },
	).findings;
	const a = mergeFindings(findings, first, {
		reviewer: "design",
		round: 1,
		targetText: TEXT,
		range,
	});
	assert.equal(a.newFindingIds.length, 1);
	const b = mergeFindings(findings, second, {
		reviewer: "comprehension",
		round: 1,
		targetText: TEXT,
		range,
	});
	assert.equal(b.newFindingIds.length, 0);
	assert.equal(findings.length, 1);
	assert.deepEqual(findings[0]?.alsoReportedBy, ["comprehension"]);
	assert.equal(findings[0]?.severity, "Blocker");
	assert.equal(findings[0]?.occurrences, 2);
});

test("a fix applied in the previous round is reopened, not settled", () => {
	const findings: Finding[] = [
		{
			id: "GF-1",
			reviewer: "design",
			round: 1,
			severity: "Major",
			status: "resolved",
			title: "Retry count has no source",
			description: "Three is asserted.",
			scope: { startLine: 9, endLine: 9, quote: "Errors are retried three times." },
			occurrences: 1,
			alsoReportedBy: [],
			firstRound: 1,
			lastRound: 1,
			aliases: [],
			resolution: {
				action: "propose_fix",
				reason: "The policy should be cited.",
				proposedEdit: "Link the retry policy.",
				approved: true,
				applied: true,
				appliedRound: 1,
				decidedAt: new Date().toISOString(),
			},
		},
	];
	const parsed = parseReviewerOutput(
		`\`\`\`json\n{"findings":[{"severity":"Major","title":"Retry count still has no source","description":"The link is still missing.","scope":{"startLine":9,"quote":"Errors are retried three times."}}]}\n\`\`\``,
		context,
	).findings;
	const merged = mergeFindings(findings, parsed, {
		reviewer: "design",
		round: 2,
		targetText: TEXT,
		range,
	});
	assert.deepEqual(merged.reopenedIds, ["GF-1"]);
	assert.equal(findings[0]?.status, "open");
	assert.equal(findings[0]?.occurrences, 2);
});

test("finding identity is title plus overlapping scope", () => {
	const a: Finding = {
		id: "GF-1",
		reviewer: "design",
		round: 1,
		severity: "Major",
		status: "open",
		title: "Retry count has no source",
		description: "x",
		scope: { startLine: 9, endLine: 9 },
		occurrences: 1,
		alsoReportedBy: [],
		firstRound: 1,
		lastRound: 1,
		aliases: [],
	};
	assert.equal(severityRank("Blocker") < severityRank("Minor"), true);
	assert.match(scopeLabel(a), /line 9/);
});

test("a clean claim contradicted by prose is not a clean round", () => {
	const clean = parseReviewerOutput(jsonBlock({ noFindings: true, findings: [] }), context);
	assert.equal(clean.noFindings, true);
	const plain = parseReviewerOutput("No material findings. The design is clear.", context);
	assert.equal(plain.noFindings, true);
	const contradicted = parseReviewerOutput(
		"The design looks good, but the retry loop has no bound and the cache can grow forever.",
		context,
	);
	const negated = parseReviewerOutput(
		"This is not a clean round: the cache has no bound and the retry loop can grow forever.",
		context,
	);
	assert.equal(negated.noFindings, false);
	assert.equal(contradicted.noFindings, false);
	assert.equal(contradicted.findings.length, 0);
});

test("report tables redact credential-shaped finding titles", () => {
	const finding: Finding = {
		id: "design-r1-1",
		reviewer: "design",
		round: 1,
		severity: "Major",
		title: "Hardcoded api_key = sk-abcdefghijklmnop in config",
		description: "The document embeds a credential.",
		scope: { startLine: 1, endLine: 1 },
		status: "open",
		firstRound: 1,
		lastRound: 1,
		occurrences: 1,
		aliases: [],
		alsoReportedBy: [],
	};
	const table = findingTable([finding], false);
	assert.doesNotMatch(table, /sk-abcdefghijklmnop/);
	assert.match(table, /\[REDACTED\]/);
});

test("reviewer output is redacted before it can reach the persisted ledger", () => {
	const parsed = parseReviewerOutput(
		jsonBlock({
			findings: [
				{
					severity: "Major",
					title: "Embedded api_key = sk-abcdefghijklmnop",
					description: "The token ghp_abcdefghijklmnop is in the document.",
					scope: { startLine: 5 },
				},
			],
		}),
		context,
	);
	const serialized = JSON.stringify(parsed.findings);
	assert.doesNotMatch(serialized, /sk-abcdefghijklmnop|ghp_abcdefghijklmnop/);
	assert.match(serialized, /\[REDACTED\]/);
});
