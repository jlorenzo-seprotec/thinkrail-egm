/** Shapes shared by the review and drift engines. No behaviour lives here. */

export const SEVERITIES = ["Blocker", "Major", "Minor"] as const;
export type Severity = (typeof SEVERITIES)[number];

export type ResolutionAction = "propose_fix" | "contest" | "escalate" | "decline";

export type FindingStatus =
	| "open"
	| "contested"
	| "declined"
	| "escalated"
	| "resolved";

export type ReviewerStatus =
	| "completed"
	| "failed"
	| "timeout"
	| "unstructured"
	| "not_run";

export interface FindingScope {
	startLine?: number;
	endLine?: number;
	heading?: string;
	quote?: string;
	/** No usable location was given; the round range stands in for it. */
	coarse?: boolean;
}

export interface Resolution {
	action: ResolutionAction;
	reason: string;
	proposedEdit?: string;
	approved?: boolean;
	applied?: boolean;
	appliedRound?: number;
	decidedAt: string;
}

export interface Finding {
	/** Stable for the life of a run: `<reviewer>-r<round>-<n>` of its first occurrence. */
	id: string;
	reviewer: string;
	round: number;
	severity: Severity;
	/** The severity the reviewer wrote when it was not one of Blocker/Major/Minor. */
	sourceSeverity?: string;
	title: string;
	description: string;
	rationale?: string;
	suggestion?: string;
	scope: FindingScope;
	status: FindingStatus;
	firstRound: number;
	lastRound: number;
	occurrences: number;
	/** Raw ids this finding absorbed (repeat occurrences in later rounds). */
	aliases: string[];
	/** Reviewer ids that independently reported the same issue in the same round. */
	alsoReportedBy: string[];
	relocated?: boolean;
	stale?: boolean;
	severityCorrected?: boolean;
	resolution?: Resolution;
	/** Applied fixes that a later recurrence reopened, oldest first. */
	resolutionHistory?: Resolution[];
}

export interface ReviewerResult {
	reviewer: string;
	agent: string;
	status: ReviewerStatus;
	attempts: number;
	durationMs: number;
	findings: number;
	sessionId?: string;
	error?: string;
	rawPath?: string;
}

export interface RoundRecord {
	round: number;
	stage: string;
	startedAt: string;
	finishedAt: string;
	targetHash: string;
	range: LineRange | null;
	results: ReviewerResult[];
	clean: boolean;
	converged: boolean;
	capReached: boolean;
	churn: boolean;
	churnFindingIds: string[];
	newFindingIds: string[];
	notRun: string[];
	/** Reviewers that ran but did not return the required structured contract. */
	unstructured?: string[];
	openBlocker: number;
	openMajor: number;
	/** Open findings whose location could not be relocated in this round. */
	stale?: number;
}

export interface LineRange {
	startLine: number;
	endLine: number;
}

export interface StageState {
	id: StageId;
	title: string;
	status: "pending" | "in_progress" | "done" | "skipped";
	report: string;
	startedAt?: string;
	finishedAt?: string;
	rounds: number[];
	reviewers: string[];
	acceptedIncomplete?: string;
}

export const STAGE_IDS = [
	"initial_zoom_out",
	"comprehension",
	"design_critique",
	"intermediate_zoom_out",
	"implementation_readiness",
] as const;
export type StageId = (typeof STAGE_IDS)[number];

export interface Checkpoint {
	stage: StageId | "loop";
	kind:
		| "stage_complete"
		| "round_complete"
		| "converged"
		| "cap"
		| "churn"
		| "manual_edit"
		| "start";
	reason: string;
	createdAt: string;
}

export interface ReviewState {
	schemaVersion: 1;
	kind: "review";
	id: string;
	createdAt: string;
	updatedAt: string;
	mode: "interactive" | "uninterrupted";
	target: {
		path: string;
		absPath: string;
		hash: string;
		lines: number;
	};
	semanticTarget: string;
	implementationTarget?: string;
	range: LineRange | null;
	context: string[];
	stages: StageState[];
	currentStage: number;
	checkpoint: Checkpoint | null;
	paused: boolean;
	rounds: RoundRecord[];
	findings: Finding[];
	finalReport?: string;
	history: { at: string; event: string; detail?: string }[];
}

export interface DriftEvidence {
	path: string;
	startLine?: number;
	endLine?: number;
	quote?: string;
	symbol?: string;
}

export const DRIFT_CATEGORIES = [
	"missing_feature",
	"incomplete_model",
	"logic_shortcut",
	"architectural_divergence",
	"undocumented_logic",
	"stale_reference",
] as const;
export type DriftCategory = (typeof DRIFT_CATEGORIES)[number];

export interface DriftFindingInput {
	category: DriftCategory;
	doc: { line: number; quote?: string };
	description: string;
	expected?: string;
	actual?: string;
	evidence: DriftEvidence[];
	expectedAbsent?: { symbol: string; searched: string[] };
	severity?: "high" | "medium" | "low";
	suggestion?: string;
}

export interface DriftFinding extends DriftFindingInput {
	id: string;
	docPath: string;
	status: "verified" | "unverifiable" | "rejected";
	confidence: "high" | "medium" | "low";
	problems: string[];
	evidenceChecked: number;
}

export interface DriftDocument {
	path: string;
	kind: "spec" | "readme" | "design-doc" | "document";
	id?: string;
	type?: string;
	title?: string;
	links: string[];
	bytes: number;
	status: "pending" | "recorded" | "skipped";
	findings: number;
	recordedAt?: string;
}

export interface DriftScanState {
	schemaVersion: 1;
	kind: "drift";
	id: string;
	createdAt: string;
	updatedAt: string;
	root: string;
	scope: string;
	documents: DriftDocument[];
	findings: DriftFinding[];
	includeUnverified: boolean;
	/** Present when discovery itself was incomplete: absent in older scans. */
	discovery?: {
		skipped: number;
		examples: string[];
		truncated: boolean;
	};
	report?: string;
}
