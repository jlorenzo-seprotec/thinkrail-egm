import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { listField, parseFrontmatter, stringField } from "./frontmatter.ts";
import {
	atomicWriteText,
	backupFile,
	isSecretPath,
	MAX_INPUT_BYTES,
	parseUtcStamp,
	readWorkspaceText,
	redactSecrets,
	resolveInsideWorkspace,
	SecurityError,
	slugify,
	truncate,
	walkFiles,
} from "./security.ts";
import { DEFAULT_ARTIFACTS_DIR, driftStatePath, loadDriftState, saveDriftState } from "./state.ts";
import {
	findQuoteLine,
	lineCount,
	normalizeWhitespace,
	sliceLines,
} from "./text.ts";
import {
	DRIFT_CATEGORIES,
	type DriftCategory,
	type DriftDocument,
	type DriftEvidence,
	type DriftFinding,
	type DriftFindingInput,
	type DriftScanState,
} from "./types.ts";

const SPEC_TYPES = new Set([
	"goal-and-requirements",
	"architecture-design",
	"module-design",
	"submodule-design",
	"task-spec",
]);
const DOC_EXTENSIONS = new Set([".md", ".markdown", ".mdx"]);
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const MAX_FINDINGS_PER_DOCUMENT = 50;

export interface DriftStartOptions {
	cwd: string;
	artifactsDir?: string;
	scope?: string;
	includeUnverified?: boolean;
	scanId?: string;
}

function isDocumentPath(path: string): boolean {
	const lower = path.toLowerCase();
	return [...DOC_EXTENSIONS].some((extension) => lower.endsWith(extension));
}

function isDesignPath(relPath: string): boolean {
	const lower = relPath.toLowerCase();
	return (
		/(^|\/)(readme|design|architecture|adr|rfc|spec)([^/]*)$/i.test(lower) ||
		/(^|\/)(docs?|designs?|architecture|adr|rfcs?)\//i.test(lower)
	);
}

async function describeDocument(cwd: string, relPath: string): Promise<DriftDocument | undefined> {
	const { absPath } = await resolveInsideWorkspace(cwd, relPath, { mustExist: true });
	// Read first and measure the bytes actually returned: a file can grow between
	// stat and read, and the scan limit must apply to what was read.
	const buffer = await readFile(absPath);
	if (buffer.byteLength > MAX_DOCUMENT_BYTES) {
		throw new Error(`${relPath} is larger than the ${MAX_DOCUMENT_BYTES}-byte scan limit`);
	}
	const text = buffer.toString("utf8");
	const { data } = parseFrontmatter(text);
	const id = stringField(data, "id");
	const type = stringField(data, "type");
	const isSpec = Boolean(id && type && SPEC_TYPES.has(type));
	const kind: DriftDocument["kind"] = isSpec
		? "spec"
		: /^readme/i.test(basename(relPath))
			? "readme"
			: isDesignPath(relPath)
				? "design-doc"
				: "document";
	const links = [
		...listField(data, "depends-on"),
		...listField(data, "references"),
		...listField(data, "implements"),
		...(stringField(data, "parent") ? [stringField(data, "parent") as string] : []),
	];
	return {
		path: relPath,
		kind,
		id,
		type,
		title: stringField(data, "title"),
		links,
		bytes: buffer.byteLength,
		status: "pending",
		findings: 0,
	};
}

