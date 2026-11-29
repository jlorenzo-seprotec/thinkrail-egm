import { mkdir, rm, writeFile } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import {
	REVIEWERS,
	STAGES,
	reviewer as reviewerSpec,
	stageById,
	type StageSpec,
} from "./catalog.ts";
import {
	requireReviewer,
	reviewerAvailability,
	standardPath,
	standardText,
	type ReviewerAvailability,
} from "./assets.ts";
import {
	isOpen,
	mergeFindings,
	parseReviewerOutput,
	resolveFindingRange,
	type ParsedOutput,
} from "./findings.ts";
import { renderRoundReport } from "./reports.ts";
import {
	MAX_CONTEXT_FILES,
	MAX_REVIEWER_OUTPUT_BYTES,
	atomicWriteText,
	backupFile,
	readWorkspaceText,
	redactSecrets,
	sha256,
	truncate,
	truncateBytes,
} from "./security.ts";
import {
	DEFAULT_ARTIFACTS_DIR,
	REVIEW_ROOT,
	loadReviewState,
	reviewRoot,
	newRunId,
	runDir,
	saveReviewState,
} from "./state.ts";
import {
	clampRange,
	formatRange,
	lineCount,
	relocateFindings,
	resolveSemanticRange,
	sliceLines,
} from "./text.ts";
import type {
	Checkpoint,
	Finding,
	LineRange,
	ReviewState,
	ReviewerResult,
	RoundRecord,
	StageId,
	StageState,
} from "./types.ts";

export type NestedToolResult = { content?: unknown; isError?: boolean; details?: unknown };
/** `ctx.executeTool` resolves to the tool call outcome, not to the result itself. */
export type NestedToolOutcome = { result: NestedToolResult; isError?: boolean };
export type ExecuteNested = (
	name: string,
	args: unknown,
	options?: { signal?: AbortSignal },
) => Promise<NestedToolOutcome>;

const DOCUMENT_EXTENSIONS = new Set([".md", ".markdown", ".mdx", ".txt", ".rst", ".adoc"]);
const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_TIMEOUT_SECONDS = 1800;
const STAGE_ROUND_CAP = 5;
const MAX_BRIEF_CHARS = 120_000;
const MAX_STANDARD_CHARS = 40_000;

export interface StartReviewOptions {
	cwd: string;
	artifactsDir?: string;
	target: string;
	semanticTarget?: string;
	implementationTarget?: string;
	context?: string[];
	stages?: string[];
	mode?: "interactive" | "uninterrupted";
	allowPartial?: boolean;
	runId?: string;
}

export interface StartedReview {
	state: ReviewState;
	dir: string;
	warnings: string[];
}

function assertDocumentPath(path: string): void {
	const extension = extname(path).toLowerCase();
	if (!DOCUMENT_EXTENSIONS.has(extension)) {
		throw new Error(
			`"${path}" is not a reviewable document (${[...DOCUMENT_EXTENSIONS].join(", ")}); this tool reviews prose, not source files`,
		);
	}
}

