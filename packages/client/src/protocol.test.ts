import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createHttpCommandClient } from "./http-client.ts";
import { createCommandClient, parseCommandResponse, ProtocolCommandError } from "./client.ts";
import { parseCommandRequest, ProtocolValidationError, PROTOCOL_VERSION, serializeCommandRequest } from "./protocol.ts";

describe("typed gameplay protocol", () => {
	it("accepts update offsets only for exact resource reads", () => {
		const command = { type: "recall", campaignId: "campaign", id: "pack/npc/keeper", updateOffset: 8 };
		const parse = (input: unknown) => parseCommandRequest({ version: PROTOCOL_VERSION, command: input });
		assert.deepEqual(parse(command).command, command);
		for (const updateOffset of [-1, 0.5, "8", Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => parse({ ...command, updateOffset }), ProtocolValidationError);
		assert.throws(() => parse({ type: "recall", campaignId: "campaign", query: "keeper", updateOffset: 1 }), ProtocolValidationError);
	});
	it("validates list-only goal filters and offsets", () => {
		const list = { type: "recall", campaignId: "c", kind: "goal", goalState: "active", offset: 20 };
		const parse = (command: unknown) => parseCommandRequest({ version: PROTOCOL_VERSION, command });
		assert.deepEqual(parse(list).command, list);
		for (const invalid of [{ kind: "npc" }, { goalState: "unknown" }, { offset: -1 }, { offset: 0.1 }, { offset: "1" }, { id: "goal/test" }])
			assert.throws(() => parse({ ...list, ...invalid }), ProtocolValidationError);
	});

	it("accepts and serializes a supported standalone command", () => {
		const request = { version: PROTOCOL_VERSION, command: { type: "dice.roll", expression: "2d20kh1+5" } };
		assert.deepEqual(parseCommandRequest(request), request);
		assert.equal(serializeCommandRequest(request), JSON.stringify(request));
	});

	it("rejects unsupported versions with a stable error code", () => {
		assert.throws(
			() => parseCommandRequest({ version: PROTOCOL_VERSION + 1, command: { type: "campaign.list" } }),
			(error: unknown) => error instanceof ProtocolValidationError && error.code === "UNSUPPORTED_VERSION",
		);
		assert.throws(
			() => parseCommandRequest({ version: 1, command: { type: "deck.draw", campaignId: "campaign", deckId: "deck" } }),
			(error: unknown) => error instanceof ProtocolValidationError && error.code === "UNSUPPORTED_VERSION",
		);
	});

	it("requires campaign identity and rejects unknown operation fields", () => {
		assert.throws(() => parseCommandRequest({ version: PROTOCOL_VERSION, command: { type: "campaign.brief" } }), ProtocolValidationError);
		assert.throws(
			() => parseCommandRequest({ version: PROTOCOL_VERSION, command: { type: "dice.roll", expression: "1d20", hidden: true } }),
			ProtocolValidationError,
		);
	});

	it("accepts clock descriptions and oracle-specific inputs", () => {
		const clock = {
			version: PROTOCOL_VERSION,
			command: { type: "campaign.clock", campaignId: "campaign-1", name: "Threat", body: "Ritual progress" },
		};
		assert.deepEqual(parseCommandRequest(clock), clock);
		const howMany = {
			version: PROTOCOL_VERSION,
			command: { type: "oracle.answer", kind: "how_many", expression: "2d6" },
		};
		assert.deepEqual(parseCommandRequest(howMany), howMany);
		const reaction = {
			version: PROTOCOL_VERSION,
			command: { type: "oracle.answer", kind: "reaction", modifier: -2 },
		};
		assert.deepEqual(parseCommandRequest(reaction), reaction);
		assert.throws(
			() =>
				parseCommandRequest({
					version: PROTOCOL_VERSION,
					command: { type: "oracle.answer", kind: "reaction", modifier: 1.5 },
				}),
			ProtocolValidationError,
		);
	});

	it("validates identity-bound roll lifecycle and context operations", () => {
		const request = {
			version: PROTOCOL_VERSION,
			command: {
				type: "campaign.roll.request",
				campaignId: "outer-id",
				requestId: "roll_1",
				expression: "1d20+5",
				dc: 15,
				reason: "open the gate",
			},
		};
		assert.deepEqual(parseCommandRequest(request), request);
		assert.throws(
			() =>
				parseCommandRequest({
					version: PROTOCOL_VERSION,
					command: { ...request.command, requestId: "../invalid" },
				}),
			ProtocolValidationError,
		);
		assert.throws(
			() =>
				parseCommandRequest({
					version: PROTOCOL_VERSION,
					command: { type: "campaign.roll.resolve", campaignId: "outer-id", requestId: "roll_1", expression: "2d20" },
				}),
			ProtocolValidationError,
		);
		assert.throws(
			() =>
				parseCommandRequest({
					version: PROTOCOL_VERSION,
					command: { type: "campaign.context", campaignId: "outer-id", audience: "unknown" },
				}),
			ProtocolValidationError,
		);
	});
	it("accepts only roll event kinds for dice and durable player-roll commands", () => {
		for (const kind of ["roll", "hit", "damage", "skill", "save", "death-save", "initiative"]) {
			assert.doesNotThrow(() =>
				parseCommandRequest({
					version: PROTOCOL_VERSION,
					command: { type: "dice.roll", expression: "1d20", kind },
				}),
			);
			assert.doesNotThrow(() =>
				parseCommandRequest({
					version: PROTOCOL_VERSION,
					command: { type: "campaign.roll.request", campaignId: "campaign", requestId: "request_1", expression: "1d20", reason: "test", kind },
				}),
			);
		}
		for (const kind of ["card", "table", "oracle", "map", "shuffle"]) {
			assert.throws(
				() =>
					parseCommandRequest({
						version: PROTOCOL_VERSION,
						command: { type: "dice.roll", expression: "1d20", kind },
					}),
				ProtocolValidationError,
			);
			assert.throws(
				() =>
					parseCommandRequest({
						version: PROTOCOL_VERSION,
						command: { type: "campaign.roll.request", campaignId: "campaign", requestId: "request_1", expression: "1d20", reason: "test", kind },
					}),
				ProtocolValidationError,
			);
		}
	});

	it("rejects non-JSON values and non-finite numeric arguments", () => {
		const cycle: { version: number; command: Record<string, unknown> } = {
			version: PROTOCOL_VERSION,
			command: { type: "campaign.create", name: "test", system: "generic" },
		};
		cycle.command.cycle = cycle;
		assert.throws(() => parseCommandRequest(cycle), ProtocolValidationError);
		assert.throws(
			() => parseCommandRequest({ version: PROTOCOL_VERSION, command: { type: "dice.odds", expression: "1d20", dc: Number.NaN } }),
			ProtocolValidationError,
		);
	});

	it("normalizes over-budget dice operations to legacy invalid input with a stable detail", () => {
		assert.throws(
			() =>
				parseCommandRequest({
					version: PROTOCOL_VERSION,
					command: { type: "dice.odds", expression: "2000d6kh1" },
				}),
			(error: unknown) => error instanceof ProtocolValidationError && error.code === "INVALID_INPUT" && error.details?.reason === "DICE_BUDGET_EXCEEDED",
		);
	});

	it("accepts budget rejections from the new server using the legacy error code", async () => {
		const legacyCodes = [
			"INVALID_INPUT",
			"UNSUPPORTED_VERSION",
			"UNAUTHENTICATED",
			"UNAUTHORIZED",
			"NOT_FOUND",
			"STALE_REVISION",
			"IDEMPOTENCY_CONFLICT",
			"STORAGE_FAILURE",
			"INTERNAL_ERROR",
			"SERVER_BUSY",
		] as const;
		const response = {
			version: PROTOCOL_VERSION,
			error: {
				code: "INVALID_INPUT",
				message: "Dice analysis exceeds the work limit",
				details: { reason: "DICE_BUDGET_EXCEEDED" },
			},
		};
		const client = createCommandClient(async () => response);
		await assert.rejects(
			() => client.execute({ type: "dice.odds", expression: "1d20" }),
			(error: unknown) =>
				error instanceof ProtocolCommandError &&
				legacyCodes.includes(error.code as (typeof legacyCodes)[number]) &&
				error.code === "INVALID_INPUT" &&
				error.details?.reason === "DICE_BUDGET_EXCEEDED",
		);
		assert.deepEqual(parseCommandResponse(response), response);
		assert.throws(
			() =>
				parseCommandResponse({
					version: PROTOCOL_VERSION,
					error: { code: "DICE_BUDGET_EXCEEDED", message: "budget" },
				}),
			ProtocolValidationError,
		);

		let malformedCalls = 0;
		const malformedClient = createCommandClient(async () => {
			malformedCalls++;
			return {
				version: PROTOCOL_VERSION,
				error: { code: "DICE_BUDGET_EXCEEDED", message: "budget" },
			};
		});
		await assert.rejects(() => malformedClient.execute({ type: "dice.odds", expression: "1d20" }), ProtocolValidationError);
		assert.equal(malformedCalls, 1);
	});
	it("validates command metadata and returns committed revisions", async () => {
		const request = { type: "dice.roll" as const, expression: "1d20" };
		const client = createCommandClient(async (body) => {
			assert.deepEqual(JSON.parse(body), {
				version: PROTOCOL_VERSION,
				command: request,
				expectedRevision: 4,
				idempotencyKey: "request-1",
			});
			return { version: PROTOCOL_VERSION, result: { type: "roll", lines: ["1d20: [12] = **12**"], totals: [12], ledger: [] }, revision: 5 };
		});
		assert.deepEqual(await client.executeWithRevision(request, { expectedRevision: 4, idempotencyKey: "request-1" }), {
			result: { type: "roll", lines: ["1d20: [12] = **12**"], totals: [12], ledger: [] },
			revision: 5,
		});
		for (const metadata of [
			{ expectedRevision: -1 },
			{ expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
			{ idempotencyKey: "" },
			{ idempotencyKey: "x".repeat(257) },
		]) {
			assert.throws(() => parseCommandRequest({ version: PROTOCOL_VERSION, command: request, ...metadata }), ProtocolValidationError);
		}
		assert.throws(() => parseCommandResponse({ version: PROTOCOL_VERSION, result: { type: "empty" }, revision: -1 }), ProtocolValidationError);
	});

	it("posts authenticated commands without following redirects", async () => {
		for (const status of [302, 307, 308]) {
			const client = createHttpCommandClient({
				endpoint: "https://example.test/base/",
				credential: "secret",
				fetch: async (_input, init) => {
					assert.equal(init?.redirect, "error");
					assert.equal(init?.method, "POST");
					assert.match(String(init?.body), /campaign\.list/);
					return new Response(null, { status, headers: { Location: "https://other.example/steal" } });
				},
			});
			await assert.rejects(
				() => client.execute({ type: "campaign.list" }),
				(error: unknown) =>
					error instanceof ProtocolCommandError &&
					error.code === "INTERNAL_ERROR" &&
					error.message === `HTTP command failed with status ${status}` &&
					error.details?.status === status,
			);
		}
	});

	it("maps non-JSON and empty proxy errors to safe status-bearing errors", async () => {
		for (const response of [
			new Response("upstream secret: token=do-not-leak", { status: 502, headers: { "Content-Type": "text/html" } }),
			new Response(null, { status: 503 }),
		]) {
			const client = createHttpCommandClient({
				endpoint: "https://example.test",
				credential: "secret",
				fetch: async () => response,
			});
			await assert.rejects(
				() => client.execute({ type: "campaign.list" }),
				(error: unknown) =>
					error instanceof ProtocolCommandError &&
					error.code === "INTERNAL_ERROR" &&
					error.details?.status === response.status &&
					error.message === `HTTP command failed with status ${response.status}` &&
					!error.message.includes("secret") &&
					!JSON.stringify(error.details).includes("do-not-leak"),
			);
		}
	});
	it("validates typed client responses and preserves stable remote error codes", async () => {
		const request = { type: "dice.roll" as const, expression: "1d20" };
		const client = createCommandClient(async (body) => {
			assert.deepEqual(JSON.parse(body), { version: PROTOCOL_VERSION, command: request });
			return { version: PROTOCOL_VERSION, result: { type: "roll", lines: ["1d20: [12] = **12**"], totals: [12], ledger: [] } };
		});
		assert.deepEqual(await client.execute(request), {
			type: "roll",
			lines: ["1d20: [12] = **12**"],
			totals: [12],
			ledger: [],
		});
		assert.deepEqual((await client.execute(request)).totals, [12]);

		const failingClient = createCommandClient(async () => ({
			version: PROTOCOL_VERSION,
			error: { code: "STALE_REVISION", message: "stale" },
		}));
		await assert.rejects(
			() => failingClient.execute(request),
			(error: unknown) => error instanceof ProtocolCommandError && error.code === "STALE_REVISION",
		);
		const busyClient = createCommandClient(async () => ({
			version: PROTOCOL_VERSION,
			error: { code: "SERVER_BUSY", message: "busy" },
		}));
		await assert.rejects(
			() => busyClient.execute(request),
			(error: unknown) => error instanceof ProtocolCommandError && error.code === "SERVER_BUSY",
		);
		const mismatchedClient = createCommandClient(async () => ({
			version: PROTOCOL_VERSION,
			result: { type: "empty" },
		}));
		await assert.rejects(() => mismatchedClient.execute(request), ProtocolValidationError);
		assert.throws(
			() => parseCommandResponse({ version: PROTOCOL_VERSION, result: { type: "roll", lines: [], totals: [], ledger: [], fabricated: true } }),
			ProtocolValidationError,
		);
		assert.throws(
			() => parseCommandResponse({ version: 1, result: { type: "text", text: "legacy response" } }),
			(error: unknown) => error instanceof ProtocolValidationError && error.code === "UNSUPPORTED_VERSION",
		);
	});
	it("correlates direct roll results with repeats and recording mode", async () => {
		const clientFor = (result: unknown) => createCommandClient(async () => ({ version: PROTOCOL_VERSION, result }));
		const repeatedStateless = { type: "roll", lines: ["1d20: [3] = **3**", "1d20: [8] = **8**"], totals: [3, 8], ledger: [] };
		const statelessCommand = { type: "dice.roll" as const, expression: "2#1d20" };
		assert.deepEqual(await clientFor(repeatedStateless).execute(statelessCommand), repeatedStateless);

		for (const malformed of [
			{ type: "roll", lines: ["one", "two"], totals: [1], ledger: [] },
			{ type: "roll", lines: ["one", "two"], totals: [1, 2], ledger: [{ id: "r-1", kind: "roll" }] },
			{ type: "roll", lines: ["one"], totals: [1], ledger: [{ id: "h-1", kind: "roll" }] },
			{ type: "roll", lines: ["one"], totals: [1], ledger: [{ id: "r-1", kind: "unknown" }] },
			{ type: "roll", lines: ["one"], totals: [1], ledger: [{ id: "r-0", kind: "roll" }] },
			{ type: "roll", lines: ["one"], totals: [1], ledger: [{ id: "r-9007199254740992", kind: "roll" }] },
			{
				type: "roll",
				lines: ["one", "two"],
				totals: [1, 2],
				ledger: [
					{ id: "r-1", kind: "roll" },
					{ id: "r-1", kind: "roll" },
				],
			},
		]) {
			assert.throws(() => parseCommandResponse({ version: PROTOCOL_VERSION, result: malformed }), ProtocolValidationError);
		}

		const recordedCommand = { type: "dice.roll" as const, campaignId: "campaign", expression: "2#1d20", kind: "damage" as const };
		const recorded = {
			type: "roll",
			lines: ["1d20: [3] = **3**", "1d20: [8] = **8**"],
			totals: [3, 8],
			ledger: [
				{ id: "d-1", kind: "damage" },
				{ id: "d-2", kind: "damage" },
			],
		};
		assert.deepEqual(await clientFor(recorded).execute(recordedCommand), recorded);
		await assert.rejects(() => clientFor({ ...recorded, ledger: [] }).execute(recordedCommand), ProtocolValidationError);
		await assert.rejects(
			() =>
				clientFor({
					...recorded,
					lines: recorded.lines.slice(0, 1),
					totals: recorded.totals.slice(0, 1),
					ledger: recorded.ledger.slice(0, 1),
				}).execute(recordedCommand),
			ProtocolValidationError,
		);
		await assert.rejects(
			() => clientFor({ ...recorded, ledger: recorded.ledger.map(() => ({ id: "r-1", kind: "roll" })) }).execute(recordedCommand),
			ProtocolValidationError,
		);

		const resolve = { type: "campaign.roll.resolve" as const, campaignId: "campaign", requestId: "request_1" };
		assert.deepEqual(await clientFor(recorded).execute(resolve), recorded);
		await assert.rejects(() => clientFor(repeatedStateless).execute(resolve), ProtocolValidationError);
	});
	it("strictly rejects malformed roll state in context responses", () => {
		const context = {
			type: "context",
			audience: "player",
			campaign: { name: "Campaign", system: "generic", systemLine: "generic" },
			characters: [],
			clocks: [],
			recentLedger: [],
			resources: [],
		};
		for (const rollAction of [
			{ requestId: "request_1", expression: "1d20", reason: "test", status: "pending", result: { lines: [], totals: [], ledger: [] } },
			{ requestId: "request_1", expression: "1d20", reason: "test", status: "completed", result: { lines: ["x"], totals: [], ledger: [] } },
			{
				requestId: "../bad",
				expression: "1d20",
				reason: "test",
				status: "acknowledged",
				result: { lines: ["x"], totals: [1], ledger: [{ id: "h-1", kind: "hit", leaked: true }] },
			},
			{
				requestId: "request_1",
				expression: "1d20",
				reason: "test",
				status: "acknowledged",
				result: { lines: ["x"], totals: [1], ledger: [{ id: "h-1", kind: "hit" }] },
				audience: "gm",
			},
		]) {
			assert.throws(
				() =>
					parseCommandResponse({
						version: PROTOCOL_VERSION,
						result: { ...context, rollAction },
					}),
				ProtocolValidationError,
			);
		}
	});
	it("correlates completed durable roll results with their pending request", async () => {
		const outcome = {
			lines: ["1d20: [3] = **3**", "1d20: [8] = **8**"],
			totals: [3, 8],
			ledger: [
				{ id: "r-1", kind: "roll" },
				{ id: "r-2", kind: "roll" },
			],
		};
		const context = {
			type: "context",
			audience: "gm",
			campaign: { name: "Campaign", system: "generic", systemLine: "generic" },
			characters: [],
			clocks: [],
			pendingRoll: {
				id: "request_1",
				expression: "2#1d20",
				reason: "test",
				kind: "roll",
				requestedAt: "2026-01-01T00:00:00.000Z",
				result: outcome,
			},
			rollAction: { requestId: "request_1", expression: "2#1d20", reason: "test", status: "completed", result: outcome },
			recentLedger: [],
			resources: [],
		};
		const command = { type: "campaign.context" as const, campaignId: "campaign", audience: "gm" as const };
		const clientFor = (result: unknown) => createCommandClient(async () => ({ version: PROTOCOL_VERSION, result }));
		assert.deepEqual(await clientFor(context).execute(command), context);
		await assert.rejects(
			() => clientFor({ ...context, rollAction: { ...context.rollAction, requestId: "request_2" } }).execute(command),
			ProtocolValidationError,
		);
		const singleRoll = { lines: outcome.lines.slice(0, 1), totals: outcome.totals.slice(0, 1), ledger: outcome.ledger.slice(0, 1) };
		await assert.rejects(
			() =>
				clientFor({
					...context,
					pendingRoll: { ...context.pendingRoll, result: singleRoll },
					rollAction: { ...context.rollAction, result: singleRoll },
				}).execute(command),
			ProtocolValidationError,
		);
		await assert.rejects(
			() =>
				clientFor({
					...context,
					pendingRoll: { ...context.pendingRoll, kind: "damage" },
				}).execute(command),
			ProtocolValidationError,
		);
		for (const id of ["r-0", "r-9007199254740992"]) {
			const malformedOutcome = { ...outcome, ledger: [{ id, kind: "roll" }, outcome.ledger[1]!] };
			await assert.rejects(
				() =>
					clientFor({
						...context,
						pendingRoll: { ...context.pendingRoll, result: malformedOutcome },
						rollAction: { ...context.rollAction, result: malformedOutcome },
					}).execute(command),
				ProtocolValidationError,
			);
		}
	});
	it("reports an unsupported-version response from an older server", async () => {
		const client = createCommandClient(async (body) => {
			const request = JSON.parse(body) as { version: number; command: { type: string } };
			assert.equal(request.version, PROTOCOL_VERSION);
			assert.equal(request.command.type, "deck.draw");
			return {
				version: 1,
				error: { code: "UNSUPPORTED_VERSION", message: "Protocol version 2 is not supported" },
			};
		});
		await assert.rejects(
			() => client.execute({ type: "deck.draw", campaignId: "campaign", deckId: "cards" }),
			(error: unknown) => error instanceof ProtocolValidationError && error.code === "UNSUPPORTED_VERSION",
		);
	});
	it("binds context responses to the requested audience and validates player projections", async () => {
		const command = { type: "campaign.context" as const, campaignId: "campaign", audience: "player" as const };
		const context = {
			type: "context",
			campaign: { name: "Campaign", system: "d20", systemLine: "D&D 5e" },
			audience: "player",
			characters: [{ name: "Multi Word Hero", status: { HP: 12, poisoned: true }, sheet: "## Equipment\nA silver key." }],
			clocks: [],
			pendingRoll: { id: "request_1", expression: "1d20", reason: "test", requestedAt: "2026-01-01T00:00:00.000Z" },
			rollAction: { requestId: "request_1", expression: "1d20", reason: "test", status: "pending" },
			recentLedger: [],
			resources: [],
		};
		const clientFor = (result: unknown) => createCommandClient(async () => ({ version: PROTOCOL_VERSION, result }));
		await assert.rejects(() => clientFor({ ...context, audience: "gm" }).execute(command), ProtocolValidationError);
		await assert.rejects(() => clientFor({ ...context, scene: { summary: "private" } }).execute(command), ProtocolValidationError);
		await assert.rejects(() => clientFor({ ...context, characters: [{ ...context.characters[0]!, sheet: 7 }] }).execute(command), ProtocolValidationError);
		await assert.rejects(() => clientFor({ ...context, pendingRoll: { ...context.pendingRoll, kind: 12 } }).execute(command), ProtocolValidationError);
		await assert.rejects(() => clientFor({ ...context, campaign: { ...context.campaign, rolls: 1 } }).execute(command), ProtocolValidationError);
		await assert.rejects(
			() => clientFor({ ...context, campaign: { ...context.campaign, activeCharacter: "Hidden" } }).execute(command),
			ProtocolValidationError,
		);
		assert.deepEqual(await clientFor(context).execute(command), context);
	});
	it("rejects inherited command names and malformed domain inputs", () => {
		for (const type of ["constructor", "toString", "__proto__"]) {
			assert.throws(
				() => parseCommandRequest({ version: PROTOCOL_VERSION, command: { type } }),
				(error: unknown) => error instanceof ProtocolValidationError && error.code === "INVALID_INPUT",
			);
		}

		const invalidInputs = [
			{ type: "remember", campaignId: "local", resource: {} },
			{ type: "remember", campaignId: "local", resource: { name: 123 } },
			{ type: "remember", campaignId: "local", resource: { kind: "note", name: "Valid", metadata: { nested: { invalid: null } } } },
			{ type: "oracle.answer", kind: "banana" },
			{ type: "oracle.answer", kind: "yes_no", likelihood: "sometimes" },
			{ type: "campaign.world", campaignId: "local", section: "Unknown" },
			{
				type: "map.moveActor",
				tile: { id: "room", name: "Room", art: ["###", "#.#", "###"] },
				actors: [{ id: "hero", name: "Hero", kind: "pc", x: 1, y: 1 }],
				actorId: "hero",
				x: 1.5,
				y: 1,
			},
		];
		for (const command of invalidInputs) {
			assert.throws(() => parseCommandRequest({ version: PROTOCOL_VERSION, command }), ProtocolValidationError);
		}
	});
	it("validates the serializable map-view movement command shape", () => {
		const command = {
			type: "map.moveActor",
			tile: { id: "small-room", name: "Small room", art: ["#####", "#...#", "#...#", "#...#", "#####"] },
			actors: [{ id: "hero", name: "Hero", kind: "pc", x: 1, y: 1 }],
			explored: [0],
			sightRadius: 2,
			actorId: "hero",
			x: 2,
			y: 1,
		};
		assert.deepEqual(parseCommandRequest({ version: PROTOCOL_VERSION, command }).command, command);
		const result = { type: "map-view", tile: command.tile, actors: command.actors, explored: [0], visible: [7], sightRadius: 2 };
		assert.deepEqual(parseCommandResponse({ version: PROTOCOL_VERSION, result }), { version: PROTOCOL_VERSION, result });
		assert.throws(
			() =>
				parseCommandRequest({
					version: PROTOCOL_VERSION,
					command: { ...command, actors: [{ ...command.actors[0], kind: "unknown" }] },
				}),
			ProtocolValidationError,
		);
	});
	it("validates campaign metadata, durable attribution and deck pile operations", () => {
		const metadata = { type: "campaign.metadata", campaignId: "public-id" };
		assert.deepEqual(parseCommandRequest({ version: PROTOCOL_VERSION, command: metadata }).command, metadata);
		const pile = { type: "deck.pile", campaignId: "public-id", deckId: "ordinary", operation: "recent", count: 3 };
		assert.deepEqual(parseCommandRequest({ version: PROTOCOL_VERSION, command: pile }).command, pile);
		const attributed = {
			type: "campaign.roll.request",
			campaignId: "public-id",
			requestId: "req_1",
			expression: "1d20",
			reason: "attack",
			kind: "hit",
			actor: "Alda",
		};
		assert.deepEqual(parseCommandRequest({ version: PROTOCOL_VERSION, command: attributed }).command, attributed);
		const savedMap = {
			type: "campaign.map.save",
			campaignId: "public-id",
			name: "Lower Hall",
			map: { ascii: "##", svg: "<svg/>", seed: "seed-1" },
		};
		assert.deepEqual(parseCommandRequest({ version: PROTOCOL_VERSION, command: savedMap }).command, savedMap);
		assert.throws(
			() =>
				parseCommandRequest({
					version: PROTOCOL_VERSION,
					command: { ...savedMap, map: { ...savedMap.map, svg: 1 } },
				}),
			ProtocolValidationError,
		);
		assert.throws(
			() =>
				parseCommandRequest({
					version: PROTOCOL_VERSION,
					command: { ...attributed, kind: "unknown" },
				}),
			ProtocolValidationError,
		);
	});
	it("keeps the requested projection separate from authorization and validates visibility inputs", async () => {
		const playerView = {
			version: PROTOCOL_VERSION,
			projection: "player",
			command: { type: "campaign.playerView", campaignId: "owner-campaign" },
		};
		assert.deepEqual(parseCommandRequest(playerView), playerView);
		assert.throws(() => parseCommandRequest({ ...playerView, projection: "participant/alice" }), ProtocolValidationError);
		assert.throws(() => parseCommandRequest({ ...playerView, participantId: "alice" }), ProtocolValidationError);
		assert.throws(
			() =>
				parseCommandRequest({
					version: PROTOCOL_VERSION,
					command: { type: "campaign.scene", campaignId: "owner-campaign", summary: "Scene", audience: "participant/alice" },
				}),
			ProtocolValidationError,
		);
		const client = createCommandClient(async () => ({ version: PROTOCOL_VERSION, result: { type: "redacted" } }));
		assert.deepEqual(await client.execute({ type: "campaign.playerView", campaignId: "owner-campaign" }, { projection: "player" }), {
			type: "redacted",
		});
		const projectionOptions = { expectedRevision: 1, idempotencyKey: "projected-clock", projection: "player" } as const;
		const projectedClock = await client.execute({ type: "campaign.clock", campaignId: "owner-campaign", name: "Threat" }, projectionOptions);
		assert.equal(projectedClock.type, "redacted");
		const rollVisibility = { type: "campaign.roll.visibility", campaignId: "owner-campaign", requestId: "roll_1", audience: "player" };
		assert.deepEqual(parseCommandRequest({ version: PROTOCOL_VERSION, command: rollVisibility }).command, rollVisibility);
	});
});