export async function startDriftScan(options: DriftStartOptions): Promise<DriftScanState> {
	const artifactsDir = options.artifactsDir ?? DEFAULT_ARTIFACTS_DIR;
	const scope = await resolveInsideWorkspace(options.cwd, options.scope ?? ".", {
		mustExist: true,
		allowDirectory: true,
	});
	const scopeInfo = await stat(scope.absPath);
	const documents: DriftDocument[] = [];
	const seen = new Set<string>();
	const skips: { path: string; reason: string }[] = [];
	let truncated = false;
	const add = async (relPath: string, allowAnyDocument: boolean): Promise<boolean> => {
		if (seen.has(relPath) || !isDocumentPath(relPath)) return false;
		if (documents.length >= 200) {
			truncated = true;
			return false;
		}
		seen.add(relPath);
		const doc = await describeDocument(options.cwd, relPath).catch(() => {
			skips.push({ path: relPath, reason: "unreadable or too large" });
			return undefined;
		});
		if (!doc) return false;
		// Documents that are not specs still carry claims worth checking, but only
		// design-shaped prose joins a directory scan; a file scope can add any document.
		if (!allowAnyDocument && doc.kind === "document") return false;
		documents.push(doc);
		return true;
	};

	if (scopeInfo.isFile()) {
		await add(scope.relPath, true);
	} else {
		// Ask for one more than the limit: exactly 1,200 files are a complete walk,
		// 1,201 means the walk stopped before the tree was exhausted.
		const files = await walkFiles(options.cwd, scope.relPath === "" ? "." : scope.relPath, {
			match: isDocumentPath,
			maxFiles: 1201,
			onSkip: (path, reason) => {
				skips.push({ path, reason });
			},
		});
		if (files.length > 1200) {
			truncated = true;
			files.length = 1200;
		}
		for (const file of files) await add(file.relPath, false);
		if (documents.length === 0 && files.length > 0) {
			throw new Error(
				skips.length > 0
					? `found ${files.length} markdown file(s) under "${scope.relPath}", but ${skips.length} path(s) could not be walked or read; point the scope at a specific file to scan it anyway`
					: `found ${files.length} markdown file(s) under "${scope.relPath}", but none is a spec, README, or design document; point the scope at a specific file to scan it anyway`,
			);
		}
	}
	if (documents.length === 0) {
		throw new Error(
			`no markdown documents found under "${scope.relPath}"; point the scope at a file or a directory with specs, README, or design docs`,
		);
	}
	documents.sort((a, b) => {
		const rank = (doc: DriftDocument) =>
			doc.kind === "spec" ? 0 : doc.kind === "readme" ? 1 : doc.kind === "design-doc" ? 2 : 3;
		return rank(a) - rank(b) || a.path.localeCompare(b.path);
	});
	const now = new Date().toISOString();
	const baseId =
		options.scanId ??
		`drift-${parseUtcStamp()}-${slugify(scope.relPath === "." ? "workspace" : scope.relPath)}`;
	const reportRoot = resolve(options.cwd, artifactsDir);
	const statePathFor = (id: string) => driftStatePath(options.cwd, artifactsDir, id);
	const hasReport = async (id: string): Promise<boolean> => {
		try {
			await stat(join(reportRoot, `${id}_DRIFT_REPORT.md`));
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return false;
		}
	};
	// Claim the state file exclusively: two scans with the same id must not both
	// pass a stat check and then overwrite each other.
	const claim = async (id: string): Promise<boolean> => {
		if (await hasReport(id)) return false;
		const path = statePathFor(id);
		await mkdir(dirname(path), { recursive: true });
		try {
			await writeFile(path, "", { flag: "wx" });
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw error;
		}
	};
	let scanId = baseId;
	if (options.scanId) {
		if (!(await claim(scanId))) {
			throw new Error(`drift scan "${scanId}" already exists; pass a different scanId to start a new scan`);
		}
	} else {
		for (let suffix = 2; !(await claim(scanId)); suffix++) {
			scanId = `${baseId}-${suffix}`;
		}
	}
	const state: DriftScanState = {
		schemaVersion: 1,
		kind: "drift",
		id: scanId,
		createdAt: now,
		updatedAt: now,
		root: scope.relPath === "" ? "." : scope.relPath,
		scope: scope.relPath === "" ? "." : scope.relPath,
		documents,
		findings: [],
		includeUnverified: options.includeUnverified !== false,
		discovery: {
			skipped: skips.length,
			examples: skips.slice(0, 20).map((skip) => `${skip.path} (${skip.reason})`),
			truncated,
		},
	};
	try {
		await saveDriftState(options.cwd, artifactsDir, state);
	} catch (error) {
		await unlink(statePathFor(scanId)).catch(() => undefined);
		throw error;
	}
	return state;
}

export interface DriftRecordOptions {
	cwd: string;
	artifactsDir?: string;
	scanId: string;
	docPath: string;
	findings: DriftFindingInput[];
}

