import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PROTOCOL_VERSION } from "@portents/client/protocol";

import { ServerSession } from "./server-session.ts";

class MemoryStore {
	private readonly values = new Map<string, string>();
	getItem(key: string): string | null {
		return this.values.get(key) ?? null;
	}
	setItem(key: string, value: string): void {
		this.values.set(key, value);
	}
	removeItem(key: string): void {
		this.values.delete(key);
	}
	serialize(): string {
		return JSON.stringify([...this.values]);
	}
}

describe("server session command recovery", () => {
	it("isolates pending creates by credential and replays the exact request after reconnect", async () => {
		const requests: { body: string; authorization: string | null }[] = [];
		const store = new MemoryStore();
		let createRequests = 0;
		const fetchFor =
			(credential: string): typeof fetch =>
			async (_input, init) => {
				const body = String(init?.body ?? "");
				requests.push({ body, authorization: new Headers(init?.headers).get("authorization") });
				const request = JSON.parse(body) as { command: { type: string; audience?: string } };
				if (request.command.type === "campaign.context") {
					return new Response(
						JSON.stringify({
							version: PROTOCOL_VERSION,
							result: {
								type: "context",
								audience: request.command.audience,
								campaign: { name: "Test", system: "generic", systemLine: "generic" },
								characters: [],
								clocks: [],
								recentLedger: [],
								resources: [],
							},
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				assert.equal(request.command.type, "campaign.create");
				createRequests += 1;
				if (createRequests === 1) throw new TypeError("simulated lost response");
				return new Response(
					JSON.stringify({
						version: PROTOCOL_VERSION,
						result: { type: "campaigns", campaigns: [{ id: `${credential}-campaign`, name: "Test", system: "generic" }] },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			};
		const endpoint = "https://portents.example";
		const credentialA = "owner-a-secret";
		const credentialB = "owner-b-secret";
		const sessionA = await ServerSession.connect(endpoint, credentialA, store, fetchFor(credentialA));
		const create = { type: "campaign.create", name: "Lost campaign", system: "generic" } as const;
		await assert.rejects(sessionA.execute(create), /simulated lost response/);
		assert.equal(sessionA.hasPendingCommand, true);
		assert.doesNotMatch(store.serialize(), /owner-[ab]-secret/);

		const sessionB = await ServerSession.connect(endpoint, credentialB, store, fetchFor(credentialB));
		assert.equal(sessionB.hasPendingCommand, false);
		await sessionB.execute(create);
		assert.equal(requests[1]?.authorization, `Bearer ${credentialB}`);
		const sessionAReconnected = await ServerSession.connect(endpoint, credentialA, store, fetchFor(credentialA));
		assert.equal(sessionAReconnected.hasPendingCommand, true);
		await sessionAReconnected.retryPending();
		assert.equal(requests[3]?.body, requests[0]?.body);
		assert.equal(requests[3]?.authorization, `Bearer ${credentialA}`);
		assert.equal(sessionAReconnected.hasPendingCommand, false);
		assert.doesNotMatch(store.serialize(), /owner-[ab]-secret/);
	});

	it("replays the exact mutation after a lost response without persisting credentials", async () => {
		const requests: { body: string; authorization: string | null }[] = [];
		const store = new MemoryStore();
		const credential = "test-owner-bearer";
		let revision = 4;
		let sceneRequests = 0;
		const fetchImpl: typeof fetch = async (_input, init) => {
			const body = String(init?.body ?? "");
			requests.push({ body, authorization: new Headers(init?.headers).get("authorization") });
			const request = JSON.parse(body) as { command: { type: string; audience?: string } };
			if (request.command.type === "campaign.context") {
				return new Response(
					JSON.stringify({
						version: PROTOCOL_VERSION,
						revision,
						result: {
							type: "context",
							audience: request.command.audience,
							campaign: { name: "Test", system: "generic", systemLine: "generic" },
							characters: [],
							clocks: [],
							recentLedger: [],
							resources: [],
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (request.command.type === "campaign.scene") {
				sceneRequests += 1;
				if (sceneRequests === 1) throw new TypeError("simulated lost response");
				revision += 1;
				return new Response(JSON.stringify({ version: PROTOCOL_VERSION, revision, result: { type: "empty" } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			throw new Error(`Unexpected command ${request.command.type}`);
		};
		const session = await ServerSession.connect("https://portents.example", credential, store, fetchImpl);
		await session.select("opaque-campaign-id");

		const mutation = { type: "campaign.scene", campaignId: "opaque-campaign-id", summary: "At the bridge." } as const;
		await assert.rejects(session.execute(mutation), /simulated lost response/);
		assert.equal(session.hasPendingCommand, true);
		assert.doesNotMatch(store.serialize(), new RegExp(credential));
		await assert.rejects(session.execute({ ...mutation, summary: "Another scene." }), /Retry that exact command/);
		assert.equal(requests.length, 2);

		const pending = JSON.parse(store.serialize()) as unknown[];
		assert.equal(JSON.stringify(pending).includes(credential), false);
		const replay = await session.retryPending();
		assert.deepEqual(replay, { type: "empty" });
		assert.equal(requests[1]?.body, requests[2]?.body);
		assert.equal(requests[1]?.authorization, `Bearer ${credential}`);
		assert.equal(session.hasPendingCommand, false);

		await session.execute({ type: "campaign.scene", campaignId: "opaque-campaign-id", summary: "After replay." });
		const next = JSON.parse(requests[3]!.body) as { expectedRevision?: number; idempotencyKey?: string };
		const original = JSON.parse(requests[1]!.body) as { expectedRevision?: number; idempotencyKey?: string };
		assert.equal(original.expectedRevision, 4);
		assert.equal(next.expectedRevision, 5);
		assert.notEqual(next.idempotencyKey, original.idempotencyKey);
	});
	it("requests a player-projected campaign.playerView without using player campaign.context", async () => {
		const requests: Record<string, unknown>[] = [];
		const fetchImpl: typeof fetch = async (_input, init) => {
			const request = JSON.parse(String(init?.body ?? "")) as Record<string, unknown>;
			requests.push(request);
			const command = request.command as { type: string; audience?: string };
			const result =
				command.type === "campaign.context"
					? {
							type: "context",
							audience: command.audience,
							campaign: { name: "Test", system: "generic", systemLine: "generic" },
							characters: [],
							clocks: [],
							recentLedger: [],
							resources: [],
						}
					: {
							type: "player-view",
							campaign: { name: "Test", system: "generic" },
							characters: [],
							clocks: [],
							journal: [],
							resources: [],
							maps: [],
							rolls: [],
						};
			return new Response(JSON.stringify({ version: PROTOCOL_VERSION, result }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};
		const session = await ServerSession.connect("https://portents.example", "secret", new MemoryStore(), fetchImpl);
		await session.select("campaign-1");
		const view = await session.refreshPlayerView();
		assert.equal(view?.campaign.name, "Test");
		assert.equal(requests[0]?.command && (requests[0].command as { audience?: string }).audience, "gm");
		assert.deepEqual(requests[1]?.command, { type: "campaign.playerView", campaignId: "campaign-1" });
		assert.equal(requests[1]?.projection, "player");
	});
});
