#!/usr/bin/env node
// Install the thinkrail-egm extension and its read-only persona definitions.
//
// ThinkRail loads extensions from <data dir>/extensions.json; pi-subagents reads
// named agents from <agent dir>/agents. Both are user-owned files, so this script
// edits them atomically and never deletes a definition it did not write.

import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
function assertNodeVersion() {
	const [major, minor] = process.versions.node.split(".").map(Number);
	if (major < 22 || (major === 22 && minor < 19)) {
		throw new Error(
			`Node.js >= 22.19 is required (found ${process.versions.node}); ThinkRail loads the server half with newer Node APIs`,
		);
	}
}

function dataDir() {
	return resolve(process.env.THINKRAIL_DATA_DIR || join(homedir(), ".thinkrail"));
}

function agentDir() {
	return resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
}

async function readJson(path, fallback) {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		if (error?.code === "ENOENT") return fallback;
		throw new Error(`${path} is not valid JSON; refusing to rewrite it (${error.message})`);
	}
}

async function writeJsonAtomic(path, value) {
	await mkdir(dirname(path), { recursive: true });
	const temp = `${path}.tmp-${process.pid}`;
	await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
	await rename(temp, path);
}

async function hashFile(path) {
	try {
		return createHash("sha256").update(await readFile(path)).digest("hex");
	} catch {
		return undefined;
	}
}

async function listAgentFiles() {
	const dir = join(PACKAGE_ROOT, "agents");
	const names = await readdir(dir);
	return names.filter((name) => name.endsWith(".md")).sort();
}

async function copyAgents({ quiet = false } = {}) {
	const target = join(agentDir(), "agents");
	await mkdir(target, { recursive: true });
	const copied = [];
	for (const name of await listAgentFiles()) {
		const source = join(PACKAGE_ROOT, "agents", name);
		const destination = join(target, name);
		const existing = await hashFile(destination);
		const incoming = await hashFile(source);
		if (existing !== undefined && existing !== incoming) {
			const backup = `${destination}.bak-${Date.now()}`;
			await cp(destination, backup, { force: true });
			if (!quiet) console.warn(`  backed up modified ${name} -> ${basename(backup)}`);
		}
		await cp(source, destination, { force: true });
		copied.push(name);
	}
	return copied;
}

async function removeAgents() {
	const target = join(agentDir(), "agents");
	const removed = [];
	const kept = [];
	for (const name of await listAgentFiles()) {
		const destination = join(target, name);
		const existing = await hashFile(destination);
		if (existing === undefined) continue;
		const bundled = await hashFile(join(PACKAGE_ROOT, "agents", name));
		if (existing === bundled) {
			await rm(destination, { force: true });
			removed.push(name);
		} else {
			kept.push(name);
		}
	}
	return { removed, kept };
}

function addExtension(list, path) {
	const entries = Array.isArray(list.extensions) ? list.extensions : [];
	if (!entries.some((entry) => typeof entry === "string" && resolve(entry) === path)) {
		entries.push(path);
	}
	return { ...list, extensions: entries };
}

function removeExtension(list, path) {
	const entries = Array.isArray(list.extensions) ? list.extensions : [];
	return { ...list, extensions: entries.filter((entry) => typeof entry !== "string" || resolve(entry) !== path) };
}

async function readStatus() {
	const path = join(dataDir(), "extensions", "status.json");
	const status = await readJson(path, undefined);
	return status && typeof status === "object" ? status : undefined;
}

async function waitForStatus(path, timeoutMs = Number(process.env.THINKRAIL_EGM_STATUS_TIMEOUT_MS ?? 8000)) {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		const status = await readStatus();
		const entries = Array.isArray(status?.extensions) ? status.extensions : [];
		const found = entries.find((entry) => resolve(entry.source ?? "") === path);
		if (found) return found;
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	return undefined;
}

async function touchManifest() {
	// The host reloads an extension only when package.json or a manifest file changed.
	const now = new Date();
	await utimes(join(PACKAGE_ROOT, "package.json"), now, now);
}

async function install() {
	const path = PACKAGE_ROOT;
	const file = join(dataDir(), "extensions.json");
	const manifest = await readJson(file, { extensions: [] });
	const agents = await copyAgents();

	await writeJsonAtomic(file, addExtension(manifest, path));
	await touchManifest();

	console.log(`Installed ${path}`);
	console.log(`  extension list: ${file}`);
	console.log(`  agent defs:    ${join(agentDir(), "agents")} (${agents.length})`);
	const status = await waitForStatus(path);
	if (status) {
		console.log(`  host status:   ${status.state ?? "unknown"}`);
		if (status.error) console.log(`  error:         ${status.error}`);
		if (Array.isArray(status.tools)) console.log(`  tools:         ${status.tools.join(", ")}`);
		if (Array.isArray(status.shadowed) && status.shadowed.length > 0)
			console.log(`  shadowed:      ${status.shadowed.join(", ")}`);
	} else {
		console.log("  host status:   not seen yet (is ThinkRail running?)");
	}
	console.log("");
	console.log("Open chats get the tools on their next turn. The commands /goldfish-review,");
	console.log("/goldfish-review-loop, /goldfish-resolve and /spec-drift-report are registered");
	console.log("when the extension loads. Switch it off or remove it in Settings → Extensions & skills.");
}

async function uninstall() {
	const path = PACKAGE_ROOT;
	const file = join(dataDir(), "extensions.json");
	const manifest = await readJson(file, { extensions: [] });
	await writeJsonAtomic(file, removeExtension(manifest, path));
	const { removed, kept } = await removeAgents();
	console.log(`Removed ${path} from ${file}`);
	if (removed.length > 0) console.log(`  removed agent defs: ${removed.join(", ")}`);
	if (kept.length > 0) console.log(`  kept modified defs: ${kept.join(", ")} (not deleted)`);
	console.log("The package folder is yours; delete it yourself when you no longer need it.");
}

async function status() {
	const status = await readStatus();
	if (!status) {
		console.log(`No host status at ${join(dataDir(), "extensions", "status.json")} (is ThinkRail running?)`);
		return;
	}
	console.log(JSON.stringify(status, null, 2));
}

async function doctors() {
	const checks = [];
	const packageJson = JSON.parse(await readFile(join(PACKAGE_ROOT, "package.json"), "utf8"));
	const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
	checks.push([
		`node >= 22.19 (found ${process.versions.node})`,
		nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 19),
	]);
	checks.push(["package name", packageJson.name === "thinkrail-egm"]);
	checks.push(["server entry", packageJson.thinkrail?.server === "./server/index.ts"]);
	checks.push(["skill package", packageJson.pi?.skills?.includes("./skills")]);
	const agents = await listAgentFiles();
	checks.push([`${agents.length} bundled personas`, agents.length > 0]);
	const agentsDir = join(agentDir(), "agents");
	for (const name of agents) {
		checks.push([`${name} installed`, (await hashFile(join(agentsDir, name))) !== undefined]);
	}
	for (const [label, ok] of checks) console.log(`${ok ? "ok  " : "MISS"} ${label}`);
	if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
}

const command = process.argv[2] ?? "install";
try {
	if (command !== "doctor") assertNodeVersion();
	if (command === "install") await install();
	else if (command === "uninstall" || command === "remove") await uninstall();
	else if (command === "status") await status();
	else if (command === "doctor") await doctors();
	else {
		console.error(`Usage: node scripts/install.mjs [install|uninstall|status|doctor]`);
		process.exitCode = 2;
	}
} catch (error) {
	console.error(`thinkrail-egm: ${error.message}`);
	process.exitCode = 1;
}
