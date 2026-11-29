import { SEVERITIES, type Finding, type LineRange, type Severity } from "./types.ts";
import {
	findQuoteLine,
	headings,
	lineCount,
	normalizeWhitespace,
	resolveSemanticRange,
} from "./text.ts";
import { redactSecrets, truncate } from "./security.ts";

export interface ParsedFinding {
	severity: Severity;
	sourceSeverity?: string;
	title: string;
	description: string;
	rationale?: string;
	suggestion?: string;
	scope: Finding["scope"];
}

export interface ParsedOutput {
	findings: ParsedFinding[];
	structured: boolean;
	noFindings: boolean;
	summary?: string;
	notes: string[];
}

export interface OutputContext {
	reviewer: string;
	round: number;
	text: string;
	range: LineRange;
}

const SEVERITY_MAP: Record<string, Severity> = {
	blocker: "Blocker",
	blocking: "Blocker",
	critical: "Blocker",
	severe: "Blocker",
	major: "Major",
	high: "Major",
	important: "Major",
	minor: "Minor",
	low: "Minor",
	medium: "Minor",
	moderate: "Minor",
	nit: "Minor",
	info: "Minor",
	trivial: "Minor",
};

function normalizeSeverity(raw: unknown): { severity: Severity; sourceSeverity?: string } {
	const text = String(raw ?? "").trim();
	const key = text.toLowerCase().replace(/[^a-z]/g, "");
	const mapped = SEVERITY_MAP[key];
	if (!mapped) return { severity: "Major", sourceSeverity: text || "unspecified" };
	return { severity: mapped, sourceSeverity: SEVERITIES.includes(text as Severity) ? undefined : text };
}

function asNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
	if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value);
	return undefined;
}

function scopeFrom(value: unknown, target: string, range: LineRange): Finding["scope"] {
	const scope: Finding["scope"] = {};
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		scope.startLine = asNumber(record.startLine ?? record.start ?? record.line);
		scope.endLine = asNumber(record.endLine ?? record.end ?? record.startLine ?? record.line);
		if (typeof record.heading === "string" && record.heading.trim() !== "") {
			const claimed = normalizeWhitespace(record.heading.replace(/^#{1,6}\s*/, ""));
			// A heading that is not in the reviewed text is not a location. Fall back
			// to the cited line or to the reviewed range instead of displaying it.
			if ([...headings(target)].some((heading) => normalizeWhitespace(heading.text) === claimed)) {
				scope.heading = claimed;
			}
		}
		if (typeof record.quote === "string" && normalizeWhitespace(record.quote).length >= 8) {
			scope.quote = truncate(record.quote.trim(), 400);
		}
	}
	const total = Math.max(1, lineCount(target));
	if (scope.startLine !== undefined) {
		scope.startLine = Math.min(Math.max(1, scope.startLine), total);
	}
	if (scope.endLine !== undefined) {
		scope.endLine = Math.min(Math.max(1, scope.endLine), total);
	}
	if (scope.startLine !== undefined && scope.endLine !== undefined && scope.endLine < scope.startLine) {
		[scope.startLine, scope.endLine] = [scope.endLine, scope.startLine];
	}
	const preferred = scope.startLine;
	if (scope.quote) {
		const line = findQuoteLine(target, scope.quote, preferred);
		if (line === undefined) {
			// A quote that does not occur in the reviewed text is not evidence. Keep
			// the reviewer's line, but never display an unfindable quote beside it.
			scope.quote = undefined;
		} else if (scope.startLine === undefined) {
			scope.startLine = line;
			scope.endLine = line;
		} else if (line < scope.startLine || line > (scope.endLine ?? scope.startLine)) {
			// The verbatim quote is the stronger location. When it falls outside the
			// cited range, show the text the reviewer actually quoted rather than an
			// unrelated slice.
			scope.startLine = line;
			scope.endLine = line;
		}
	}
	if (!scope.heading) {
		const line = scope.startLine ?? (scope.quote ? findQuoteLine(target, scope.quote) : undefined);
		if (line !== undefined) {
			const heading = [...headings(target)].reverse().find((entry) => entry.line <= line);
			if (heading) scope.heading = heading.text;
		}
	}
	// A finding with no location is located at the reviewed range, not at line 1.
	if (scope.startLine === undefined) {
		scope.startLine = range.startLine;
		scope.endLine = range.endLine;
		scope.coarse = true;
	}
	return scope;
}

function candidateObjects(text: string): { value: unknown; index: number }[] {
	const results: { value: unknown; index: number }[] = [];
	const fence = /```(?:json|JSON)?\s*\n([\s\S]*?)```/g;
	for (const match of text.matchAll(fence)) {
		const body = (match[1] ?? "").trim();
		if (!body.startsWith("{") && !body.startsWith("[")) continue;
		try {
			results.push({ value: JSON.parse(body), index: match.index ?? 0 });
		} catch {
			// Not every fenced block is JSON; prose blocks are ignored.
		}
	}
	const whole = text.trim();
	if (whole.startsWith("{") || whole.startsWith("[")) {
		try {
			results.push({ value: JSON.parse(whole), index: 0 });
		} catch {
			// ignore
		}
	}
	return results;
}

function findingsFromObject(value: unknown): Record<string, unknown>[] {
	if (Array.isArray(value)) return value.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object");
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const list = record.findings ?? record.issues ?? record.items;
		if (Array.isArray(list)) {
			return list.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object");
		}
	}
	return [];
}

