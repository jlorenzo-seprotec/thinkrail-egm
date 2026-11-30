import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { packageRoot } from "../server/assets.ts";

// The SDK is a devDependency, so the host cannot resolve it at runtime. A value
// import from it makes the extension fail to load ("Cannot find module").
test("server sources import the extension SDK as types only", async () => {
	const dir = join(packageRoot(), "server");
	const files = (await readdir(dir)).filter((name) => name.endsWith(".ts"));
	assert.ok(files.length > 0);
	for (const name of files) {
		const text = await readFile(join(dir, name), "utf8");
		const valueImport = /^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+["']@thinkrail\/extension-sdk[^"']*["']/m;
		assert.doesNotMatch(text, valueImport, `${name} value-imports @thinkrail/extension-sdk`);
	}
});
