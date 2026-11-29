import assert from "node:assert/strict";
import { mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	atomicWriteJson,
	isSecretPath,
	parseDate,
	parseUtcStamp,
	readWorkspaceText,
	redactSecrets,
	resolveInsideWorkspace,
	SecurityError,
	slugify,
	truncate,
	truncateBytes,
	walkFiles,
} from "../server/security.ts";
import { write } from "./helpers.ts";

const created: string[] = [];

async function workspace(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "thinkrail-egm-security-"));
	created.push(dir);
	return dir;
}

after(async () => {
	const { rm } = await import("node:fs/promises");
	await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

test("rejects traversal, absolute paths and backslashes", async () => {
	const cwd = await workspace();
	await writeFile(join(cwd, "inside.md"), "hello\n");
	await assert.rejects(() => resolveInsideWorkspace(cwd, "../outside.md"), SecurityError);
	await assert.rejects(() => resolveInsideWorkspace(cwd, "/etc/passwd"), SecurityError);
	await assert.rejects(() => resolveInsideWorkspace(cwd, "a\\b.md"), SecurityError);
	const inside = await resolveInsideWorkspace(cwd, "inside.md");
	assert.equal(inside.relPath, "inside.md");
});

test("rejects a symlink that leaves the workspace", async () => {
	const cwd = await workspace();
	const outside = await workspace();
	await writeFile(join(outside, "secret.md"), "outside\n");
	await symlink(join(outside, "secret.md"), join(cwd, "link.md"));
	await assert.rejects(() => resolveInsideWorkspace(cwd, "link.md"), /outside the workspace through a link/);
});

test("excludes secret files but keeps example env files", async () => {
	assert.equal(isSecretPath(".env"), true);
	assert.equal(isSecretPath("config/.env.local"), true);
	assert.equal(isSecretPath(".env.example"), false);
	assert.equal(isSecretPath("keys/server.pem"), true);
	assert.equal(isSecretPath(".ssh/id_ed25519"), true);
	assert.equal(isSecretPath("secrets/.env.example"), true);
	const cwd = await workspace();
	await writeFile(join(cwd, ".env"), "TOKEN=abc\n");
	await assert.rejects(() => resolveInsideWorkspace(cwd, ".env"), /secret file/);
	await assert.doesNotReject(() => resolveInsideWorkspace(cwd, ".env", { secretCheck: false }));
});

test("rejects reads inside a repository's metadata directory", async () => {
	const cwd = await workspace();
	await write(cwd, ".git/config", "[remote \"origin\"]\n\turl = https://user:token@example.com/repo\n");
	await write(cwd, "docs/notes.md", "# Notes\n");
	await assert.rejects(() => resolveInsideWorkspace(cwd, ".git/config"), /version-control/);
	await assert.rejects(() => readWorkspaceText(cwd, ".git/config"), /version-control/);
	await symlink(join(cwd, ".git/config"), join(cwd, "docs/harmless.md"));
	await assert.rejects(() => resolveInsideWorkspace(cwd, "docs/harmless.md"), /version-control/);
});

test("enforces the input size limit before reading", async () => {
	const cwd = await workspace();
	await writeFile(join(cwd, "big.md"), "x".repeat(1024));
	await assert.rejects(() => readWorkspaceText(cwd, "big.md", { maxBytes: 100 }), /limit is 100 bytes/);
	const small = await readWorkspaceText(cwd, "big.md");
	assert.equal(small.bytes, 1024);
});

test("walk is bounded, sorted, and skips symlinks and ignored directories", async () => {
	const cwd = await workspace();
	await writeFile(join(cwd, "b.md"), "b");
	await writeFile(join(cwd, "a.md"), "a");
	const { mkdir } = await import("node:fs/promises");
	await mkdir(join(cwd, "node_modules"));
	await writeFile(join(cwd, "node_modules", "skip.md"), "skip");
	const outside = await workspace();
	await writeFile(join(outside, "outside.md"), "x");
	await symlink(outside, join(cwd, "linked"));
	const files = await walkFiles(cwd, ".");
	assert.deepEqual(files.map((file) => file.relPath), ["a.md", "b.md"]);
	const limited = await walkFiles(cwd, ".", { maxFiles: 1 });
	assert.equal(limited.length, 1);
});

test("truncation is size-based and secret values are redacted", () => {
	assert.match(truncate("abcdef", 4), /^abcd\n\n\[truncated 2 characters\]$/);
	assert.match(truncateBytes("abcdef", 4), /^abcd?\n\n\[truncated at 4 bytes\]$/);
	const redacted = redactSecrets(
		'api_key = "sk-abcdefghijklmnop" and ghp_abcdefghijklmnopqrstuvwxyz and token: abcdef123456',
	);
	assert.doesNotMatch(redacted, /sk-abcdefghijklmnop|ghp_abcdefghijklmnopqrstuvwxyz|abcdef123456/);
	assert.match(redacted, /\[REDACTED\]/);
	const quoted = redactSecrets('password: "correct horse battery"');
	assert.doesNotMatch(quoted, /correct horse battery/);
	const header = redactSecrets("Authorization: Bearer abcdef123456");
	assert.doesNotMatch(header, /abcdef123456/);
});

test("atomic JSON write leaves no partial file and stamps are stable", async () => {
	const cwd = await workspace();
	const path = join(cwd, "nested", "state.json");
	await atomicWriteJson(path, { ok: true });
	assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { ok: true });
	assert.equal(parseDate(new Date("2026-02-03T04:05:06Z")), "2026-02-03");
	assert.equal(parseUtcStamp(new Date("2026-02-03T04:05:06Z")), "20260203T040506Z");
	assert.equal(slugify("A Report: v2!"), "a-report-v2");
});

test("an absent path is contained against its nearest existing ancestor", async () => {
	const cwd = await workspace();
	await write(cwd, "src/keep.ts", "export {};\n");
	const missing = await resolveInsideWorkspace(cwd, "src/gone/deeper/file.ts", {
		mustExist: false,
	});
	assert.equal(missing.relPath, "src/gone/deeper/file.ts");
	await assert.rejects(
		() => resolveInsideWorkspace(cwd, "../outside/gone/file.ts", { mustExist: false }),
		/outside the workspace/,
	);
});

test("a symlink that resolves onto a secret file is refused", async () => {
	const cwd = await workspace();
	await write(cwd, ".env", "API_KEY=supersecret\n");
	await write(cwd, "docs/notes.md", "# Notes\n");
	await symlink(join(cwd, ".env"), join(cwd, "docs/harmless.md"));
	await assert.rejects(() => resolveInsideWorkspace(cwd, "docs/harmless.md"), /secret file/);
	await assert.rejects(
		() => resolveInsideWorkspace(cwd, "docs/harmless.md", { mustExist: false }),
		/secret file/,
	);
});
