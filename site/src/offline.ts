import { MemoryStorage } from "@portents/core/memory";
import { executeCommand, GameSession } from "@portents/engine";
import { PROTOCOL_VERSION, type Command, type CommandResult } from "@portents/client/protocol";
import type { Likelihood } from "@portents/core";

export type OfflineRequest =
	| { readonly operation: "dice.roll"; readonly expression: string }
	| { readonly operation: "dice.odds"; readonly expression: string }
	| { readonly operation: "oracle.answer"; readonly question: string; readonly likelihood: Likelihood }
	| { readonly operation: "table.roll"; readonly tableId: string }
	| { readonly operation: "deck.draw"; readonly deckId: string }
	| { readonly operation: "map.generate" };

/** Mechanics-only session. It has no network transport and no persistent storage. */
export class OfflinePlayground {
	private readonly session = new GameSession({ storage: new MemoryStorage() });
	async catalogs(): Promise<{ readonly tables: readonly string[]; readonly decks: readonly string[] }> {
		const [tables, decks] = await Promise.all([
			executeCommand(this.session, { version: PROTOCOL_VERSION, command: { type: "table.list" } }),
			executeCommand(this.session, { version: PROTOCOL_VERSION, command: { type: "deck.list" } }),
		]);
		if (tables.type !== "catalog" || decks.type !== "catalog") throw new Error("Offline catalog returned an unexpected result");
		return { tables: tables.ids, decks: decks.ids };
	}

	async run(request: OfflineRequest): Promise<CommandResult> {
		let command: Command;
		switch (request.operation) {
			case "dice.roll":
				command = { type: "dice.roll", expression: request.expression };
				break;
			case "dice.odds":
				command = { type: "dice.odds", expression: request.expression };
				break;
			case "oracle.answer":
				command = { type: "oracle.answer", kind: "yes_no", question: request.question, likelihood: request.likelihood };
				break;
			case "table.roll":
				command = { type: "table.roll", tableId: request.tableId };
				break;
			case "deck.draw":
				command = { type: "deck.draw", deckId: request.deckId, count: 1 };
				break;
			case "map.generate":
				command = { type: "map.generate", rooms: 9 };
		}
		return executeCommand(this.session, { version: PROTOCOL_VERSION, command });
	}
}
