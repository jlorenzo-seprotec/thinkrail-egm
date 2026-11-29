import assert from "node:assert/strict";
import { test } from "node:test";
import { listField, parseFrontmatter, stringField } from "../server/frontmatter.ts";

test("parses a spec frontmatter block and keeps the body untouched", () => {
	const text = [
		"---",
		"id: module-auth",
		"type: module-design",
		"title: \"Auth: sessions and tokens\"",
		"status: active",
		"depends-on:",
		"  - module-db",
		"  - module-config",
		"references: [adr-1, adr-2]",
		"draft: true",
		"---",
		"# Auth",
		"",
		"Body text.",
	].join("\n");
	const { data, body, raw } = parseFrontmatter(text);
	assert.equal(stringField(data, "id"), "module-auth");
	assert.equal(stringField(data, "title"), "Auth: sessions and tokens");
	assert.deepEqual(listField(data, "depends-on"), ["module-db", "module-config"]);
	assert.deepEqual(listField(data, "references"), ["adr-1", "adr-2"]);
	assert.equal(data.draft, true);
	assert.equal(raw.includes("draft: true"), true);
	assert.equal(body, "# Auth\n\nBody text.");
});

test("a BOM and a missing block both parse without inventing data", () => {
	assert.deepEqual(parseFrontmatter("\uFEFF# Title\n").data, {});
	assert.deepEqual(parseFrontmatter("---\nid: x\n").data, {});
	assert.deepEqual(parseFrontmatter("no frontmatter").body, "no frontmatter");
});

test("a block scalar becomes a string, and a comma string becomes a list", () => {
	const { data } = parseFrontmatter(
		["---", "description: |", "  line one", "  line two", "tags: a, b", "---", ""].join("\n"),
	);
	assert.equal(stringField(data, "description"), "line one\nline two");
	assert.deepEqual(listField(data, "tags"), ["a", "b"]);
	assert.equal(stringField(data, "missing"), undefined);
});
