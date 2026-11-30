import type { ServerExtension } from "@thinkrail/extension-sdk/server";
import { registerCommands, registerTools } from "./tools.ts";

/**
 * Server half of thinkrail-egm.
 *
 * The extension deliberately contains no review logic of its own: judgement lives
 * in the EGM skill (the Elephant) and in the installed read-only persona definitions
 * (the Goldfish). What lives here is the deterministic part — state, evidence
 * verification, convergence bookkeeping, and the report writers.
 */
export default {
	name: "thinkrail-egm",
	title: "EGM review",
	description:
		"Elephant-Goldfish Model reviews for ThinkRail: five-stage document review with fresh read-only reviewer subagents, a resumable resolution loop, and evidence-backed spec drift reports.",
	extensions: [],
	settings: {
		showUnverifiedDrift: {
			type: "boolean",
			default: true,
			title: "Include unverifiable drift findings",
			description:
				"Keep drift claims whose citations could not be fully re-read: in their document section, marked unverified. When off, list them in a separate section. Rejected claims always go to the appendix.",
		},
	},
	sessionExtensions: (services) => [
		(pi) => {
			registerTools(pi, services);
			registerCommands(pi);
		},
	],
	skillPackages: [".."],
} satisfies ServerExtension;
