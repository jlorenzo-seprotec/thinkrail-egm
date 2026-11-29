import { join } from "node:path";
import { STAGES } from "./catalog.ts";
import { isOpen } from "./findings.ts";
import { renderConsolidatedReport } from "./reports.ts";
import { atomicWriteText, backupFile, readWorkspaceText, redactSecrets, sha256 } from "./security.ts";
import { DEFAULT_ARTIFACTS_DIR, loadReviewState, saveReviewState } from "./state.ts";
import type { Finding, ResolutionAction, ReviewState } from "./types.ts";

export type StageDecision =
	| "proceed"
	| "resolve"
	| "manual_edit"
	| "pause"
	| "conclude"
	| "accept_incomplete"
	| "start";

export interface StageOptions {
	cwd: string;
	artifactsDir?: string;
	runId: string;
	decision: StageDecision;
	stage?: string;
	reason?: string;
	acceptIncomplete?: boolean;
}

export interface StageOutcome {
	state: ReviewState;
	message: string;
	open?: Finding[];
	report?: string;
	reportPath?: string;
}

function currentSpec(state: ReviewState) {
	return STAGES[state.currentStage];
}

async function finalize(
	state: ReviewState,
	dir: string,
	reason: string,
): Promise<{ report: string; path: string }> {
	// Mark the run finalized before rendering: the report renders its own state.
	state.currentStage = STAGES.length;
	const report = renderConsolidatedReport(state);
	const path = join(dir, "consolidated_review_report.md");
	// Replace the report atomically and keep the previous copy if a finalize is re-run.
	await backupFile(path);
	await atomicWriteText(path, report);
	state.finalReport = "consolidated_review_report.md";
	state.paused = false;
	state.checkpoint = null;
	state.history.push({ at: new Date().toISOString(), event: "finalized", detail: redactSecrets(reason) });
	return { report, path };
}

