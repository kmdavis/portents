import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createRegistry } from "@portents/core";
import { commonContent } from "@portents/content";
import type { ServerSession, CampaignContext } from "./server-session.ts";
import { stateDigest, systemPrompt } from "./agent.ts";

const campaign = {
	id: "opaque-id",
	name: "Parity",
	system: "generic",
	systemLine: "Generic",
	settingId: "greywater",
	activeCharacter: "Nesta",
} as const;

const context: CampaignContext = {
	type: "context",
	audience: "gm",
	campaign: {
		name: campaign.name,
		system: campaign.system,
		systemLine: campaign.systemLine,
		settingId: campaign.settingId,
		activeCharacter: campaign.activeCharacter,
	},
	scene: { summary: "At the shrine.", location: "Greywater", time: "dusk", tension: "tense" },
	characters: [{ name: "Nesta", status: { HP: "7/12", AC: 14 } }],
	clocks: [{ name: "Flood", filled: 2, segments: 6 }],
	pendingRoll: { expression: "1d20+3", reason: "Arcana", dc: 13, requestedAt: "now" },
	rollAction: { requestId: "roll-1", expression: "1d20+3", reason: "Arcana", status: "pending" },
	recentLedger: [{ id: "result-1", kind: "roll", result: "Success" }],
	resources: [],
};

describe("browser session state", () => {
	it("builds GM state from refreshed server context", async () => {
		const audiences: string[] = [];
		const session = {
			campaign,
			async refreshContext(audience: "gm" | "player") {
				audiences.push(audience);
				return context;
			},
		} as unknown as ServerSession;

		const digest = (await stateDigest(session))!;
		assert.deepEqual(audiences, ["gm"]);
		assert.match(digest, /Nesta.*HP 7\/12.*AC 14/);
		assert.match(digest, /At the shrine.*Greywater.*dusk.*tense/);
		assert.match(digest, /Flood 2\/6/);
		assert.match(digest, /Waiting on the player.*1d20\+3.*Arcana.*DC 13/);
		assert.match(digest, /Pending roll action: roll-1/);
		assert.match(digest, /result-1 Success/);
	});

	it("says nothing when no campaign is open", async () => {
		let refreshed = false;
		const session = {
			campaign: undefined,
			async refreshContext() {
				refreshed = true;
				return undefined;
			},
		} as unknown as ServerSession;
		assert.equal(await stateDigest(session), undefined);
		assert.equal(refreshed, false);
	});
	describe("native prompt instructions", () => {
		it("uses the browser picker and preserves shared policy and pending-roll semantics", () => {
			const session = { campaign: undefined } as unknown as ServerSession;
			const prompt = systemPrompt(createRegistry(commonContent), session);
			assert.match(prompt, /The scene loop/);
			assert.match(prompt, /pending state; an empty success is not a die result/i);
			assert.match(prompt, /browser campaign picker to create or switch campaigns/);
			assert.match(prompt, /only inspects available campaigns; it does not create or select one/);
		});
	});
});
