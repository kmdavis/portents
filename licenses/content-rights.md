# Content, asset, and contributor-rights inventory

**Status:** repository-declaration inventory, not an independent audit or legal opinion. It does not establish copyright, public-domain status, license scope, or rights in generated output. It does not approve distribution, monetization, or any license change. Uncertain or restrictive items require maintainer review and, where appropriate, qualified human review before reliance.

## Project code

| Scope | Declared terms and evidence | Review notes |
|---|---|---|
| Project software | Root [`LICENSE`](../LICENSE) is unmodified Apache-2.0; [`NOTICE`](../NOTICE) identifies Portents and Kevan Davis (2026). At the #62 base commit `4e8c809`, GitHub's contributor API listed only `kmdavis`; `git shortlog -sne` attributed the recorded commits to Kevan Davis, consistent with the original root MIT copyright notice. The maintainer confirms rights to license these tracked software contributions. | Repository records and maintainer confirmation are not an independent legal opinion. This scope does not include content, assets, dependencies, or work not covered by that confirmation. Prior MIT grants are not revoked. |

## RPG content and package declarations

| Scope | Declared license and cited provenance | Unverified points / action |
|---|---|---|
| Generic pack (`packages/content-generic`) | [`package.json`](../packages/content-generic/package.json) declares CC0-1.0, without a separate software-versus-data scope. [`src/index.ts`](../packages/content-generic/src/index.ts) declares most original writing CC0-1.0. The README identifies the standard 54-card French deck as an exception; [`src/decks/playing-cards.ts`](../packages/content-generic/src/decks/playing-cards.ts) names its source as “public domain card set” and license as “public domain.” | No specific source/citation for the card set was identified. The public-domain provenance declaration is unverified; identify and review its source before relying on it. Whether the deck content derives from a commercial source has not been assessed. Clarify the package license scope for source code versus data before distribution.
| D&D pack (`packages/content-dnd`) | [`README.md`](../packages/content-dnd/README.md) and [`src/srd.ts`](../packages/content-dnd/src/srd.ts) identify SRD 5.2.1 as CC-BY-4.0 and SRD 5.1 as CC-BY-4.0/OGL 1.0a dual licensed, with the package relying on CC-BY-4.0. [`NOTICE.md`](../packages/content-dnd/NOTICE.md) is generated from provenance declarations and records attribution and modification notes. | Preserve existing notices and attribution. The 2024 pack carries SRD material and the 2014 pack is a sheet scaffold. Edition guidance distinguishes verified SRD 5.2.1/5.1 summaries from original CC0-authored advice; the unsupported sidekick recipe is labeled homebrew. Maintainer approved only the scoped guidance distribution recorded below. |
| Pathfinder pack (`packages/content-pf`) | [`README.md`](../packages/content-pf/README.md) describes original writing and exclusion of ORC/OGL rules content. | These are maintainer-authored scope claims, not independent verification. Review any proposed rules-derived content and source/license before inclusion. |
| Greywater setting (`packages/setting-greywater`) | [`package.json`](../packages/setting-greywater/package.json) declares CC0-1.0. [`maps/README.md`](../packages/setting-greywater/maps/README.md) says `greywater-region.webp` was generated with shopp-e/Gemini 3 Pro from a stated prompt, converted from PNG with cwebp, and that prompt/output are dedicated CC0-1.0 with no third-party map or setting artwork input. | Generation history and absence of third-party inputs are not independently verified. Tool/model output rights and the author's ability to make the dedication are uncertain. Obtain maintainer and qualified human review before relying on the dedication or making distribution/monetization decisions. |

## Assets and generated outputs

The Greywater WebP is a bundled package asset; see its [provenance description](../packages/setting-greywater/maps/README.md). The inspected `site/public` directory contains HTML and CSS; no local fonts or images were identified there. This is limited to inspected scope, not an assurance that no other asset or external resource exists.

Generated output does not by itself establish rights; it carries the relevant source/provenance questions. Repository-described examples include:

- D&D [`NOTICE.md`](../packages/content-dnd/NOTICE.md), generated from pack provenance declarations and published as [`docs/content-attribution.md`](../docs/content-attribution.md), including guidance provenance.
- D&D guidance TypeScript and the portable `skills/portents-gm/` references generated from Markdown; generated copies carry the source provenance and are not independently licensed or cleared.
- Greywater resource TypeScript, generated from Markdown by [`scripts/build-resources.mjs`](../packages/setting-greywater/scripts/build-resources.mjs).
- Guidance TypeScript generated from Markdown by the repository guidance generator; [`packages/content-generic/src/guidance.generated.ts`](../packages/content-generic/src/guidance.generated.ts) identifies that source relationship.
- Site build output, which bundles JavaScript and copies public assets. No external art/font/data source was identified in the inspected scope.

Preserve applicable source materials and notices when regenerating output. Generated form is not independent evidence of a grant or license.

## Contributor rights

`CONTRIBUTING.md` now states that Portents software contributions are offered under Apache-2.0, contributors retain copyright, and no CLA/DCO is required. The maintainer confirmed rights to license the tracked software contributions based on the repository's contributor and author records; no additional human contributor account or author name was identified on the audited main branch. This is not independent legal review and does not establish rights in separate content, assets, employer-owned material, or future contributions. Preserve prior MIT grants; assess future rights individually.

## Release blockers

These are maintainer release gates, not legal conclusions, license approvals, or grants. The affected scope must not be distributed or monetized until the listed evidence and review are documented. A blocker is removed only by updating this inventory with an explicit disposition.

| Scope | Current disposition | Required action before unblocking |
|---|---|---|
| Generic playing-card data | **RELEASE BLOCKED — provenance unresolved.** Do not rely on the public-domain declaration. | Identify the source, retain citation evidence, and obtain maintainer/qualified review of source and scope. |
| D&D edition guidance and generated copies | **NARROW SCOPE APPROVED — 2026-12-13.** The maintainer approved public distribution of only the verified SRD 5.1/5.2.1 summaries in `packages/content-dnd/guidance/dnd-5e-2014.md` and `dnd-5e-2024.md`, and their generated copies in `packages/content-dnd/src/guidance.generated.ts`, `skills/portents-gm/references/system-dnd-5e-2014.md`, `system-dnd-5e-2024.md`, and `skills/portents-gm/NOTICES.md`. | Retain the exact SRD CC-BY-4.0 attribution, source URLs, and modification notes in [`packages/content-dnd/NOTICE.md`](../packages/content-dnd/NOTICE.md) and generated notices. The approval is limited to these identified summaries and copies; original Portents advice/homebrew remains distinct under its package declaration. It is not approval for other D&D content or a product license change. |
| D&D SRD-derived pack content outside the approved guidance scope | **RELEASE BLOCKED — distribution review unresolved.** The narrow guidance disposition above does not clear the D&D tables, pack, browser bundle, or any other SRD-derived material. | Verify the complete included SRD scope, attribution/modification notes, and notice coverage before distributing the pack or browser bundle. Keep this broader release gate until separately dispositioned. |
| Greywater map and generated setting content | **RELEASE BLOCKED — generation provenance and output rights unresolved.** | Retain the generation source/prompt and applicable tool/model terms; obtain qualified review of provenance and the claimed dedication. |
| Pathfinder pack | **RELEASE BLOCKED for any new rules-derived material.** Existing original-writing claims are maintainer declarations, not independent verification. | Review source and license before adding or distributing rules-derived material; document any provenance changes. |
| Contributor rights | **Current software change:** maintainer-confirmed for tracked Portents software contributions; no CLA/DCO adopted. Prior MIT grants remain in effect. | Before including material not covered by the current confirmation, verify the contributor's authority and applicable grant. Preserve separate content/assets terms; do not treat this transition as a blanket relicensing grant. |

This inventory records declarations and evidence; it does not itself grant rights, make legal guarantees, or supersede license terms. Issue #62 records maintainer approval of Apache-2.0 for Portents-owned software; future project-license changes, contribution agreements, or legal assurances require maintainer approval and contribution-specific rights review.