function fromStructured(record: Record<string, unknown>, context: OutputContext): ParsedFinding | undefined {
	const title = String(record.title ?? record.issue ?? record.name ?? "").trim();
	const description = String(
		record.description ?? record.detail ?? record.why ?? record.rationale ?? "",
	).trim();
	if (title === "" && description === "") return undefined;
	const { severity, sourceSeverity } = normalizeSeverity(record.severity ?? record.priority);
	return {
		severity,
		sourceSeverity,
		title: truncate(title || description.split(/\n/)[0] || "Untitled finding", 160),
		description: truncate(description || title, 4000),
		rationale:
			typeof record.rationale === "string" && record.rationale.trim() !== title
				? truncate(record.rationale.trim(), 2000)
				: undefined,
		suggestion:
			typeof record.suggestion === "string" && record.suggestion.trim() !== ""
				? truncate(record.suggestion.trim(), 2000)
				: typeof record.fix === "string"
					? truncate(record.fix.trim(), 2000)
					: undefined,
		scope: scopeFrom(record.scope ?? record.location ?? record.lines, context.text, context.range),
	};
}

function stripMarkdown(text: string): string {
	return text
		.replace(/`([^`]*)`/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.trim();
}

function fromMarkdown(text: string, context: OutputContext): ParsedFinding[] {
	const lines = text.split(/\r\n|\r|\n/);
	const findings: ParsedFinding[] = [];
	let current: { heading: string; body: string[] } | undefined;
	const flush = () => {
		if (!current) return;
		const heading = current.heading;
		const headingMatch = heading.match(
			/^(?:#{2,6}\s*)?(?:\d+[.)]\s*)?(?:\[|\()?\s*(Blocker|Blocking|Critical|Major|High|Important|Minor|Low|Medium|Nit|Info|Trivial)\s*(?:\]|\))?\s*[:.-]?\s*(.*)$/i,
		);
		if (!headingMatch) {
			current = undefined;
			return;
		}
		const { severity, sourceSeverity } = normalizeSeverity(headingMatch[1]);
		const title = stripMarkdown(headingMatch[2] ?? "").replace(/^[-–—:]\s*/, "") || "Untitled finding";
		const body = current.body.join("\n").trim();
		const field = (names: string[]) => {
			const pattern = new RegExp(`(?:^|\\n)\\s*(?:[-*]\\s*)?(?:\\*\\*)?(?:${names.join("|")})(?:\\*\\*)?\\s*[:\\-]\\s*([\\s\\S]*?)(?=\\n\\s*(?:[-*]\\s*)?(?:\\*\\*)?[A-Z][A-Za-z ]{1,24}(?:\\*\\*)?\\s*[:\\-]|$)`, "i");
			const match = body.match(pattern);
			return match?.[1]?.trim();
		};
		const location = field(["Scope", "Location", "Lines?", "Where"]);
		const scope: Record<string, unknown> = {};
		if (location) {
			const lineMatch = location.match(/(\d+)\s*(?:-|–|to)\s*(\d+)/);
			if (lineMatch) {
				scope.startLine = Number(lineMatch[1]);
				scope.endLine = Number(lineMatch[2]);
			}
			const quote = location.match(/["“](.{8,}?)["”]/);
			if (quote) scope.quote = quote[1];
			const headingName = location.match(/(?:section|heading)\s*[:=]?\s*["“]?([^"”\n,]+)/i);
			if (headingName) scope.heading = headingName[1];
		}
		if (!scope.quote) {
			const quote = body.match(/["“]([^"”\n]{8,160})["”]/);
			if (quote) scope.quote = quote[1];
		}
		findings.push({
			severity,
			sourceSeverity,
			title: truncate(title, 160),
			description: truncate(field(["Description", "Detail", "Why", "Problem", "Issue"]) ?? body ?? title, 4000),
			rationale: field(["Rationale", "Impact", "Because"]) ?? undefined,
			suggestion: field(["Suggestion", "Fix", "Recommendation", "Proposed fix"]) ?? undefined,
			scope: scopeFrom(scope, context.text, context.range),
		});
		current = undefined;
	};
	for (const line of lines) {
		const isHeading = /^#{2,6}\s+/.test(line);
		if (isHeading) {
			flush();
			current = { heading: line.trim(), body: [] };
			continue;
		}
		if (current) current.body.push(line);
	}
	flush();
	return findings;
}

const NO_FINDINGS =
	/\b(no (?:material )?(?:findings|issues|problems)|nothing to report|no concerns|looks good|LGTM|clean round|zero findings)\b/i;

/**
 * A reviewer that writes "looks good, but ..." has not declared a clean round.
 * Strip the clean phrase itself, then refuse the claim if anything finding-shaped
 * remains — an unstructured contradiction is safer treated as a dirty round.
 */
function declaresNoFindings(text: string): boolean {
	const match = NO_FINDINGS.exec(text);
	if (!match) return false;
	const before = text.slice(Math.max(0, (match.index ?? 0) - 24), match.index ?? 0);
	if (/\b(?:not|never|isn't|isnt|no\s+longer)\b(?:\s+\w+){0,2}\s*$/i.test(before)) return false;
	const remainder = text.replace(NO_FINDINGS, " ");
	return !/\b(?:but|however|although|yet|problem|issue|finding|risk|missing|bug|flaw|should|cannot|fails?|incorrect|wrong|unclear|weak|gap)\b/i.test(
		remainder,
	);
}

export function parseReviewerOutput(output: string, context: OutputContext): ParsedOutput {
	// The parsed form is persisted in state.json; keep credential-shaped text out of
	// the ledger as well as out of the raw transcript and the rendered report.
	const text = redactSecrets(output).trim();
	if (text === "") {
		return { findings: [], structured: false, noFindings: false, notes: ["empty reviewer output"] };
	}
	let findings: ParsedFinding[] = [];
	let structured = false;
	let summary: string | undefined;
	let declaredEmpty = false;
	const objects = candidateObjects(text);
	for (const object of [...objects].reverse()) {
		const list = findingsFromObject(object.value);
		const record = object.value as Record<string, unknown>;
		let empty = false;
		if (record && typeof record === "object" && !Array.isArray(record)) {
			if (typeof record.summary === "string") summary = truncate(record.summary, 2000);
			const rawFindings = record.findings;
			empty =
				record.noFindings === true ||
				record.findingsEmpty === true ||
				(Array.isArray(rawFindings) && rawFindings.length === 0);
			if (empty) declaredEmpty = true;
		}
		if (list.length > 0 || empty) {
			findings = list
				.map((entry) => fromStructured(entry, context))
				.filter((entry): entry is ParsedFinding => Boolean(entry));
			structured = findings.length > 0 || list.length === 0;
			break;
		}
		if (Array.isArray(object.value)) {
			findings = object.value
				.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
				.map((entry) => fromStructured(entry, context))
				.filter((entry): entry is ParsedFinding => Boolean(entry));
			structured = true;
			if (object.value.length === 0) declaredEmpty = true;
			break;
		}
	}

	const notes: string[] = [];
	if (findings.length === 0) {
		const markdown = fromMarkdown(text, context);
		if (markdown.length > 0) {
			findings = markdown;
			notes.push("no structured JSON block; parsed the markdown findings layout");
		}
	}

	const noFindings = findings.length === 0 && (declaredEmpty || declaresNoFindings(text));
	if (findings.length === 0 && !noFindings) {
		notes.push("reviewer returned prose that is neither a finding nor an explicit no-findings statement");
	}
	return { findings, structured, noFindings, summary, notes };
}

/** Normalize a title for identity, dropping the parts reviewers vary most. */
export function titleKey(title: string): string {
	return normalizeWhitespace(
		title
			.toLowerCase()
			.replace(/[`*_>#]/g, "")
			.replace(/^(finding|issue|problem|concern)\s*\d*\s*[:.-]?\s*/, "")
			.replace(/\b(the|a|an|is|are|of|to|in|on|for|and|or|this|that)\b/g, " ")
			.replace(/[^a-z0-9 ]+/g, " "),
	);
}

