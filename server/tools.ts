import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionSessionServices } from "@thinkrail/extension-sdk/server";
import { agentSearchDirs, packageRoot, packageSkillRoots, reviewerAvailability, userAgentsDir } from "./assets.ts";
import { REVIEWERS, STAGES } from "./catalog.ts";
import {
	driftProgress,
	finalizeDriftScan,
	isDriftCategory,
	recordDriftFindings,
	startDriftScan,
} from "./drift.ts";
import { isOpen, resolveFindingRange, scopeLabel } from "./findings.ts";
import {
	runRound,
	startReview,
	type ExecuteNested,
} from "./review.ts";
import { findingOrder, renderStatus } from "./reports.ts";
import { readWorkspaceText, redactSecrets, truncate } from "./security.ts";
import { advanceStage, resolveFinding } from "./stage.ts";
import {
	DEFAULT_ARTIFACTS_DIR,
	latestDriftState,
	latestReviewState,
	listReviewRuns,
	loadDriftState,
	loadReviewState,
} from "./state.ts";
import { clampRange, lineCount, sliceLines } from "./text.ts";
import type { DriftFindingInput, ReviewState } from "./types.ts";

const TOOL_NAMES = [
	"goldfish_reviewers",
	"goldfish_review_start",
	"goldfish_round",
	"goldfish_stage",
	"goldfish_resolve",
	"goldfish_status",
	"spec_drift_scan",
] as const;

function text(value: string, details?: unknown) {
	return {
		content: [{ type: "text" as const, text: value }],
		details: details ?? {},
	};
}

function json(value: unknown, details?: unknown) {
	return text(JSON.stringify(value, null, 2), details ?? value);
}

function artifacts(services: ExtensionSessionServices): string {
	return services.workspaceFiles.artifactsDir || DEFAULT_ARTIFACTS_DIR;
}

async function withArtifacts(cwd: string, services: ExtensionSessionServices): Promise<string> {
	await services.workspaceFiles.ensureArtifactsDir(cwd);
	return artifacts(services);
}

function normalizeReviewer(id: string): string {
	return REVIEWERS[id]?.id ?? REVIEWERS[id.replace(/-/g, "_")]?.id ?? id;
}

async function findingsWithExcerpts(state: ReviewState, cwd: string, includeStale = false) {
	let text = "";
	try {
		text = (await readWorkspaceText(cwd, state.target.path)).text;
	} catch {
		// A missing target is reported by the tools that need it; status still works.
	}
	return state.findings
		.filter((finding) => isOpen(finding) && (includeStale || !finding.stale))
		.sort(findingOrder)
		.map((finding) => {
			const range = clampRange(resolveFindingRange(finding, text), lineCount(text));
			return {
				id: finding.id,
				severity: finding.severity,
				status: finding.status,
				stale: Boolean(finding.stale),
				title: finding.title,
				description: finding.description,
				rationale: finding.rationale,
				suggestion: finding.suggestion,
				location: scopeLabel(finding),
				alsoReportedBy: finding.alsoReportedBy,
				occurrences: finding.occurrences,
				// A stale finding's saved range is no longer evidence: show no excerpt
				// rather than an unrelated slice of the current document.
				excerpt:
					text === "" || finding.stale ? undefined : truncate(sliceLines(text, range), 1200),
			};
		});
}

type FindingExcerpt = Awaited<ReturnType<typeof findingsWithExcerpts>>[number];

function findingBlocks(findings: FindingExcerpt[]): string[] {
	return findings.flatMap((finding) => [
		`### \`${finding.id}\` — ${finding.severity}: ${redactSecrets(finding.title)}`,
		"",
		finding.stale
			? "**STALE — its quote and heading both moved. Relocate it in the document or decide it explicitly; it keeps the round not clean.**"
			: "",
		`- Status: ${finding.status}`,
		`- Location: ${redactSecrets(finding.location)}`,
		finding.excerpt
			? ["", ...finding.excerpt.split("\n").map((line) => `> ${redactSecrets(line)}`)].join("\n")
			: "",
		"",
		redactSecrets(finding.description),
		finding.rationale ? `\n**Why:** ${redactSecrets(finding.rationale)}` : "",
		finding.suggestion ? `\n**Suggested fix:** ${redactSecrets(finding.suggestion)}` : "",
		finding.alsoReportedBy.length > 0
			? `\nAlso reported by: ${finding.alsoReportedBy.join(", ")}`
			: "",
		"",
	]);
}


