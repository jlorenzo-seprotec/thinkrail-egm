import { createHash } from "node:crypto";
import {
	copyFile,
	lstat,
	mkdir,
	readFile,
	readdir,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const MAX_INPUT_BYTES = 2 * 1024 * 1024;
export const MAX_REVIEWER_OUTPUT_BYTES = 256 * 1024;
export const MAX_CONTEXT_FILES = 20;
export const MAX_DISCOVERED_DOCUMENTS = 200;

const SECRET_NAMES = new Set([
	".env",
	".npmrc",
	".netrc",
	".git-credentials",
	"auth.json",
	"credentials",
	"credentials.json",
	"secrets.json",
	"id_rsa",
	"id_ed25519",
	"id_ecdsa",
	"id_dsa",
]);
const SECRET_DIRS = new Set([
	".ssh",
	".gnupg",
	".aws",
	".azure",
	".kube",
	"secrets",
	"credentials",
]);
const SECRET_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".keystore", ".kdbx", ".jks"];
/** Repository internals are never review input, even when the file itself looks harmless. */
const VCS_DIRS = new Set([".git", ".hg", ".svn"]);
const IGNORED_DIRS = new Set([
	".git",
	".hg",
	".svn",
	"node_modules",
	".thinkrail",
	"dist",
	"build",
	"out",
	"target",
	"vendor",
	"coverage",
	".venv",
	"venv",
	"__pycache__",
	".next",
	".cache",
	".turbo",
]);

export class SecurityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SecurityError";
	}
}