function tokens(text: string): Set<string> {
	return new Set(titleKey(text).split(" ").filter((word) => word.length > 2));
}

export function titleSimilarity(a: string, b: string): number {
	const left = tokens(a);
	const right = tokens(b);
	if (left.size === 0 || right.size === 0) return 0;
	let shared = 0;
	for (const token of left) if (right.has(token)) shared++;
	return shared / Math.min(left.size, right.size);
}

export function scopeOverlap(a: Finding["scope"], b: Finding["scope"]): number {
	if (a.heading && b.heading && titleKey(a.heading) === titleKey(b.heading)) return 1;
	const aStart = a.startLine;
	const aEnd = a.endLine ?? aStart;
	const bStart = b.startLine;
	const bEnd = b.endLine ?? bStart;
	if (aStart === undefined || bStart === undefined) return 0;
	const overlap = Math.min(aEnd ?? aStart, bEnd ?? bStart) - Math.max(aStart, bStart);
	if (overlap >= 0) return overlap === 0 ? 0.6 : 1;
	const distance = Math.min(Math.abs(aStart - (bEnd ?? bStart)), Math.abs((aEnd ?? aStart) - bStart));
	return distance <= 3 ? 0.7 : 0;
}

function sameFinding(a: Finding, b: { title: string; scope: Finding["scope"] }): boolean {
	const similarity = titleSimilarity(a.title, b.title);
	const overlap = scopeOverlap(a.scope, b.scope);
	if (similarity >= 0.85 && (overlap > 0 || a.scope.coarse || b.scope.coarse)) return true;
	if (similarity >= 0.58 && overlap >= 0.6) return true;
	return similarity >= 0.95;
}