export interface DriftRecordOutcome {
	state: DriftScanState;
	document: DriftDocument;
	accepted: DriftFinding[];
	rejected: DriftFinding[];
	/** Findings from an earlier record for the same document that this call replaced. */
	replaced: number;
	remaining: number;
}

function symbolPattern(symbol: string): RegExp {
	const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`);
}

async function searchSymbol(
	cwd: string,
	path: string,
	symbol: string,
): Promise<{ found: boolean; checked: number; missing: boolean; skipped: number }> {
	const resolved = await resolveInsideWorkspace(cwd, path, {
		mustExist: false,
		allowDirectory: true,
	}).catch(() => undefined);
	if (!resolved) return { found: false, checked: 0, missing: true, skipped: 0 };
	if (isSecretPath(resolved.relPath)) {
		return { found: false, checked: 0, missing: false, skipped: 1 };
	}
	const info = await stat(resolved.absPath).catch(() => undefined);
	if (!info) return { found: false, checked: 0, missing: true, skipped: 0 };
	const pattern = symbolPattern(symbol);
	if (info.isDirectory()) {
		let skipped = 0;
		// Ask for one more than the proof limit: exactly 500 complete files are a
		// complete search, while 501 means the walk was cut off.
		const files = await walkFiles(cwd, resolved.relPath, {
			maxFiles: 501,
			onSkip: () => {
				skipped++;
			},
		});
		if (files.length > 500) {
			skipped++;
			files.length = 500;
		}
		let checked = 0;
		for (const file of files) {
			if (file.bytes > MAX_INPUT_BYTES) {
				skipped++;
				continue;
			}
			checked++;
			const buffer = await readFile(file.absPath).catch(() => undefined);
			if (!buffer || buffer.byteLength > MAX_INPUT_BYTES) {
				skipped++;
				continue;
			}
			if (pattern.test(buffer.toString("utf8"))) return { found: true, checked, missing: false, skipped };
		}
		return { found: false, checked, missing: false, skipped };
	}
	if (info.size > MAX_INPUT_BYTES) return { found: false, checked: 0, missing: false, skipped: 1 };
	const buffer = await readFile(resolved.absPath).catch(() => undefined);
	if (!buffer || buffer.byteLength > MAX_INPUT_BYTES) {
		return { found: false, checked: 0, missing: false, skipped: 1 };
	}
	return { found: pattern.test(buffer.toString("utf8")), checked: 1, missing: false, skipped: 0 };
}

interface EvidenceResult {
	ok: boolean;
	problems: string[];
	lineOnly: boolean;
	checked: number;
	/** A quote on an absent path cannot be re-read and must not be displayed. */
	dropQuote?: boolean;
}

async function verifyEvidence(
	cwd: string,
	evidence: DriftEvidence,
	category: DriftCategory,
): Promise<EvidenceResult> {
	const problems: string[] = [];
	let checked = 0;
	let lineOnly = false;
	const resolved = await resolveInsideWorkspace(cwd, evidence.path, { mustExist: false }).catch(
		(error: Error) => error,
	);
	if (resolved instanceof Error) {
		if (category === "stale_reference" && resolved instanceof SecurityError && /does not exist/.test(resolved.message)) {
			return {
				ok: true,
				problems: [`missing file is the evidence for a stale reference`],
				lineOnly: false,
				checked: 1,
				dropQuote: Boolean(evidence.quote),
			};
		}
		return { ok: false, problems: [resolved.message], lineOnly: false, checked: 0 };
	}
	if (isSecretPath(resolved.relPath)) {
		return { ok: false, problems: [`${evidence.path} is a secret file and is excluded`], lineOnly: false, checked: 0 };
	}
	const info = await stat(resolved.absPath).catch(() => undefined);
	if (!info) {
		if (category === "stale_reference") {
			return {
				ok: true,
				problems: ["the referenced path is absent, as a stale reference claims"],
				lineOnly: false,
				checked: 1,
				dropQuote: Boolean(evidence.quote),
			};
		}
		return { ok: false, problems: [`${evidence.path} does not exist`], lineOnly: false, checked: 0 };
	}
	if (!info.isFile()) {
		return { ok: false, problems: [`${evidence.path} is not a regular file`], lineOnly: false, checked: 0 };
	}
	if (info.size > MAX_INPUT_BYTES) {
		return { ok: false, problems: [`${evidence.path} is too large to verify (${info.size} bytes)`], lineOnly: false, checked: 0 };
	}
	const buffer = await readFile(resolved.absPath).catch(() => undefined);
	if (!buffer || buffer.byteLength > MAX_INPUT_BYTES) {
		return { ok: false, problems: [`${evidence.path} could not be read within the ${MAX_INPUT_BYTES}-byte limit`], lineOnly: false, checked: 0 };
	}
	const text = buffer.toString("utf8");
	checked++;
	if (evidence.endLine !== undefined && evidence.startLine === undefined) {
		problems.push(`endLine ${evidence.endLine} needs a startLine`);
	}
	if (
		evidence.startLine !== undefined &&
		(evidence.startLine < 1 ||
			evidence.startLine > lineCount(text) ||
			(evidence.endLine !== undefined &&
				(evidence.endLine < evidence.startLine || evidence.endLine > lineCount(text))))
	) {
		problems.push(`${evidence.path} has ${lineCount(text)} line(s); ${evidence.startLine}-${evidence.endLine ?? evidence.startLine} is not a range in it`);
	}
	if (!evidence.quote && !evidence.symbol && evidence.startLine === undefined) {
		problems.push(`no quoted text, symbol, or line to check at ${evidence.path}`);
	}
	if (evidence.symbol) {
		const searched = await searchSymbol(cwd, evidence.path, evidence.symbol);
		checked += searched.checked;
		if (category === "stale_reference") {
			// A stale reference claims the symbol is gone; finding it contradicts the claim.
			if (searched.found) {
				problems.push(
					`symbol "${evidence.symbol}" still exists in ${evidence.path}; the reference is not stale`,
				);
			}
		} else if (!searched.found) {
			problems.push(`symbol "${evidence.symbol}" was not found in ${evidence.path}`);
		}
		if (searched.skipped > 0 && !searched.found) {
			problems.push(
				`${searched.skipped} file(s) under ${evidence.path} could not be searched (too large, unreadable, or beyond the walk limit)`,
			);
		}
	}
	if (evidence.quote) {
		const line = findQuoteLine(text, evidence.quote, evidence.startLine);
		if (line === undefined) {
			problems.push(`the quoted text was not found in ${evidence.path}`);
		} else if (evidence.startLine !== undefined) {
			const start = evidence.startLine;
			const end = evidence.endLine ?? start;
			if (line < start - 2 || line > end + 2) {
				problems.push(
					`the quote occurs at line ${line}, not the cited ${start}-${end} (a reference moved)`,
				);
			}
		}
	} else if (evidence.startLine !== undefined) {
		lineOnly = true;
		problems.push("line-only evidence: no quoted text to re-verify");
	}
	return { ok: problems.length === 0, problems, lineOnly, checked };
}

function normalizeDocPath(path: string): string {
	return path.replace(/^\.\//, "").replace(/\\/g, "/");
}

export async function recordDriftFindings(options: DriftRecordOptions): Promise<DriftRecordOutcome> {
	const artifactsDir = options.artifactsDir ?? DEFAULT_ARTIFACTS_DIR;
	const state = await loadDriftState(options.cwd, artifactsDir, options.scanId);
	if (state.report) throw new Error(`scan ${state.id} is finalized; start a new scan to record more findings`);
	const path = normalizeDocPath(options.docPath);
	const document = state.documents.find((doc) => doc.path === path);
	if (!document) {
		throw new Error(
			`"${path}" is not in this scan. Documents: ${state.documents.map((doc) => doc.path).join(", ")}`,
		);
	}
	if (options.findings.length > MAX_FINDINGS_PER_DOCUMENT) {
		throw new Error(`at most ${MAX_FINDINGS_PER_DOCUMENT} findings per document`);
	}
	const doc = await readWorkspaceText(options.cwd, path);
	const docText = doc.text;
	const lines = lineCount(docText);
	const accepted: DriftFinding[] = [];
	const rejected: DriftFinding[] = [];
	const existing = state.findings.filter((finding) => finding.docPath === path);
	const previous = state.findings.filter((finding) => finding.docPath !== path);
	let n = 0;
	for (const input of options.findings) {
		n++;
		const id = `DRIFT-${state.documents.indexOf(document) + 1}-${n}`;
		const problems: string[] = [];
		let status: DriftFinding["status"] = "verified";
		let confidence: DriftFinding["confidence"] = "high";
		let evidenceChecked = 0;
		if (!DRIFT_CATEGORIES.includes(input.category)) {
			problems.push(`unknown category "${input.category}"`);
			status = "rejected";
		}
		if (!Number.isInteger(input.doc?.line) || input.doc.line < 1 || input.doc.line > Math.max(1, lines)) {
			problems.push(`document line ${String(input.doc?.line)} is outside 1-${lines}`);
			status = "rejected";
		}
		if (!input.description || input.description.trim().length < 8) {
			problems.push("a description of at least 8 characters is required");
			status = "rejected";
		}
		const docQuote = input.doc?.quote ? normalizeWhitespace(input.doc.quote) : "";
		if (!docQuote) {
			problems.push("no document quote: the finding is located only by line");
			if (status === "verified") {
				status = "unverifiable";
				confidence = "low";
			}
		} else if (docQuote.length < 8) {
			problems.push("the document quote is too short to identify a passage");
			status = "rejected";
		} else if (!Number.isInteger(input.doc.line)) {
			problems.push("the document quote could not be located because the cited line is not a number");
			status = "rejected";
		} else {
			const context = sliceLines(docText, {
				startLine: Math.max(1, input.doc.line - 2),
				endLine: Math.min(lines, input.doc.line + 2),
			});
			if (!normalizeWhitespace(context).includes(docQuote)) {
				problems.push(
					`the document quote does not occur at ${path}:${input.doc.line} (the document may have moved)`,
				);
				status = "rejected";
			} else {
				evidenceChecked++;
			}
		}
		if ((input.evidence ?? []).length === 0 && !input.expectedAbsent) {
			problems.push("no code evidence and no expectedAbsent check");
			status = "rejected";
		}
		if ((input.evidence ?? []).length > 20) {
			problems.push("at most 20 evidence entries are checked per finding");
			status = "rejected";
		}
		if ((input.expectedAbsent?.searched.length ?? 0) > 20) {
			problems.push("expectedAbsent accepts at most 20 search paths");
			status = "rejected";
		}
		for (const evidence of input.evidence ?? []) {
			const result = await verifyEvidence(options.cwd, evidence, input.category);
			// A quote beside a missing path cannot be evidence; keep the absence check,
			// drop the unreadable quotation rather than printing it as if verified.
			if (result.dropQuote) evidence.quote = undefined;
			evidenceChecked += result.checked;
			problems.push(...result.problems);
			if (!result.ok) status = "rejected";
			else if (result.lineOnly && status === "verified") {
				status = "unverifiable";
				confidence = "medium";
			}
		}
		if (input.expectedAbsent) {
			if (!input.expectedAbsent.symbol || input.expectedAbsent.searched.length === 0) {
				problems.push("expectedAbsent needs a symbol and at least one search path");
				status = "rejected";
			} else {
				for (const searchPath of input.expectedAbsent.searched) {
					const found = await searchSymbol(options.cwd, searchPath, input.expectedAbsent.symbol);
					evidenceChecked += found.checked;
					if (found.missing) {
						problems.push(`expectedAbsent search path ${searchPath} does not exist`);
						status = "rejected";
					}
					if (found.found) {
						problems.push(
							`the symbol "${input.expectedAbsent.symbol}" exists in ${searchPath}; the feature is not missing`,
						);
						status = "rejected";
					}
					if (found.skipped > 0) {
						problems.push(
							`${found.skipped} file(s) under ${searchPath} could not be searched; absence is not proven`,
						);
						status = "rejected";
					}
				}
			}
		}
		if (status === "verified") {
			confidence =
				input.severity === "high" ? "high" : input.severity === "low" ? "low" : "medium";
		} else if (status === "unverifiable") {
			confidence = "low";
		}
		const finding: DriftFinding = {
			...redactFindingInput(input),
			id,
			docPath: path,
			status,
			confidence,
			problems: [...new Set(problems.map((problem) => redactSecrets(problem)))],
			evidenceChecked,
		};
		if (status === "rejected") rejected.push(finding);
		else accepted.push(finding);
	}
	state.findings = [...previous, ...accepted, ...rejected];
	document.status = "recorded";
	document.findings = accepted.length;
	document.recordedAt = new Date().toISOString();
	state.updatedAt = document.recordedAt;
	await saveDriftState(options.cwd, artifactsDir, state);
	const remaining = state.documents.filter((entry) => entry.status === "pending").length;
	return { state, document, accepted, rejected, replaced: existing.length, remaining };
}

export interface DriftFinalizeOptions {
	cwd: string;
	artifactsDir?: string;
	scanId: string;
	allowPartial?: boolean;
}

export interface DriftFinalizeOutcome {
	state: DriftScanState;
	report: string;
	path: string;
}

const CATEGORY_LABEL: Record<DriftCategory, string> = {
	missing_feature: "Missing Feature",
	incomplete_model: "Incomplete Model",
	logic_shortcut: "Logic Shortcut",
	architectural_divergence: "Architectural Divergence",
	undocumented_logic: "Undocumented Logic",
	stale_reference: "Stale Reference",
};

/** Redact and flatten model-provided prose so it cannot inject report structure. */
function inline(text: string, max = 400): string {
	const clean = redactSecrets(text).replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Verification runs on the original claim; only the stored form is redacted. */
function redactFindingInput(input: DriftFindingInput): DriftFindingInput {
	return {
		category: input.category,
		doc: {
			line: input.doc.line,
			quote: input.doc.quote ? truncate(redactSecrets(input.doc.quote), 1000) : undefined,
		},
		description: truncate(redactSecrets(input.description), 4000),
		expected: input.expected ? truncate(redactSecrets(input.expected), 4000) : undefined,
		actual: input.actual ? truncate(redactSecrets(input.actual), 4000) : undefined,
		evidence: input.evidence.map((evidence) => ({
			path: evidence.path,
			startLine: evidence.startLine,
			endLine: evidence.endLine,
			quote: evidence.quote ? truncate(redactSecrets(evidence.quote), 1000) : undefined,
			symbol: evidence.symbol ? truncate(evidence.symbol, 200) : undefined,
		})),
		expectedAbsent: input.expectedAbsent
			? {
					symbol: truncate(input.expectedAbsent.symbol, 200),
					searched: input.expectedAbsent.searched.slice(0, 20),
				}
			: undefined,
		severity: input.severity,
		suggestion: input.suggestion ? truncate(redactSecrets(input.suggestion), 4000) : undefined,
	};
}

function renderFinding(finding: DriftFinding): string {
	const lines = [
		`### ${finding.id} — ${CATEGORY_LABEL[finding.category]} (${finding.confidence} confidence)`,
		"",
		`- Document: \`${finding.docPath}:${finding.doc.line}\`${finding.doc.quote ? ` — "${inline(finding.doc.quote, 200)}"` : ""}`,
		`- Drift: ${inline(finding.description)}`,
	];
	if (finding.expected) lines.push(`- Expected: ${inline(finding.expected)}`);
	if (finding.actual) lines.push(`- Actual: ${inline(finding.actual)}`);
	lines.push("- Evidence:");
	if (finding.evidence.length === 0) lines.push("  - expectedAbsent check:");
	else {
		for (const evidence of finding.evidence) {
			const where =
				evidence.startLine !== undefined
					? `${evidence.path}:${evidence.startLine}${evidence.endLine && evidence.endLine !== evidence.startLine ? `-${evidence.endLine}` : ""}`
					: evidence.path;
			lines.push(`  - \`${where}\`${evidence.quote ? ` — "${inline(evidence.quote, 180)}"` : ""}`);
		}
	}
	if (finding.expectedAbsent) {
		lines.push(
			`  - \`${inline(finding.expectedAbsent.symbol, 120)}\` absent from ${finding.expectedAbsent.searched.map((path) => `\`${inline(path, 160)}\``).join(", ")}`,
		);
	}
	if (finding.suggestion) lines.push(`- Suggestion: ${inline(finding.suggestion)}`);
	if (finding.status === "unverifiable") {
		lines.push(`- **Unverifiable:** ${inline(finding.problems.join("; "))}`);
	}
	lines.push(
		`- Checks: ${finding.evidenceChecked} (re-read by the tool when recorded)`,
		"",
	);
	return lines.join("\n");
}

export function renderDriftReport(state: DriftScanState): string {
	const verified = state.findings.filter((finding) => finding.status === "verified");
	const unverifiable = state.findings.filter((finding) => finding.status === "unverifiable");
	const rejected = state.findings.filter((finding) => finding.status === "rejected");
	const byCategory = DRIFT_CATEGORIES.map((category) => ({
		category,
		label: CATEGORY_LABEL[category],
		// Rejected claims live in the appendix; counting them here would inflate
		// the summary with claims whose evidence did not reproduce.
		count: state.findings.filter(
			(finding) => finding.category === category && finding.status !== "rejected",
		).length,
	}));
	const lines = [
		`# Spec Drift Report — ${state.scope}`,
		"",
		`- Scan: \`${state.id}\``,
		`- Generated: ${new Date().toISOString()}`,
		`- Documents: ${state.documents.length} (${state.documents.filter((doc) => doc.kind === "spec").length} specs)`,
		`- Findings: ${verified.length} verified, ${unverifiable.length} unverifiable, ${rejected.length} rejected`,
		...(state.discovery && (state.discovery.skipped > 0 || state.discovery.truncated)
			? [
					`- Discovery: **incomplete** — ${state.discovery.skipped} path(s) could not be walked${
						state.discovery.truncated ? "; the file or document limit was reached" : ""
					}${state.discovery.examples.length > 0 ? `: ${state.discovery.examples.map(inline).join(", ")}` : ""}. The document list below is not the whole tree.`,
				]
			: []),
		"",
		"> Read-only analysis. Every citation below was re-read from the working tree when its finding was recorded; a claim the tool could not verify is marked, never silently accepted.",
		"",
		"## Summary",
		"",
		"| Category | Findings |",
		"| --- | --- |",
		...byCategory.map((entry) => `| ${entry.label} | ${entry.count} |`),
		"",
	];
	if (verified.length === 0 && unverifiable.length === 0) {
		const unanalyzed = state.documents.filter(
			(document) => document.status === "pending" || document.status === "skipped",
		).length;
		const rejectedNote =
			rejected.length > 0
				? ` ${rejected.length} recorded claim(s) failed evidence verification (see the appendix).`
				: "";
		lines.push(
			unanalyzed > 0
				? `No verified drift in the ${state.documents.length - unanalyzed} analyzed document(s); ${unanalyzed} were not analyzed, so this is not a clean result.${rejectedNote}`
				: rejected.length === 0
					? "No drift detected: no findings were recorded."
					: `No drift detected: all ${rejected.length} recorded finding(s) failed evidence verification (see the appendix).`,
			"",
		);
	}
	for (const document of state.documents) {
		const recordedForDocument = state.findings.filter(
			(finding) => finding.docPath === document.path && finding.status !== "rejected",
		);
		const rejectedForDocument = state.findings.filter(
			(finding) => finding.docPath === document.path && finding.status === "rejected",
		);
		const findings = state.findings.filter(
			(finding) =>
				finding.docPath === document.path &&
				finding.status !== "rejected" &&
				(state.includeUnverified || finding.status === "verified"),
		);
		lines.push(
			`## ${document.path}${document.id ? ` (\`${document.id}\`)` : ""}`,
			"",
			`${document.kind}${document.title ? ` — ${document.title}` : ""} · ${recordedForDocument.length} finding(s)`,
			"",
		);
		if (document.status === "pending" || document.status === "skipped") {
			lines.push("_Not analyzed in this scan. This is not a clean result._", "");
			continue;
		}
		if (findings.length === 0) {
			lines.push(
				recordedForDocument.length > 0
					? "No verified drift in this document; its unverifiable claims are listed below."
					: rejectedForDocument.length > 0
						? "No verified drift in this document; its rejected claims are listed in the appendix."
						: "No drift detected in this document.",
				"",
			);
			continue;
		}
		for (const finding of findings) lines.push(renderFinding(finding));
	}
	if (unverifiable.length > 0 && !state.includeUnverified) {
		lines.push("## Unverifiable findings", "", ...unverifiable.map(renderFinding));
	}
	if (rejected.length > 0) {
		lines.push(
			"## Appendix: rejected claims",
			"",
			"These findings were recorded by the analysis but failed verification. They are kept out of the report body because the tool could not reproduce their evidence.",
			"",
			"| Finding | Document | Claim | Problems |",
			"| --- | --- | --- | --- |",
			...rejected.map(
				(finding) =>
					`| ${finding.id} | \`${finding.docPath}:${finding.doc.line}\` | ${inline(finding.description, 120).replace(/\|/g, "\\|")} | ${inline(finding.problems.join("; "), 160).replace(/\|/g, "\\|")} |`,
			),
			"",
		);
	}
	lines.push(
		"## Coverage",
		"",
		"| Document | Kind | Linked specs | Findings | Status |",
		"| --- | --- | --- | --- | --- |",
		...state.documents.map(
			(document) =>
				`| \`${document.path}\` | ${document.kind} | ${document.links.length} | ${document.findings} | ${document.status} |`,
		),
		"",
		"_Generated by thinkrail-egm spec_drift_scan._",
		"",
	);
	return lines.join("\n");
}

