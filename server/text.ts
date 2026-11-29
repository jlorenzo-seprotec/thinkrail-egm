import type { Finding, LineRange } from "./types.ts";

export function splitLines(text: string): string[] {
	return text.split(/\r\n|\r|\n/);
}

export function lineCount(text: string): number {
	const lines = splitLines(text);
	if (lines.length > 0 && lines.at(-1) === "") lines.pop();
	return lines.length;
}

export function lineAt(text: string, index: number): number {
	return text.slice(0, Math.max(0, index)).split(/\r\n|\r|\n/).length;
}

export function sliceLines(text: string, range: LineRange): string {
	const lines = splitLines(text);
	return lines.slice(Math.max(0, range.startLine - 1), Math.max(0, range.endLine)).join("\n");
}

export function normalizeWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Collapse whitespace while keeping a map back to original offsets. */
function normalizedWithMap(text: string): { normalized: string; map: number[] } {
	let normalized = "";
	const map: number[] = [];
	let pendingSpace = false;
	for (let i = 0; i < text.length; i++) {
		const char = text[i] ?? "";
		if (/\s/.test(char)) {
			pendingSpace = normalized.length > 0;
			continue;
		}
		if (pendingSpace) {
			normalized += " ";
			map.push(i);
			pendingSpace = false;
		}
		normalized += char;
		map.push(i);
	}
	return { normalized, map };
}

/** Find a (possibly multi-line) quote under whitespace normalization. */
export function findQuoteIndex(text: string, quote: string): number | undefined {
	if (quote.trim() === "") return undefined;
	const direct = text.indexOf(quote);
	if (direct >= 0) return direct;
	const haystack = normalizedWithMap(text);
	const needle = normalizeWhitespace(quote);
	if (needle === "") return undefined;
	const at = haystack.normalized.indexOf(needle);
	if (at < 0) return undefined;
	return haystack.map[at];
}

export function findQuoteLine(
	text: string,
	quote: string,
	preferredLine?: number,
): number | undefined {
	const haystack = normalizedWithMap(text);
	const needle = normalizeWhitespace(quote);
	if (needle === "") return undefined;
	const indices: number[] = [];
	let from = 0;
	for (;;) {
		const at = haystack.normalized.indexOf(needle, from);
		if (at < 0) break;
		indices.push(haystack.map[at] ?? 0);
		from = at + Math.max(1, needle.length);
		if (indices.length > 50) break;
	}
	if (indices.length === 0) return undefined;
	if (preferredLine === undefined) return lineAt(text, indices[0] ?? 0);
	const lineOf = (index: number) => lineAt(text, index);
	return lineOf(
		indices.reduce((best, index) =>
			Math.abs(lineOf(index) - preferredLine) < Math.abs(lineOf(best) - preferredLine)
				? index
				: best,
		),
	);
}

export interface HeadingInfo {
	line: number;
	level: number;
	text: string;
}

export function headings(text: string): HeadingInfo[] {
	const result: HeadingInfo[] = [];
	const lines = splitLines(text);
	for (let i = 0; i < lines.length; i++) {
		const match = (lines[i] ?? "").match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
		if (match) {
			result.push({
				line: i + 1,
				level: (match[1] ?? "#").length,
				text: (match[2] ?? "").trim(),
			});
		}
	}
	return result;
}

function blockForHeading(text: string, heading: HeadingInfo): LineRange {
	const all = headings(text);
	const next = all.find((candidate) => candidate.line > heading.line && candidate.level <= heading.level);
	return {
		startLine: heading.line,
		endLine: Math.max(heading.line, (next?.line ?? lineCount(text) + 1) - 1),
	};
}