export async function startReview(options: StartReviewOptions): Promise<StartedReview> {
	const artifactsDir = options.artifactsDir ?? DEFAULT_ARTIFACTS_DIR;
	const target = await readWorkspaceText(options.cwd, options.target);
	assertDocumentPath(target.relPath);
	const text = target.text.replace(/^\uFEFF/, "");
	if (text.trim() === "") throw new Error(`"${target.relPath}" is empty`);
	const requested = options.stages && options.stages.length > 0 ? options.stages : STAGES.map((stage) => stage.id);
	const chosen: StageSpec[] = [];
	for (const entry of requested) {
		const stage = stageById(String(entry));
		if (!stage) {
			throw new Error(
				`unknown stage "${entry}"; use ${STAGES.map((spec) => `${spec.number}=${spec.id}`).join(", ")}`,
			);
		}
		if (!chosen.includes(stage)) chosen.push(stage);
	}
	chosen.sort((a, b) => a.number - b.number);

	const context: string[] = [];
	for (const entry of options.context ?? []) {
		const read = await readWorkspaceText(options.cwd, entry);
		if (context.includes(read.relPath)) continue;
		if (context.length >= MAX_CONTEXT_FILES) {
			throw new Error(`at most ${MAX_CONTEXT_FILES} context files can be attached`);
		}
		context.push(read.relPath);
	}

	const warnings: string[] = [];
	const missing: string[] = [];
	if (!options.allowPartial) {
		for (const stage of chosen) {
			for (const id of stage.reviewers) {
				try {
					await requireReviewer(options.cwd, id);
				} catch (error) {
					missing.push(`${id} (${reviewerSpec(id)?.agent}): ${(error as Error).message}`);
				}
			}
		}
	}
	if (missing.length > 0) {
		throw new Error(
			`reviewers are not installed or are not read-only:\n- ${missing.join("\n- ")}\nRun the installer, then call the goldfish_reviewers tool to confirm. Pass allowPartial only if you accept a run with missing reviewers.`,
		);
	}
	if (!context.some((path) => /readme/i.test(path)) && !context.some((path) => path.endsWith(".md"))) {
		warnings.push(
			"no design context attached: stage 1 and 3 will see the target alone. Pass context paths (README, related designs) for a grounded review.",
		);
	}

	const range = clampRange(resolveSemanticRange(text, options.semanticTarget ?? "full file").range, lineCount(text));
	const base = options.runId ?? newRunId(target.relPath);
	let id = base;
	let dir = runDir(options.cwd, artifactsDir, id);
	await mkdir(reviewRoot(options.cwd, artifactsDir), { recursive: true });
	if (options.runId) {
		// An explicit id is a start decision, not a resume: never reuse an existing
		// run directory, even if it only holds partial artifacts. mkdir is the atomic
		// claim, so two starts cannot both create the same id.
		try {
			await mkdir(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") {
				throw new Error(`review run "${id}" already exists; pass a different runId to start a new run`);
			}
			throw error;
		}
	} else {
		for (let suffix = 2; ; suffix++) {
			try {
				await mkdir(dir);
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				id = `${base}-${suffix}`;
				dir = runDir(options.cwd, artifactsDir, id);
			}
		}
	}

	const stages: StageState[] = STAGES.map((spec) => {
		const included = chosen.includes(spec);
		return {
			id: spec.id,
			title: spec.title,
			status: included ? (spec === chosen[0] ? "in_progress" : "pending") : "skipped",
			report: "",
			rounds: [],
			reviewers: spec.reviewers,
			...(spec === chosen[0] ? { startedAt: new Date().toISOString() } : {}),
		};
	});
	const now = new Date().toISOString();
	const state: ReviewState = {
		schemaVersion: 1,
		kind: "review",
		id,
		createdAt: now,
		updatedAt: now,
		mode: options.mode ?? "interactive",
		target: {
			path: target.relPath,
			absPath: target.absPath,
			hash: sha256(text),
			lines: lineCount(text),
		},
		semanticTarget: options.semanticTarget ?? "full file",
		implementationTarget: options.implementationTarget,
		range,
		context,
		stages,
		currentStage: STAGES.indexOf(chosen[0] as StageSpec),
		checkpoint: {
			stage: chosen[0]?.id ?? "initial_zoom_out",
			kind: "start",
			reason: `run created for ${formatRange(range, lineCount(text))}`,
			createdAt: now,
		},
		paused: false,
		rounds: [],
		findings: [],
		history: [{ at: now, event: "run_created", detail: `${chosen.length} stages` }],
	};
	try {
		await saveReviewState(dir, state);
	} catch (error) {
		// The directory was claimed but the run was never written; leave no
		// half-created run behind for a later explicit id to collide with.
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
		throw error;
	}
	return { state, dir, warnings };
}

export interface RoundOptions {
	cwd: string;
	artifactsDir?: string;
	runId: string;
	reviewers?: string[];
	concurrency?: number;
	timeoutSeconds?: number;
	resume?: boolean;
	execute: ExecuteNested;
	tools: string[];
	signal?: AbortSignal;
	now?: Date;
}

export interface RoundOutcome {
	state: ReviewState;
	record: RoundRecord;
	report: string;
	reportPath: string;
	briefs: string[];
}

function currentStage(state: ReviewState): StageSpec {
	const stage = STAGES[state.currentStage];
	if (!stage) throw new Error("this run is finalized; start a new run");
	return stage;
}

function stageRounds(state: ReviewState, stage: StageId): RoundRecord[] {
	return state.rounds.filter((record) => record.stage === stage);
}

