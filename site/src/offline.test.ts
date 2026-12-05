import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { OfflinePlayground } from "./offline.ts";

describe("offline mechanics playground", () => {
	it("runs every supported mechanic without network or campaign records", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (() => {
			throw new Error("offline playground attempted network access");
		}) as typeof fetch;
		try {
			const playground = new OfflinePlayground();
			const catalogs = await playground.catalogs();
			assert.ok(catalogs.tables.includes("encounters-dungeon"));
			assert.ok(catalogs.decks.includes("crit-hits"));
			const roll = await playground.run({ operation: "dice.roll", expression: "1d1" });
			assert.equal(roll.type, "roll");
			if (roll.type === "roll") assert.deepEqual(roll.totals, [1]);
			if (roll.type === "roll") assert.deepEqual(roll.ledger ?? [], []);

			const odds = await playground.run({ operation: "dice.odds", expression: "1d1" });
			assert.equal(odds.type, "text");

			const oracle = await playground.run({ operation: "oracle.answer", question: "Is it quiet?", likelihood: "even" });
			assert.equal(oracle.type, "text");
			if (oracle.type === "text") assert.deepEqual(oracle.ledger ?? [], []);

			const table = await playground.run({ operation: "table.roll", tableId: "encounters-dungeon" });
			assert.equal(table.type, "text");
			if (table.type === "text") assert.deepEqual(table.ledger ?? [], []);

			for (let index = 0; index < 2; index += 1) {
				const draw = await playground.run({ operation: "deck.draw", deckId: "crit-hits" });
				assert.equal(draw.type, "deck-state");
				if (draw.type === "deck-state") {
					assert.equal(draw.cards?.length, 1);
					assert.deepEqual(draw.ledger ?? [], []);
					assert.equal(draw.remaining, draw.total - 1);
				}
			}

			const map = await playground.run({ operation: "map.generate" });
			assert.equal(map.type, "map");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