export interface MergeResult {
	findings: Finding[];
	newFindingIds: string[];
	reopenedIds: string[];
	mergedIds: string[];
}

export interface MergeOptions {
	reviewer: string;
	round: number;
	targetText: string;
	range: LineRange;
}

/**
 * Merge one reviewer's parsed output into the run ledger. Identity is reviewer +
 * title similarity + scope overlap; cross-reviewer matches are folded in with
 * `alsoReportedBy` rather than silently dropped.
 */
export function mergeFindings(
	existing: Finding[],
	parsed: ParsedFinding[],
	options: MergeOptions,
): MergeResult {
	const findings = existing;
	const newFindingIds: string[] = [];
	const reopenedIds: string[] = [];
	const mergedIds: string[] = [];
	for (const entry of parsed) {
		let match = findings.find(
			(finding) => finding.reviewer === options.reviewer && sameFinding(finding, entry),
		);
		if (!match) {
			match = findings.find(
				(finding) => finding.reviewer !== options.reviewer && sameFinding(finding, entry),
			);
			if (match && !match.alsoReportedBy.includes(options.reviewer)) {
				match.alsoReportedBy.push(options.reviewer);
				mergedIds.push(match.id);
			}
		}
		if (match) {
			const wasApplied = match.resolution?.applied === true;
			match.occurrences++;
			match.lastRound = options.round;
			match.stale = false;
			if (entry.severity === "Blocker" || (entry.severity === "Major" && match.severity === "Minor")) {
				if (match.severity !== entry.severity) match.severityCorrected = true;
				match.severity = entry.severity;
			}
			if (entry.description.length > match.description.length) match.description = entry.description;
			if (entry.suggestion && !match.suggestion) match.suggestion = entry.suggestion;
			// A recurrence may point at the moved text. Prefer the new precise scope;
			// never replace a precise location with the reviewed range fallback.
			if (!entry.scope.coarse) match.scope = entry.scope;
			if (wasApplied) {
				// Keep the applied decision in history: the recurrence is evidence the fix
				// did not take, and a later reader must still see what was applied.
				if (match.resolution) {
					match.resolutionHistory = [...(match.resolutionHistory ?? []), match.resolution];
				}
				match.status = "open";
				match.resolution = undefined;
				reopenedIds.push(match.id);
			}
			if (match.status !== "open") {
				// A human decision persists across rounds; recurrence alone does not undo it.
				match.lastRound = options.round;
			}
			continue;
		}
		let n = findings.filter((finding) => finding.reviewer === options.reviewer && finding.firstRound === options.round).length + 1;
		let id = `${options.reviewer}-r${options.round}-${n}`;
		while (findings.some((finding) => finding.id === id)) {
			n++;
			id = `${options.reviewer}-r${options.round}-${n}`;
		}
		const finding: Finding = {
			id,
			reviewer: options.reviewer,
			round: options.round,
			severity: entry.severity,
			sourceSeverity: entry.sourceSeverity,
			title: entry.title,
			description: entry.description,
			rationale: entry.rationale,
			suggestion: entry.suggestion,
			scope: entry.scope,
			status: "open",
			firstRound: options.round,
			lastRound: options.round,
			occurrences: 1,
			aliases: [],
			alsoReportedBy: [],
		};
		findings.push(finding);
		newFindingIds.push(id);
	}
	return { findings, newFindingIds, reopenedIds, mergedIds };
}

/** An implicit heading for a finding whose scope is only a range. */
export function scopeLabel(finding: Finding): string {
	if (finding.scope.heading) return `§ ${finding.scope.heading}`;
	if (finding.scope.startLine !== undefined) {
		return finding.scope.startLine === finding.scope.endLine
			? `line ${finding.scope.startLine}`
			: `lines ${finding.scope.startLine}-${finding.scope.endLine}`;
	}
	return "unlocated";
}

export function resolveFindingRange(finding: Finding, text: string): LineRange {
	if (finding.scope.heading) {
		const range = resolveSemanticRange(text, `heading: ${finding.scope.heading}`);
		if (range.how !== "fallback") return range.range;
	}
	return {
		startLine: finding.scope.startLine ?? 1,
		endLine: finding.scope.endLine ?? finding.scope.startLine ?? 1,
	};
}

export function isOpen(finding: Finding): boolean {
	return finding.status === "open" || finding.status === "escalated";
}

export function severityRank(severity: Severity): number {
	return severity === "Blocker" ? 0 : severity === "Major" ? 1 : 2;
}
