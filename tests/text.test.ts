import assert from "node:assert/strict";
import { test } from "node:test";
import {
	clampRange,
	findQuoteLine,
	formatRange,
	lineCount,
	relocateFindings,
	resolveSemanticRange,
	sliceLines,
} from "../server/text.ts";
import type { Finding } from "../server/types.ts";

const DOC = [
	"# Feature",
	"",
	"## Overview",
	"",
	"We ship a small review loop.",
	"",
	"## Implementation",
	"",
	"### Step 1",
	"",
	"Read the state file, then dispatch the reviewers.",
	"",
	"### Step 2",
	"",
	"Write the report and stop.",
].join("\n");

function finding(overrides: Partial<Finding> = {}): Finding {
	return {
		id: "GF-1",
		reviewer: "zoom_out",
		round: 1,
		severity: "Major",
		status: "open",
		title: "A finding",
		description: "Something is wrong here.",
		scope: { startLine: 5, endLine: 5, quote: "We ship a small review loop." },
		occurrences: 1,
		alsoReportedBy: [],
		firstRound: 1,
		lastRound: 1,
		aliases: [],
		...overrides,
	};
}

test("resolves an explicit line range", () => {
	assert.deepEqual(resolveSemanticRange(DOC, "10-12"), {
		range: { startLine: 10, endLine: 12 },
		how: "explicit",
	});
	assert.deepEqual(resolveSemanticRange(DOC, "L7-L9").range, { startLine: 7, endLine: 9 });
	assert.deepEqual(resolveSemanticRange(DOC, "lines 4 to 6").range, { startLine: 4, endLine: 6 });
});

test("resolves a heading to its block, not the rest of the file", () => {
	const resolved = resolveSemanticRange(DOC, "## Implementation");
	assert.equal(resolved.how, "heading");
	assert.equal(resolved.range.startLine, 7);
	assert.equal(resolved.range.endLine, 15);
});

test("resolves a quoted phrase and falls back to the full file", () => {
	const quoted = resolveSemanticRange(DOC, '"dispatch the reviewers"');
	assert.equal(quoted.how, "quote");
	assert.equal(quoted.range.startLine, 9);
	assert.equal(quoted.range.endLine, 12);

	const fallback = resolveSemanticRange(DOC, "a phrase that is not in the document");
	assert.equal(fallback.how, "fallback");
	assert.deepEqual(fallback.range, { startLine: 1, endLine: 15 });
});

test("clamps ranges to the document and slices inclusively", () => {
	assert.deepEqual(clampRange({ startLine: 0, endLine: 99 }, 15), { startLine: 1, endLine: 15 });
	assert.equal(sliceLines(DOC, { startLine: 3, endLine: 4 }), "## Overview\n");
	assert.equal(lineCount(DOC), 15);
	assert.equal(formatRange(null, 15), "all 15 lines");
});

test("finds a quote across whitespace and reports its line", () => {
	assert.equal(findQuoteLine(DOC, "Read the state file, then dispatch the reviewers."), 11);
	assert.equal(findQuoteLine(DOC, "We ship a small review loop.", 6), 5);
	assert.equal(findQuoteLine(DOC, "not present at all"), undefined);
});

test("relocation follows the quote, then the heading, then marks stale", () => {
	const moved = finding();
	moved.scope = { startLine: 5, endLine: 5, quote: "Read the state file, then dispatch the reviewers." };
	const text = `# Feature\n\n## Implementation\n\nRead the state file, then dispatch the reviewers.\n`;
	relocateFindings([moved], text);
	assert.equal(moved.scope.startLine, 5);
	assert.equal(moved.relocated, true);
	assert.equal(moved.stale, false);

	const byHeading = finding({ scope: { startLine: 30, endLine: 31, heading: "Implementation" } });
	relocateFindings([byHeading], text);
	assert.equal(byHeading.scope.startLine, 3);
	assert.equal(byHeading.relocated, true);

	const gone = finding({ scope: { startLine: 30, endLine: 31, quote: "text that vanished" } });
	relocateFindings([gone], text);
	assert.equal(gone.stale, true);

	const resolved = finding({
		status: "resolved",
		resolution: {
			action: "propose_fix",
			reason: "The text was replaced.",
			proposedEdit: "Replace it.",
			approved: true,
			applied: true,
			decidedAt: new Date().toISOString(),
		},
		scope: { startLine: 30, endLine: 31, quote: "text that vanished" },
	});
	relocateFindings([resolved], text);
	// A closed decision keeps the location the reviewer saw; it is never stale.
	assert.equal(resolved.stale, undefined);
	assert.equal(resolved.scope.startLine, 30);
});

test("clampRange bounds and orders a reversed or out-of-file range", () => {
	assert.deepEqual(clampRange({ startLine: 10, endLine: 4 }, 9), { startLine: 4, endLine: 9 });
	assert.deepEqual(clampRange({ startLine: 0, endLine: 100 }, 9), { startLine: 1, endLine: 9 });
	assert.equal(sliceLines(DOC, clampRange({ startLine: 10, endLine: 4 }, lineCount(DOC))).length > 0, true);
});
