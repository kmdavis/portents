import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CampaignSelectionLock, isCurrentCampaignScope } from "./campaign-scope.ts";

describe("campaign turn scope", () => {
	it("invalidates a turn when the same session opens another campaign", () => {
		const session: { campaign: { id: string } | undefined } = { campaign: { id: "campaign-a" } };
		const generation = 4;
		const campaignId = "campaign-a";

		assert.equal(isCurrentCampaignScope(session, session, generation, generation, campaignId), true);
		session.campaign = { id: "campaign-b" };
		assert.equal(isCurrentCampaignScope(session, session, generation, generation, campaignId), false);
	});
});
describe("campaign selection lock", () => {
	it("allows only one picker operation at a time", () => {
		const lock = new CampaignSelectionLock();

		assert.equal(lock.acquire(), true);
		assert.equal(lock.acquire(), false);
		assert.equal(lock.locked, true);
		lock.release();
		assert.equal(lock.locked, false);
		assert.equal(lock.acquire(), true);
	});
});