function resolveRoundRange(state: ReviewState, stage: StageSpec, text: string): LineRange {
	const total = lineCount(text);
	if (stage.range === "full") return { startLine: 1, endLine: Math.max(1, total) };
	if (stage.range === "implementation") {
		const target = state.implementationTarget ?? "heading: Detailed Implementation Plan";
		const resolved = resolveSemanticRange(text, target);
		if (resolved.how !== "fallback") return clampRange(resolved.range, total);
		if (state.implementationTarget) {
			throw new Error(
				`implementation target "${state.implementationTarget}" no longer resolves in ${state.target.path}`,
			);
		}
		// No implementation section: the feature range is the honest fallback.
		return clampRange(state.range ?? { startLine: 1, endLine: total }, total);
	}
	const resolved = resolveSemanticRange(text, state.semanticTarget);
	return clampRange(resolved.range, total);
}

function stageContext(
	state: ReviewState,
	stage: StageSpec,
	cwd: string,
	artifactsDir: string,
): string[] {
	if (!stage.usesContext) return [];
	const paths = [...state.context];
	for (const extra of stage.extraContext ?? []) {
		const stageState = state.stages.find((entry) => entry.report === extra);
		if (stageState?.report) {
			const absolute = join(artifactsDir, REVIEW_ROOT, state.id, stageState.report);
			const rel = relative(cwd, resolve(cwd, absolute)).split(sep).join("/");
			paths.push(rel);
		}
	}
	return [...new Set(paths)];
}

function outputContract(range: LineRange): string {
	return `## Output contract (required)

Return prose first, then exactly one fenced \`json\` block. The JSON is what the review tool records; prose without it is treated as an unstructured run.

\`\`\`json
{
  "noFindings": false,
  "summary": "one paragraph on what you read and how confident you are",
  "findings": [
    {
      "severity": "Blocker | Major | Minor",
      "title": "short, specific, no severity prefix",
      "description": "what is wrong, in one or two sentences",
      "rationale": "why it matters, citing the standard or the codebase",
      "suggestion": "the smallest concrete change that would close it",
      "scope": {
        "startLine": ${range.startLine},
        "endLine": ${range.endLine},
        "heading": "the section heading if there is one",
        "quote": "a short verbatim excerpt that locates the issue"
      }
    }
  ]
}
\`\`\`

Rules:
- Set \`noFindings: true\` and \`findings: []\` when you found nothing material. Do not invent findings to be useful.
- Line numbers refer to ${range.startLine}-${range.endLine} of the current file. Quote text verbatim: the tool re-reads it.
- One finding per issue. Do not repeat the same issue under a new title.
- Severity: **Blocker** = the design cannot be implemented or is unsafe as written; **Major** = a competent engineer would guess or rework; **Minor** = clarity, structure, or polish.
- You are read-only. Never propose that you applied a change; phrase suggestions as proposals.`;
}

/** A fence longer than any run of backticks in the content, so prose cannot close it. */
function fenced(text: string, language: string): string[] {
	const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	return [`${fence}${language}`, text, fence];
}