export function isSecretPath(path: string): boolean {
	const parts = path.split(/[\\/]+/).filter(Boolean);
	const name = (parts.at(-1) ?? "").toLowerCase();
	if (parts.some((part) => SECRET_DIRS.has(part.toLowerCase()))) return true;
	if (name === ".env.example" || name === ".env.sample" || name === ".env.template") return false;
	if (SECRET_NAMES.has(name)) return true;
	if (name.startsWith(".env.")) return true;
	if (SECRET_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
	return false;
}

function isVcsPath(path: string): boolean {
	return path
		.split(/[\\/]+/)
		.filter(Boolean)
		.some((part) => VCS_DIRS.has(part.toLowerCase()));
}

function isInside(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Resolve a user-supplied path inside the workspace. Rejects traversal, absolute
 * paths outside it, and backslashes; refuses secrets and repository metadata;
 * refuses symlinks whose real target leaves the workspace.
 */
export async function resolveInsideWorkspace(
	cwd: string,
	input: string,
	options: { mustExist?: boolean; allowDirectory?: boolean; secretCheck?: boolean } = {},
): Promise<{ absPath: string; relPath: string }> {
	const { mustExist = true, allowDirectory = false, secretCheck = true } = options;
	if (typeof input !== "string" || input.trim() === "") throw new SecurityError("a path is required");
	if (/[\u0000-\u001f]/.test(input)) {
		throw new SecurityError("control characters are not accepted in paths");
	}
	if (input.includes("\\")) throw new SecurityError("backslashes are not accepted in paths");

	const root = await realpath(resolve(cwd));
	const candidate = isAbsolute(input) ? resolve(input) : resolve(root, input);
	if (!isInside(root, candidate)) {
		throw new SecurityError(`"${input}" is outside the workspace`);
	}
	if (isVcsPath(relative(root, candidate))) {
		throw new SecurityError(`"${input}" is inside a version-control directory and is excluded`);
	}
	if (secretCheck && isSecretPath(relative(root, candidate))) {
		throw new SecurityError(`"${input}" looks like a secret file and is excluded`);
	}

	let real: string;
	let info: Awaited<ReturnType<typeof stat>> | undefined;
	try {
		real = await realpath(candidate);
		info = await stat(real);
	} catch {
		if (mustExist) throw new SecurityError(`"${input}" does not exist`);
		// The leaf may be absent, including some of its parent directories. Anchor the
		// containment check on the nearest ancestor that does exist.
		let ancestor = dirname(candidate);
		let parent: string | undefined;
		for (;;) {
			parent = await realpath(ancestor).catch(() => undefined);
			if (parent) break;
			const next = dirname(ancestor);
			if (next === ancestor) break;
			ancestor = next;
		}
		if (!parent || !isInside(root, parent)) {
			throw new SecurityError(`"${input}" is outside the workspace`);
		}
		real = candidate;
	}
	if (!isInside(root, real)) {
		throw new SecurityError(`"${input}" resolves outside the workspace through a link`);
	}
	if (info) {
		if (info.isDirectory() && !allowDirectory) {
			throw new SecurityError(`"${input}" is a directory, not a file`);
		}
		if (!info.isDirectory() && !info.isFile()) {
			throw new SecurityError(`"${input}" is not a regular file`);
		}
	}
	const relPath = relative(root, real).split(sep).join("/");
	// A harmless-looking symlink can resolve onto a secret file; re-check the real target.
	if (isVcsPath(relPath)) {
		throw new SecurityError(`"${input}" resolves into a version-control directory and is excluded`);
	}
	if (secretCheck && isSecretPath(relPath)) {
		throw new SecurityError(`"${input}" resolves to a secret file and is excluded`);
	}
	return { absPath: real, relPath };
}

export interface ReadTextResult {
	absPath: string;
	relPath: string;
	text: string;
	bytes: number;
}

export async function readWorkspaceText(
	cwd: string,
	input: string,
	options: { maxBytes?: number; allowDirectory?: boolean } = {},
): Promise<ReadTextResult> {
	const { maxBytes = MAX_INPUT_BYTES, allowDirectory = false } = options;
	const { absPath, relPath } = await resolveInsideWorkspace(cwd, input, {
		mustExist: true,
		allowDirectory,
	});
	// Measure the bytes actually read, not an earlier stat: a file can grow between
	// the two calls and the limit has to apply to what enters the prompt.
	const buffer = await readFile(absPath);
	if (buffer.byteLength > maxBytes) {
		throw new SecurityError(`"${input}" is ${buffer.byteLength} bytes; the limit is ${maxBytes} bytes`);
	}
	return { absPath, relPath, text: buffer.toString("utf8"), bytes: buffer.byteLength };
}

export function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

export function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}\n\n[truncated ${text.length - max} characters]`;
}

export function truncateBytes(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text) <= maxBytes) return text;
	let end = Math.min(text.length, maxBytes);
	while (end > 0 && Buffer.byteLength(text.slice(0, end)) > maxBytes) {
		end = Math.floor(end * 0.9);
	}
	return `${text.slice(0, end)}\n\n[truncated at ${maxBytes} bytes]`;
}

const SECRET_KEY =
	"(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|token|secret|password|passwd|authorization|bearer)";
// The key may itself be quoted (JSON, YAML flow maps); without that, a JSON
// `"password": "hunter2"` slips past every assignment pattern.
const SECRET_KEY_TOKEN = `["']?${SECRET_KEY}["']?`;
const SECRET_VALUE = new RegExp(
	`(${SECRET_KEY_TOKEN}\\s*[:=]\\s*)(["']?)[^\\s"',;]{6,}\\2`,
	"gi",
);
// A quoted value may contain spaces (a passphrase); an unquoted one may not.
const SECRET_QUOTED = new RegExp(`(${SECRET_KEY_TOKEN}\\s*[:=]\\s*)(["'])[^"'\\n]{6,}\\2`, "gi");
const SECRET_AUTH_HEADER = /(["']?authorization["']?\s*[:=]\s*)(?:bearer\s+)?\S{6,}/gi;
const SECRET_BEARER = /\b(bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi;
const SECRET_URL = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;
const TOKEN_PREFIX = /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{12,})\b/g;

/** Redact credential-shaped assignments before text reaches a report. */
export function redactSecrets(text: string): string {
	return text
		.replace(SECRET_AUTH_HEADER, (_match, prefix: string) => `${prefix}[REDACTED]`)
		.replace(SECRET_VALUE, (_match, prefix: string) => `${prefix}[REDACTED]`)
		.replace(SECRET_QUOTED, (_match, prefix: string) => `${prefix}[REDACTED]`)
		.replace(SECRET_BEARER, (_match, prefix: string) => `${prefix}[REDACTED]`)
		.replace(SECRET_URL, (_match, prefix: string) => `${prefix}[REDACTED]@`)
		.replace(TOKEN_PREFIX, "[REDACTED]")
		.replace(
			/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
			"[REDACTED PRIVATE KEY]",
		);
}

export async function atomicWriteText(path: string, content: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temp = join(dirname(path), `.${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
	try {
		// wx refuses a pre-created symlink or file at the temp name; the rename below
		// then replaces the target in one step.
		await writeFile(temp, content, { encoding: "utf8", flag: "wx" });
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true }).catch(() => undefined);
	}
}

export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
	await atomicWriteText(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Copy before replacing, so a crash cannot lose the only copy of a report. */
export async function backupFile(path: string): Promise<string | undefined> {
	try {
		const backup = `${path}.bak`;
		await copyFile(path, backup);
		return backup;
	} catch {
		return undefined;
	}
}

export interface WalkedFile {
	absPath: string;
	relPath: string;
	bytes: number;
}

/** Deterministic bounded walk. Symlinks are skipped, not followed. */
export async function walkFiles(
	cwd: string,
	rootInput: string,
	options: {
		maxFiles?: number;
		maxDepth?: number;
		match?: (relPath: string) => boolean;
		skipSecret?: boolean;
		/** Called for a directory the walk could not enter or had to cut off. */
		onSkip?: (relPath: string, reason: "unreadable" | "depth") => void;
	} = {},
): Promise<WalkedFile[]> {
	const {
		maxFiles = MAX_DISCOVERED_DOCUMENTS * 10,
		maxDepth = 12,
		match,
		skipSecret = true,
		onSkip,
	} = options;
	const { absPath: rootAbs, relPath: rootRel } = await resolveInsideWorkspace(cwd, rootInput, {
		mustExist: true,
		allowDirectory: true,
		secretCheck: skipSecret,
	});
	const found: WalkedFile[] = [];
	const queue: { abs: string; rel: string; depth: number }[] = [
		{ abs: rootAbs, rel: rootRel, depth: 0 },
	];
	while (queue.length > 0 && found.length < maxFiles) {
		const current = queue.shift();
		if (!current) break;
		let entries;
		try {
			entries = await readdir(current.abs, { withFileTypes: true });
		} catch {
			onSkip?.(current.rel || ".", "unreadable");
			continue;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (found.length >= maxFiles) break;
			const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
			if (skipSecret && isSecretPath(rel)) continue;
			if (entry.isSymbolicLink()) {
				// A link is not followed; that also means its target was never searched.
				onSkip?.(rel, "unreadable");
				continue;
			}
			if (entry.isDirectory()) {
				if (IGNORED_DIRS.has(entry.name)) continue;
				if (current.depth >= maxDepth) {
					onSkip?.(rel, "depth");
					continue;
				}
				queue.push({ abs: join(current.abs, entry.name), rel, depth: current.depth + 1 });
				continue;
			}
			if (!entry.isFile()) continue;
			if (match && !match(rel)) continue;
			try {
				// lstat, not stat: a file swapped for a symlink after readdir must not be
				// followed out of the workspace.
				const info = await lstat(join(current.abs, entry.name));
				if (!info.isFile()) {
					// It was a file at readdir time and is not one now (or became a link):
					// the walk did not cover it, so a reader must not treat the tree as done.
					onSkip?.(rel, "unreadable");
					continue;
				}
				found.push({ absPath: join(current.abs, entry.name), relPath: rel, bytes: info.size });
			} catch {
				// A file removed mid-walk was not searched; say so rather than letting
				// an absence claim treat the tree as fully covered.
				onSkip?.(rel, "unreadable");
			}
		}
	}
	return found;
}

export function parseUtcStamp(date = new Date()): string {
	return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export function parseDate(date = new Date()): string {
	return date.toISOString().slice(0, 10);
}

export function slugify(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 48) || "document"
	);
}
