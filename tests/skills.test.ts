import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { packageRoot, packageSkillRoots } from "../server/assets.ts";

const SKILLS = [
	"goldfish-review",
	"goldfish-review-loop",
	"goldfish-resolve",
	"spec-drift-report",
] as const;

test("every packaged skill has a pi frontmatter block that forces an explicit invocation", async () => {
	const roots = await packageSkillRoots();
	assert.equal(roots.length, 1);
	for (const name of SKILLS) {
		const file = join(packageRoot(), "skills", name, "SKILL.md");
		const text = await readFile(file, "utf8");
		const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
		assert.ok(match, `${name} has no frontmatter`);
		const front = match[1] ?? "";
		assert.match(front, new RegExp(`^name: ${name}$`, "m"));
		assert.match(front, /^description: .{40,}$/m);
		assert.match(front, /^license: Apache-2\.0$/m);
		assert.match(front, /^disable-model-invocation: true$/m);
		assert.ok(text.length > 1500, `${name} body is suspiciously short`);
	}
});
