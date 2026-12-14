/**
 * The attribution statements the System Reference Documents require.
 *
 * **Copied verbatim from each document's Legal Information page**, not
 * reconstructed. Both SRDs specify the exact wording that must appear in work
 * using them, and both add a further instruction: include no other attribution
 * to the publisher beyond the statement given.
 *
 * Verified against the published PDFs:
 * - SRD 5.2.1 — https://media.dndbeyond.com/compendium-images/srd/5.2/SRD_CC_v5.2.1.pdf
 * - SRD 5.1   — https://media.dndbeyond.com/compendium-images/srd/5.1/SRD_CC_v5.1.pdf
 *
 * SRD 5.1 is offered under OGL 1.0a *and* CC-BY-4.0; we take the CC-BY-4.0
 * option, because the OGL's chain-of-notices obligation is perpetual bookkeeping
 * and the OGL has no SPDX identifier. SRD 5.2.1 is CC-BY-4.0 only.
 */

import type { Attribution } from "@portents/core";

const LICENSE_URL = "https://creativecommons.org/licenses/by/4.0/legalcode";

/**
 * The required statement for SRD 5.2.1, verbatim.
 *
 * Reproduced exactly. Editing this string for style would break the condition it
 * exists to satisfy.
 */
export const SRD_5_2_1_STATEMENT =
	'This work includes material from the System Reference Document 5.2.1 ("SRD 5.2.1") by Wizards of the ' +
	"Coast LLC, available at https://www.dndbeyond.com/srd. The SRD 5.2.1 is licensed under the Creative " +
	"Commons Attribution 4.0 International License, available at https://creativecommons.org/licenses/by/4.0/legalcode.";

/** The required statement for SRD 5.1, verbatim. */
export const SRD_5_1_STATEMENT =
	'This work includes material taken from the System Reference Document 5.1 ("SRD 5.1") by Wizards of ' +
	"the Coast LLC and available at https://dnd.wizards.com/resources/systems-reference-document. The " +
	"SRD 5.1 is licensed under the Creative Commons Attribution 4.0 International License available at " +
	"https://creativecommons.org/licenses/by/4.0/legalcode.";

/** Section 5 of CC-BY-4.0 disclaims warranties; both SRDs point this out. */
const DISCLAIMER = "Section 5 of CC-BY-4.0 includes a Disclaimer of Warranties and Limitation of Liability that limits " + "the licensor's liability to you.";

export const SRD_5_2_1: Attribution = {
	title: "System Reference Document 5.2.1",
	creator: "Wizards of the Coast LLC",
	license: "CC-BY-4.0",
	licenseUrl: LICENSE_URL,
	sourceUrl: "https://www.dndbeyond.com/srd",
	copyright: SRD_5_2_1_STATEMENT,
	disclaimer: DISCLAIMER,
	modified: true,
	modificationNote:
		"Portents restructured SRD rules into dice-keyed tables and summarized verified mechanics in original wording in edition-specific GM guidance",
};

export const SRD_5_1: Attribution = {
	title: "System Reference Document 5.1",
	creator: "Wizards of the Coast LLC",
	license: "CC-BY-4.0",
	licenseUrl: LICENSE_URL,
	sourceUrl: "https://dnd.wizards.com/resources/systems-reference-document",
	copyright: SRD_5_1_STATEMENT,
	disclaimer: DISCLAIMER,
	modified: true,
	modificationNote: "Portents summarized verified SRD 5.1 mechanics in original wording in 2014-printing GM guidance",
};

/**
 * Narrow guidance provenance records. These identify verified rule summaries
 * without pretending guidance is a pack/table/deck item or assigning IDs to it.
 */
export const GUIDANCE_SRD_PROVENANCE = {
	srd521: {
		items:
			"the listed 2024-printing features, surprise's disadvantage on initiative, combat options, advantage/disadvantage, death saves, concentration saves, and critical-hit dice",
	},
	srd51: {
		items:
			"2014 race ability modifiers and background rules, action economy, advantage/disadvantage, surprised creatures' first-turn limits and reaction timing, death saves, concentration saves, and critical-hit dice",
		attribution: SRD_5_1_STATEMENT,
		sourceUrl: "https://media.dndbeyond.com/compendium-images/srd/5.1/SRD_CC_v5.1.pdf",
	},
} as const;

/** Guidance outputs carry mixed CC0 original writing and these scoped SRD summaries. */
export const GUIDANCE_SRD_ITEMS = [
	{
		id: "guidance:dnd-5e-2024",
		provenance: {
			source: "SRD 5.2.1 rules summarized in the 2024-printing GM guidance",
			license: "CC-BY-4.0",
			attribution: SRD_5_2_1,
		},
	},
	{
		id: "guidance:dnd-5e-2014",
		provenance: {
			source: "SRD 5.1 rules summarized in the 2014-printing GM guidance",
			license: "CC-BY-4.0",
			attribution: SRD_5_1,
		},
	},
] as const;

export const GUIDANCE_NOTICE_SCOPE = [
	"",
	"## D&D edition guidance scope",
	"",
	"The two edition guidance sources mix the identified SRD summaries above with original",
	"Portents advice, examples, procedures, and house rules. The latter are original writing",
	"under this package's CC0-1.0 declaration; the sidekick recipe is explicitly labeled",
	"unsupported homebrew and is not attributed to either SRD.",
	"",
	"The guidance source files, generated TypeScript copies, and portable skill references",
	"listed above carry the same scoped provenance; generated form does not create a new",
	"license or independent clearance. This notice does not alter the rights inventory's",
	"release gates or constitute a distribution approval.",
	"",
].join("\n");
