import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlayerViewResult } from "@portents/client/protocol";
import { refreshPlayerProjection } from "./campaign-scope.ts";
import { checkRollRecovery, completeCampaignStartup } from "./roll-recovery.ts";

const view: PlayerViewResult = {
	type: "player-view",
	campaign: { name: "Harbor", system: "generic" },
	characters: [],
	clocks: [],
	journal: [],
	resources: [],
	maps: [],
	rolls: [],
};

for (const scenario of ["failed read", "unavailable dialog", "clear read"] as const) {
	test(`campaign startup greets only after a clear recovery check (${scenario})`, async () => {
		let greetings = 0;
		let pauses = 0;
		let dialogs = 0;
		const outcome = await checkRollRecovery({
			read: () =>
				refreshPlayerProjection(
					async () => {
						if (scenario === "failed read") throw new Error("Player view denied");
						if (scenario === "unavailable dialog") return { ...view, rolls: [{ requestId: "roll-1", expression: "1d20", reason: "Test", status: "pending" }] };
						return view;
					},
					() => true,
					() => {},
				),
			isCurrent: () => true,
			choose: async () => {
				dialogs++;
				return "unavailable";
			},
			finish: async () => assert.fail("Recovery must not mutate the roll"),
		});
		completeCampaignStartup(outcome, {
			pause: () => pauses++,
			showRecovered: () => assert.fail("No roll was recovered"),
			greet: () => greetings++,
		});
		assert.equal(greetings, scenario === "clear read" ? 1 : 0);
		assert.equal(pauses, scenario === "clear read" ? 0 : 1);
		assert.equal(dialogs, scenario === "unavailable dialog" ? 1 : 0);
	});
}
