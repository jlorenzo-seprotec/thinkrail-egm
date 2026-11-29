import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REVIEWERS, READ_ONLY_TOOLS, STANDARDS } from "./catalog.ts";
import { listField, parseFrontmatter, stringField } from "./frontmatter.ts";

const AGENT_DIRS = [".pi/agents", ".agents/agents"];

export function packageRoot(): string {
	const override = process.env.THINKRAIL_EGM_HOME;
	if (override && override.trim() !== "") return resolve(override);
	if (typeof __dirname === "string" && __dirname.trim() !== "") return resolve(__dirname, "..");
	return resolve(fileURLToPath(new URL("..", import.meta.url)));
}

export function userAgentDir(): string {
	const override = process.env.PI_CODING_AGENT_DIR;
	return override && override.trim() !== "" ? resolve(override) : join(homedir(), ".pi", "agent");
}

export function userAgentsDir(): string {
	return join(userAgentDir(), "agents");
}

export function agentSearchDirs(cwd: string): string[] {
	// Same precedence as pi-subagents: the personal definition wins over project ones.
	return [userAgentsDir(), ...AGENT_DIRS.map((dir) => resolve(cwd, dir))];
}

export interface AgentFile {
	name: string;
	path: string;
	description?: string;
	tools: string[];
	readOnly: boolean;
	problem?: string;
}

export interface InstalledAgent extends AgentFile {
	/** True when the definition was found somewhere other than the package's own bundle. */
	external: boolean;
}

function toolsProblem(tools: string[]): string | undefined {
	if (tools.length === 0) {
		return "no `tools:` allowlist in the definition; pi would give it every tool, which breaks the read-only contract";
	}
	if (tools.includes("*")) return "`tools: *` grants write and shell access; the read-only contract requires an explicit allowlist";
	const forbidden = tools.filter((tool) => !READ_ONLY_TOOLS.has(tool));
	if (forbidden.length > 0) {
		return `non-read-only tools: ${forbidden.join(", ")}; allowed: ${[...READ_ONLY_TOOLS].join(", ")}`;
	}
	return undefined;
}

async function scanAgentDir(dir: string): Promise<AgentFile[]> {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const files: AgentFile[] = [];
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
		const path = join(dir, entry.name);
		let text: string;
		try {
			const info = await stat(path);
			if (info.size > 256 * 1024) continue;
			text = await readFile(path, "utf8");
		} catch {
			continue;
		}
		const { data } = parseFrontmatter(text);
		const name = stringField(data, "name");
		if (!name) continue;
		const tools = listField(data, "tools");
		files.push({
			name,
			path,
			description: stringField(data, "description"),
			tools,
			readOnly: toolsProblem(tools) === undefined,
			problem: toolsProblem(tools),
		});
	}
	return files;
}

/** All installed definitions by name, personal first, then project-level definitions. */
export async function discoverInstalledAgents(cwd: string): Promise<Map<string, InstalledAgent>> {
	const result = new Map<string, InstalledAgent>();
	for (const dir of agentSearchDirs(cwd)) {
		for (const file of await scanAgentDir(dir)) {
			if (!result.has(file.name)) result.set(file.name, { ...file, external: true });
		}
	}
	return result;
}

export interface BundledAgent extends AgentFile {
	description: string;
	path: string;
	source: "bundle";
}

export async function bundledAgent(reviewerId: string): Promise<BundledAgent> {
	const spec = REVIEWERS[reviewerId];
	if (!spec) throw new Error(`unknown reviewer "${reviewerId}"`);
	const path = join(packageRoot(), "agents", spec.file);
	const text = await readFile(path, "utf8").catch(() => {
		throw new Error(`bundled persona agents/${spec.file} is missing from the package`);
	});
	const { data } = parseFrontmatter(text);
	const tools = listField(data, "tools");
	return {
		name: stringField(data, "name") ?? spec.agent,
		path,
		description: stringField(data, "description") ?? spec.description,
		tools,
		readOnly: toolsProblem(tools) === undefined,
		problem: toolsProblem(tools),
		source: "bundle",
	};
}

export interface ReviewerAvailability {
	id: string;
	agent: string;
	title: string;
	ok: boolean;
	installed: boolean;
	path?: string;
	description: string;
	tools: string[];
	problems: string[];
}

export async function reviewerAvailability(cwd: string): Promise<ReviewerAvailability[]> {
	const installed = await discoverInstalledAgents(cwd);
	const result: ReviewerAvailability[] = [];
	for (const spec of Object.values(REVIEWERS)) {
		const found = installed.get(spec.agent);
		const bundled = await bundledAgent(spec.id);
		const problems: string[] = [];
		if (!found) problems.push(`${spec.agent} is not installed; run the installer`);
		if (found && !found.readOnly) problems.push(found.problem ?? "definition is not read-only");
		if (!bundled.readOnly) problems.push(`bundled persona is not read-only: ${bundled.problem}`);
		result.push({
			id: spec.id,
			agent: spec.agent,
			title: spec.title,
			ok: problems.length === 0,
			installed: Boolean(found),
			path: found?.path,
			description: found?.description ?? bundled.description,
			tools: found?.tools ?? bundled.tools,
			problems,
		});
	}
	return result;
}

export async function requireReviewer(cwd: string, reviewerId: string): Promise<ReviewerAvailability> {
	const available = (await reviewerAvailability(cwd)).find((entry) => entry.id === reviewerId);
	if (!available) throw new Error(`unknown reviewer "${reviewerId}"`);
	if (!available.ok) {
		throw new Error(
			`reviewer ${reviewerId} (${available.agent}) is not usable: ${available.problems.join("; ")}`,
		);
	}
	return available;
}

export function standardPath(id: string): string {
	const file = STANDARDS[id];
	if (!file) throw new Error(`unknown standard "${id}"`);
	return join(packageRoot(), "resources", "document_standards", file);
}

export async function standardText(id: string): Promise<string> {
	const path = standardPath(id);
	return readFile(path, "utf8").catch(() => {
		throw new Error(`bundled standard resources/document_standards/${STANDARDS[id]} is missing`);
	});
}

export async function packageSkillRoots(): Promise<string[]> {
	const root = packageRoot();
	return [join(root, "skills")];
}
