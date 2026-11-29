import { isOpen, scopeLabel, severityRank } from "./findings.ts";
import { SEVERITIES, type Finding, type ReviewState, type RoundRecord } from "./types.ts";
import { STAGES } from "./catalog.ts";
import { redactSecrets } from "./security.ts";

function cell(text: string, max = 90): string {
	const clean = redactSecrets(text).replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Keep a decision readable without letting its text become report structure. */
function quoted(text: string, max = 4000): string {
	const clean = redactSecrets(text).replace(/\r\n?/g, "\n").trim();
	const clipped = clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
	return clipped.split("\n").map((line) => `> ${line}`).join("\n");
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** The body of one finding: what a reader needs beyond the ID in a table. */
export function findingDetail(finding: Finding): string {
	const lines = [
		`### \`${finding.id}\` — ${cell(finding.title, 300)}`,
		"",
		`- Severity: ${finding.severity} · Status: ${finding.status} · Location: ${cell(scopeLabel(finding), 200)}`,
		`- Reviewer: ${cell([finding.reviewer, ...finding.alsoReportedBy].join(", "), 100)} · Rounds: r${finding.firstRound}–r${finding.lastRound}`,
	];
	if (finding.description && finding.description !== finding.title) {
		lines.push("", quoted(finding.description));
	}
	if (finding.rationale) lines.push("", `**Why it matters:**`, "", quoted(finding.rationale));
	if (finding.suggestion) lines.push("", `**Suggested fix:**`, "", quoted(finding.suggestion));
	if (finding.severityCorrected) {
		lines.push("", `- Severity was corrected from the reviewer's wording (${cell(finding.sourceSeverity ?? "unknown", 40)}).`);
	}
	if (finding.resolutionHistory && finding.resolutionHistory.length > 0) {
		lines.push("", "**Earlier decisions:**");
		for (const resolution of finding.resolutionHistory) {
			lines.push(
				`- ${resolution.action}${resolution.applied ? " (applied)" : ""} · ${resolution.decidedAt}: ${cell(resolution.reason, 300)}`,
			);
		}
	}
	return lines.join("\n");
}

export function findingTable(findings: Finding[], includeStage = true): string {
	if (findings.length === 0) return "_None._";
	const head = includeStage
		? "| ID | Severity | Status | Location | Finding | Reviewer(s) | First / last |\n| --- | --- | --- | --- | --- | --- | --- |"
		: "| ID | Severity | Status | Location | Finding | Reviewer(s) |\n| --- | --- | --- | --- | --- | --- |";
	const rows = findings.map((finding) => {
		const reviewers = [finding.reviewer, ...finding.alsoReportedBy].join(", ");
		const base = `| \`${finding.id}\` | ${finding.severity} | ${finding.status} | ${cell(scopeLabel(finding), 40)} | ${cell(finding.title)} | ${cell(reviewers, 40)} |`;
		return includeStage ? `${base} r${finding.firstRound} / r${finding.lastRound} |` : `${base}`;
	});
	return [head, ...rows].join("\n");
}

/**
 * An escalated finding waits on a decision only the user can make, so it is
 * surfaced ahead of severity in every list of open findings.
 */
export function findingOrder(a: Finding, b: Finding): number {
	return (
		Number(b.status === "escalated") - Number(a.status === "escalated") ||
		severityRank(a.severity) - severityRank(b.severity) ||
		a.id.localeCompare(b.id)
	);
}

export function renderRoundReport(
	state: ReviewState,
	record: RoundRecord,
	options: { stageTitle: string; newFindings: Finding[]; reopened: Finding[] },
): string {
	const status: string[] = [];
	if (record.converged) status.push("**CONVERGED** (two consecutive clean rounds)");
	else if (record.clean) status.push("**CLEAN** (one clean round; one more is required)");
	else status.push("**NOT CLEAN**");
	if (record.capReached) status.push("**ROUND CAP REACHED** (5)");
	if (record.churn) status.push("**CHURN SUSPECTED**");
	const lines: string[] = [
		`# Round ${record.round} — ${options.stageTitle}`,
		"",
		`- Run: \`${state.id}\``,
		`- Target: \`${cell(state.target.path, 200)}\` (${state.target.hash.slice(0, 12)})`,
		`- Range: ${record.range ? `${record.range.startLine}-${record.range.endLine}` : "full document"}`,
		`- Started: ${record.startedAt}`,
		`- Finished: ${record.finishedAt}`,
		"",
		`## Status: ${status.join(" · ")}`,
		"",
		`Open Blocker: ${record.openBlocker} · Open Major: ${record.openMajor} · Stale: ${record.stale ?? 0} · Not run: ${
			record.notRun.length > 0 ? record.notRun.join(", ") : "none"
		} · Unstructured: ${record.unstructured && record.unstructured.length > 0 ? record.unstructured.join(", ") : "none"}`,
		"",
		...(record.stale && record.stale > 0
			? [
					"A stale finding is still open: its quote or heading could no longer be found, so the round is not clean until the finding is relocated or resolved.",
					"",
				]
			: []),
		"## Reviewers",
		"",
		"| Reviewer | Agent | Status | Attempts | Time | Findings | Error |",
		"| --- | --- | --- | --- | --- | --- | --- |",
		...record.results.map(
			(result) =>
				`| ${result.reviewer} | ${result.agent} | ${result.status} | ${result.attempts} | ${Math.round(result.durationMs / 1000)}s | ${result.findings} | ${result.error ? cell(result.error, 120) : "—"} |`,
		),
		"",
	];
	if (record.newFindingIds.length > 0) {
		lines.push(
			"## New findings",
			"",
			findingTable(
				options.newFindings.filter((finding) => record.newFindingIds.includes(finding.id)),
				false,
			),
			"",
		);
	}
	if (record.churnFindingIds.length > 0) {
		lines.push(
			"## Churn",
			"",
			"These findings overlap a fix applied after the previous round. Re-check the fix before treating them as new:",
			"",
			...record.churnFindingIds.map((id) => `- \`${id}\``),
			"",
		);
	}
	if (options.reopened.length > 0) {
		lines.push(
			"## Reopened after an applied fix",
			"",
			...options.reopened.map(
				(finding) =>
					`- \`${finding.id}\` (${finding.severity}) ${cell(finding.title, 500)} — ${cell(scopeLabel(finding), 120)}`,
			),
			"",
		);
	}
	if (record.notRun.length > 0) {
		lines.push(
			"## Reviewers that did not run",
			"",
			...record.notRun.map((reviewer) => `- ${reviewer}`),
			"",
			"A missing reviewer means the round is not clean, regardless of the findings count.",
			"",
		);
	}
	if (record.unstructured && record.unstructured.length > 0) {
		lines.push(
			"## Reviewers that did not return the contract",
			"",
			...record.unstructured.map((reviewer) => `- ${reviewer}`),
			"",
			"These reviewers ran, but their output could not be parsed into findings or an explicit no-findings statement. The round is not clean.",
			"",
		);
	}
	const open = state.findings
		.filter((finding) => isOpen(finding) && !finding.stale)
		.sort(findingOrder);
	lines.push(
		"## Open findings",
		"",
		findingTable(open),
		"",
	);
	const detailed = [...options.newFindings, ...options.reopened];
	const seenDetail = new Set<string>();
	if (detailed.length > 0) lines.push("## Finding detail", "");
	for (const finding of detailed) {
		if (seenDetail.has(finding.id)) continue;
		seenDetail.add(finding.id);
		lines.push(findingDetail(finding), "");
	}
	const staleOpen = state.findings
		.filter((finding) => isOpen(finding) && finding.stale)
		.sort(findingOrder);
	if (staleOpen.length > 0) {
		lines.push(
			"## Stale findings (still open)",
			"",
			findingTable(staleOpen, false),
			"",
			"Relocate each one in the document, or record a decision with `goldfish_resolve`; a stale finding keeps the round not clean.",
			"",
		);
	}
	lines.push(
		"---",
		"",
		"Continue with `goldfish_round` (next round), `goldfish_stage` (record decisions and advance), or stop and resolve the findings in chat.",
		"",
	);
	return lines.join("\n");
}

export function renderConsolidatedReport(state: ReviewState): string {
	const open = state.findings.filter((finding) => isOpen(finding) && !finding.stale);
	const stale = state.findings.filter((finding) => isOpen(finding) && finding.stale);
	const resolved = state.findings.filter((finding) => finding.status === "resolved");
	const contested = state.findings.filter((finding) => finding.status === "contested");
	const declined = state.findings.filter((finding) => finding.status === "declined");
	const escalated = state.findings.filter(
		(finding) => finding.status === "escalated" && !finding.stale,
	);
	const counts = SEVERITIES.map(
		(severity) => `${severity}: ${state.findings.filter((finding) => finding.severity === severity).length}`,
	);
	const lines: string[] = [
		`# EGM Review Report — ${state.target.path}`,
		"",
		`- Run: \`${cell(state.id, 160)}\``,
		`- Created: ${state.createdAt}`,
		`- Updated: ${state.updatedAt}`,
		`- Mode: ${cell(state.mode, 40)}`,
		`- Target hash: \`${state.target.hash}\``,
		`- Target length: ${state.target.lines} lines`,
		`- Semantic target: ${cell(state.semanticTarget, 200)}`,
		"",
		"## Summary",
		"",
		`${plural(state.findings.length, "finding")} across ${plural(
			state.rounds.length,
			"review round",
		)}: ${counts.join(" · ")}.`,
		"",
		`Open: ${open.length}${escalated.length > 0 ? ` (${escalated.length} escalated)` : ""} · Stale: ${stale.length} · Resolved: ${resolved.length} · Contested: ${contested.length} · Declined: ${declined.length}.`,
		"",
	];
	const openBlockers = open.filter((finding) => finding.severity === "Blocker");
	const openMajors = open.filter((finding) => finding.severity === "Major");
	const openMinors = open.filter((finding) => finding.severity === "Minor");
	// Escalated findings lead the report: each one is a decision the user owes the
	// run, so hiding it inside its severity group buries the only thing blocking it.
	const sections: [string, Finding[]][] = [
		["Escalated (awaiting your decision)", escalated],
		["Blockers", openBlockers.filter((finding) => finding.status !== "escalated")],
		["Major findings", openMajors.filter((finding) => finding.status !== "escalated")],
		["Minor findings", openMinors.filter((finding) => finding.status !== "escalated")],
		["Stale findings (still open)", stale],
		["Resolved", resolved],
		["Contested or declined", [...contested, ...declined]],
	];
	for (const [title, findings] of sections) {
		if (findings.length === 0 && title !== "Blockers" && title !== "Major findings") continue;
		lines.push(`## ${title}`, "", findingTable(findings), "");
	}

	lines.push(
		"## Stages",
		"",
		"| # | Stage | Status | Rounds | Report |",
		"| --- | --- | --- | --- | --- |",
		...state.stages.map(
			(stage) =>
				`| ${STAGES.find((spec) => spec.id === stage.id)?.number ?? ""} | ${stage.title} | ${stage.status}${
					stage.acceptedIncomplete
						? ` (accepted incomplete: ${cell(stage.acceptedIncomplete, 160)})`
						: ""
				} | ${stage.rounds.join(", ") || "—"} | ${stage.report ? `[${stage.report}](./${stage.report})` : "—"} |`,
		),
		"",
		"## Traceability",
		"",
		"Every finding, its origin stage and reviewer, and its current decision.",
		"",
		"| Finding | Stage first seen | Reviewer(s) | Rounds seen | Decision | Evidence |",
		"| --- | --- | --- | --- | --- | --- |",
	);
	for (const finding of state.findings) {
		const firstRound = state.rounds.find((record) => record.round === finding.firstRound);
		const stage =
			STAGES.find((spec) => spec.id === firstRound?.stage)?.title ?? finding.reviewer;
		const decision = finding.resolution
			? `${finding.resolution.action}${finding.resolution.applied ? " (applied)" : ""} · ${finding.status}`
			: finding.status;
		lines.push(
			`| \`${finding.id}\` ${cell(finding.title, 60)} | ${cell(stage, 30)} | ${cell(
				[finding.reviewer, ...finding.alsoReportedBy].join(", "),
				30,
			)} | r${finding.firstRound}–r${finding.lastRound} (${finding.occurrences}) | ${cell(decision, 60)} | ${cell(
				scopeLabel(finding),
				30,
			)} |`,
		);
	}

	if (state.findings.length > 0) {
		lines.push("", "## Finding detail", "");
		for (const finding of state.findings) {
			lines.push(findingDetail(finding), "");
		}
	}

	const withResolution = state.findings.filter((finding) => finding.resolution);
	if (withResolution.length > 0) {
		lines.push("", "## Resolution ledger", "");
		for (const finding of withResolution) {
			const resolution = finding.resolution;
			if (!resolution) continue;
			lines.push(
				`### \`${finding.id}\` — ${resolution.action.toUpperCase()}`,
				"",
				`${cell(finding.title, 500)}`,
				"",
				`- Reason:\n${quoted(resolution.reason)}`,
				`- Decided: ${resolution.decidedAt}`,
				`- Applied to source: ${resolution.applied ? "yes" : "no"}`,
				resolution.proposedEdit ? `- Proposed edit:\n${quoted(resolution.proposedEdit)}` : "",
				"",
			);
		}
	}

	lines.push(
		"",
		"## Reviewer runs",
		"",
		"| Round | Reviewer | Status | Attempts | Findings | Error | Raw output |",
		"| --- | --- | --- | --- | --- | --- | --- |",
		...state.rounds.flatMap((record) =>
			record.results.map(
				(result) =>
					`| ${record.round} | ${result.reviewer} | ${result.status} | ${result.attempts} | ${result.findings} | ${
						result.error ? cell(result.error, 120) : "—"
					} | ${result.rawPath ? `[raw](./${result.rawPath})` : "—"} |`,
			),
		),
		"",
		state.currentStage >= STAGES.length
			? `**Finalized.** ${
					state.stages.filter((stage) => stage.status !== "skipped").length
				} stage(s) closed${
					state.stages.some((stage) => stage.status === "skipped")
						? `; ${state.stages.filter((stage) => stage.status === "skipped").length} skipped`
						: ""
				}.`
			: "**Not finalized.** Later stages are still open.",
		"",
		"_Generated by thinkrail-egm. Reviewers are read-only; every finding is a claim to verify, not a fact._",
		"",
	);
	return lines.filter((line) => line !== undefined).join("\n");
}

export function renderStatus(state: ReviewState): string {
	const finalized = state.currentStage >= STAGES.length;
	const stage = STAGES[state.currentStage];
	// A stale finding is still open; say so in the counts rather than making the
	// status look clean while closure is blocked.
	const open = state.findings.filter((finding) => isOpen(finding));
	const stale = state.findings.filter((finding) => isOpen(finding) && finding.stale);
	const lines = [
		`Run \`${state.id}\` — ${state.target.path}`,
		finalized
			? "Finalized — no further stages will run"
			: `Stage ${state.currentStage + 1}/${STAGES.length}: ${stage?.title ?? "unknown"}${state.paused ? " (paused)" : ""}`,
		`Rounds: ${state.rounds.length} · findings: ${state.findings.length} (${open.length} open${
			stale.length > 0 ? `, ${stale.length} of them stale` : ""
		})`,
		`Blocker/Major open: ${open.filter((finding) => finding.severity === "Blocker").length}/${
			open.filter((finding) => finding.severity === "Major").length
		}`,
	];
	if (state.checkpoint) {
		lines.push(`Checkpoint: ${state.checkpoint.kind} — ${cell(state.checkpoint.reason, 300)}`);
	}
	const accepted = state.stages.find((entry) => entry.acceptedIncomplete);
	if (accepted?.acceptedIncomplete) {
		lines.push(`Accepted incomplete: ${accepted.title} — ${cell(accepted.acceptedIncomplete, 200)}`);
	}
	return lines.join("\n");
}
