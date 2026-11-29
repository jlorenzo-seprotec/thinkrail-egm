import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const created: string[] = [];
const script = join(import.meta.dirname, "..", "scripts", "install.mjs");

async function sandbox(): Promise<{ data: string; agent: string }> {
	const dir = await mkdtemp(join(tmpdir(), "thinkrail-egm-install-"));
	created.push(dir);
	return { data: join(dir, "data"), agent: join(dir, "agent") };
}

after(async () => {
	await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

test("install copies the personas and uninstall removes only untouched copies", async () => {
	const { data, agent } = await sandbox();
	const env = {
		...process.env,
		THINKRAIL_DATA_DIR: data,
		PI_CODING_AGENT_DIR: agent,
		THINKRAIL_EGM_STATUS_TIMEOUT_MS: "0",
	};
	await run(process.execPath, [script, "install"], { env });
	const installed = (await readdir(join(agent, "agents"))).filter((name) => name.endsWith(".md"));
	assert.equal(installed.length, 8);
	const manifest = JSON.parse(await readFile(join(data, "extensions.json"), "utf8"));
	assert.deepEqual(manifest.extensions, [join(import.meta.dirname, "..")]);

	await writeFile(join(agent, "agents", "design.md"), "user edits\n", "utf8");
	const removed = await run(process.execPath, [script, "uninstall"], { env });
	assert.match(removed.stdout, /kept modified defs: design\.md/);
	assert.deepEqual(await readdir(join(agent, "agents")), ["design.md"]);
	const afterManifest = JSON.parse(await readFile(join(data, "extensions.json"), "utf8"));
	assert.deepEqual(afterManifest.extensions, []);
});
