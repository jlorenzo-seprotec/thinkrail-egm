export type FrontmatterValue = string | string[] | boolean;
export type Frontmatter = Record<string, FrontmatterValue>;

function unquote(value: string): string {
	const trimmed = value.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		const inner = trimmed.slice(1, -1);
		return trimmed.startsWith('"')
			? inner.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\")
			: inner.replace(/''/g, "'");
	}
	return trimmed;
}

function splitInlineList(value: string): string[] {
	const inner = value.trim().replace(/^\[/, "").replace(/\]$/, "");
	if (inner.trim() === "") return [];
	return inner
		.split(",")
		.map((item) => unquote(item))
		.filter((item) => item !== "");
}

/**
 * A deliberately small YAML subset: scalars, inline lists, block lists, and
 * folded/literal blocks. Enough for pi agent and spec frontmatter; anything
 * more complex is returned as its raw string, never guessed at.
 */
export function parseFrontmatter(text: string): { data: Frontmatter; body: string; raw: string } {
	const normalized = text.replace(/^\uFEFF/, "");
	const lines = normalized.split(/\r\n|\r|\n/);
	if ((lines[0] ?? "").trim() !== "---") {
		return { data: {}, body: normalized, raw: "" };
	}
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
	if (end < 0) return { data: {}, body: normalized, raw: "" };
	const raw = lines.slice(1, end).join("\n");
	const data: Frontmatter = {};
	for (let i = 0; i < end; i++) {
		const line = lines[i] ?? "";
		if (line.trim() === "" || line.trim().startsWith("#")) continue;
		const match = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
		if (!match) continue;
		const key = match[1] ?? "";
		let value = (match[2] ?? "").trim();
		if (value === "" || value === "|" || value === ">" || value === "|-" || value === ">-") {
			const collected: string[] = [];
			const block = value.startsWith("|") || value.startsWith(">");
			let cursor = i + 1;
			while (cursor < end) {
				const next = lines[cursor] ?? "";
				if (/^\s+\S/.test(next) || next.trim() === "") {
					if (/^\s*-\s+/.test(next)) break;
					collected.push(next.replace(/^\s{2,}/, ""));
					cursor++;
					continue;
				}
				if (/^\s*-\s+/.test(next)) break;
				break;
			}
			if (collected.some((entry) => entry !== "")) {
				data[key] = block ? collected.join("\n").trim() : collected.join(" ").trim();
				i = cursor - 1;
				continue;
			}
			// A block list follows.
			const items: string[] = [];
			cursor = i + 1;
			while (cursor < end && /^\s*-\s+/.test(lines[cursor] ?? "")) {
				items.push(unquote((lines[cursor] ?? "").replace(/^\s*-\s+/, "")));
				cursor++;
			}
			if (items.length > 0) {
				data[key] = items;
				i = cursor - 1;
				continue;
			}
			data[key] = "";
			continue;
		}
		if (value.startsWith("[") && value.endsWith("]")) {
			data[key] = splitInlineList(value);
			continue;
		}
		if (value === "true" || value === "false") {
			data[key] = value === "true";
			continue;
		}
		data[key] = unquote(value);
	}
	return { data, body: lines.slice(end + 1).join("\n"), raw };
}

export function stringField(data: Frontmatter, key: string): string | undefined {
	const value = data[key];
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export function listField(data: Frontmatter, key: string): string[] {
	const value = data[key];
	if (Array.isArray(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		return value
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean);
	}
	return [];
}
