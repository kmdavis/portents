import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import type { PlayerViewResult } from "@portents/client/protocol";

import { CampaignSelectionLock, isCurrentCampaignScope, refreshPlayerProjection } from "./campaign-scope.ts";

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

function projection(name: string): PlayerViewResult {
	return {
		type: "player-view",
		campaign: { name, system: "generic" },
		scene: { summary: `Scene in ${name}` },
		characters: [],
		clocks: [],
		journal: [],
		resources: [],
		maps: [],
		rolls: [],
	};
}

test("a failed HTTP player refresh clears the last rendered projection", async () => {
	const first = projection("Harbor");
	const rendered: (PlayerViewResult | undefined)[] = [];
	await refreshPlayerProjection(
		async () => first,
		() => true,
		(value) => rendered.push(value),
	);
	await refreshPlayerProjection(
		async () => {
			throw new Error("Player view denied");
		},
		() => true,
		(value) => rendered.push(value),
	);
	assert.deepEqual(rendered, [first, undefined]);
});

test("a late failure cannot clear a different campaign's HTTP player projection", async () => {
	const session = { campaign: { id: "harbor" } };
	let generation = 1;
	const current = (id: string, at: number) => () => isCurrentCampaignScope(session, session, generation, at, id);
	let failRead!: (error: Error) => void;
	const late = new Promise<PlayerViewResult>((_resolve, reject) => {
		failRead = reject;
	});
	const rendered: (PlayerViewResult | undefined)[] = [];
	const waiting = refreshPlayerProjection(
		() => late,
		current("harbor", 1),
		(value) => rendered.push(value),
	);
	session.campaign = { id: "market" };
	generation++;
	const second = projection("Market");
	await refreshPlayerProjection(
		async () => second,
		current("market", 2),
		(value) => rendered.push(value),
	);
	failRead(new Error("Old request failed"));
	await waiting;
	assert.deepEqual(rendered, [second]);
});