export async function finalizeDriftScan(options: DriftFinalizeOptions): Promise<DriftFinalizeOutcome> {
	const artifactsDir = options.artifactsDir ?? DEFAULT_ARTIFACTS_DIR;
	const state = await loadDriftState(options.cwd, artifactsDir, options.scanId);
	if (state.report) throw new Error(`scan ${state.id} is already finalized: ${state.report}`);
	const pending = state.documents.filter((doc) => doc.status === "pending");
	if (pending.length > 0 && !options.allowPartial) {
		throw new Error(
			`${pending.length} document(s) not recorded: ${pending.map((doc) => doc.path).join(", ")}. Record each one, or pass allowPartial to report them as not analyzed.`,
		);
	}
	for (const doc of pending) doc.status = "skipped";
	const report = renderDriftReport(state);
	// The scan id carries its own UTC stamp and scope slug: two scans on the same
	// day must not overwrite each other's report.
	const path = join(resolve(options.cwd, artifactsDir), `${state.id}_DRIFT_REPORT.md`);
	await backupFile(path);
	await atomicWriteText(path, report);
	state.report = relative(resolve(options.cwd, artifactsDir), path).split(sep).join("/");
	state.updatedAt = new Date().toISOString();
	await saveDriftState(options.cwd, artifactsDir, state);
	return { state, report, path };
}

