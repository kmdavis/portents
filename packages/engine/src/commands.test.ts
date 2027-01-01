import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createSheet, EntityNotFoundError, formatRoll, InvalidKeyError, roll, seededRandomSource, StorageError, StorageUnavailableError } from "@portents/core";
import { resourceVisibleTo, stringifyResourceDocument } from "@portents/core";
import { MemoryStorage } from "@portents/core/memory";
import { createCommandClient } from "@portents/client";
import { PROTOCOL_VERSION, ProtocolValidationError, parseCommandRequest } from "@portents/client/protocol";
import { GameSession, executeCommand } from "@portents/engine";

const request = (command: Record<string, unknown>) => ({ version: PROTOCOL_VERSION, command });

describe("shared gameplay commands", () => {
	it("leaves a local decision applying when a receipt is only claimed", async () => {
		const storage = new MemoryStorage();
		const session = new GameSession({ storage });
		const campaign = await session.createCampaign("Local bargain", "generic");
		const campaignId = campaign.slug;
		const saved = await executeCommand(
			session,
			request({ type: "remember", campaignId, resource: { kind: "decision", name: "Rope", metadata: { state: "awaiting", terms: "Rope", next: "Accept?" } } }),
		);
		assert.equal(saved.type, "remembered");
		if (saved.type !== "remembered") return;
		const update = (metadata: Record<string, unknown>) => request({ type: "remember", campaignId, resource: { path: saved.path, metadata } });
		const consent = { terms: "Rope", consent: "Ada accepted" };
		await executeCommand(session, update({ ...consent, state: "agreed", next: "Pay" }));
		await executeCommand(
			session,
			update({ ...consent, state: "applying", next: "Pay", retryKey: "pay-1", expectedRevision: 2, before: "10", character: "Ada", patch: { silver: "6" } }),
		);
		await assert.rejects(executeCommand(session, update({ ...consent, state: "completed", outcome: "Paid", receipt: "pay-1" })), { code: "INVALID_INPUT" });
		const fresh = new GameSession({ storage });
		const recall = await executeCommand(fresh, request({ type: "recall", campaignId, id: saved.id }));
		assert.equal(recall.type, "text");
		if (recall.type !== "text") return;
		assert.match(recall.text, /"state":"applying"/);
		assert.doesNotMatch(recall.text, /receiptHistory|verified|Paid/);
	});
	it("keeps the distinctive suffix of a long journal match within the snippet budget", async () => {
		const session = new GameSession({ storage: new MemoryStorage() });
		const campaign = await session.createCampaign("Snippet", "generic");
		for (const length of [203, 240]) {
			const query = "x".repeat(length - 3) + "END";
			await campaign.journal("Dock", "a".repeat(70) + query + "b".repeat(80));
			const result = await executeCommand(session, request({ type: "journal.search", campaignId: campaign.slug, query, limit: 1 }));
			assert.equal(result.type, "journal-matches");
			if (result.type !== "journal-matches") return;
			assert.equal(result.matches[0]?.snippet, "a".repeat(240 - length) + query);
		}
	});
	it("keeps ephemeral command rolls unrecorded even when a campaign is selected", async () => {
		const seed = "shared-command-parity";
		const session = new GameSession({ storage: new MemoryStorage(), seed });
		const campaign = await session.createCampaign("Parity", "generic");
		const expected = formatRoll(roll("2d20kh1+5", { rng: seededRandomSource(seed) }));

		const result = await executeCommand(session, request({ type: "dice.roll", expression: "2d20kh1+5" }));

		assert.equal(result.type, "roll");
		if (result.type !== "roll") return;
		assert.deepEqual(result.lines, [expected]);
		assert.deepEqual(result.totals, [roll("2d20kh1+5", { rng: seededRandomSource(seed) }).total]);
		assert.deepEqual(result.ledger, []);
		assert.equal(campaign.ledger.recent(10).length, 0);
	});
	it("applies player projection in the shared executor and checks current roll audience", async () => {
		const session = new GameSession({ storage: new MemoryStorage(), seed: "shared-player-projection" });
		const campaign = await session.createCampaign("Projection", "generic");
		const projected = (command: Record<string, unknown>) => ({ ...request(command), projection: "player" });

		assert.deepEqual(await executeCommand(session, projected({ type: "campaign.context", campaignId: campaign.slug, audience: "gm" })), { type: "redacted" });
		assert.equal((await executeCommand(session, projected({ type: "campaign.context", campaignId: campaign.slug, audience: "player" }))).type, "context");

		for (const [requestId, audience] of [
			["public_roll", "player"],
			["private_roll", "gm"],
		] as const) {
			await executeCommand(
				session,
				request({
					type: "campaign.roll.request",
					campaignId: campaign.slug,
					requestId,
					expression: "1d6",
					reason: requestId,
					audience,
				}),
			);
			const result = await executeCommand(session, projected({ type: "campaign.roll.resolve", campaignId: campaign.slug, requestId }));
			assert.equal(result.type, audience === "player" ? "roll" : "redacted");
			await executeCommand(session, request({ type: "campaign.roll.acknowledge", campaignId: campaign.slug, requestId }));
		}
	});

	it("records an explicitly campaign-scoped command and returns its canonical ledger reference", async () => {
		const session = new GameSession({ storage: new MemoryStorage(), seed: "recorded-command" });
		const campaign = await session.createCampaign("Recorded", "generic");
		const other = await session.createCampaign("Other", "generic");
		const result = await executeCommand(
			session,
			request({
				type: "dice.roll",
				expression: "1d20+5",
				campaignId: campaign.slug,
			}),
		);

		assert.equal(result.type, "roll");
		if (result.type !== "roll") return;
		assert.equal(result.ledger.length, 1);
		const written = await session.loadCampaign(campaign.slug);
		assert.equal(result.ledger[0]?.id, written.ledger.recent(1)[0]?.id);
		assert.equal(written.ledger.recent(10).length, 1);
		assert.equal(session.campaign?.slug, other.slug);
		assert.equal(other.ledger.recent(10).length, 0);
	});
	it("records each repeated campaign roll with aligned results and ledger references", async () => {
		const session = new GameSession({ storage: new MemoryStorage(), seed: "repeated-recorded-command" });
		const campaign = await session.createCampaign("Repeated", "generic");
		const result = await executeCommand(session, request({ type: "dice.roll", expression: "3#1d6", campaignId: campaign.slug, kind: "damage" }));

		assert.equal(result.type, "roll");
		if (result.type !== "roll") return;
		assert.equal(result.lines.length, 3);
		assert.equal(result.totals.length, 3);
		assert.deepEqual(
			result.ledger.map((entry) => entry.kind),
			["damage", "damage", "damage"],
		);
		const persistedIds = new Set((await session.loadCampaign(campaign.slug)).ledger.recent(10).map((entry) => entry.id));
		assert.ok(result.ledger.every((entry) => persistedIds.has(entry.id)));
	});
	it("returns ledger references for campaign deck, table, and oracle actions", async () => {
		const session = new GameSession({ storage: new MemoryStorage(), seed: "content-command" });
		const campaign = await session.createCampaign("Content", "generic");
		const deckId = session.deckIds()[0];
		const tableId = session.tableIds()[0];
		assert.ok(deckId);
		assert.ok(tableId);

		const draw = await executeCommand(session, request({ type: "deck.draw", deckId, campaignId: campaign.slug }));
		assert.equal(draw.type, "deck-state");
		if (draw.type !== "deck-state") return;
		assert.equal(draw.cards?.length, 1);
		assert.equal(draw.total, draw.remaining + draw.discarded);
		assert.equal(draw.ledger?.length, 1);
		assert.ok(draw.ledger?.[0]?.id);

		for (const command of [
			{ type: "table.roll", tableId, campaignId: campaign.slug },
			{ type: "oracle.answer", kind: "yes_no", question: "Is it still raining?", campaignId: campaign.slug },
		]) {
			const result = await executeCommand(session, request(command));
			assert.equal(result.type, "text");
			if (result.type !== "text") continue;
			assert.equal(result.ledger?.length, 1);
			assert.ok(result.ledger?.[0]?.id);
		}

		assert.equal((await session.loadCampaign(campaign.slug)).ledger.recent(10).length, 3);
	});
	it("persists clock descriptions and forwards parameterized oracle requests", async () => {
		const session = new GameSession({ storage: new MemoryStorage(), seed: "parameterized-oracles" });
		const campaign = await session.createCampaign("Parameters", "generic");
		const expectedSession = new GameSession({ storage: new MemoryStorage(), seed: "parameterized-oracles" });
		await expectedSession.createCampaign("Parameters", "generic");
		const expectedCount = await expectedSession.oracleOutcome("how_many", undefined, undefined, {
			record: false,
			expression: "2d6",
		});

		const clock = await executeCommand(
			session,
			request({
				type: "campaign.clock",
				campaignId: campaign.slug,
				name: "Threat",
				filled: 1,
				segments: 4,
				body: "The danger grows as the ritual advances.",
			}),
		);
		assert.deepEqual(clock, {
			type: "clock",
			name: "Threat",
			filled: 1,
			segments: 4,
			note: "The danger grows as the ritual advances.",
		});
		assert.equal((await session.loadCampaign(campaign.slug)).clocks[0]?.note, "The danger grows as the ritual advances.");

		const count = await executeCommand(
			session,
			request({
				type: "oracle.answer",
				kind: "how_many",
				expression: "2d6",
				campaignId: campaign.slug,
			}),
		);
		assert.equal(count.type, "text");
		if (count.type !== "text") return;
		assert.equal(count.text, expectedCount.text);

		const reaction = await executeCommand(
			session,
			request({
				type: "oracle.answer",
				kind: "reaction",
				modifier: 2,
				campaignId: campaign.slug,
			}),
		);
		assert.equal(reaction.type, "text");
		const expectedReaction = await expectedSession.oracleOutcome("reaction", undefined, undefined, {
			record: false,
			modifier: 2,
		});
		assert.equal(reaction.text, expectedReaction.text);
		const entries = (await session.loadCampaign(campaign.slug)).ledger.recent(10);
		assert.ok(entries.some((entry) => entry.data?.expression === "2d6"));
		assert.ok(entries.some((entry) => entry.data?.modifier === 2));
	});

	it("exposes campaign pile operations and records saved maps", async () => {
		const session = new GameSession({ storage: new MemoryStorage(), seed: "pile-map-command" });
		const campaign = await session.createCampaign("Pile map", "generic");
		const deckId = session.deckIds()[0]!;
		const status = await executeCommand(
			session,
			request({
				type: "deck.pile",
				campaignId: campaign.slug,
				deckId,
				operation: "status",
			}),
		);
		assert.equal(status.type, "deck-state");
		if (status.type !== "deck-state") return;
		assert.equal(status.total, status.remaining + status.discarded);
		const draw = await executeCommand(
			session,
			request({
				type: "deck.draw",
				campaignId: campaign.slug,
				deckId,
				count: 1,
			}),
		);
		assert.equal(draw.type, "deck-state");
		if (draw.type !== "deck-state") return;
		assert.equal(draw.cards?.length, 1);
		assert.equal(draw.remaining + draw.discarded, draw.total);
		const recent = await executeCommand(
			session,
			request({
				type: "deck.pile",
				campaignId: campaign.slug,
				deckId,
				operation: "recent",
				count: 2,
			}),
		);
		assert.equal(recent.type, "deck-state");
		if (recent.type !== "deck-state") return;
		assert.deepEqual(recent.cards, draw.cards);
		assert.equal(draw.reshuffled, false);
		const shuffled = await executeCommand(
			session,
			request({
				type: "deck.pile",
				campaignId: campaign.slug,
				deckId,
				operation: "shuffle",
			}),
		);
		assert.equal(shuffled.type, "deck-state");
		if (shuffled.type !== "deck-state") return;
		assert.equal(shuffled.reshuffled, true);
		assert.equal(shuffled.ledger?.[0]?.kind, "shuffle");

		const saved = await executeCommand(
			session,
			request({
				type: "campaign.map.save",
				campaignId: campaign.slug,
				name: "Cavern",
				map: { ascii: "###", svg: "<svg/>", seed: "seed-1" },
			}),
		);
		assert.equal(saved.type, "remembered");
		if (saved.type !== "remembered") return;
		assert.equal(saved.ledger?.kind, "map");
		assert.deepEqual(campaign.ledger.recent(1)[0]?.data, {
			seed: "seed-1",
			savedAs: saved.id,
			cols: 3,
			rows: 1,
		});
		const persisted = await campaign.readResource(saved.path);
		assert.equal(persisted?.resource.body, "###\n");
		assert.deepEqual(persisted?.resource.metadata, { svg: "<svg/>", seed: "seed-1" });
		await campaign.setSystem("5e (2024)");
		await campaign.createCharacter({ name: "Alda" }, { active: true });
		const metadata = await executeCommand(
			session,
			request({
				type: "campaign.metadata",
				campaignId: campaign.slug,
			}),
		);
		assert.equal(metadata.type, "campaign-metadata");
		if (metadata.type !== "campaign-metadata") return;
		assert.equal(metadata.campaign.name, "Pile map");
		assert.equal(metadata.campaign.system, "5e");
		assert.equal(metadata.campaign.edition, "2024");
		assert.equal(metadata.campaign.activeCharacter, "Alda");
		const context = await executeCommand(
			session,
			request({
				type: "campaign.context",
				campaignId: campaign.slug,
				audience: "gm",
			}),
		);
		assert.equal(context.type, "context");
		if (context.type !== "context") return;
		assert.equal(context.campaign.settingId, campaign.settingId);
		assert.ok(context.recentLedger.some(({ kind, result }) => kind === "map" && result === "seed seed-1"));
	});
	it("persists map discovery across saves without explored and resets it when map art changes", async () => {
		const storage = new MemoryStorage();
		const session = new GameSession({ storage, seed: "map-discovery-save" });
		const campaign = await session.createCampaign("Discovery", "generic");
		const ascii = "#####\n#...#\n#...#\n#...#\n#####";
		const save = (actors: readonly { id: string; name: string; kind: "pc"; x: number; y: number }[], art = ascii) =>
			executeCommand(
				session,
				request({
					type: "campaign.map.save",
					campaignId: campaign.slug,
					name: "Cavern",
					map: { ascii: art, svg: "<svg/>", seed: "map-seed", actors, sightRadius: 1 },
				}),
			);
		const firstActor = { id: "hero", name: "Hero", kind: "pc" as const, x: 1, y: 1 };
		await save([firstActor]);
		const movedActor = { ...firstActor, x: 3 };
		await save([movedActor]);
		const reopened = new GameSession({ storage, seed: "map-discovery-reopened" });
		const reopenedCampaign = await reopened.openCampaign(campaign.slug);
		const map = (await reopenedCampaign.listResources("map"))[0]?.resource;
		assert.ok(map);
		assert.ok(map.metadata);
		assert.ok(Array.isArray(map.metadata.explored));
		assert.ok((map.metadata.explored as number[]).includes(6));
		assert.ok((map.metadata.explored as number[]).includes(8));

		await executeCommand(
			session,
			request({
				type: "campaign.map.save",
				campaignId: campaign.slug,
				name: "Cavern",
				map: { ascii: "###\n#.#\n###", svg: "<svg/>", seed: "new-map", actors: [{ ...firstActor, x: 1, y: 1 }], sightRadius: 0 },
			}),
		);
		const reset = (await campaign.listResources("map"))[0]?.resource;
		assert.ok(reset);
		assert.ok(reset.metadata);
		assert.deepEqual(reset.metadata.explored, [4]);
	});
	it("isolates overlapping commands scoped to different campaigns", async () => {
		const session = new GameSession({ storage: new MemoryStorage(), seed: "overlapping-campaigns" });
		const first = await session.createCampaign("First", "generic");
		const second = await session.createCampaign("Second", "generic");

		const [firstResult, secondResult] = await Promise.all([
			executeCommand(session, request({ type: "dice.roll", expression: "1d20", campaignId: first.slug })),
			executeCommand(session, request({ type: "dice.roll", expression: "1d20", campaignId: second.slug })),
		]);

		assert.equal(firstResult.type, "roll");
		assert.equal(secondResult.type, "roll");
		if (firstResult.type !== "roll" || secondResult.type !== "roll") return;
		const firstLedger = (await session.loadCampaign(first.slug)).ledger.recent(10);
		const secondLedger = (await session.loadCampaign(second.slug)).ledger.recent(10);
		assert.equal(firstLedger.length, 1);
		assert.equal(secondLedger.length, 1);
		assert.equal(firstLedger[0]?.id, firstResult.ledger[0]?.id);
		assert.equal(secondLedger[0]?.id, secondResult.ledger[0]?.id);
		assert.equal(session.campaign?.slug, second.slug);
	});

	it("round-trips externally mapped campaign IDs through list, create and commands", async () => {
		const session = new GameSession({ storage: new MemoryStorage() });
		const campaignIdentity = {
			toSlug: (id: string) => (id.startsWith("public:") ? id.slice("public:".length) : ""),
			toId: (slug: string) => `public:${slug}`,
		};
		const created = await executeCommand(
			session,
			request({
				type: "campaign.create",
				name: "Mapped Campaign",
				system: "generic",
			}),
			{ campaignIdentity },
		);
		assert.equal(created.type, "campaigns");
		if (created.type !== "campaigns") return;
		const id = created.campaigns[0]?.id;
		assert.equal(id, "public:mapped-campaign");

		const listed = await executeCommand(session, request({ type: "campaign.list" }), { campaignIdentity });
		assert.equal(listed.type, "campaigns");
		if (listed.type !== "campaigns" || !id) return;
		assert.equal(listed.campaigns[0]?.id, id);
		const brief = await executeCommand(session, request({ type: "campaign.brief", campaignId: id }), { campaignIdentity });
		assert.equal(brief.type, "text");
	});

	it("reports unexpected executor failures as internal errors", async () => {
		const session = new GameSession({ storage: new MemoryStorage() });
		session.map = () => {
			throw new Error("private implementation details");
		};
		await assert.rejects(
			() => executeCommand(session, request({ type: "map.generate" })),
			(error: unknown) => error instanceof ProtocolValidationError && error.code === "INTERNAL_ERROR" && error.message === "Unexpected command failure",
		);
	});

	it("maps typed lookup and storage errors without inspecting their messages", async () => {
		const storage = new MemoryStorage();
		const session = new GameSession({ storage });
		await assert.rejects(
			() => executeCommand(session, request({ type: "campaign.open", campaignId: "absent" })),
			(error: unknown) =>
				error instanceof ProtocolValidationError &&
				error.code === "NOT_FOUND" &&
				JSON.stringify(error.details) === JSON.stringify({ entity: "campaign", identifier: "absent" }),
		);

		const changedMessage = new EntityNotFoundError("campaign", "absent");
		changedMessage.message = "unrelated revised human wording";
		const messageSession = new GameSession({ storage: new MemoryStorage() });
		messageSession.loadCampaign = async () => {
			throw changedMessage;
		};
		await assert.rejects(
			() => executeCommand(messageSession, request({ type: "campaign.open", campaignId: "absent" })),
			(error: unknown) =>
				error instanceof ProtocolValidationError &&
				error.code === "NOT_FOUND" &&
				JSON.stringify(error.details) === JSON.stringify({ entity: "campaign", identifier: "absent" }),
		);

		const campaign = await session.createCampaign("typed-errors", "generic");
		await assert.rejects(
			() =>
				executeCommand(
					session,
					request({
						type: "sheet.patchStatus",
						campaignId: campaign.slug,
						character: "absent",
						status: {},
					}),
				),
			(error: unknown) =>
				error instanceof ProtocolValidationError &&
				error.code === "NOT_FOUND" &&
				JSON.stringify(error.details) === JSON.stringify({ entity: "character", identifier: "absent" }),
		);
		await assert.rejects(
			() =>
				executeCommand(
					session,
					request({
						type: "recall",
						campaignId: campaign.slug,
						id: "missing/resource",
					}),
				),
			(error: unknown) =>
				error instanceof ProtocolValidationError &&
				error.code === "NOT_FOUND" &&
				JSON.stringify(error.details) === JSON.stringify({ entity: "resource", identifier: "missing/resource" }),
		);

		session.map = () => {
			throw new Error("database not found: private implementation details");
		};
		await assert.rejects(
			() => executeCommand(session, request({ type: "map.generate" })),
			(error: unknown) => error instanceof ProtocolValidationError && error.code === "INTERNAL_ERROR" && error.message === "Unexpected command failure",
		);

		storage.read = async () => {
			const error = new StorageUnavailableError("human wording A", new Error("secret"), { operation: "read", key: "secret/path" });
			error.message = "human wording B";
			throw error;
		};
		await assert.rejects(
			() => executeCommand(session, request({ type: "campaign.list" })),
			(error: unknown) =>
				error instanceof ProtocolValidationError &&
				error.code === "STORAGE_FAILURE" &&
				error.message === "Storage operation failed" &&
				JSON.stringify(error.details) === JSON.stringify({ operation: "read" }),
		);
		storage.read = async () => {
			throw new StorageError("private backend message", "secret/path");
		};
		await assert.rejects(
			() => executeCommand(session, request({ type: "campaign.list" })),
			(error: unknown) =>
				error instanceof ProtocolValidationError &&
				error.code === "STORAGE_FAILURE" &&
				error.message === "Storage operation failed" &&
				error.details === undefined,
		);
		storage.read = async () => {
			throw new InvalidKeyError("secret/path", "private validation detail");
		};
		await assert.rejects(
			() => executeCommand(session, request({ type: "campaign.list" })),
			(error: unknown) =>
				error instanceof ProtocolValidationError && error.code === "INVALID_INPUT" && error.message === "Storage key is invalid" && error.details === undefined,
		);
	});
	it("moves an actor through the shared map-view action and returns updated visibility", async () => {
		const session = new GameSession({ storage: new MemoryStorage(), seed: "map-move-command" });
		const tile = { id: "small-room", name: "Small room", art: ["#####", "#...#", "#...#", "#...#", "#####"] };
		const actor = { id: "hero", name: "Hero", kind: "pc" as const, x: 1, y: 1 };
		const result = await executeCommand(
			session,
			request({
				type: "map.moveActor",
				tile,
				actors: [actor],
				explored: [0],
				sightRadius: 1,
				actorId: "hero",
				x: 2,
				y: 1,
			}),
		);

		assert.equal(result.type, "map-view");
		if (result.type !== "map-view") return;
		assert.deepEqual(result.actors, [{ ...actor, x: 2, y: 1 }]);
		assert.ok(result.explored.includes(0));
		assert.ok(result.visible.includes(7));
		await assert.rejects(
			() =>
				executeCommand(
					session,
					request({
						type: "map.moveActor",
						tile,
						actors: [actor],
						actorId: "missing",
						x: 2,
						y: 1,
					}),
				),
			(error: unknown) => error instanceof Error && "code" in error && error.code === "NOT_FOUND",
		);
	});

	it("rehydrates a durable roll request and resolves only its frozen request once", async () => {
		const storage = new MemoryStorage();
		const first = new GameSession({ storage, seed: "durable-roll" });
		const campaign = await first.createCampaign("Durable", "generic");
		await executeCommand(
			first,
			request({
				type: "campaign.roll.request",
				campaignId: campaign.slug,
				requestId: "request_1",
				expression: "1d20+5",
				dc: 15,
				reason: "open the gate",
				kind: "hit",
				actor: "Alda",
				audience: "player",
			}),
		);
		assert.equal(campaign.pendingRoll?.id, "request_1");

		const resumed = new GameSession({ storage, seed: "durable-roll" });
		const reopened = await resumed.loadCampaign(campaign.slug);
		assert.equal(reopened.pendingRoll?.expression, "1d20+5");
		const context = await executeCommand(
			resumed,
			request({
				type: "campaign.context",
				campaignId: campaign.slug,
				audience: "player",
			}),
		);
		assert.equal(context.type, "context");
		if (context.type !== "context") return;
		assert.equal(context.pendingRoll?.id, "request_1");
		assert.equal(context.pendingRoll?.expression, "1d20+5");
		assert.equal(context.pendingRoll?.kind, "hit");
		assert.equal(context.pendingRoll?.actor, "Alda");
		assert.equal(context.campaign.name, "Durable");
		assert.equal(context.campaign.systemLine, "generic");
		assert.equal(context.pendingRoll?.reason, "open the gate");
		assert.equal(context.rollAction?.requestId, "request_1");
		assert.equal(context.rollAction?.status, "pending");
		const result = await executeCommand(
			resumed,
			request({
				type: "campaign.roll.resolve",
				campaignId: campaign.slug,
				requestId: "request_1",
			}),
		);
		assert.equal(result.type, "roll");
		if (result.type !== "roll") return;
		assert.equal(result.ledger.length, 1);
		const completedPlayer = await executeCommand(
			resumed,
			request({
				type: "campaign.context",
				campaignId: campaign.slug,
				audience: "player",
			}),
		);
		const completedGm = await executeCommand(
			resumed,
			request({
				type: "campaign.context",
				campaignId: campaign.slug,
				audience: "gm",
			}),
		);
		assert.equal(completedPlayer.type, "context");
		assert.equal(completedGm.type, "context");
		if (completedPlayer.type === "context" && completedGm.type === "context") {
			assert.equal(completedPlayer.rollAction?.status, "completed");
			assert.deepEqual(completedPlayer.rollAction?.result, {
				lines: result.lines,
				totals: result.totals,
				ledger: result.ledger,
			});
			assert.equal(completedGm.rollAction?.status, "completed");
		}
		const restarted = new GameSession({ storage, seed: "durable-roll" });
		const recovered = await executeCommand(
			restarted,
			request({
				type: "campaign.roll.resolve",
				campaignId: campaign.slug,
				requestId: "request_1",
			}),
		);
		assert.deepEqual(recovered, result);
		await executeCommand(
			restarted,
			request({
				type: "campaign.roll.acknowledge",
				campaignId: campaign.slug,
				requestId: "request_1",
			}),
		);
		const afterResolve = await restarted.loadCampaign(campaign.slug);
		assert.equal(afterResolve.pendingRoll, undefined);
		assert.equal(afterResolve.ledger.recent(1)[0]?.kind, "hit");
		assert.equal(afterResolve.ledger.recent(1)[0]?.reason, "open the gate");
		assert.equal(afterResolve.ledger.recent(1)[0]?.actor, "Alda");
		const action = await afterResolve.readRollAction("request_1");
		assert.equal(action?.status, "acknowledged");
		assert.equal(action?.kind, "hit");
		assert.equal(action?.actor, "Alda");
		assert.deepEqual(action?.result?.ledger, result.ledger);
		assert.equal(afterResolve.ledger.recent(10).length, 1);
		const acknowledgedPlayer = await executeCommand(
			restarted,
			request({
				type: "campaign.context",
				campaignId: campaign.slug,
				audience: "player",
			}),
		);
		const acknowledgedGm = await executeCommand(
			restarted,
			request({
				type: "campaign.context",
				campaignId: campaign.slug,
				audience: "gm",
			}),
		);
		assert.equal(acknowledgedPlayer.type, "context");
		assert.equal(acknowledgedGm.type, "context");
		if (acknowledgedPlayer.type === "context" && acknowledgedGm.type === "context") {
			assert.equal(acknowledgedPlayer.rollAction?.status, "acknowledged");
			assert.deepEqual(acknowledgedPlayer.rollAction?.result, {
				lines: result.lines,
				totals: result.totals,
				ledger: result.ledger,
			});
			assert.equal(acknowledgedGm.rollAction?.status, "acknowledged");
		}
		const recoveredAfterAck = await executeCommand(
			restarted,
			request({
				type: "campaign.roll.resolve",
				campaignId: campaign.slug,
				requestId: "request_1",
			}),
		);
		assert.deepEqual(recoveredAfterAck, result);
		assert.equal((await restarted.loadCampaign(campaign.slug)).ledger.recent(10).length, 1);
	});
	it("never projects GM-only roll requests or results to players", async () => {
		const session = new GameSession({ storage: new MemoryStorage(), seed: "private-roll-projection" });
		const campaign = await session.createCampaign("Private Roll", "generic");
		const actionCommand = (type: "campaign.roll.resolve" | "campaign.roll.acknowledge") =>
			request({
				type,
				campaignId: campaign.slug,
				requestId: "gm_roll_1",
			});
		await executeCommand(
			session,
			request({
				type: "campaign.roll.request",
				campaignId: campaign.slug,
				requestId: "gm_roll_1",
				expression: "1d20+3",
				reason: "hidden check",
				audience: "gm",
			}),
		);
		for (const audience of ["player", "gm"] as const) {
			const pending = await executeCommand(
				session,
				request({
					type: "campaign.context",
					campaignId: campaign.slug,
					audience,
				}),
			);
			assert.equal(pending.type, "context");
			if (pending.type === "context") {
				assert.equal(pending.rollAction?.status, audience === "gm" ? "pending" : undefined);
				assert.equal(pending.pendingRoll?.id, audience === "gm" ? "gm_roll_1" : undefined);
			}
		}
		await executeCommand(session, actionCommand("campaign.roll.resolve"));
		for (const audience of ["player", "gm"] as const) {
			const completed = await executeCommand(
				session,
				request({
					type: "campaign.context",
					campaignId: campaign.slug,
					audience,
				}),
			);
			assert.equal(completed.type, "context");
			if (completed.type === "context") {
				assert.equal(completed.rollAction?.status, audience === "gm" ? "completed" : undefined);
				assert.equal(completed.rollAction?.result !== undefined, audience === "gm");
			}
		}
		await executeCommand(session, actionCommand("campaign.roll.acknowledge"));
		const player = await executeCommand(
			session,
			request({
				type: "campaign.context",
				campaignId: campaign.slug,
				audience: "player",
			}),
		);
		const gm = await executeCommand(
			session,
			request({
				type: "campaign.context",
				campaignId: campaign.slug,
				audience: "gm",
			}),
		);
		assert.equal(player.type, "context");
		assert.equal(gm.type, "context");
		if (player.type === "context") assert.equal(player.rollAction, undefined);
		if (gm.type === "context") assert.equal(gm.rollAction?.status, "acknowledged");
	});
	it("projects full sheets only for characters explicitly visible to players", async () => {
		const session = new GameSession({ storage: new MemoryStorage(), seed: "player-sheet-projection" });
		const campaign = await session.createCampaign("Player Sheets", "generic");
		await campaign.createCharacter({
			name: "Alda",
			meta: { audience: ["all"] },
			sections: [{ heading: "Equipment", body: "A silver key." }],
		});
		await campaign.createCharacter({
			name: "Hidden",
			meta: { audience: ["gm"] },
			sections: [{ heading: "Secret", body: "A hidden oath." }],
		});
		const context = await executeCommand(session, request({ type: "campaign.context", campaignId: campaign.slug, audience: "player" }));
		assert.equal(context.type, "context");
		if (context.type !== "context") return;
		assert.deepEqual(
			context.characters.map(({ name }) => name),
			["Alda"],
		);
		assert.match(context.characters[0]?.sheet ?? "", /A silver key/);
		assert.doesNotMatch(JSON.stringify(context.characters), /hidden oath/i);
	});
	it("binds an id-less legacy pending roll only to its original details", async () => {
		const storage = new MemoryStorage();
		const session = new GameSession({ storage, seed: "legacy-roll" });
		const campaign = await session.createCampaign("Legacy", "generic");
		await campaign.setPendingRoll({
			expression: "1d20+2",
			reason: "old request",
			dc: 12,
			kind: "skill",
		});
		await assert.rejects(
			() =>
				executeCommand(
					session,
					request({
						type: "campaign.roll.request",
						campaignId: campaign.slug,
						requestId: "legacy_1",
						expression: "1d20+3",
						reason: "old request",
						dc: 12,
						kind: "skill",
					}),
				),
			/original details/,
		);
		await executeCommand(
			session,
			request({
				type: "campaign.roll.request",
				campaignId: campaign.slug,
				requestId: "legacy_1",
				expression: "1d20+2",
				reason: "old request",
				dc: 12,
				kind: "skill",
				audience: "player",
			}),
		);
		const result = await executeCommand(
			session,
			request({
				type: "campaign.roll.resolve",
				campaignId: campaign.slug,
				requestId: "legacy_1",
			}),
		);
		assert.equal(result.type, "roll");
		assert.equal((await session.loadCampaign(campaign.slug)).ledger.recent(10).length, 1);
	});

	it("keeps imported possibilities private even with an explicit public audience", async () => {
		const storage = new MemoryStorage();
		const session = new GameSession({ storage });
		const campaign = await session.createCampaign("Import", "generic");
		const campaignId = campaign.slug;
		const id = "campaign/import/event/secret";
		const marker = "UNCONFIRMED_FUTURE_729";
		await storage.write(
			campaign.keys.resource("event/secret.md"),
			stringifyResourceDocument({
				schemaVersion: 1,
				id,
				kind: "event",
				name: "Possible fate",
				supersedes: "pack/npc/keeper",
				body: marker,
				metadata: { certainty: "possibility" },
				audience: ["all"],
			}),
		);
		const record = await campaign.readResource("event/secret.md");
		assert.ok(record);
		assert.equal(resourceVisibleTo(record.resource, "gm"), true);
		for (const audience of ["all", "participant/ada"] as const) {
			assert.equal(resourceVisibleTo(record.resource, audience), false);
			assert.deepEqual(await campaign.queryResources({ audience, text: marker }), []);
		}
		const recall = request({ type: "recall", campaignId, id });
		assert.match(JSON.stringify(await executeCommand(session, recall)), new RegExp(marker));
		for (const result of [
			await executeCommand(session, { ...recall, projection: "player" }),
			await executeCommand(session, request({ type: "campaign.playerView", campaignId })),
			await executeCommand(session, request({ type: "campaign.context", campaignId, audience: "player" })),
		]) {
			assert.doesNotMatch(JSON.stringify(result), /UNCONFIRMED_FUTURE_729|Possible fate|event\/secret/);
		}
	});

	it("omits unclassified material from player context", async () => {
		const session = new GameSession({ storage: new MemoryStorage(), seed: "player-context-projection" });
		const campaign = await session.createCampaign("Projection", "generic");
		await campaign.writeCharacter(createSheet({ name: "Hidden", meta: { audience: "gm" } }));
		await campaign.setActiveCharacter("Hidden");
		await campaign.rememberResource({ kind: "npc", name: "Secret", body: "GM-only" });
		for (let index = 0; index < 21; index++) {
			await campaign.rememberResource({
				kind: "npc",
				name: `Aardvark ${index}`,
				body: "GM-only",
				audience: ["gm"],
			});
		}

		await campaign.rememberResource({ kind: "npc", name: "Guide", body: "Safe", audience: ["all"] });
		await session.roll("1d20", { record: true, campaign, reason: "secret roll" });
		const deckId = session.deckIds()[0]!;
		await session.drawOutcome(deckId, 1, { record: true, campaign });
		await executeCommand(
			session,
			request({
				type: "campaign.roll.request",
				campaignId: campaign.slug,
				requestId: "private_roll",
				expression: "1d20",
				reason: "private",
				audience: "gm",
			}),
		);
		const result = await executeCommand(
			session,
			request({
				type: "campaign.context",
				campaignId: campaign.slug,
				audience: "player",
			}),
		);
		assert.equal(result.type, "context");
		if (result.type !== "context") return;
		assert.equal(result.scene, undefined);
		assert.deepEqual(
			result.resources.map(({ name }) => name),
			["Guide"],
		);
		assert.deepEqual(result.recentLedger, []);
		assert.equal(result.pendingRoll, undefined);
		assert.equal(result.campaign.activeCharacter, undefined);
		assert.equal(result.campaign.rolls, undefined);
		assert.equal(result.campaign.draws, undefined);
		assert.equal(result.campaign.sessions, undefined);
	});
	it("rejects invalid and over-budget durable roll expressions before writing an action", async () => {
		const session = new GameSession({ storage: new MemoryStorage() });
		const campaign = await session.createCampaign("Invalid roll", "generic");
		for (const [expression, code, reason] of [
			["not dice", "INVALID_INPUT", undefined],
			["2001d20", "INVALID_INPUT", "DICE_BUDGET_EXCEEDED"],
			["51#1d20", "INVALID_INPUT", "DICE_BUDGET_EXCEEDED"],
		] as const) {
			await assert.rejects(
				() =>
					executeCommand(
						session,
						request({
							type: "campaign.roll.request",
							campaignId: campaign.slug,
							requestId: "valid_after_reject",
							expression,
							reason: "test",
						}),
					),
				(error: unknown) => error instanceof ProtocolValidationError && error.code === code && error.details?.reason === reason,
			);
			assert.equal(campaign.pendingRoll, undefined);
			assert.equal(await campaign.readRollAction("valid_after_reject"), undefined);
		}
		await executeCommand(
			session,
			request({
				type: "campaign.roll.request",
				campaignId: campaign.slug,
				requestId: "valid_after_reject",
				expression: "1d20",
				reason: "test",
			}),
		);
		assert.equal(campaign.pendingRoll?.id, "valid_after_reject");
	});

	it("preserves scalar sheet status and display names in context", async () => {
		const session = new GameSession({ storage: new MemoryStorage() });
		const campaign = await session.createCampaign("Sheet context", "generic");
		await campaign.createCharacter({ name: "Multi Word Hero", status: { HP: 12, poisoned: true, note: "ready" } });
		const result = await executeCommand(
			session,
			request({
				type: "campaign.context",
				campaignId: campaign.slug,
				audience: "gm",
			}),
		);
		assert.equal(result.type, "context");
		if (result.type !== "context") return;
		assert.deepEqual(result.characters, [
			{
				name: "Multi Word Hero",
				status: { HP: 12, poisoned: true, note: "ready" },
			},
		]);
	});

	it("records a decline without rolling and rejects a stale widget", async () => {
		const session = new GameSession({ storage: new MemoryStorage(), seed: "declined-roll" });
		const campaign = await session.createCampaign("Declined", "generic");
		await executeCommand(
			session,
			request({
				type: "campaign.roll.request",
				campaignId: campaign.slug,
				requestId: "decline_1",
				expression: "1d20",
				reason: "wait for a signal",
			}),
		);
		await executeCommand(
			session,
			request({
				type: "campaign.roll.decline",
				campaignId: campaign.slug,
				requestId: "decline_1",
			}),
		);
		assert.equal((await campaign.readRollAction("decline_1"))?.status, "declined");
		assert.equal(campaign.ledger.recent(10).length, 0);
		await assert.rejects(() =>
			executeCommand(
				session,
				request({
					type: "campaign.roll.resolve",
					campaignId: campaign.slug,
					requestId: "decline_1",
				}),
			),
		);
		assert.equal(campaign.ledger.recent(10).length, 0);
	});
	it("integrates the client transport with repeated campaign rolls and persisted ledger events", async () => {
		const storage = new MemoryStorage();
		const session = new GameSession({ storage, seed: "client-engine-integration" });
		const client = createCommandClient(async (body) => ({
			version: PROTOCOL_VERSION,
			result: await executeCommand(session, parseCommandRequest(JSON.parse(body))),
		}));

		const standalone = await client.execute({ type: "dice.roll", expression: "3#1d1" });
		assert.equal(standalone.type, "roll");
		assert.deepEqual(standalone.totals, [1, 1, 1]);
		assert.equal(standalone.lines.length, 3);
		assert.deepEqual(standalone.ledger, []);

		const created = await client.execute({ type: "campaign.create", name: "Integration", system: "generic" });
		assert.equal(created.type, "campaigns");
		const campaignId = created.campaigns[0]!.id;
		const recorded = await client.execute({
			type: "dice.roll",
			expression: "3#1d1",
			campaignId,
			kind: "damage",
		});
		assert.equal(recorded.type, "roll");
		assert.deepEqual(recorded.totals, [1, 1, 1]);
		assert.equal(recorded.ledger.length, 3);
		assert.ok(recorded.ledger.every((reference) => reference.kind === "damage"));

		const campaign = await session.openCampaign(campaignId);
		const events = campaign.ledger.recent(10).filter((event) => event.kind === "damage");
		assert.equal(events.length, 3);
		assert.deepEqual(
			events.map((event) => event.total),
			[1, 1, 1],
		);
		const reopened = new GameSession({ storage, seed: "client-engine-integration" });
		const reopenedCampaign = await reopened.openCampaign(campaignId);
		assert.deepEqual(
			new Set(
				reopenedCampaign.ledger
					.recent(10)
					.filter((event) => event.kind === "damage")
					.map((event) => event.id),
			),
			new Set(recorded.ledger.map((reference) => reference.id)),
		);
	});
});
