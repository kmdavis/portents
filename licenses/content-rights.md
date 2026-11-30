# Content, asset, and contributor-rights inventory

**Status:** repository-declaration inventory, not an independent audit or legal opinion. It does not establish copyright, public-domain status, license scope, or rights in generated output. It does not approve distribution, monetization, or any license change. Uncertain or restrictive items require maintainer review and, where appropriate, qualified human review before reliance.

## Project code

| Scope | Declared terms and evidence | Review notes |
|---|---|---|
| Project code and repository material | Root [`LICENSE`](../LICENSE) declares MIT, copyright Kevan Davis (2026). | This records the project declaration, not a determination that every contribution is covered. No project license change is proposed. |

## RPG content and package declarations

| Scope | Declared license and cited provenance | Unverified points / action |
|---|---|---|
| Generic pack (`packages/content-generic`) | [`package.json`](../packages/content-generic/package.json) declares CC0-1.0, without a separate software-versus-data scope. [`src/index.ts`](../packages/content-generic/src/index.ts) declares most original writing CC0-1.0. The README identifies the standard 54-card French deck as an exception; [`src/decks/playing-cards.ts`](../packages/content-generic/src/decks/playing-cards.ts) names its source as “public domain card set” and license as “public domain.” | No specific source/citation for the card set was identified. The public-domain provenance declaration is unverified; identify and review its source before relying on it. Whether the deck content derives from a commercial source has not been assessed. Clarify the package license scope for source code versus data before distribution.
| D&D pack (`packages/content-dnd`) | [`README.md`](../packages/content-dnd/README.md) and [`src/srd.ts`](../packages/content-dnd/src/srd.ts) identify SRD 5.2.1 as CC-BY-4.0 and SRD 5.1 as CC-BY-4.0/OGL 1.0a dual licensed, with the package relying on CC-BY-4.0. [`NOTICE.md`](../packages/content-dnd/NOTICE.md) is generated from provenance declarations and records attribution and modification notes. | Preserve existing notices and attribution. Repository descriptions say the 2024 pack carries SRD material and the 2014 pack is a sheet scaffold. Review exact provenance and notice coverage for future additions; this inventory is not a compliance conclusion. |
| Pathfinder pack (`packages/content-pf`) | [`README.md`](../packages/content-pf/README.md) describes original writing and exclusion of ORC/OGL rules content. | These are maintainer-authored scope claims, not independent verification. Review any proposed rules-derived content and source/license before inclusion. |
| Greywater setting (`packages/setting-greywater`) | [`package.json`](../packages/setting-greywater/package.json) declares CC0-1.0. [`maps/README.md`](../packages/setting-greywater/maps/README.md) says `greywater-region.webp` was generated with shopp-e/Gemini 3 Pro from a stated prompt, converted from PNG with cwebp, and that prompt/output are dedicated CC0-1.0 with no third-party map or setting artwork input. | Generation history and absence of third-party inputs are not independently verified. Tool/model output rights and the author's ability to make the dedication are uncertain. Obtain maintainer and qualified human review before relying on the dedication or making distribution/monetization decisions. |

## Assets and generated outputs

The Greywater WebP is a bundled package asset; see its [provenance description](../packages/setting-greywater/maps/README.md). The inspected `site/public` directory contains HTML and CSS; no local fonts or images were identified there. This is limited to inspected scope, not an assurance that no other asset or external resource exists.

Generated output does not by itself establish rights; it carries the relevant source/provenance questions. Repository-described examples include:

- D&D [`NOTICE.md`](../packages/content-dnd/NOTICE.md), generated from pack provenance declarations and published as [`docs/content-attribution.md`](../docs/content-attribution.md).
- Greywater resource TypeScript, generated from Markdown by [`scripts/build-resources.mjs`](../packages/setting-greywater/scripts/build-resources.mjs).
- Guidance TypeScript generated from Markdown by the repository guidance generator; [`packages/content-generic/src/guidance.generated.ts`](../packages/content-generic/src/guidance.generated.ts) identifies that source relationship.
- Site build output, which bundles JavaScript and copies public assets. No external art/font/data source was identified in the inspected scope.

Preserve applicable source materials and notices when regenerating output. Generated form is not independent evidence of a grant or license.

## Contributor rights

[`CONTRIBUTING.md`](../CONTRIBUTING.md) says not to change `LICENSE`, add a contribution agreement, or make legal assurances without maintainer approval. It says contributors must have authority to submit material and identify third-party provenance, and warns against assuming submissions are automatically relicensable. No CLA or DCO was identified in the inspected repository. Do not infer a grant beyond the terms actually accepted for a contribution. Absent contributor grants may limit the ability to relicense third-party contributions if Portents' own license changes in the future.

## Release blockers

These are maintainer release gates, not legal conclusions, license approvals, or grants. The affected scope must not be distributed or monetized until the listed evidence and review are documented. A blocker is removed only by updating this inventory with an explicit disposition.

| Scope | Current disposition | Required action before unblocking |
|---|---|---|
| Generic playing-card data | **RELEASE BLOCKED — provenance unresolved.** Do not rely on the public-domain declaration. | Identify the source, retain citation evidence, and obtain maintainer/qualified review of source and scope. |
| D&D SRD-derived content | **RELEASE BLOCKED — distribution review unresolved.** The generated attribution notice is published locally; this is not compliance approval. | Verify the included SRD scope, CC-BY attribution/modification notes, and notice coverage before distributing the pack or browser bundle. |
| Greywater map and generated setting content | **RELEASE BLOCKED — generation provenance and output rights unresolved.** | Retain the generation source/prompt and applicable tool/model terms; obtain qualified review of provenance and the claimed dedication. |
| Pathfinder pack | **RELEASE BLOCKED for any new rules-derived material.** Existing original-writing claims are maintainer declarations, not independent verification. | Review source and license before adding or distributing rules-derived material; document any provenance changes. |
| Contributor rights | **BLOCKED for any future project-license change.** No blanket relicensing grant is documented. | Obtain and record contributor permissions or retain the existing license; do not imply a CLA/DCO or broader grant. |

This inventory does not change project or package licenses, grant contributor rights, or make legal guarantees. Any project-license change, contribution agreement, or legal assurance requires maintainer approval.