function brief(options: {
	state: ReviewState;
	stage: StageSpec;
	reviewerId: string;
	agent: string;
	range: LineRange;
	text: string;
	standard?: { id: string; path: string; text: string };
	context: string[];
	round: number;
}): string {
	const spec = REVIEWERS[options.reviewerId];
	const total = lineCount(options.text);
	const excerpt = truncate(
		sliceLines(options.text, options.range),
		Math.max(20_000, Math.floor(MAX_BRIEF_CHARS * 0.55)),
	);
	const lines = [
		`# Goldfish review — ${spec?.title ?? options.reviewerId}`,
		"",
		`You are running as the read-only subagent definition \`${options.agent}\`. Its persona and audit vectors are your role; this brief is the only conversation context you get.`,
		"",
		`- Target: \`${options.state.target.path}\``,
		`- Review range: ${formatRange(options.range, total)}`,
		`- Stage: ${options.stage.number}. ${options.stage.title} — ${options.stage.summary}`,
		`- Round: ${options.round}`,
		`- Run: \`${options.state.id}\``,
		"",
		"## Read the target yourself",
		"",
		`Read \`${options.state.target.path}\` at ${formatRange(options.range, total)} with the read tool. The excerpt below is a convenience copy; if the two differ, the file wins. Re-read rather than trusting this brief.`,
		"",
		"### Target excerpt",
		"",
		...fenced(excerpt, "markdown"),
		"",
	];
	if (options.context.length > 0) {
		lines.push(
			"## Approved context",
			"",
			"Read what you need from these workspace files. Do not go looking for the author's chat history; you do not have it, and that is the point.",
			"",
			...options.context.map((path) => `- \`${path}\``),
			"",
		);
	}
	if (options.standard) {
		lines.push(
			"## Standard",
			"",
			`Apply \`${options.standard.path}\` (${options.standard.id}). The text is included so your judgement does not depend on another read:`,
			"",
			...fenced(truncate(options.standard.text, MAX_STANDARD_CHARS), "markdown"),
			"",
		);
	} else {
		lines.push(
			"## Standard",
			"",
			"No document standard applies to this stage. Use your persona's own audit vectors and say what evidence would change your mind.",
			"",
		);
	}
	lines.push(
		"## Strict Read-Only Protocol",
		"",
		"- Do not modify, create, or delete any file. You have no write, edit, or shell tools; if a tool is missing, that is deliberate.",
		"- Do not ask the user questions and do not wait for approval. Produce your report and stop.",
		"- Do not review the code for style, run tests, or fetch the web. Review the document at the range above, using the context and, when the standard asks for it, the codebase.",
		"- Do not repeat another reviewer's role. You are one lens, not the synthesizer.",
		"",
		"## What a finding must contain",
		"",
		"- A precise location (line range and/or verbatim quote) inside the review range.",
		"- The observable defect, not a preference: what a reader or implementer cannot know, would guess wrong, or would rework.",
		"- The smallest change that would close it, or an explicit statement that the issue needs a design decision.",
		"",
		outputContract(options.range),
		"",
	);
	return lines.join("\n");
}

function contentText(result: NestedToolResult): string {
	if (typeof result.content === "string") return result.content;
	if (Array.isArray(result.content)) {
		return result.content
			.map((part) => {
				if (typeof part === "string") return part;
				if (part && typeof part === "object") {
					const record = part as Record<string, unknown>;
					if (typeof record.text === "string") return record.text;
					if (typeof record.content === "string") return record.content;
				}
				return "";
			})
			.filter(Boolean)
			.join("\n");
	}
	if (result.content && typeof result.content === "object") {
		const record = result.content as Record<string, unknown>;
		if (typeof record.text === "string") return record.text;
	}
	return "";
}

interface ReviewerRun {
	result: ReviewerResult;
	parsed: ParsedOutput;
	brief: string;
}