export function driftProgress(state: DriftScanState): string {
	const recorded = state.documents.filter((doc) => doc.status === "recorded").length;
	const skipped = state.documents.filter((doc) => doc.status === "skipped").length;
	return [
		`Scan \`${state.id}\` — ${state.scope}`,
		`Documents: ${recorded}/${state.documents.length} recorded${skipped > 0 ? ` (${skipped} skipped)` : ""}`,
		...(state.discovery && (state.discovery.skipped > 0 || state.discovery.truncated)
			? [
					`Discovery: incomplete — ${state.discovery.skipped} path(s) could not be walked${
						state.discovery.truncated ? "; the file or document limit was reached" : ""
					}${state.discovery.examples.length > 0 ? `: ${state.discovery.examples.slice(0, 5).join(", ")}` : ""}`,
				]
			: []),
		`Findings: ${state.findings.length} (${state.findings.filter((finding) => finding.status === "verified").length} verified)`,
		state.report ? `Report: ${state.report}` : "Report: not written",
		state.documents
			.filter((doc) => doc.status === "pending")
			.slice(0, 8)
			.map((doc) => `- next: ${doc.path}`)
			.join("\n"),
	]
		.filter(Boolean)
		.join("\n");
}

export function isDriftCategory(value: string): value is DriftCategory {
	return (DRIFT_CATEGORIES as readonly string[]).includes(value);
}