export function registerTools(pi: ExtensionAPI, services: ExtensionSessionServices): void {
	pi.registerTool({
		name: "goldfish_reviewers",
		label: "Goldfish reviewers",
		description:
			"Report which fresh-context EGM reviewer subagents are installed and whether each one is read-only. Use before a review starts; a missing or writable definition is never silently replaced.",
		promptSnippet: "Check the installed read-only Goldfish reviewer definitions",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const reviewers = await reviewerAvailability(ctx.cwd);
			const missing = reviewers.filter((entry) => !entry.ok);
			const skills = await packageSkillRoots();
			const lines = [
				"# Goldfish reviewers",
				"",
				`Package: \`${packageRoot()}\``,
				`Agent search path: ${agentSearchDirs(ctx.cwd).map((dir) => `\`${dir}\``).join(", ")}`,
				`Native Agent tool: ${ctx.tools.some((tool) => tool.name === "Agent") ? "available" : "**missing**"}`,
				`Skill roots: ${skills.join(", ")}`,
				"",
				"| Reviewer | Agent | Read-only | Tools | Source |",
				"| --- | --- | --- | --- | --- |",
				...reviewers.map(
					(entry) =>
						`| ${entry.title} (\`${entry.id}\`) | ${entry.agent} | ${entry.ok ? "yes" : `**no**: ${entry.problems.join("; ")}`} | ${entry.tools.join(", ") || "—"} | ${entry.path ?? "not installed"} |`,
				),
				"",
			];
			if (missing.length > 0) {
				lines.push(
					`${missing.length} reviewer(s) need attention. Run \`node ${packageRoot()}/scripts/install.mjs install\` to copy the bundled read-only definitions into \`${userAgentsDir()}\`.`,
					"",
				);
			}
			if (!ctx.tools.some((tool) => tool.name === "Agent")) {
				lines.push(
					"Enable the pi-subagents extension (Settings → Extensions & skills) before starting a review. Without it there is no fresh child session, and this extension will not fake one.",
					"",
				);
			}
			return text(lines.join("\n"), { reviewers, agentTool: ctx.tools.some((tool) => tool.name === "Agent") });
		},
	});

	pi.registerTool({
		name: "goldfish_review_start",
		label: "Start a Goldfish review",
		description:
			"Create a resumable five-stage EGM review run for a document. Validates the target, context, and read-only reviewer definitions; records the run under the workspace artifacts folder. It does not run reviewers.",
		parameters: Type.Object({
			target: Type.String({ description: "Document path inside the workspace, e.g. goal-and-requirements.md" }),
			semanticTarget: Type.Optional(
				Type.String({
					description:
						'Feature range: "full file", "H2: Detailed Implementation Plan", a heading name, a quoted phrase, or "10-42". Resolved before every round.',
				}),
			),
			implementationTarget: Type.Optional(
				Type.String({ description: "Range for stage 5; defaults to the Detailed Implementation Plan heading." }),
			),
			context: Type.Optional(
				Type.Array(Type.String(), {
					description: "Approved context files (README, related specs). Max 20. Reviewers never get the chat history.",
				}),
			),
			stages: Type.Optional(
				Type.Array(Type.String(), {
					description: `Stages to run: ${STAGES.map((stage) => `${stage.number}=${stage.id}`).join(", ")}. Default all five.`,
				}),
			),
			mode: Type.Optional(Type.Union([Type.Literal("interactive"), Type.Literal("uninterrupted")])),
			allowPartial: Type.Optional(
				Type.Boolean({
					description: "Start even when reviewers are missing or not read-only; each missing reviewer is recorded.",
				}),
			),
			runId: Type.Optional(
				Type.String({ description: "Explicit run id; start refuses an id that already exists instead of replacing it." }),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const artifactsDir = await withArtifacts(ctx.cwd, services);
			const started = await startReview({
				cwd: ctx.cwd,
				artifactsDir,
				target: params.target,
				semanticTarget: params.semanticTarget,
				implementationTarget: params.implementationTarget,
				context: params.context,
				stages: params.stages,
				mode: params.mode,
				allowPartial: params.allowPartial,
				runId: params.runId,
			});
			const state = started.state;
			const stage = STAGES[state.currentStage];
			const lines = [
				`# Review started — \`${state.id}\``,
				"",
				`- Target: \`${state.target.path}\` (${state.target.lines} lines, sha256 ${state.target.hash.slice(0, 12)})`,
				`- Feature range: ${state.range ? `${state.range.startLine}-${state.range.endLine}` : "full document"}`,
				`- Context: ${state.context.length > 0 ? state.context.map((path) => `\`${path}\``).join(", ") : "none"}`,
				`- First stage: ${stage?.number}. ${stage?.title}`,
				`- State: \`${started.dir}/state.json\``,
				"",
				"## Stages in this run",
				"",
				...state.stages.map(
					(entry) =>
						`- ${entry.status === "skipped" ? "—" : STAGES.find((spec) => spec.id === entry.id)?.number}. ${entry.title} (${entry.status}): ${entry.reviewers.join(", ")}`,
				),
				"",
				...(started.warnings.length > 0 ? ["## Warnings", "", ...started.warnings.map((warning) => `- ${warning}`), ""] : []),
				"## Next",
				"",
				`Show the user the plan and the range, then call \`goldfish_round\` with runId \`${state.id}\`. Reviewers only receive the target, the range, the approved context, the standard, and their persona — never this conversation.`,
			];
			return text(lines.join("\n"), {
				runId: state.id,
				dir: started.dir,
				target: state.target.path,
				range: state.range,
				currentStage: stage?.id,
				warnings: started.warnings,
			});
		},
	});

	pi.registerTool({
		name: "goldfish_round",
		label: "Run a Goldfish round",
		description:
			"Dispatch the current stage's read-only reviewers as fresh pi subagents, record their structured findings, and apply the convergence rules (two consecutive clean rounds, five-round cap, churn detection). Requires resume:true after a checkpoint.",
		parameters: Type.Object({
			runId: Type.String(),
			reviewers: Type.Optional(
				Type.Array(Type.String(), {
					description: "Override the stage's reviewer set, e.g. [\"zoom_out\"].",
				}),
			),
			concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 8, default: 3 })),
			timeoutSeconds: Type.Optional(Type.Integer({ minimum: 60, maximum: 1800, default: 600 })),
			resume: Type.Optional(
				Type.Boolean({
					description: "Confirm that the user has seen the last checkpoint and wants the next round.",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const artifactsDir = artifacts(services);
			const execute: ExecuteNested = (name, args, options) => ctx.executeTool(name, args, options);
			const outcome = await runRound({
				cwd: ctx.cwd,
				artifactsDir,
				runId: params.runId,
				reviewers: params.reviewers?.map(normalizeReviewer),
				concurrency: params.concurrency,
				timeoutSeconds: params.timeoutSeconds,
				resume: params.resume,
				execute,
				tools: ctx.tools.map((tool) => tool.name),
				signal,
			});
			const record = outcome.record;
			const next = record.converged
				? "Converged. Review the findings with the user, resolve them, then advance with goldfish_stage."
				: record.capReached
					? "Round cap reached. The stage needs an explicit accept_incomplete or a conclusion."
					: record.churn
						? "Churn suspected: new findings overlap a fix applied after the last round. Show both and ask before another round."
						: record.clean
							? "Clean once. One more clean round is required; confirm with the user first."
							: "Not clean. Resolve the open findings, or run another round if the user asks.";
			const lines = [
				outcome.report,
				"",
				"---",
				"",
				`Round report: \`${outcome.reportPath}\``,
				`Briefs: ${outcome.briefs.map((path) => `\`${path}\``).join(", ")}`,
				"",
				`**Next:** ${next}`,
			];
			return text(lines.join("\n"), {
				runId: params.runId,
				round: record.round,
				stage: record.stage,
				clean: record.clean,
				converged: record.converged,
				capReached: record.capReached,
				churn: record.churn,
				notRun: record.notRun,
				unstructured: record.unstructured,
				openBlocker: record.openBlocker,
				openMajor: record.openMajor,
				reportPath: outcome.reportPath,
			});
		},
	});

	pi.registerTool({
		name: "goldfish_stage",
		label: "Advance a Goldfish stage",
		description:
			"Read the open findings for resolution, pause, mark a manual edit, accept an incomplete stage, start a named stage, or advance to the next stage. Writes the consolidated report when the last stage closes.",
		parameters: Type.Object({
			runId: Type.String(),
			decision: Type.Union([
				Type.Literal("proceed"),
				Type.Literal("resolve"),
				Type.Literal("manual_edit"),
				Type.Literal("pause"),
				Type.Literal("conclude"),
				Type.Literal("accept_incomplete"),
				Type.Literal("start"),
			]),
			stage: Type.Optional(Type.String({ description: "For decision=start: stage id or number." })),
			reason: Type.Optional(Type.String({ description: "Required to accept an incomplete stage; recorded in the report." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const artifactsDir = artifacts(services);
			const outcome = await advanceStage({
				cwd: ctx.cwd,
				artifactsDir,
				runId: params.runId,
				decision: params.decision,
				stage: params.stage,
				reason: params.reason,
			});
			const findings = await findingsWithExcerpts(outcome.state, ctx.cwd, true);
			const finalized = Boolean(outcome.state.finalReport);
			const lines = [`# ${outcome.message}`, ""];
			if (findings.length > 0) {
				lines.push(
					"## Open findings",
					"",
					...findingBlocks(findings),
					finalized
						? "These findings stay open in the finalized report. This run is closed; start a new run to change the document."
						: "Decide each one with `goldfish_resolve`: propose_fix (with proposedEdit), contest, escalate, or decline. Nothing is written to the target by this extension.",
					"",
				);
			}
			if (outcome.report) lines.push(outcome.report, "", `Report: \`${outcome.reportPath}\``);
			return text(lines.join("\n"), {
				runId: params.runId,
				decision: params.decision,
				stage: outcome.state.stages[outcome.state.currentStage]?.id,
				open: findings.length,
				report: outcome.reportPath,
			});
		},
	});

	pi.registerTool({
		name: "goldfish_resolve",
		label: "Resolve a Goldfish finding",
		description:
			"Record PROPOSE FIX, CONTEST, ESCALATE, or DECLINE for one finding, with a reason. An approved fix can be marked applied after the Elephant edits the source; this tool never edits it.",
		parameters: Type.Object({
			runId: Type.String(),
			findingId: Type.String(),
			action: Type.Union([
				Type.Literal("propose_fix"),
				Type.Literal("contest"),
				Type.Literal("escalate"),
				Type.Literal("decline"),
			]),
			reason: Type.Optional(
				Type.String({
					minLength: 10,
					description: "Why this decision is right; recorded verbatim in the ledger. Required for a new decision; omitted when marking an already-approved proposed fix applied.",
				}),
			),
			proposedEdit: Type.Optional(Type.String({ description: "Required for propose_fix: the smallest concrete edit." })),
			approved: Type.Optional(Type.Boolean({ description: "The user approved the proposed edit." })),
			applied: Type.Optional(Type.Boolean({ description: "The Elephant has applied the approved edit. Requires approved:true." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const outcome = await resolveFinding({
				cwd: ctx.cwd,
				artifactsDir: artifacts(services),
				runId: params.runId,
				findingId: params.findingId,
				action: params.action,
				reason: params.reason,
				proposedEdit: params.proposedEdit,
				approved: params.approved,
				applied: params.applied,
			});
			const finding = outcome.finding;
			const resolution = finding.resolution;
			const reason = resolution?.reason ?? "";
			const proposedEdit = resolution?.proposedEdit ?? "";
			const guidance = params.applied
				? "The target was edited by the Elephant, not by this tool. The next round re-reads the file and re-checks whether the finding returns."
				: resolution?.action === "propose_fix"
					? finding.status === "resolved"
						? "Recorded as applied."
						: "Proposal recorded, and the finding stays open. Once the user approves that exact edit, apply it to the document, then call goldfish_resolve again with applied:true and omit reason, proposedEdit, and approved."
					: "Decision recorded.";
			const lines = [
				`# ${outcome.message}`,
				"",
				`- Finding: \`${finding.id}\` — ${finding.severity}: ${redactSecrets(finding.title)}`,
				`- Location: ${redactSecrets(scopeLabel(finding))}`,
				`- Decision: ${resolution?.action ?? params.action}${resolution?.applied ? " (applied)" : ""}`,
				`- Reason:`,
				...reason.split("\n").map((line) => `> ${redactSecrets(line)}`),
				proposedEdit ? "- Proposed edit:" : "",
				...proposedEdit.split("\n").filter(Boolean).map((line) => `> ${redactSecrets(line)}`),
				"",
				guidance,
				"",
				outcome.open === 0
					? "No open findings remain. Advance with goldfish_stage (proceed after convergence, or run one more clean round)."
					: `${outcome.open} finding(s) still open.`,
			].filter(Boolean);
			return text(lines.join("\n"), {
				runId: params.runId,
				findingId: finding.id,
				status: finding.status,
				action: params.action,
				open: outcome.open,
			});
		},
	});

	pi.registerTool({
		name: "goldfish_status",
		label: "Goldfish review status",
		description:
			"Show a review run's stage, round history, convergence state, open findings, and artifact paths. With no runId, report the latest run and recent runs.",
		parameters: Type.Object({
			runId: Type.Optional(Type.String()),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const artifactsDir = artifacts(services);
			if (!params.runId) {
				const runs = await listReviewRuns(ctx.cwd, artifactsDir);
				const latest = await latestReviewState(ctx.cwd, artifactsDir);
				if (!latest) {
					return text(
						`No Goldfish review runs under \`${artifactsDir}/goldfish\`. Start one with \`goldfish_review_start\` (or \`/skill:goldfish-review <doc>\`).`,
					);
				}
				const findings = await findingsWithExcerpts(latest.state, ctx.cwd, true);
				const open = findings.filter((finding) => !finding.stale).length;
				const stale = findings.length - open;
				return text(
					[
						renderStatus(latest.state),
						"",
						findings.length > 0
							? `## Open findings\n\n${findingBlocks(findings).join("\n")}`
							: "No open findings.",
						"",
						`Recent runs:\n${runs.map((run) => `- \`${run.id}\` — ${run.target}, ${run.finalized ? "finalized" : `stage ${run.stage}/${STAGES.length}, ${run.paused ? "paused" : "ready"}`}, updated ${run.updatedAt}`).join("\n")}`,
						"",
						`Run directory: \`${latest.dir}\``,
					].join("\n"),
					{ latest: latest.state.id, runs, open, stale },
				);
			}
			const { state, dir } = await loadReviewState(ctx.cwd, artifactsDir, params.runId);
			const findings = await findingsWithExcerpts(state, ctx.cwd, true);
			const open = findings.filter((finding) => !finding.stale).length;
			const stale = findings.length - open;
			return text(
				[
					renderStatus(state),
					"",
					findings.length > 0
						? `## Open findings\n\n${findingBlocks(findings).join("\n")}`
						: "No open findings.",
					"",
					`Rounds: ${state.rounds.map((round) => `r${round.round} ${round.stage}${round.clean ? " clean" : ""}${round.converged ? " converged" : ""}`).join("; ") || "none"}`,
					`Run directory: \`${dir}\``,
					state.finalReport ? `Final report: \`${dir}/${state.finalReport}\`` : "",
					...state.stages
						.filter((stage) => stage.report)
						.map((stage) => `Stage report: \`${dir}/${stage.report}\``),
				]
					.filter(Boolean)
					.join("\n"),
				{ runId: state.id, dir, checkpoint: state.checkpoint, open, stale },
			);
		},
	});

	pi.registerTool({
		name: "spec_drift_scan",
		label: "Spec drift scan",
		description:
			"Read-only spec-versus-code drift analysis in sequential steps: start (discover docs), record (one document's findings, every citation re-verified), finalize (write `<scanId>_DRIFT_REPORT.md`), status. Use it instead of a one-shot drift prompt so no document is skipped and no quote goes unchecked.",
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("start"),
				Type.Literal("record"),
				Type.Literal("finalize"),
				Type.Literal("status"),
			]),
			scanId: Type.Optional(
				Type.String({ description: "Explicit scan id; start refuses an id that already exists instead of overwriting it." }),
			),
			scope: Type.Optional(
				Type.String({
					description:
						"File or directory to scan; a directory contributes every .md file the walk reaches. Default the workspace root.",
				}),
			),
			includeUnverified: Type.Optional(
				Type.Boolean({ description: "Keep unverifiable findings in the report, marked unverified. Defaults to the extension setting." }),
			),
			docPath: Type.Optional(Type.String({ description: "For record: the document being analyzed." })),
			findings: Type.Optional(
				Type.Array(
					Type.Object({
						category: Type.Union(
							[
								"missing_feature",
								"incomplete_model",
								"logic_shortcut",
								"architectural_divergence",
								"undocumented_logic",
								"stale_reference",
							].map((category) => Type.Literal(category)),
						),
						doc: Type.Object({
							line: Type.Integer({ minimum: 1 }),
							quote: Type.Optional(Type.String()),
						}),
						description: Type.String({ minLength: 8 }),
						expected: Type.Optional(Type.String()),
						actual: Type.Optional(Type.String()),
						evidence: Type.Array(
							Type.Object({
								path: Type.String(),
								startLine: Type.Optional(Type.Integer({ minimum: 1 })),
								endLine: Type.Optional(Type.Integer({ minimum: 1 })),
								quote: Type.Optional(Type.String()),
								symbol: Type.Optional(Type.String()),
							}),
						),
						expectedAbsent: Type.Optional(
							Type.Object({
								symbol: Type.String(),
								searched: Type.Array(Type.String()),
							}),
						),
						severity: Type.Optional(
							Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")]),
						),
						suggestion: Type.Optional(Type.String()),
					}),
				),
			),
			allowPartial: Type.Optional(Type.Boolean()),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const artifactsDir = await withArtifacts(ctx.cwd, services);
			if (params.action === "start") {
				const state = await startDriftScan({
					cwd: ctx.cwd,
					artifactsDir,
					scope: params.scope,
					scanId: params.scanId,
					includeUnverified: params.includeUnverified ?? services.setting("showUnverifiedDrift"),
				});
				return text(
					[
						`# Drift scan started — \`${state.id}\``,
						"",
						`Scope: \`${state.scope}\``,
						`Documents: ${state.documents.length}${
							state.discovery && (state.discovery.skipped > 0 || state.discovery.truncated)
								? ` · **discovery incomplete** (${state.discovery.skipped} path(s) could not be walked${
										state.discovery.truncated ? ", limit reached" : ""
									}${state.discovery.examples.length > 0 ? `: ${state.discovery.examples.slice(0, 5).join(", ")}` : ""})`
								: ""
						}`,
						...(state.discovery && (state.discovery.skipped > 0 || state.discovery.truncated)
							? [
								"",
								"The document list below is **not the whole tree**: some paths could not be walked. The final report will repeat this warning; do not describe the scan as exhaustive.",
							]
							: []),
						"",
						"Analyze one document at a time, in this order. Do not batch. After each document, call `spec_drift_scan` with action `record` and only that document's findings; every citation is re-read and a mismatch is rejected.",
						"",
						"| # | Document | Kind | Lines-ish | Findings |",
						"| --- | --- | --- | --- | --- |",
						...state.documents.map(
							(doc, index) =>
								`| ${index + 1} | \`${doc.path}\` | ${doc.kind} | ${Math.round(doc.bytes / 60)} | 0 |`,
						),
						"",
						`First: **${state.documents[0]?.path}**. Categories: missing_feature, incomplete_model, logic_shortcut, architectural_divergence, undocumented_logic, stale_reference.`,
					].join("\n"),
					{ scanId: state.id, documents: state.documents.map((doc) => doc.path) },
				);
			}
			if (params.action === "record") {
				if (!params.scanId || !params.docPath || !params.findings) {
					throw new Error("record requires scanId, docPath, and findings (an empty array is a valid no-drift result)");
				}
				const bad = params.findings.find((finding) => !isDriftCategory(finding.category));
				if (bad) throw new Error(`unknown drift category "${bad.category}"`);
				const outcome = await recordDriftFindings({
					cwd: ctx.cwd,
					artifactsDir,
					scanId: params.scanId,
					docPath: params.docPath,
					findings: params.findings as DriftFindingInput[],
				});
				const lines = [
					`# Recorded \`${outcome.document.path}\``,
					"",
					`Accepted: ${outcome.accepted.length} · rejected: ${outcome.rejected.length} · documents remaining: ${outcome.remaining}`,
					...(outcome.replaced > 0
						? [
							"",
							`Replaced ${outcome.replaced} previously recorded finding(s) for this document. A re-record must carry the corrected full set, not only the changed finding.`,
						]
						: []),
					"",
				];
				const verified = outcome.accepted.filter((finding) => finding.status === "verified");
				const unverifiable = outcome.accepted.filter((finding) => finding.status === "unverifiable");
				if (verified.length > 0) {
					lines.push(
						"## Verified findings",
						"",
						...verified.map(
							(finding) =>
								`- \`${finding.id}\` ${finding.category} (${finding.confidence}): ${finding.description}`,
						),
						"",
					);
				}
				if (unverifiable.length > 0) {
					lines.push(
						"## Unverifiable findings",
						"",
						...unverifiable.map(
							(finding) =>
								`- \`${finding.id}\` ${finding.category} (${finding.confidence}): ${finding.description} — ${finding.problems.join("; ")}`,
						),
						"",
						"These stay marked unverifiable in the report; prefer a line and a verbatim quote so they can be fully checked.",
						"",
					);
				}
				if (outcome.rejected.length > 0) {
					lines.push(
						"## Rejected — fix the evidence or drop the claim",
						"",
						...outcome.rejected.map(
							(finding) => `- \`${finding.id}\` ${finding.description}: ${finding.problems.join("; ")}`,
						),
						"",
						"Rejected findings stay in the appendix but never enter the report body.",
						"",
					);
				}
				const next = outcome.state.documents.find((doc) => doc.status === "pending");
				lines.push(
					next
						? `Next document: **${next.path}**.`
						: "All documents are recorded. Call `spec_drift_scan` with action `finalize`.",
				);
				return text(lines.join("\n"), {
					scanId: params.scanId,
					docPath: outcome.document.path,
					accepted: outcome.accepted.map((finding) => finding.id),
					rejected: outcome.rejected.map((finding) => finding.id),
					remaining: outcome.remaining,
					next: next?.path,
				});
			}
			if (params.action === "finalize") {
				if (!params.scanId) throw new Error("finalize requires scanId");
				const outcome = await finalizeDriftScan({
					cwd: ctx.cwd,
					artifactsDir,
					scanId: params.scanId,
					allowPartial: params.allowPartial,
				});
				return text(
					[outcome.report, "", `Report: \`${outcome.path}\``, `Scan state: \`${artifactsDir}/drift/${params.scanId}.json\``].join("\n"),
					{ scanId: params.scanId, reportPath: outcome.path },
				);
			}
			const state = params.scanId
				? await loadDriftState(ctx.cwd, artifactsDir, params.scanId)
				: await latestDriftState(ctx.cwd, artifactsDir);
			if (!state) return text("No drift scans yet. Start one with action `start`.");
			return text(
				[
					driftProgress(state),
					"",
					...state.documents.map(
						(doc) => `- ${doc.status === "pending" ? "☐" : doc.status === "recorded" ? "☑" : "—"} \`${doc.path}\` (${doc.findings})`,
					),
				].join("\n"),
				{ scanId: state.id, report: state.report },
			);
		},
	});
}

export function registerCommands(pi: ExtensionAPI): void {
	const aliases: { name: string; skill: string; description: string }[] = [
		{
			name: "goldfish-review",
			skill: "goldfish-review",
			description: "Five-stage EGM review of a document with fresh, read-only reviewers.",
		},
		{
			name: "goldfish-review-loop",
			skill: "goldfish-review-loop",
			description: "Resumable concurrent review loop with convergence and a resolution ledger.",
		},
		{
			name: "goldfish-resolve",
			skill: "goldfish-resolve",
			description: "Work through open findings with PROPOSE FIX, CONTEST, ESCALATE, or DECLINE.",
		},
		{
			name: "spec-drift-report",
			skill: "spec-drift-report",
			description: "Evidence-backed spec-versus-code drift report, one document at a time.",
		},
	];
	for (const alias of aliases) {
		pi.registerCommand(alias.name, {
			description: alias.description,
			handler: async (args) => {
				const invocation = `/skill:${alias.skill}${args.trim() === "" ? "" : ` ${args.trim()}`}`;
				await pi.sendUserMessage(invocation, { expandPromptTemplates: true });
			},
		});
	}
}

export { TOOL_NAMES };
