import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ExecuteNested } from "../server/review.ts";

export async function workspace(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "thinkrail-egm-test-"));
	// Keep the real user's installed personas out of every test's discovery path.
	process.env.PI_CODING_AGENT_DIR = join(dir, ".pi-agent");
	return dir;
}

export async function write(root: string, path: string, text: string): Promise<string> {
	const absolute = join(root, path);
	await mkdir(dirname(absolute), { recursive: true });
	await writeFile(absolute, text, "utf8");
	return absolute;
}

export async function read(root: string, path: string): Promise<string> {
	return readFile(join(root, path), "utf8");
}

/**
 * Install the bundled persona definitions into a project-local pi agents folder,
 * which is exactly where pi-subagents looks first. The files stay byte-identical
 * to the package, so the read-only check is exercised rather than bypassed.
 */
export async function installAgents(cwd: string): Promise<void> {
	const source = resolve(import.meta.dirname, "..", "agents");
	const target = join(cwd, ".pi", "agents");
	await mkdir(target, { recursive: true });
	await cp(source, target, { recursive: true });
}

export function jsonBlock(value: unknown): string {
	return `Reviewed the document.\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
}

export function reviewerExecute(
	handler:
		| ((agent: string, task: string, call: number) => string | { text: string; isError?: boolean })
		| string,
): { execute: ExecuteNested; calls: { agent: string; task: string }[] } {
	const calls: { agent: string; task: string }[] = [];
	const execute: ExecuteNested = async (_name, args) => {
		const record = args as { subagent_type?: string; task?: string };
		const agent = record.subagent_type ?? "";
		const task = record.task ?? "";
		calls.push({ agent, task });
		const result = typeof handler === "function" ? handler(agent, task, calls.length) : handler;
		const text = typeof result === "string" ? result : result.text;
		const isError = typeof result === "string" ? false : (result.isError ?? false);
		return {
			result: { content: [{ type: "text", text }] },
			isError,
		};
	};
	return { execute, calls };
}
