import { readFile, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { STAGES } from "./catalog.ts";
import { atomicWriteJson, parseUtcStamp, SecurityError, slugify } from "./security.ts";
import type { DriftScanState, ReviewState } from "./types.ts";

export const DEFAULT_ARTIFACTS_DIR = ".thinkrail/context";
export const REVIEW_ROOT = "goldfish";
export const DRIFT_ROOT = "drift";
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;

export function artifactsRoot(cwd: string, artifactsDir = DEFAULT_ARTIFACTS_DIR): string {
	return resolve(cwd, artifactsDir);
}

export function reviewRoot(cwd: string, artifactsDir = DEFAULT_ARTIFACTS_DIR): string {
	return join(artifactsRoot(cwd, artifactsDir), REVIEW_ROOT);
}

export function assertRunId(runId: string): string {
	if (!RUN_ID.test(runId)) {
		throw new SecurityError("runId must be a single path segment of letters, digits, dot, dash or underscore");
	}
	return runId;
}

export function runDir(cwd: string, artifactsDir: string, runId: string): string {
	const root = reviewRoot(cwd, artifactsDir);
	const dir = resolve(root, assertRunId(runId));
	if (dir !== root && !dir.startsWith(`${root}/`)) {
		throw new SecurityError("the run directory escapes the artifacts folder");
	}
	return dir;
}

export function newRunId(targetName: string): string {
	const stamp = parseUtcStamp();
	return `${stamp}-${slugify(targetName.replace(/\.md$/i, ""))}`;
}

export async function saveReviewState(dir: string, state: ReviewState): Promise<void> {
	state.updatedAt = new Date().toISOString();
	await atomicWriteJson(join(dir, "state.json"), state);
}

export async function loadReviewState(
	cwd: string,
	artifactsDir: string,
	runId: string,
): Promise<{ state: ReviewState; dir: string }> {
	const dir = runDir(cwd, artifactsDir, runId);
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(join(dir, "state.json"), "utf8"));
	} catch {
		throw new Error(`no review run "${runId}" in ${dir}`);
	}
	const state = parsed as ReviewState;
	if (state?.schemaVersion !== 1 || state.kind !== "review" || state.id !== runId) {
		throw new Error(`run "${runId}" has an unreadable or unsupported state.json`);
	}
	return { state, dir };
}

/** The most recently updated run, for calls that omit a run id. */
export async function latestReviewState(
	cwd: string,
	artifactsDir: string,
): Promise<{ state: ReviewState; dir: string } | undefined> {
	const root = reviewRoot(cwd, artifactsDir);
	let entries: string[];
	try {
		entries = await readdir(root);
	} catch {
		return undefined;
	}
	const candidates: { id: string; mtime: number }[] = [];
	for (const entry of entries) {
		if (!RUN_ID.test(entry)) continue;
		try {
			const info = await stat(join(root, entry, "state.json"));
			candidates.push({ id: entry, mtime: info.mtimeMs });
		} catch {
			// Not a run directory.
		}
	}
	candidates.sort((a, b) => b.mtime - a.mtime);
	const first = candidates[0];
	if (!first) return undefined;
	return loadReviewState(cwd, artifactsDir, first.id);
}

export async function listReviewRuns(
	cwd: string,
	artifactsDir: string,
	limit = 10,
): Promise<
	{ id: string; target: string; stage: number; finalized: boolean; updatedAt: string; paused: boolean }[]
> {
	const root = reviewRoot(cwd, artifactsDir);
	let entries: string[];
	try {
		entries = await readdir(root);
	} catch {
		return [];
	}
	const runs: {
		id: string;
		target: string;
		stage: number;
		finalized: boolean;
		updatedAt: string;
		paused: boolean;
	}[] = [];
	for (const entry of entries) {
		if (!RUN_ID.test(entry)) continue;
		try {
			const state = JSON.parse(await readFile(join(root, entry, "state.json"), "utf8")) as ReviewState;
			if (state.schemaVersion !== 1 || state.kind !== "review") continue;
			runs.push({
				id: state.id,
				target: state.target.path,
				stage: state.currentStage + 1,
				finalized: state.currentStage >= STAGES.length,
				updatedAt: state.updatedAt,
				paused: state.paused,
			});
		} catch {
			// A half-written or foreign folder is not a run.
		}
	}
	return runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
}

export function driftStatePath(cwd: string, artifactsDir: string, scanId: string): string {
	const root = resolve(artifactsRoot(cwd, artifactsDir), DRIFT_ROOT);
	const safe = assertRunId(scanId);
	const path = resolve(root, `${safe}.json`);
	if (!path.startsWith(`${root}/`)) throw new SecurityError("the scan path escapes the artifacts folder");
	return path;
}

export async function saveDriftState(
	cwd: string,
	artifactsDir: string,
	state: DriftScanState,
): Promise<void> {
	state.updatedAt = new Date().toISOString();
	await atomicWriteJson(driftStatePath(cwd, artifactsDir, state.id), state);
}

export async function loadDriftState(
	cwd: string,
	artifactsDir: string,
	scanId: string,
): Promise<DriftScanState> {
	const path = driftStatePath(cwd, artifactsDir, scanId);
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(path, "utf8"));
	} catch {
		throw new Error(`no drift scan "${scanId}"`);
	}
	const state = parsed as DriftScanState;
	if (state?.schemaVersion !== 1 || state.kind !== "drift" || state.id !== scanId) {
		throw new Error(`drift scan "${scanId}" has an unreadable or unsupported state file`);
	}
	return state;
}

export async function latestDriftState(
	cwd: string,
	artifactsDir: string,
): Promise<DriftScanState | undefined> {
	const root = resolve(artifactsRoot(cwd, artifactsDir), DRIFT_ROOT);
	let entries: string[];
	try {
		entries = await readdir(root);
	} catch {
		return undefined;
	}
	const candidates: { id: string; mtime: number }[] = [];
	for (const entry of entries) {
		if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
		const id = entry.slice(0, -5);
		if (!RUN_ID.test(id)) continue;
		try {
			const info = await stat(join(root, entry));
			candidates.push({ id, mtime: info.mtimeMs });
		} catch {
			// ignore
		}
	}
	candidates.sort((a, b) => b.mtime - a.mtime);
	const first = candidates[0];
	if (!first) return undefined;
	return loadDriftState(cwd, artifactsDir, first.id);
}