function matchingHeading(text: string, query: string): HeadingInfo | undefined {
	const needle = query
		.replace(/^#{1,6}\s*/, "")
		.replace(/^heading\s*[:=]\s*/i, "")
		.replace(/^h[1-6]\s*[:=]\s*/i, "")
		.replace(/^["'`]|["'`]$/g, "")
		.trim()
		.toLowerCase();
	if (needle === "") return undefined;
	const all = headings(text);
	return (
		all.find((heading) => heading.text.toLowerCase() === needle) ??
		all.find((heading) => heading.text.toLowerCase().includes(needle))
	);
}

export interface ResolvedRange {
	range: LineRange;
	how: "full" | "explicit" | "heading" | "quote" | "fallback";
	matched?: string;
}

/**
 * Resolve a semantic target against the current text. Runs before every round,
 * so line numbers never come from an earlier read.
 */
export function resolveSemanticRange(text: string, semanticTarget: string): ResolvedRange {
	const total = lineCount(text);
	const full: LineRange = { startLine: 1, endLine: Math.max(1, total) };
	const target = (semanticTarget || "full file").trim();
	if (/^(full(\s+file)?|all|entire\s+(file|document))$/i.test(target)) {
		return { range: full, how: "full" };
	}

	const explicit =
		target.match(/^#?L?(\d+)\s*(?:-|–|—|to|\.\.)\s*#?L?(\d+)$/i) ??
		target.match(/^lines?\s+(\d+)\s*(?:-|–|—|to|\.\.)\s*(\d+)$/i) ??
		target.match(/^#L(\d+)(?:-L(\d+))?$/i);
	if (explicit) {
		const startLine = Number(explicit[1]);
		const endLine = Number(explicit[2] ?? explicit[1]);
		return {
			range: {
				startLine: Math.min(startLine, endLine),
				endLine: Math.max(startLine, endLine),
			},
			how: "explicit",
		};
	}

	const headingQuery =
		target.match(/^(?:heading|section|h[1-6])\s*[:=]\s*(.+)$/i)?.[1] ??
		(/^#{1,6}\s+/.test(target) ? target : undefined);
	if (headingQuery) {
		const heading = matchingHeading(text, headingQuery);
		if (heading) return { range: blockForHeading(text, heading), how: "heading", matched: heading.text };
	}

	const ssId = target.match(/SS[-_ ]?ID\s*[:=]?\s*["'`]?([A-Za-z0-9._-]+)/i)?.[1];
	if (ssId) {
		const line = findQuoteLine(text, ssId);
		if (line !== undefined) {
			const heading = [...headings(text)].reverse().find((candidate) => candidate.line <= line);
			return {
				range: heading ? blockForHeading(text, heading) : { startLine: line, endLine: line },
				how: "quote",
				matched: ssId,
			};
		}
	}

	const cleaned = target.replace(/^["'`]|["'`]$/g, "").trim();
	const quoteLine = cleaned.length >= 3 ? findQuoteLine(text, cleaned) : undefined;
	if (quoteLine !== undefined) {
		const heading = [...headings(text)].reverse().find((candidate) => candidate.line <= quoteLine);
		return {
			range: heading ? blockForHeading(text, heading) : { startLine: quoteLine, endLine: quoteLine },
			how: "quote",
			matched: cleaned,
		};
	}

	const heading = matchingHeading(text, cleaned);
	if (heading) return { range: blockForHeading(text, heading), how: "heading", matched: heading.text };

	return { range: full, how: "fallback" };
}

export function clampRange(range: LineRange, total: number): LineRange {
	const lastLine = Math.max(1, total);
	const start = Math.min(Math.max(1, range.startLine), lastLine);
	const end = Math.min(Math.max(1, range.endLine), lastLine);
	return { startLine: Math.min(start, end), endLine: Math.max(start, end) };
}

/**
 * After the target changed, move each finding to the same quoted text (or its
 * heading) and mark it stale when neither can be found.
 */
export function relocateFindings(findings: Finding[], text: string): void {
	for (const finding of findings) {
		// A closed decision keeps the location the reviewer saw. Only findings that
		// still need a round are relocated, so a resolved fix is never marked stale.
		if (finding.status !== "open" && finding.status !== "escalated") continue;
		const quote = finding.scope.quote?.trim();
		if (quote && quote.length >= 8) {
			const line = findQuoteLine(text, quote, finding.scope.startLine);
			if (line !== undefined) {
				const originalStart = finding.scope.startLine;
				const originalEnd = finding.scope.endLine;
				const span =
					originalStart !== undefined && originalEnd !== undefined
						? Math.max(0, originalEnd - originalStart)
						: 0;
				finding.scope.startLine = line;
				finding.scope.endLine = line + span;
				// The quote moved; the heading it now sits under is the accurate label.
				const heading = [...headings(text)].reverse().find((entry) => entry.line <= line);
				if (heading) finding.scope.heading = heading.text;
				finding.relocated = true;
				finding.stale = false;
				continue;
			}
		}
		if (finding.scope.heading) {
			const heading = matchingHeading(text, finding.scope.heading);
			if (heading) {
				finding.scope.startLine = heading.line;
				finding.scope.endLine = blockForHeading(text, heading).endLine;
				finding.relocated = true;
				finding.stale = false;
				continue;
			}
		}
		finding.stale = true;
	}
}

export function formatRange(range: LineRange | null, total: number): string {
	return range ? `lines ${range.startLine}-${range.endLine} of ${total}` : `all ${total} lines`;
}