async function dispatchReviewer(options: {
	execute: ExecuteNested;
	tools: string[];
	state: ReviewState;
	stage: StageSpec;
	reviewerId: string;
	range: LineRange;
	text: string;
	context: string[];
	round: number;
	dir: string;
	timeoutMs: number;
	signal?: AbortSignal;
	available: ReviewerAvailability;
}): Promise<ReviewerRun> {
	const spec = REVIEWERS[options.reviewerId];
	if (!spec) throw new Error(`unknown reviewer "${options.reviewerId}"`);
	const available = options.available;
	const standardId = options.stage.standards[options.reviewerId] ?? spec.standard;
	const standard = standardId
		? { id: standardId, path: standardPath(standardId), text: await standardText(standardId) }
		: undefined;
	// Both sides of the dispatch get the redacted form: a credential that happens
	// to sit in the reviewed excerpt must not be persisted in a brief.
	const task = redactSecrets(
		brief({
			state: options.state,
			stage: options.stage,
			reviewerId: options.reviewerId,
			agent: available.agent,
			range: options.range,
			text: options.text,
			standard,
			context: options.context,
			round: options.round,
		}),
	);
	const agentTool = options.tools.includes("Agent") ? "Agent" : undefined;
	const started = Date.now();
	let attempts = 0;
	let status: ReviewerResult["status"] = "not_run";
	let raw = "";
	let error: string | undefined;

	while (attempts < 2 && agentTool) {
		attempts++;
		const timeout = AbortSignal.timeout(options.timeoutMs);
		const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
		try {
			const outcome = await options.execute(
				agentTool,
				{ subagent_type: available.agent, task },
				{ signal },
			);
			raw = truncateBytes(contentText(outcome.result).trim(), MAX_REVIEWER_OUTPUT_BYTES);
			if (outcome.isError) {
				error = redactSecrets(truncate(raw || "the Agent tool returned an error", 1000));
				status = timeout.aborted ? "timeout" : "failed";
				if (timeout.aborted || options.signal?.aborted) break;
				continue;
			}
			if (raw === "") {
				error = "the Agent tool returned no text";
				status = "failed";
				if (timeout.aborted || options.signal?.aborted) break;
				continue;
			}
			status = "completed";
			error = undefined;
			break;
		} catch (caught) {
			error = redactSecrets(truncate((caught as Error).message, 1000));
			status = timeout.aborted ? "timeout" : "failed";
			if (timeout.aborted || options.signal?.aborted) break;
		}
	}
	if (!agentTool) {
		error = "the native Agent tool is not available in this chat; enable the subagents extension";
		status = "not_run";
	}

	const parsed = parseReviewerOutput(raw, {
		reviewer: options.reviewerId,
		round: options.round,
		text: options.text,
		range: options.range,
	});
	if (status === "completed" && parsed.findings.length === 0 && !parsed.noFindings) {
		status = "unstructured";
		error = parsed.notes.join("; ") || "no structured finding block and no explicit no-findings statement";
	}
	const rawName = `round-${options.round}-${options.reviewerId}.md`;
	const briefName = `round-${options.round}-${options.reviewerId}-brief.md`;
	await mkdir(options.dir, { recursive: true });
	await writeFile(join(options.dir, briefName), task, "utf8");
	await writeFile(
		join(options.dir, rawName),
		raw === "" ? `[no output]\n${error ?? ""}\n` : redactSecrets(raw),
		"utf8",
	);
	return {
		result: {
			reviewer: options.reviewerId,
			agent: available.agent,
			status,
			attempts,
			durationMs: Date.now() - started,
			findings: parsed.findings.length,
			error,
			rawPath: rawName,
		},
		parsed,
		brief: briefName,
	};
}