/** Stage transitions are explicit and recorded; nothing advances on its own. */
export async function advanceStage(options: StageOptions): Promise<StageOutcome> {
	const artifactsDir = options.artifactsDir ?? DEFAULT_ARTIFACTS_DIR;
	const { state, dir } = await loadReviewState(options.cwd, artifactsDir, options.runId);
	const stage = currentSpec(state);
	const stageState = state.stages[state.currentStage];

	if (options.decision === "start") {
		if (state.finalReport || state.currentStage >= STAGES.length) {
			throw new Error("this run is finalized; start a new run");
		}
		const index = STAGES.findIndex(
			(spec) => options.stage === spec.id || options.stage === String(spec.number),
		);
		if (index < 0) throw new Error(`unknown stage "${options.stage ?? ""}"`);
		const target = state.stages[index];
		if (!target) throw new Error("that stage is not part of this run");
		if (target.status === "done") throw new Error(`${target.title} is already done`);
		if (index < state.currentStage) {
			// Replaying an earlier stage would leave later stages half-reviewed and
			// could flip a done stage back to in_progress. A new run is the honest way.
			throw new Error(
				`${target.title} is behind the current stage; start a new run to review it again`,
			);
		}
		if (index > state.currentStage) {
			// Jumping forward abandons every stage before the target that never ran.
			// Marking them skipped (instead of pending) keeps finalization and the
			// coverage report from claiming a stage is still outstanding.
			for (const [at, entry] of state.stages.entries()) {
				if (at >= index || entry.status === "done" || entry.status === "skipped") continue;
				entry.status = "skipped";
				state.history.push({
					at: new Date().toISOString(),
					event: "stage_skipped",
					detail: entry.id,
				});
			}
		}
		state.currentStage = index;
		target.status = "in_progress";
		target.startedAt ??= new Date().toISOString();
		state.paused = false;
		state.checkpoint = {
			stage: target.id,
			kind: "start",
			reason: redactSecrets(options.reason ?? "stage selected explicitly"),
			createdAt: new Date().toISOString(),
		};
		await saveReviewState(dir, state);
		return { state, message: `Started ${target.title}.` };
	}

	if (!stage || !stageState) throw new Error("this run is finalized; start a new run");

	if (options.decision === "pause" || options.decision === "manual_edit") {
		state.paused = true;
		state.checkpoint = {
			stage: stage.id,
			kind: options.decision === "pause" ? "round_complete" : "manual_edit",
			reason: redactSecrets(
				options.reason ??
					(options.decision === "pause" ? "paused by the user" : "the Elephant is editing the document"),
			),
			createdAt: new Date().toISOString(),
		};
		await saveReviewState(dir, state);
		return {
			state,
			message: options.decision === "pause" ? "Run paused." : "Edit the document, then resume with the next round.",
		};
	}

	if (options.decision === "resolve") {
		const open = state.findings
			.filter(isOpen)
			.sort((a, b) => (a.severity === "Blocker" ? 0 : a.severity === "Major" ? 1 : 2) - (b.severity === "Blocker" ? 0 : b.severity === "Major" ? 1 : 2));
		state.paused = true;
		state.checkpoint = {
			stage: stage.id,
			kind: "manual_edit",
			reason: redactSecrets(options.reason ?? `${open.length} findings are awaiting a decision`),
			createdAt: new Date().toISOString(),
		};
		await saveReviewState(dir, state);
		return {
			state,
			open,
			message:
				open.length === 0
					? "No open findings. Proceed to the next stage or finalize."
					: `Decide each finding with goldfish_resolve (${open.map((entry) => entry.id).join(", ")}).`,
		};
	}

	if (options.decision === "conclude") {
		for (const entry of state.stages) {
			// Concluding is an explicit stop, not a pass. A stage that was still in
			// progress was never closed on its own terms, so it is skipped rather than
			// reported as done; only stages already closed stay done.
			if (entry.status === "in_progress" || entry.status === "pending") {
				entry.status = "skipped";
				state.history.push({
					at: new Date().toISOString(),
					event: "stage_skipped",
					detail: entry.id,
				});
			}
		}
		const result = await finalize(state, dir, options.reason ?? "concluded by the user");
		await saveReviewState(dir, state);
		return { state, message: "Review finalized.", report: result.report, reportPath: result.path };
	}

	const isLast = !state.stages.slice(state.currentStage + 1).some((entry) => entry.status !== "skipped");
	const rounds = state.rounds.filter((record) => record.stage === stage.id);
	const last = rounds.at(-1);
	if (options.decision === "proceed" || options.decision === "accept_incomplete") {
		if (options.decision === "proceed" && rounds.length === 0) {
			throw new Error(`${stage.title} has no recorded round; run goldfish_round before advancing`);
		}
		const acceptReason = (options.reason ?? "").trim();
		if (
			options.decision === "accept_incomplete" &&
			redactSecrets(acceptReason).trim().length < 10
		) {
			throw new Error(
				"accept_incomplete requires a reason of at least 10 characters: the report must say what the user accepted, not just that the stage stopped",
			);
		}
		if (options.decision === "proceed" && !last?.converged) {
			throw new Error(
				`${stage.title} has not converged (last round: ${
					last?.clean ? "clean once" : "not clean"
				}). Resolve the findings and run another round, or pass decision "accept_incomplete" with a reason.`,
			);
		}
		if (options.decision === "proceed") {
			// Convergence is historical: a later decision can leave a Blocker, Major,
			// escalation, or stale finding open. Re-check the live ledger before closing.
			const blocking = state.findings.filter(
				(finding) =>
					isOpen(finding) &&
					(Boolean(finding.stale) || finding.status === "escalated" || finding.severity !== "Minor"),
			);
			if (blocking.length > 0) {
				throw new Error(
					`${stage.title} still has ${blocking.length} open finding(s) that block closure: ${blocking
						.map((finding) => `${finding.id} (${finding.severity}, ${finding.status})`)
						.join(", ")}. Resolve them or accept the stage as incomplete with a reason.`,
				);
			}
		}
		if (options.decision === "proceed" && last) {
			const current = await readWorkspaceText(options.cwd, state.target.path).catch(() => undefined);
			if (!current) {
				throw new Error(
					`${stage.title} cannot be closed: ${state.target.path} can no longer be read; restore it or record a manual decision`,
				);
			}
			if (sha256(current.text) !== last.targetHash) {
				throw new Error(
					`${stage.title} changed after its clean round; run goldfish_round again so the clean result applies to the current text`,
				);
			}
		}
		stageState.status = "done";
		stageState.finishedAt = new Date().toISOString();
		if (options.decision === "accept_incomplete") {
			stageState.acceptedIncomplete = redactSecrets(acceptReason);
		}
		state.history.push({
			at: new Date().toISOString(),
			event: options.decision === "accept_incomplete" ? "stage_accepted_incomplete" : "stage_done",
			detail: stage.id,
		});
		if (isLast) {
			const result = await finalize(state, dir, `${stage.title} closed; all requested stages are done`);
			await saveReviewState(dir, state);
			return { state, message: "All stages are done. Review finalized.", report: result.report, reportPath: result.path };
		}
		const nextIndex = state.stages.findIndex(
			(entry, index) =>
				index > state.currentStage && entry.status !== "skipped" && entry.status !== "done",
		);
		if (nextIndex < 0) {
			const result = await finalize(state, dir, "no further stages");
			await saveReviewState(dir, state);
			return { state, message: "Review finalized.", report: result.report, reportPath: result.path };
		}
		state.currentStage = nextIndex;
		const next = state.stages[nextIndex];
		if (next) {
			next.status = "in_progress";
			next.startedAt ??= new Date().toISOString();
		}
		state.paused = true;
		state.checkpoint = {
			stage: stage.id,
			kind: "stage_complete",
			reason: redactSecrets(
				options.reason ?? `${stage.title} closed; confirm before ${next?.title ?? "the next stage"}`,
			),
			createdAt: new Date().toISOString(),
		};
		await saveReviewState(dir, state);
		return {
			state,
			message: `${stage.title} closed. Next: ${next?.title ?? "none"}. Confirm before running its first round.`,
		};
	}

	throw new Error(`unknown stage decision "${options.decision}"`);
}

