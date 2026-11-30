/**
 * @portents/content — the bundled content packs.
 *
 * Data only. Everything here is a plain value that `@portents/core` knows how to
 * parse, validate and render; nothing in this package has behaviour of its own.
 * That split is deliberate: content is the part people will want to fork, extend
 * and version independently of the engine.
 *
 * `@portents/core` is a peer dependency and only its *types* are imported, so this
 * package adds nothing to a bundle beyond the data itself.
 *
 * ```ts
 * import { createRegistry, rollTableById, yesNo } from "@portents/core";
 * import { genericContent } from "@portents/content-generic";
 *
 * const registry = createRegistry([genericContent]);
 * rollTableById("encounters-dungeon", { registry });
 * yesNo("Is the gate still guarded?", "likely", { registry });
 * ```
 *
 * Most original writing is declared CC0-1.0. The playing-cards deck has a
 * separate, currently unverified provenance declaration; see package README.
 */

import type { ContentPack } from "@portents/core";
import { sheets } from "./sheets.ts";
import { decks } from "./decks/index.ts";
import { guidance } from "./guidance.generated.ts";
import { tables } from "./tables/index.ts";

export { dungeonTiles } from "./dungeon-tiles.ts";
export { genericSheet, sheets } from "./sheets.ts";
export * from "./decks/index.ts";
export * from "./tables/index.ts";
export { decks, tables };

/**
 * Everything bundled, as one pack.
 *
 * Pass it to `createRegistry` to make it available to tables, decks and the
 * oracle. Put a pack of your own after it with `allowOverride` to replace
 * individual entries by id.
 */
export const genericContent: ContentPack = {
	id: "generic",
	guidance: guidance.filter((entry) => entry.id === "generic"),
	name: "Generic fantasy content",
	decks,
	tables,
	sheets,
	provenance: { source: "original writing for Portents", license: "CC0-1.0" },
};
