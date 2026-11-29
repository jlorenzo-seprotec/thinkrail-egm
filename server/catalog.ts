import type { StageId } from "./types.ts";

export interface ReviewerSpec {
	id: string;
	agent: string;
	title: string;
	file: string;
	description: string;
	standard?: string;
}

/**
 * Shortnames are the public vocabulary of the skills; `agent` is the installed
 * pi-subagent definition name and `file` is the bundled persona source.
 */
export const REVIEWERS: Record<string, ReviewerSpec> = {
	zoom_out: {
		id: "zoom_out",
		agent: "egm-zoom-out",
		title: "Skeptical Architect (Zoom Out)",
		file: "zoom-out.md",
		description: "High-altitude simplicity, YAGNI, codebase reuse, and anti-weeds review.",
		standard: "zoom-out-standard",
	},
	inventive_catalyst: {
		id: "inventive_catalyst",
		agent: "egm-inventive-catalyst",
		title: "Inventive Catalyst",
		file: "inventive-catalyst.md",
		description: "Contrarian alternatives, missing capabilities, and second-order consequences.",
		standard: "zoom-out-standard",
	},
	comprehension: {
		id: "comprehension",
		agent: "egm-comprehension",
		title: "Comprehension Reader",
		file: "comprehension.md",
		description: "Fresh-reader paraphrase test: can a new team member restate the design?",
	},
	design: {
		id: "design",
		agent: "egm-design",
		title: "Design Critic",
		file: "design.md",
		description: "Feature-spec completeness, problem/solution fit, feasibility, and testability.",
		standard: "feature-spec-standard",
	},
	structural: {
		id: "structural",
		agent: "egm-structural",
		title: "Structural Editor",
		file: "structural.md",
		description: "Template conformance, section order, broken references, and document shape.",
		standard: "feature-spec-standard",
	},
	style: {
		id: "style",
		agent: "egm-style",
		title: "Technical Copy Editor",
		file: "style.md",
		description: "Clarity, calibrated claims, fluff, jargon, and defensive-caveat review.",
	},
	implementation_readiness: {
		id: "implementation_readiness",
		agent: "egm-implementation-readiness",
		title: "Implementation Readiness",
		file: "implementation-readiness.md",
		description: "Can an engineer implement this without guessing: steps, interfaces, tests, risks.",
		standard: "implementation-readiness-standard",
	},
	codebase_details: {
		id: "codebase_details",
		agent: "egm-codebase-details",
		title: "Codebase Grounding",
		file: "codebase-details.md",
		description: "Checks every named file, symbol, and API against the current codebase.",
		standard: "implementation-readiness-standard",
	},
};

export const STANDARDS: Record<string, string> = {
	"zoom-out-standard": "zoom-out-standard.md",
	"feature-spec-standard": "feature-spec-standard.md",
	"implementation-readiness-standard": "implementation-readiness-standard.md",
	"heilmeier-standard": "heilmeier-standard.md",
	"re-implementation-standard": "re-implementation-standard.md",
};

export const READ_ONLY_TOOLS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"spec_search",
	"spec_grep",
	"spec_get",
	"spec_graph",
]);

export interface StageSpec {
	id: StageId;
	number: number;
	title: string;
	report: string;
	reviewers: string[];
	standards: Record<string, string>;
	range: "feature" | "full" | "implementation";
	usesContext: boolean;
	extraContext?: string[];
	summary: string;
}

/** The five EGM stages, in order. Upstream numbers them 5-9; here they are 1-5. */
export const STAGES: StageSpec[] = [
	{
		id: "initial_zoom_out",
		number: 1,
		title: "Initial Zoom-Out",
		report: "zoom_out_report.md",
		reviewers: ["zoom_out", "inventive_catalyst"],
		standards: { zoom_out: "zoom-out-standard", inventive_catalyst: "zoom-out-standard" },
		range: "full",
		usesContext: true,
		summary: "Is this the right problem, at the right altitude, with the simplest sufficient shape?",
	},
	{
		id: "comprehension",
		number: 2,
		title: "Comprehension",
		report: "comprehension_report.md",
		reviewers: ["comprehension"],
		standards: {},
		range: "feature",
		usesContext: false,
		summary: "Can a fresh reader restate the design without the author's conversation?",
	},
	{
		id: "design_critique",
		number: 3,
		title: "Design Critique",
		report: "critic_report.md",
		reviewers: ["design", "structural", "style"],
		standards: { design: "feature-spec-standard", structural: "feature-spec-standard" },
		range: "feature",
		usesContext: true,
		summary: "Is the feature specified completely, coherently, and in testable terms?",
	},
	{
		id: "intermediate_zoom_out",
		number: 4,
		title: "Intermediate Zoom-Out",
		report: "intermediate_zoom_out_report.md",
		reviewers: ["zoom_out"],
		standards: { zoom_out: "zoom-out-standard" },
		range: "full",
		usesContext: true,
		extraContext: ["zoom_out_report.md"],
		summary: "Do the corrections still serve the original problem, or have they grown scope?",
	},
	{
		id: "implementation_readiness",
		number: 5,
		title: "Implementation Readiness",
		report: "implementation_readiness_report.md",
		reviewers: ["implementation_readiness", "codebase_details", "style"],
		standards: {
			implementation_readiness: "implementation-readiness-standard",
			codebase_details: "implementation-readiness-standard",
		},
		range: "implementation",
		usesContext: true,
		summary: "Can an engineer implement the plan without inventing interfaces, steps, or tests?",
	},
];

export function stageById(id: string): StageSpec | undefined {
	return STAGES.find((stage) => stage.id === id || String(stage.number) === id);
}

export function stageByNumber(number: number): StageSpec | undefined {
	return STAGES.find((stage) => stage.number === number);
}

export function reviewer(id: string): ReviewerSpec | undefined {
	return REVIEWERS[id] ?? REVIEWERS[id.replace(/-/g, "_")];
}