export interface ResolveOptions {
	cwd: string;
	artifactsDir?: string;
	runId: string;
	findingId: string;
	action: ResolutionAction;
	reason?: string;
	proposedEdit?: string;
	approved?: boolean;
	applied?: boolean;
}

const STATUS_BY_ACTION: Record<ResolutionAction, Finding["status"]> = {
	// A proposal is not a closure: until the Elephant applies it, the finding is open.
	propose_fix: "open",
	contest: "contested",
	escalate: "escalated",
	decline: "declined",
};

export interface ResolveOutcome {
	state: ReviewState;
	finding: Finding;
	open: number;
	message: string;
}

/**
 * Records a decision. It never writes to the target: an approved fix is applied
 * by the Elephant, and `applied` is an assertion about that edit, not an action.
 */
export async function resolveFinding(options: ResolveOptions): Promise<ResolveOutcome> {
	if (!["propose_fix", "contest", "escalate", "decline"].includes(options.action)) {
		throw new Error(`unknown action "${options.action}"`);
	}
	if (options.applied && options.action !== "propose_fix") {
		throw new Error("only propose_fix can be applied; contest, escalate and decline record a decision");
	}
	const artifactsDir = options.artifactsDir ?? DEFAULT_ARTIFACTS_DIR;
	const { state, dir } = await loadReviewState(options.cwd, artifactsDir, options.runId);
	if (state.finalReport || state.currentStage >= STAGES.length) {
		throw new Error("this run is finalized; its ledger is closed — start a new run to change the document again");
	}
	const finding = state.findings.find((entry) => entry.id === options.findingId);
	if (!finding) throw new Error(`no finding "${options.findingId}" in run ${state.id}`);
	if (finding.resolution?.applied) {
		throw new Error(`${finding.id} is already recorded as applied; do not resolve it twice`);
	}
	// Applying an already-approved proposal is a second, small call. It inherits the
	// recorded reason, edit, and approval instead of asking the Elephant to repeat them.
	const prior = finding.resolution;
	const applyExisting =
		options.applied === true &&
		prior?.action === "propose_fix" &&
		prior.approved === true;
	if (applyExisting && options.approved === false) {
		throw new Error("this proposal is already approved; applied: true cannot un-approve it");
	}
	if (applyExisting && options.proposedEdit && options.proposedEdit.trim() !== prior.proposedEdit) {
		throw new Error(
			"applied: true reuses the approved proposal; omit proposedEdit, or record a new decision instead",
		);
	}
	const reason = (options.reason ?? (applyExisting ? prior.reason : "")).trim();
	const proposedEdit = (options.proposedEdit ?? (applyExisting ? prior.proposedEdit : ""))?.trim();
	if (reason.length < 10) {
		throw new Error("a reason of at least 10 characters is required; a decision without one is not reviewable");
	}
	if (options.action === "propose_fix" && (proposedEdit ?? "").length < 10) {
		throw new Error("propose_fix requires proposedEdit: the smallest concrete edit, not a restatement");
	}
	if (options.applied && options.approved !== true && !applyExisting) {
		throw new Error("applied: true requires approved: true; an unapproved fix is not applied");
	}
	const lastRound = state.rounds.at(-1)?.round ?? 0;
	finding.resolution = {
		action: options.action,
		reason: redactSecrets(reason),
		proposedEdit: proposedEdit ? redactSecrets(proposedEdit) : undefined,
		approved: options.approved === true || applyExisting,
		applied: options.applied === true,
		appliedRound: options.applied ? lastRound : undefined,
		decidedAt: new Date().toISOString(),
	};
	finding.status = options.action === "propose_fix" && options.applied ? "resolved" : STATUS_BY_ACTION[options.action];
	state.history.push({
		at: new Date().toISOString(),
		event: `finding_${options.action}`,
		detail: `${finding.id}${options.applied ? " (applied)" : ""}`,
	});
	await saveReviewState(dir, state);
	const open = state.findings.filter(isOpen).length;
	return {
		state,
		finding,
		open,
		message:
			options.action === "escalate"
				? `${finding.id} escalated; it stays open and blocks convergence until a human decides.`
				: `${finding.id} recorded as ${finding.status}. ${open} open finding(s) remain.`,
	};
}