export async function runRound(options: RoundOptions): Promise<RoundOutcome> {
	const artifactsDir = options.artifactsDir ?? DEFAULT_ARTIFACTS_DIR;
	const { state, dir } = await loadReviewState(options.cwd, artifactsDir, options.runId);
	const stage = currentStage(state);
	const stageState = state.stages[state.currentStage];
	if (!stageState || stageState.status === "done" || stageState.status === "skipped") {
		throw new Error(`stage ${stage.title} is already closed; use goldfish_stage to advance`);
	}
	if (state.paused && !options.resume && state.mode !== "uninterrupted") {
		throw new Error(
			`the run is paused at a checkpoint: ${state.checkpoint?.reason ?? "awaiting the user"}. Review the last report with the user, then pass resume: true.`,
		);
	}
	const previousStageRounds = stageRounds(state, stage.id);
	if (previousStageRounds.length >= STAGE_ROUND_CAP) {
		throw new Error(
			`${stage.title} already used its ${STAGE_ROUND_CAP} rounds. Resolve the remaining findings and advance with goldfish_stage, or accept the incomplete stage explicitly.`,
		);
	}
	if (options.tools.length > 0 && !options.tools.includes("Agent")) {
		throw new Error(
			"the native Agent tool is not available in this chat; enable the subagents extension before running a Goldfish review",
		);
	}

	const target = await readWorkspaceText(options.cwd, state.target.path);
	const text = target.text.replace(/^\uFEFF/, "");
	const newHash = sha256(text);
	const targetChanged = newHash !== state.target.hash;
	if (targetChanged) {
		state.target.hash = newHash;
		state.target.lines = lineCount(text);
		relocateFindings(state.findings, text);
		state.history.push({
			at: new Date().toISOString(),
			event: "target_changed",
			detail: "findings relocated by quote, then heading",
		});
	}
	const range = resolveRoundRange(state, stage, text);
	state.range = range;
	state.paused = false;
	state.checkpoint = null;

	const requested = [
		...new Set(options.reviewers && options.reviewers.length > 0 ? options.reviewers : stage.reviewers),
	];
	const catalog = await reviewerAvailability(options.cwd);
	const availability = new Map<string, ReviewerAvailability>();
	for (const id of requested) {
		const found = catalog.find((entry) => entry.id === id);
		if (!found) {
			throw new Error(
				`unknown reviewer "${id}"; use ${catalog.map((entry) => entry.id).join(", ")}`,
			);
		}
		availability.set(id, found);
	}
	const round = state.rounds.length + 1;
	const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 3));
	const timeoutMs =
		Math.max(60, Math.min(MAX_TIMEOUT_SECONDS, options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS)) * 1000;
	const context = stageContext(state, stage, options.cwd, artifactsDir);
	const startedAt = new Date().toISOString();

	const queue = [...requested];
	const runs: ReviewerRun[] = [];
	const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
		for (;;) {
			const reviewerId = queue.shift();
			if (!reviewerId) return;
			const available = availability.get(reviewerId) as ReviewerAvailability;
			if (!available.ok) {
				runs.push({
					result: {
						reviewer: reviewerId,
						agent: available.agent,
						status: "not_run",
						attempts: 0,
						durationMs: 0,
						findings: 0,
						error: available.problems.join("; "),
						rawPath: "",
					},
					parsed: { findings: [], noFindings: false, structured: false, notes: available.problems },
					brief: "",
				});
				continue;
			}
			const run = await dispatchReviewer({
				execute: options.execute,
				tools: options.tools,
				state,
				stage,
				reviewerId,
				range,
				text,
				context,
				round,
				dir,
				timeoutMs,
				signal: options.signal,
				available,
			});
			runs.push(run);
		}
	});
	await Promise.all(workers);
	runs.sort((a, b) => requested.indexOf(a.result.reviewer) - requested.indexOf(b.result.reviewer));

	const findings = state.findings;
	const newFindingIds: string[] = [];
	const reopenedIds: string[] = [];
	for (const run of runs) {
		// Only a completed run contributes evidence: a failed or unstructured attempt
		// must not seed the ledger with text it never properly returned.
		if (run.result.status === "completed" && run.parsed.findings.length > 0) {
			const merged = mergeFindings(findings, run.parsed.findings, {
				reviewer: run.result.reviewer,
				round,
				targetText: text,
				range,
			});
			newFindingIds.push(...merged.newFindingIds);
			reopenedIds.push(...merged.reopenedIds);
		}
	}
	if (reopenedIds.length > 0) {
		state.history.push({
			at: new Date().toISOString(),
			event: "findings_reopened",
			detail: [...new Set(reopenedIds)].join(", "),
		});
	}

	const results = runs.map((run) => run.result);
	const notRun = new Set(
		results
			.filter((result) => result.status === "failed" || result.status === "timeout" || result.status === "not_run")
			.map((result) => result.reviewer),
	);
	// A subset override can gather evidence, but it can never make the stage clean:
	// the review is only as complete as the stage's own reviewer set.
	for (const reviewer of stage.reviewers) {
		if (!requested.includes(reviewer)) notRun.add(reviewer);
	}
	const unstructured = results.filter((result) => result.status === "unstructured").map((result) => result.reviewer);
	const open = findings.filter((finding) => isOpen(finding) && !finding.stale);
	const staleFindings = findings.filter((finding) => isOpen(finding) && finding.stale);
	const escalatedOpen = findings.filter(
		(finding) => finding.status === "escalated" && !finding.stale,
	).length;
	const openBlocker = open.filter((finding) => finding.severity === "Blocker").length;
	const openMajor = open.filter((finding) => finding.severity === "Major").length;
	const clean =
		openBlocker === 0 &&
		openMajor === 0 &&
		escalatedOpen === 0 &&
		staleFindings.length === 0 &&
		notRun.size === 0 &&
		unstructured.length === 0;

	const churnFindingIds: string[] = [];
	const previousRecord = state.rounds.at(-1);
	// appliedRound is the global round number, so churn must compare it with the
	// previous global round; a stage-local number only matches in stage 1.
	const previousRound = previousRecord?.round ?? 0;
	for (const finding of findings) {
		if (!newFindingIds.includes(finding.id) && !reopenedIds.includes(finding.id)) continue;
		// A resolved finding that comes back is itself the evidence that the applied
		// fix did not take, even if the recurrence was merged into the old record.
		if (reopenedIds.includes(finding.id)) {
			churnFindingIds.push(finding.id);
			continue;
		}
		const overlapsFix = findings.some(
			(other) =>
				other.id !== finding.id &&
				other.resolution?.applied &&
				previousRecord?.stage === stage.id &&
				other.resolution.appliedRound === previousRound &&
				// Same reviewer or adjacent scope: the fix probably did not take.
				((other.reviewer === finding.reviewer &&
					Math.abs((other.scope.startLine ?? 0) - (finding.scope.startLine ?? 0)) <= 5) ||
					// An absent heading is not a shared location.
					(finding.scope.heading !== undefined &&
						other.scope.heading === finding.scope.heading)),
		);
		if (overlapsFix) churnFindingIds.push(finding.id);
	}
	const churn = churnFindingIds.length > 0;

	// Clean rounds only count consecutively on the same target text: an edit between
	// rounds reopens the question, even when the new text also reviews cleanly.
	const prior = stageRounds(state, stage.id).at(-1);
	// A churn round is not a stable clean round: a fix that did not take means the
	// next clean round is the first of the pair, not the second.
	const priorClean = prior?.clean === true && !prior.churn && prior.targetHash === newHash;
	// Churn is a stop signal even when every remaining finding is Minor: a fix
	// that did not take is evidence the round is not stable, not a clean pass.
	const converged = clean && priorClean && !churn;
	const stageRoundNumber = stageRounds(state, stage.id).length + 1;
	const capReached = stageRoundNumber >= STAGE_ROUND_CAP;
	const finishedAt = new Date().toISOString();

	const record: RoundRecord = {
		round,
		stage: stage.id,
		startedAt,
		finishedAt,
		targetHash: newHash,
		range,
		results,
		clean,
		converged,
		capReached,
		churn,
		churnFindingIds,
		newFindingIds,
		notRun: [...notRun],
		unstructured,
		openBlocker,
		openMajor,
		stale: staleFindings.length,
	};
	state.rounds.push(record);
	stageState.rounds.push(round);
	stageState.status = "in_progress";
	if (!stageState.startedAt) stageState.startedAt = startedAt;

	const newFindings = findings.filter((finding) => newFindingIds.includes(finding.id));
	const reopened = findings.filter((finding) => reopenedIds.includes(finding.id));
	const roundReport = renderRoundReport(state, record, {
		stageTitle: stage.title,
		newFindings,
		reopened,
	});
	const reportName = `round-${round}_review.md`;
	await atomicWriteText(join(dir, reportName), roundReport);
	stageState.report = stage.report;
	const stageReportPath = join(dir, stage.report);
	await backupFile(stageReportPath);
	await atomicWriteText(stageReportPath, roundReport);

	state.paused = true;
	const checkpoint: Checkpoint = converged
		? {
				stage: stage.id,
				kind: "converged",
				reason: `two consecutive clean rounds; ${findings.filter(isOpen).length} open findings remain`,
				createdAt: finishedAt,
			}
		: capReached
			? {
					stage: stage.id,
					kind: "cap",
					reason: `${STAGE_ROUND_CAP} rounds used; the stage needs an explicit decision`,
					createdAt: finishedAt,
				}
			: churn
				? {
						stage: stage.id,
						kind: "churn",
						reason: `new findings overlap a fix applied after round ${previousRound}`,
						createdAt: finishedAt,
					}
				: {
						stage: stage.id,
						kind: "round_complete",
						reason: clean
							? "clean round; one more clean round is required to converge"
							: staleFindings.length > 0
								? `${staleFindings.length} open finding(s) could not be relocated; locate or decide them before this round can be clean`
								: escalatedOpen > 0
									? `${escalatedOpen} escalated finding(s) await a human decision; an escalation keeps the round not clean`
									: notRun.size > 0
										? `${notRun.size} stage reviewer(s) did not run; the round cannot be clean`
										: unstructured.length > 0
											? `${unstructured.length} reviewer(s) did not return the contract; the round cannot be clean`
											: `${openBlocker} Blocker and ${openMajor} Major findings are open`,
						createdAt: finishedAt,
					};
	state.checkpoint = checkpoint;
	state.history.push({
		at: finishedAt,
		event: `round_${round}_recorded`,
		detail: `${results.map((result) => `${result.reviewer}:${result.status}`).join(", ")}`,
	});
	await saveReviewState(dir, state);

	return {
		state,
		record,
		report: roundReport,
		reportPath: join(dir, reportName),
		briefs: runs.filter((run) => run.brief !== "").map((run) => join(dir, run.brief)),
	};
}
