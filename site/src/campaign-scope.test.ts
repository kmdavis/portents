import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isCurrentCampaignScope } from "./campaign-scope.ts";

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
