import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Client, StreamableHTTPClientTransport, fromJsonSchema } from "@modelcontextprotocol/client";
import { parseCommandRequest, parseCommandResponseForRequest, type CommandResult, type CommandResponse } from "@portents/client";
import { PlayerInteractionSession, type PendingUiAttempt } from "@portents/ui";
import { createAppBridge } from "./app/bridge.ts";
import { PORTENTS_MCP_TOOLS, createPortentsMcpHandler } from "./index.ts";
import { PORTENTS_MCP_COMMAND_COVERAGE, type PortentsMcpToolDescriptor, type PortentsMcpToolName } from "./tools.ts";
import { commandErrorSchema, commandResultSchemas } from "./result-schemas.ts";
import { GM_RESULT_WARNING, PENDING_ROLL_MESSAGE } from "./results.ts";

const campaignId = "fixture-campaign";
const map = { ascii: ".", svg: "<svg></svg>", seed: "fixture" };
const tile = { id: "tile", name: "Tile", art: [] as string[] };
const actors = [{ id: "hero", name: "Hero", x: 0, y: 0, kind: "pc" as const }];

const resourceId = "https://portents.test/mcp";
const checkpoint: PendingUiAttempt = {
	version: 1,
	resourceId,
	campaignId,
	recovery: "active",
	request: {
		version: 2,
		projection: "player",
		expectedRevision: 4,
		idempotencyKey: "old-attempt",
		command: { type: "campaign.roll.resolve", campaignId, requestId: "old-roll" },
	},
};

function checkpointStorage() {
	const slots = new Map<string, string>();
	return {
		getItem: (slot: string) => slots.get(slot) ?? null,
		setItem: (slot: string, value: string) => void slots.set(slot, value),
		removeItem: (slot: string) => void slots.delete(slot),
	};
}

it("keeps a newer App checkpoint when a second bridge receives a late receipt", async () => {
	const storage = checkpointStorage();
	let deliver!: (response: { structuredContent: CommandResponse }) => void;
	const receipt = new Promise<{ structuredContent: CommandResponse }>((resolve) => {
		deliver = resolve;
	});
	let markSent!: () => void;
	const sent = new Promise<void>((resolve) => {
		markSent = resolve;
	});
	const first = createAppBridge(
		resourceId,
		() => {
			markSent();
			return receipt;
		},
		storage,
	);
	const second = createAppBridge(resourceId, async () => assert.fail("Unexpected tool call"), storage);
	const old = checkpoint;
	assert.equal(await first.saveAttempt(old), true);
	const session = new PlayerInteractionSession({ bridge: first, onRefresh: async () => 7 }, campaignId, 7);
	await session.restore();
	const recovery = session.recover();
	await sent;

	await second.clearAttempt(campaignId, old.request.idempotencyKey);
	const next: PendingUiAttempt = {
		...old,
		request: { ...old.request, idempotencyKey: "new-attempt", command: { type: "campaign.roll.decline", campaignId, requestId: "new-roll" } },
	};
	assert.equal(await second.saveAttempt(next), true);
	deliver({ structuredContent: { version: 2, revision: 5, result: { type: "redacted" } } });
	await recovery;
	assert.deepEqual(await first.loadAttempt(campaignId), next);
	assert.equal(await first.saveAttempt(old), "conflict");
	assert.equal(await first.saveAttempt({ ...old, recovery: "abandoned" }), "conflict");
	const reopened = new PlayerInteractionSession(
		{ bridge: createAppBridge(resourceId, async () => assert.fail("Unexpected tool call"), storage) },
		campaignId,
		7,
	);
	assert.deepEqual(await reopened.restore(), next);
	assert.equal(reopened.state.kind, "unconfirmed");
});

it("blocks a pending App retry when another view stops the same saved action", async () => {
	const storage = checkpointStorage();
	const calls: string[] = [];
	const callTool = async (name: string) => {
		calls.push(name);
		return { structuredContent: { version: 2, revision: 5, result: { type: "redacted" } } };
	};
	const first = createAppBridge(resourceId, callTool, storage);
	const second = createAppBridge(resourceId, callTool, storage);
	let resumeRefresh!: (revision: number) => void;
	const firstRefresh = new Promise<number>((resolve) => {
		resumeRefresh = resolve;
	});
	const retrying = new PlayerInteractionSession({ bridge: first, onRefresh: () => firstRefresh }, campaignId, 7);
	const stopping = new PlayerInteractionSession({ bridge: second, onRefresh: async () => 7 }, campaignId, 7);
	assert.equal(await first.saveAttempt(checkpoint), true);
	await retrying.restore();
	await stopping.restore();

	const retry = retrying.recover();
	await stopping.abandon();
	assert.equal(stopping.state.kind, "abandoned");
	resumeRefresh(7);
	await assert.rejects(retry, /saved action changed/);

	assert.deepEqual(calls, []);
	assert.equal(retrying.state.kind, "unavailable");
	const remounted = new PlayerInteractionSession({ bridge: createAppBridge(resourceId, callTool, storage) }, campaignId, 7);
	assert.deepEqual(await remounted.restore(), { ...checkpoint, recovery: "abandoned" });
	assert.equal(remounted.state.kind, "abandoned");
	await assert.rejects(remounted.recover(), /Only an unconfirmed action/);
	assert.deepEqual(calls, []);
});

it("blocks a pending App retry after another view confirms and clears the saved action", async () => {
	const storage = checkpointStorage();
	const calls: string[] = [];
	const bridgeFor = (view: string) =>
		createAppBridge(
			resourceId,
			async (name) => {
				calls.push(view + "/" + name);
				if (view === "first") throw new Error("Lost reply");
				return { structuredContent: { version: 2, revision: 5, result: { type: "redacted" } } };
			},
			storage,
		);
	const first = bridgeFor("first");
	const second = bridgeFor("second");
	let resumeRefresh!: (revision: number) => void;
	const firstRefresh = new Promise<number>((resolve) => {
		resumeRefresh = resolve;
	});
	const waiting = new PlayerInteractionSession({ bridge: first, onRefresh: () => firstRefresh }, campaignId, 7);
	const confirming = new PlayerInteractionSession({ bridge: second, onRefresh: async () => 7 }, campaignId, 7);
	assert.equal(await second.saveAttempt(checkpoint), true);
	await waiting.restore();
	await confirming.restore();

	const retry = waiting.recover();
	await confirming.recover();
	assert.equal(confirming.state.kind, "idle");
	const remountBridge = bridgeFor("remounted");
	assert.equal(await remountBridge.loadAttempt(campaignId), undefined);
	resumeRefresh(7);
	await assert.rejects(retry, /saved action changed/);
	assert.equal(waiting.state.kind, "unavailable");

	const remounted = new PlayerInteractionSession({ bridge: remountBridge }, campaignId, 7);
	assert.equal(await remounted.restore(), undefined);
	assert.equal(remounted.state.kind, "idle");
	await assert.rejects(remounted.recover(), /Only an unconfirmed action/);
	assert.deepEqual(calls, ["second/portents_player_roll_resolve"]);
});

it("still retries a checkpoint held only in App memory", async () => {
	const calls: string[] = [];
	const bridge = createAppBridge(resourceId, async (name) => {
		calls.push(name);
		return { structuredContent: { version: 2, revision: 5, result: { type: "redacted" } } };
	});
	assert.equal(await bridge.saveAttempt(checkpoint), false);
	const session = new PlayerInteractionSession({ bridge, onRefresh: async () => 7 }, campaignId, 7);
	await session.restore();
	await session.recover();
	assert.deepEqual(calls, ["portents_player_roll_resolve"]);
	assert.equal(session.state.kind, "idle");
});

/** Independent, valid arguments for each advertised operation; intentionally not derived from schemas. */
const argumentFixtures: Readonly<Record<PortentsMcpToolName, Record<string, unknown>>> = {
	portents_campaign_list: {},
	portents_open_campaign_picker: {},
	portents_open_player_view: { campaignId, panel: "overview" },
	portents_campaign_create: { name: "Fixture", system: "generic", idempotencyKey: "fixture-create" },
	portents_campaign_open: { campaignId },
	portents_gm_metadata: { campaignId },
	portents_gm_brief: { campaignId },
	portents_gm_context: { campaignId },
	portents_player_view: { campaignId },
	portents_gm_agreement: { campaignId, section: "Tone", body: "Quiet", expectedRevision: 0, idempotencyKey: "fixture-tone" },
	portents_journal: { campaignId, heading: "Public note", body: "Body", audience: "all", expectedRevision: 0, idempotencyKey: "fixture-journal" },
	portents_scene: { campaignId, summary: "Scene", audience: "gm", expectedRevision: 0, idempotencyKey: "fixture-scene" },
	portents_setting: { campaignId, setting: "Setting", expectedRevision: 0, idempotencyKey: "fixture-setting" },
	portents_system: { campaignId, system: "generic", expectedRevision: 0, idempotencyKey: "fixture-system" },
	portents_clock: { campaignId, name: "Clock", expectedRevision: 0, idempotencyKey: "fixture-clock" },
	portents_gm_world: { campaignId },
	portents_world_append: { campaignId, section: "NPCs", body: "A note", expectedRevision: 0, idempotencyKey: "fixture-world" },
	portents_roll: { expression: "1d1", campaignId, expectedRevision: 0, idempotencyKey: "fixture-roll" },
	portents_unrecorded_roll: { expression: "1d1" },
	portents_odds: { expression: "1d1" },
	portents_decks: {},
	portents_tables: {},
	portents_deck: { deckId: "deck", campaignId, expectedRevision: 0, idempotencyKey: "fixture-deck" },
	portents_unrecorded_deck: { deckId: "deck" },
	portents_deck_status: { campaignId, deckId: "deck", expectedRevision: 0, idempotencyKey: "fixture-pile-status" },
	portents_deck_shuffle: { campaignId, deckId: "deck", expectedRevision: 0, idempotencyKey: "fixture-pile-shuffle" },
	portents_gm_deck_recent: { campaignId, deckId: "deck" },
	portents_table: { tableId: "table", campaignId, expectedRevision: 0, idempotencyKey: "fixture-table" },
	portents_unrecorded_table: { tableId: "table" },
	portents_oracle: { kind: "yes_no", campaignId, expectedRevision: 0, idempotencyKey: "fixture-oracle" },
	portents_unrecorded_oracle: { kind: "yes_no" },
	portents_unrecorded_map: { rooms: 1, seed: "fixture" },
	portents_map_move: { tile, actors, actorId: "hero", x: 1, y: 0 },
	portents_map_save: { campaignId, name: "Map", map, expectedRevision: 0, idempotencyKey: "fixture-map-save" },
	portents_gm_sheet_list: { campaignId },
	portents_gm_sheet_read: { campaignId },
	portents_sheet_create: { campaignId, character: "Hero", expectedRevision: 0, idempotencyKey: "fixture-sheet-create" },
	portents_sheet_visibility: { campaignId, character: "Hero", audience: "all", expectedRevision: 0, idempotencyKey: "fixture-sheet-visibility" },
	portents_sheet_main: { campaignId, character: "Hero", expectedRevision: 0, idempotencyKey: "fixture-sheet-main" },
	portents_sheet_status: { campaignId, status: { hp: "10" }, expectedRevision: 0, idempotencyKey: "fixture-sheet-status" },
	portents_sheet_section_set: { campaignId, section: "Abilities", body: "Might", expectedRevision: 0, idempotencyKey: "fixture-section-set" },
	portents_sheet_section_append: { campaignId, section: "Abilities", body: "Might", expectedRevision: 0, idempotencyKey: "fixture-section-append" },
	portents_gm_journal_search: { campaignId, query: "promise" },
	portents_gm_journal_get: { campaignId, id: "j-1" },
	portents_gm_recall: { campaignId, kind: "goal", goalState: "active", limit: 2, offset: 2 },
	portents_remember: { campaignId, resource: { kind: "note", name: "Fixture", body: "Text" }, expectedRevision: 0, idempotencyKey: "fixture-remember" },
	portents_guidance: { topic: "safety" },
	portents_gm_verify_roll: { campaignId, id: "ledger-1" },
	portents_ask_roll: { campaignId, requestId: "request-1", expression: "1d1", reason: "Test", expectedRevision: 0, idempotencyKey: "fixture-request" },
	portents_player_roll_resolve: { campaignId, requestId: "request-1", expectedRevision: 0, idempotencyKey: "fixture-resolve" },
	portents_player_roll_decline: { campaignId, requestId: "request-1", expectedRevision: 0, idempotencyKey: "fixture-decline" },
	portents_player_roll_acknowledge: { campaignId, requestId: "request-1", expectedRevision: 0, idempotencyKey: "fixture-acknowledge" },
	portents_gm_roll_visibility: { campaignId, requestId: "request-1", audience: "player", expectedRevision: 0, idempotencyKey: "fixture-roll-visibility" },
};

const rollResultFixture: Extract<CommandResult, { type: "roll" }> = {
	type: "roll",
	lines: ["1"],
	totals: [1],
	ledger: [],
};

const resultFixtures: Readonly<Record<CommandResult["type"], CommandResult>> = {
	"journal-entry": { type: "journal-entry", id: "j-1", heading: "Dock", body: "promise", audience: "gm" },
	"journal-matches": { type: "journal-matches", matches: [{ id: "j-1", heading: "Dock", snippet: "promise" }] },
	text: { type: "text", text: "fixture" },
	"campaign-metadata": { type: "campaign-metadata", campaign: { name: "Fixture", system: "generic", systemLine: "generic", sessions: 0, rolls: 0, draws: 0 } },
	roll: rollResultFixture,
	"deck-state": { type: "deck-state", deckId: "deck", total: 0, remaining: 0, discarded: 0 },
	map: { type: "map", ascii: ".", svg: "<svg></svg>", seed: "fixture" },
	"map-view": { type: "map-view", tile, actors, explored: [], visible: [] },
	campaigns: { type: "campaigns", campaigns: [] },
	catalog: { type: "catalog", ids: [] },
	clock: { type: "clock", name: "Clock", filled: 0, segments: 4 },
	remembered: { type: "remembered", id: "remembered-1", name: "Fixture", path: "notes/fixture" },
	context: {
		type: "context",
		campaign: { name: "Fixture", system: "generic", systemLine: "generic", sessions: 1, rolls: 1, draws: 1 },
		audience: "gm",
		scene: { summary: "Current scene", location: "Keep", time: "Night" },
		characters: [{ name: "Hero", status: { hp: 10 }, sheet: "Hero sheet" }],
		clocks: [{ name: "Threat", filled: 1, segments: 4 }],
		pendingRoll: {
			id: "request-1",
			expression: "1d1",
			reason: "Test",
			requestedAt: "now",
			result: { lines: ["1"], totals: [1], ledger: [{ id: "r-1", kind: "roll" }] },
		},
		rollAction: {
			requestId: "request-1",
			expression: "1d1",
			reason: "Test",
			status: "completed",
			result: { lines: ["1"], totals: [1], ledger: [{ id: "r-1", kind: "roll" }] },
		},
		recentJournal: "Recent journal",
		recentLedger: [{ id: "r-1", kind: "roll", result: "1", reason: "Test" }],
		resources: [{ id: "resource-1", kind: "note", name: "Fixture", body: "Resource body" }],
	},
	empty: { type: "empty" },
	"player-view": {
		type: "player-view",
		campaign: { name: "Fixture", system: "generic" },
		characters: [{ name: "Hero", concept: "Scout", status: { hp: 10 }, abilities: { might: 2 }, sheet: "Hero sheet" }],
		scene: { summary: "Current scene", location: "Keep", time: "Night", tension: "High" },
		clocks: [{ name: "Threat", filled: 1, segments: 4, note: "Advancing" }],
		journal: [{ heading: "Public", body: "Visible entry" }],
		resources: [{ id: "resource-1", kind: "note", name: "Fixture", body: "Visible resource" }],
		maps: [
			{
				id: "map-1",
				name: "Keep",
				tile,
				discovered: [0],
				explored: [1],
				visible: [2],
				actors,
				features: [{ id: "feature-1", name: "Door", x: 1, y: 2, body: "Visible door" }],
			},
		],
		rolls: [
			{
				requestId: "request-1",
				expression: "1d1",
				reason: "Test",
				dc: 10,
				status: "completed",
				result: { lines: ["1"], totals: [1], ledger: [{ id: "r-1", kind: "roll" }] },
			},
		],
	},
	redacted: { type: "redacted" },
};

const expectedResultType = (descriptor: PortentsMcpToolDescriptor): CommandResult["type"] => {
	if (descriptor.name === "portents_player_roll_resolve") return "redacted";
	switch (descriptor.command.type) {
		case "campaign.list":
		case "campaign.create":
			return "campaigns";
		case "campaign.metadata":
			return "campaign-metadata";
		case "campaign.context":
			return "context";
		case "campaign.playerView":
			return "player-view";
		case "campaign.agreement":
		case "campaign.journal":
		case "campaign.scene":
		case "campaign.setting":
		case "campaign.system":
		case "campaign.roll.request":
		case "campaign.roll.decline":
		case "campaign.roll.acknowledge":
		case "campaign.roll.visibility":
		case "sheet.visibility":
		case "sheet.setMain":
		case "sheet.setSection":
		case "sheet.appendSection":
			return "empty";
		case "journal.get":
			return "journal-entry";
		case "journal.search":
			return "journal-matches";
		case "campaign.clock":
			return "clock";
		case "campaign.world":
			return descriptor.name === "portents_world_append" ? "empty" : "text";
		case "campaign.open":
		case "campaign.brief":
		case "dice.odds":
		case "table.roll":
		case "oracle.answer":
		case "sheet.list":
		case "sheet.create":
		case "sheet.read":
		case "sheet.patchStatus":
		case "recall":
		case "guidance.get":
		case "ledger.verify":
			return "text";
		case "dice.roll":
		case "campaign.roll.resolve":
			return "roll";
		case "deck.draw":
		case "deck.pile":
			return "deck-state";
		case "deck.list":
		case "table.list":
			return "catalog";
		case "map.generate":
			return "map";
		case "map.moveActor":
			return "map-view";
		case "campaign.map.save":
		case "remember":
			return "remembered";
		default:
			assert.fail(`Missing result fixture for ${descriptor.command.type}`);
	}
};

function envelope(result: CommandResult, revision?: number): CommandResponse {
	return { version: 2, result, ...(revision === undefined ? {} : { revision }) };
}

function fixtureResponse(descriptor: PortentsMcpToolDescriptor): CommandResponse {
	const type = expectedResultType(descriptor);
	const args = argumentFixtures[descriptor.name];
	if (descriptor.command.type === "dice.roll") {
		const result = descriptor.name === "portents_roll" ? { ...rollResultFixture, ledger: [{ id: "r-1", kind: "roll" }] } : rollResultFixture;
		return envelope(result, Object.hasOwn(args, "expectedRevision") ? 0 : undefined);
	}
	const result = descriptor.name === "portents_player_roll_resolve" ? resultFixtures.redacted : resultFixtures[type];
	return envelope(result, Object.hasOwn(args, "expectedRevision") ? 0 : undefined);
}

function resultForRequest(input: unknown): CommandResponse {
	if (input === null || typeof input !== "object" || !("command" in input)) {
		return { version: 2, error: { code: "INVALID_INPUT", message: "Invalid command" } };
	}
	const commandValue = input.command;
	if (commandValue === null || typeof commandValue !== "object" || Array.isArray(commandValue)) {
		return { version: 2, error: { code: "INVALID_INPUT", message: "Invalid command" } };
	}
	const command = commandValue as Record<string, unknown>;
	let descriptor = PORTENTS_MCP_TOOLS.find((tool) => tool.command.type === command.type);
	if (command.type === "campaign.world" && command.body !== undefined) {
		descriptor = PORTENTS_MCP_TOOLS.find((tool) => tool.name === "portents_world_append");
	}
	if (command.type === "deck.draw") {
		descriptor = PORTENTS_MCP_TOOLS.find((tool) => tool.name === (command.campaignId === undefined ? "portents_unrecorded_deck" : "portents_deck"));
	}
	if (command.type === "table.roll") {
		descriptor = PORTENTS_MCP_TOOLS.find((tool) => tool.name === (command.campaignId === undefined ? "portents_unrecorded_table" : "portents_table"));
	}
	if (command.type === "oracle.answer") {
		descriptor = PORTENTS_MCP_TOOLS.find((tool) => tool.name === (command.campaignId === undefined ? "portents_unrecorded_oracle" : "portents_oracle"));
	}
	if (command.type === "deck.pile") {
		const pileTools = { status: "portents_deck_status", shuffle: "portents_deck_shuffle", recent: "portents_gm_deck_recent" } as const;
		const toolName = pileTools[command.operation as keyof typeof pileTools];
		descriptor = PORTENTS_MCP_TOOLS.find((tool) => tool.name === toolName);
	}
	if (!descriptor) return { version: 2, error: { code: "INVALID_INPUT", message: "Invalid command" } };
	if (command.type === "dice.roll") {
		if (command.campaignId !== undefined) {
			return envelope({ ...rollResultFixture, ledger: [{ id: "r-1", kind: "roll" }] }, 0);
		}
		const unrecordedRoll = PORTENTS_MCP_TOOLS.find((tool) => tool.name === "portents_unrecorded_roll")!;
		return fixtureResponse(unrecordedRoll);
	}
	return fixtureResponse(descriptor);
}

async function connectedClient(execute: (input: unknown) => Promise<CommandResponse>, protocolVersion = "2026-07-28") {
	const handler = createPortentsMcpHandler(() => execute, { resourceId: "http://localhost/mcp" });
	const responseHeaders: Headers[] = [];
	const responseBodies: string[] = [];
	const transport = new StreamableHTTPClientTransport(new URL("http://portents.test/mcp"), {
		fetch: async (input, init) => {
			const response = await handler.fetch(new Request(input, init));
			responseHeaders.push(response.headers);
			responseBodies.push(await response.clone().text());
			return response;
		},
	});
	const client = new Client(
		{ name: "portents-test", version: "1.0.0" },
		protocolVersion === "2026-07-28" ? { versionNegotiation: { mode: { pin: protocolVersion } } } : { supportedProtocolVersions: [protocolVersion] },
	);
	await client.connect(transport);
	return { client, handler, responseHeaders, responseBodies };
}

async function schemaAccepts(schema: unknown, value: unknown): Promise<boolean> {
	const standard = fromJsonSchema(schema as never) as {
		"~standard": { validate(input: unknown): Promise<{ issues?: readonly unknown[] }> | { issues?: readonly unknown[] } };
	};
	const validation = await standard["~standard"].validate(value);
	return !validation.issues;
}

function isTextBlock(value: unknown): value is { type: "text"; text: string } {
	return value !== null && typeof value === "object" && "type" in value && value.type === "text" && "text" in value && typeof value.text === "string";
}

function firstText(content: readonly unknown[]): string {
	const block = content.find(isTextBlock);
	assert.ok(block, "MCP result should include a text content block");
	return block.text;
}

const argumentsByName = (name: string) => structuredClone(argumentFixtures[name as PortentsMcpToolName]);

it("lists and serves only the configured App resource through the SDK", async () => {
	const { client, handler } = await connectedClient(async () => {
		throw new Error("Resource reads must not execute commands");
	});
	try {
		const { resources } = await client.listResources();
		assert.deepEqual(
			resources.map(({ uri, mimeType }) => [uri, mimeType]),
			[["ui://portents/bridge.html", "text/html;profile=mcp-app"]],
		);
		const response = await client.readResource({ uri: resources[0]!.uri });
		assert.equal(response.contents.length, 1);
		const resource = response.contents[0]!;
		assert.ok("text" in resource);
		assert.match(resource.text as string, /name="portents-resource" content="http:\/\/localhost\/mcp"/);
		assert.match(resource.text as string, /default-src 'none'/);
		assert.deepEqual(resource._meta, { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } } });
		await assert.rejects(client.readResource({ uri: "ui://portents/unknown.html" }), /Unknown App resource/);
	} finally {
		await client.close();
		await handler.close();
	}
	assert.throws(
		() =>
			createPortentsMcpHandler(
				() => async () => {
					throw new Error("Unexpected execution");
				},
				{ resourceId: "https://example.test/mcp?campaign=private" },
			),
		/canonical/,
	);
});

describe("Portents MCP protocol and schema correspondence", () => {
	it("rejects request metadata outside each descriptor schema before executing", async () => {
		let executions = 0;
		const { client, handler } = await connectedClient(async () => {
			executions++;
			return envelope({ type: "empty" });
		});
		try {
			const invalidCalls: Array<{ name: PortentsMcpToolName; arguments: Record<string, unknown> }> = [
				{ name: "portents_campaign_list", arguments: { expectedRevision: 0 } },
				{ name: "portents_campaign_list", arguments: { idempotencyKey: "key-1" } },
				{ name: "portents_campaign_create", arguments: { name: "New", system: "Test", expectedRevision: 0, idempotencyKey: "key-1" } },
				{ name: "portents_unrecorded_roll", arguments: { expression: "1d1", idempotencyKey: "key-1" } },
				{ name: "portents_unrecorded_roll", arguments: { expression: "1d1", expectedRevision: 0 } },
				{ name: "portents_roll", arguments: { ...argumentsByName("portents_roll"), idempotencyKey: "bad key" } },
			];
			for (const call of invalidCalls) {
				const result = await client.callTool(call);
				assert.equal(result.isError, true, `${call.name} should reject invalid metadata`);
			}
			assert.equal(executions, 0);
		} finally {
			await client.close();
			await handler.close();
		}
	});
	it("advertises closed, standards-valid schemas and executes every checked descriptor fixture", async () => {
		const requests: unknown[] = [];
		const { client, handler } = await connectedClient(async (input) => {
			requests.push(input);
			return resultForRequest(input);
		});
		try {
			const advertised = await client.listTools();
			assert.deepEqual(
				advertised.tools.map(({ name }) => name),
				PORTENTS_MCP_TOOLS.map(({ name }) => name),
			);
			assert.deepEqual(
				Object.keys(PORTENTS_MCP_COMMAND_COVERAGE).sort(),
				[
					"campaign.open",
					"campaign.load",
					"campaign.close",
					"campaign.brief",
					"campaign.metadata",
					"campaign.agreement",
					"campaign.journal",
					"campaign.scene",
					"campaign.world",
					"campaign.setting",
					"campaign.system",
					"campaign.clock",
					"campaign.list",
					"campaign.create",
					"campaign.roll.request",
					"campaign.roll.resolve",
					"campaign.roll.visibility",
					"campaign.roll.acknowledge",
					"campaign.roll.decline",
					"campaign.context",
					"campaign.playerView",
					"campaign.map.save",
					"dice.roll",
					"dice.odds",
					"deck.list",
					"deck.draw",
					"deck.pile",
					"table.list",
					"table.roll",
					"oracle.answer",
					"map.generate",
					"map.moveActor",
					"sheet.list",
					"sheet.create",
					"sheet.visibility",
					"sheet.setMain",
					"sheet.read",
					"sheet.patchStatus",
					"sheet.setSection",
					"sheet.appendSection",
					"recall",
					"remember",
					"guidance.get",
					"journal.search",
					"journal.get",
					"ledger.verify",
				].sort(),
			);
			assert.equal(Object.keys(PORTENTS_MCP_COMMAND_COVERAGE).length, 46);
			for (const [type, mapping] of Object.entries(PORTENTS_MCP_COMMAND_COVERAGE)) {
				const descriptorNames = PORTENTS_MCP_TOOLS.filter((tool) => tool.command.type === type)
					.map((tool) => tool.name)
					.sort();
				if (mapping === "local-session-only") {
					assert.deepEqual(descriptorNames, [], `${type} is intentionally local-session-only`);
				} else {
					assert.deepEqual(mapping.split("+").sort(), descriptorNames, `${type} coverage matches its descriptor mappings`);
				}
			}
			assert.equal(Object.keys(argumentFixtures).length, PORTENTS_MCP_TOOLS.length);
			const rollSchema = PORTENTS_MCP_TOOLS.find((tool) => tool.name === "portents_roll")!.inputSchema;
			const recordedRoll = argumentFixtures.portents_roll;
			assert.equal(await schemaAccepts(rollSchema, { ...recordedRoll, expectedRevision: Number.MAX_SAFE_INTEGER }), true);
			assert.equal(await schemaAccepts(rollSchema, { ...recordedRoll, expectedRevision: Number.MAX_SAFE_INTEGER + 1 }), false);
			assert.equal(await schemaAccepts(rollSchema, { ...recordedRoll, idempotencyKey: "x".repeat(129) }), false);
			const mapMoveSchema = PORTENTS_MCP_TOOLS.find((tool) => tool.name === "portents_map_move")!.inputSchema;
			assert.equal(await schemaAccepts(mapMoveSchema, { ...argumentFixtures.portents_map_move, tile: { ...tile, art: [1] } }), false);
			assert.equal(await schemaAccepts(mapMoveSchema, { ...argumentFixtures.portents_map_move, x: Number.MAX_SAFE_INTEGER }), true);
			assert.equal(await schemaAccepts(mapMoveSchema, { ...argumentFixtures.portents_map_move, x: Number.MAX_SAFE_INTEGER + 1 }), false);
			assert.equal(await schemaAccepts(mapMoveSchema, { ...argumentFixtures.portents_map_move, x: 0.5 }), false);
			const mapGenerateSchema = PORTENTS_MCP_TOOLS.find((tool) => tool.name === "portents_unrecorded_map")!.inputSchema;
			assert.equal(await schemaAccepts(mapGenerateSchema, { rooms: Number.MAX_SAFE_INTEGER, seed: "fixture" }), true);
			assert.equal(await schemaAccepts(mapGenerateSchema, { rooms: Number.MAX_SAFE_INTEGER + 1, seed: "fixture" }), false);
			const oracleSchema = PORTENTS_MCP_TOOLS.find((tool) => tool.name === "portents_unrecorded_oracle")!.inputSchema;
			assert.equal(await schemaAccepts(oracleSchema, { kind: "unsupported" }), false);
			const recordedOutputSchema = PORTENTS_MCP_TOOLS.find((tool) => tool.name === "portents_roll")!.outputSchema;
			assert.equal(await schemaAccepts(recordedOutputSchema, { version: 2, error: { code: "NOT_FOUND", message: "Unavailable" } }), true);
			assert.equal(
				await schemaAccepts(recordedOutputSchema, { version: 2, result: resultFixtures.roll, error: { code: "NOT_FOUND", message: "Unavailable" } }),
				false,
			);
			assert.equal(await schemaAccepts(recordedOutputSchema, { version: 2, result: resultFixtures.roll, revision: Number.MAX_SAFE_INTEGER + 1 }), false);
			assert.equal(await schemaAccepts(recordedOutputSchema, { version: 2, result: resultFixtures.roll, revision: Number.MAX_SAFE_INTEGER }), true);
			const createSchema = PORTENTS_MCP_TOOLS.find((tool) => tool.name === "portents_campaign_create")!.inputSchema;
			assert.equal(await schemaAccepts(createSchema, { name: "Fixture", system: "generic" }), false);
			assert.equal(await schemaAccepts(createSchema, { name: "Fixture", system: "generic", idempotencyKey: "fixture", expectedRevision: 0 }), false);
			assert.equal(await schemaAccepts(rollSchema, { ...recordedRoll, expectedRevision: undefined }), false);
			assert.equal(await schemaAccepts(rollSchema, { ...recordedRoll, idempotencyKey: undefined }), false);
			const rememberSchema = PORTENTS_MCP_TOOLS.find((tool) => tool.name === "portents_remember")!.inputSchema;
			assert.equal(
				await schemaAccepts(rememberSchema, {
					...argumentFixtures.portents_remember,
					resource: { kind: "note", name: "Fixture", body: "Text", audience: ["participant/hero"] },
				}),
				true,
			);
			assert.equal(
				await schemaAccepts(rememberSchema, {
					...argumentFixtures.portents_remember,
					resource: { kind: "note", name: "Fixture", body: "Text", audience: ["player"] },
				}),
				false,
			);
			const basePlayerView = resultFixtures["player-view"];
			if (basePlayerView.type !== "player-view") throw new Error("Expected player-view fixture");
			const fractionalView = {
				...basePlayerView,
				maps: basePlayerView.maps.map((playerMap) => ({
					...playerMap,
					actors: playerMap.actors.map((actor) => ({ ...actor, sightRadius: 1.5 })),
				})),
			};
			assert.equal(await schemaAccepts(PORTENTS_MCP_TOOLS.find((tool) => tool.name === "portents_player_view")!.outputSchema, envelope(fractionalView)), true);
			assert.equal(await schemaAccepts(recordedOutputSchema, envelope(resultFixtures.roll)), true);
			const unrecordedRollSchema = PORTENTS_MCP_TOOLS.find((tool) => tool.name === "portents_unrecorded_roll")!.inputSchema;
			assert.equal(await schemaAccepts(unrecordedRollSchema, { expression: "1d1", expectedRevision: 0 }), false);
			for (const [index, descriptor] of PORTENTS_MCP_TOOLS.entries()) {
				const tool = advertised.tools[index]!;
				assert.equal(tool.name, descriptor.name);
				assert.equal(tool.description, descriptor.description);
				assert.deepEqual(tool.inputSchema, descriptor.inputSchema);
				assert.deepEqual(tool.outputSchema, descriptor.outputSchema);
				assert.deepEqual(tool.annotations, descriptor.annotations);
				assert.equal(
					await schemaAccepts(tool.inputSchema, argumentFixtures[descriptor.name]),
					true,
					`${descriptor.name} fixture must satisfy advertised input schema`,
				);
				assert.equal(
					await schemaAccepts(tool.inputSchema, { ...argumentFixtures[descriptor.name], unexpected: true }),
					false,
					`${descriptor.name} input must be closed`,
				);
				assert.equal(
					await schemaAccepts(tool.outputSchema, { version: 2, error: { code: "NOT_FOUND", message: "Unavailable" } }),
					true,
					`${descriptor.name} output schema accepts canonical errors`,
				);
				assert.equal(
					await schemaAccepts(tool.outputSchema, { ...fixtureResponse(descriptor), unexpected: true }),
					false,
					`${descriptor.name} envelope is closed`,
				);
				const resultType = expectedResultType(descriptor);
				const expected = fixtureResponse(descriptor);
				assert.equal(await schemaAccepts(tool.outputSchema, expected), true, `${descriptor.name} output fixture must satisfy advertised output schema`);
				assert.equal(
					await schemaAccepts(tool.outputSchema, { ...expected, result: { ...resultFixtures[resultType], unexpected: true } }),
					false,
					`${descriptor.name} result must be closed`,
				);
				const call = await client.callTool({ name: descriptor.name, arguments: argumentsByName(descriptor.name) });
				assert.equal(call.isError, undefined, `${descriptor.name} should produce successful result`);
				assert.deepEqual(call.structuredContent, expected);
				const textParts = [
					...(descriptor.exposure === "gm" ? [GM_RESULT_WARNING] : []),
					...(descriptor.name === "portents_ask_roll" ? [PENDING_ROLL_MESSAGE] : []),
					JSON.stringify(expected),
				];
				assert.equal(firstText(call.content), textParts.join("\n"));
				const mapped = parseCommandRequest(requests.at(-1));
				assert.equal(mapped.version, 2);
				assert.equal(mapped.expectedRevision, argumentFixtures[descriptor.name].expectedRevision);
				assert.equal(mapped.idempotencyKey, argumentFixtures[descriptor.name].idempotencyKey);
				assert.deepEqual(mapped.command, {
					...descriptor.command.fixed,
					type: descriptor.command.type,
					...Object.fromEntries(
						descriptor.inputFields.flatMap((field) =>
							Object.hasOwn(argumentFixtures[descriptor.name], field) ? [[field, argumentFixtures[descriptor.name][field]]] : [],
						),
					),
				});
				assert.equal(mapped.projection, descriptor.projection);
				assert.deepEqual(parseCommandResponseForRequest(mapped, expected), expected);
			}
			const executedCount = requests.length;
			const missingRequired = await client.callTool({ name: "portents_unrecorded_roll", arguments: {} });
			assert.equal(missingRequired.isError, true);
			assert.equal(requests.length, executedCount, "missing required input must not execute a fallback command");
			const invalidRevision = await client.callTool({
				name: "portents_roll",
				arguments: { ...argumentFixtures.portents_roll, expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
			});
			assert.equal(invalidRevision.isError, true);
			const invalidKey = await client.callTool({
				name: "portents_roll",
				arguments: { ...argumentFixtures.portents_roll, idempotencyKey: "" },
			});
			assert.equal(invalidKey.isError, true);
			const missingRecordedCampaign = await client.callTool({
				name: "portents_roll",
				arguments: { expression: "1d1", expectedRevision: 0, idempotencyKey: "missing-campaign" },
			});
			assert.equal(missingRecordedCampaign.isError, true);
			const missingWriteBody = await client.callTool({
				name: "portents_world_append",
				arguments: { campaignId, section: "NPCs", expectedRevision: 0, idempotencyKey: "missing-body" },
			});
			assert.equal(missingWriteBody.isError, true);
			const hiddenArguments = await client.callTool({
				name: "portents_player_view",
				arguments: { campaignId, principal: "forged-owner", audience: "gm" },
			});
			assert.equal(hiddenArguments.isError, true);
			assert.equal(requests.length, executedCount);
			assert.equal(JSON.stringify(hiddenArguments).includes("forged-owner"), false);
		} finally {
			await client.close();
			await handler.close();
		}
	});

	it("serves modern and pinned 2025-era SDK clients without session state", async () => {
		for (const protocolVersion of ["2026-07-28", "2025-06-18", "2025-11-25"]) {
			const { client, handler, responseHeaders, responseBodies } = await connectedClient(async (input) => resultForRequest(input), protocolVersion);
			try {
				const advertised = await client.listTools();
				assert.deepEqual(
					advertised.tools.map(({ name }) => name),
					PORTENTS_MCP_TOOLS.map(({ name }) => name),
				);
				const call = await client.callTool({ name: "portents_campaign_list", arguments: {} }).catch((error: unknown) => {
					throw new Error(`Protocol ${protocolVersion} call failed; wire response: ${responseBodies.at(-1)}`, { cause: error });
				});
				assert.deepEqual(call.structuredContent, envelope(resultFixtures.campaigns));
				assert.equal(
					responseHeaders.some((headers) => headers.has("mcp-session-id")),
					false,
				);
			} finally {
				await client.close();
				await handler.close();
			}
		}
	});
	it("accepts both roll and redacted player-resolve envelopes on real calls", async () => {
		let includeRoll = true;
		const { client, handler } = await connectedClient(async () =>
			envelope(includeRoll ? { ...rollResultFixture, ledger: [{ id: "r-1", kind: "roll" }] } : resultFixtures.redacted, 1),
		);
		try {
			const descriptor = PORTENTS_MCP_TOOLS.find((tool) => tool.name === "portents_player_roll_resolve")!;
			const schema = descriptor.outputSchema;
			const roll = await client.callTool({ name: descriptor.name, arguments: argumentsByName(descriptor.name) });
			assert.equal(roll.isError, undefined);
			assert.equal(await schemaAccepts(schema, roll.structuredContent), true);
			assert.deepEqual(roll.structuredContent, envelope({ ...rollResultFixture, ledger: [{ id: "r-1", kind: "roll" }] }, 1));
			includeRoll = false;
			const redacted = await client.callTool({ name: descriptor.name, arguments: argumentsByName(descriptor.name) });
			assert.equal(redacted.isError, undefined);
			assert.equal(await schemaAccepts(schema, redacted.structuredContent), true);
			assert.deepEqual(redacted.structuredContent, envelope(resultFixtures.redacted, 1));
		} finally {
			await client.close();
			await handler.close();
		}
	});

	it("validates every canonical result variant and the canonical error alternative", async () => {
		assert.deepEqual(Object.keys(resultFixtures).sort(), Object.keys(commandResultSchemas).sort());
		for (const [type, result] of Object.entries(resultFixtures)) {
			assert.equal(await schemaAccepts(commandResultSchemas[type as CommandResult["type"]], result), true, `${type} canonical result fixture`);
			assert.equal(
				await schemaAccepts(commandResultSchemas[type as CommandResult["type"]], { ...result, unexpected: true }),
				false,
				`${type} rejects unknown fields`,
			);
		}
		assert.equal(await schemaAccepts(commandErrorSchema, { version: 2, error: { code: "NOT_FOUND", message: "Unavailable" } }), true);
		assert.equal(await schemaAccepts(commandErrorSchema, { version: 2, error: { code: "NOT_FOUND", message: "Unavailable", secret: "hidden" } }), false);
		assert.equal(await schemaAccepts(commandErrorSchema, { version: 2, error: { code: "NOT_A_CODE", message: "Bad" } }), false);
		const playerViewRequest = parseCommandRequest({
			version: 2,
			command: { type: "campaign.playerView", campaignId },
			projection: "player",
		});
		assert.throws(() => parseCommandResponseForRequest(playerViewRequest, envelope(resultFixtures.text)));
		const ordinaryRequest = parseCommandRequest({ version: 2, command: { type: "campaign.list" } });
		assert.throws(() => parseCommandResponseForRequest(ordinaryRequest, envelope(resultFixtures.redacted)));
		const playerResolveRequest = parseCommandRequest({
			version: 2,
			command: { type: "campaign.roll.resolve", campaignId, requestId: "request-1" },
			projection: "player",
		});
		assert.deepEqual(parseCommandResponseForRequest(playerResolveRequest, envelope(resultFixtures.redacted)), envelope(resultFixtures.redacted));
		const playerView = resultFixtures["player-view"];
		if (playerView.type !== "player-view") throw new Error("Player-view fixture must use the player-view result variant");
		assert.equal(
			await schemaAccepts(commandResultSchemas["player-view"], {
				...playerView,
				maps: [{ ...playerView.maps[0]!, tile: { ...tile, art: [1] } }],
			}),
			false,
		);
	});

	it("keeps descriptor classification, warnings, player projection, and error sanitization in real calls", async () => {
		const observed: unknown[] = [];
		const { client, handler } = await connectedClient(async (input) => {
			observed.push(input);
			const request = parseCommandRequest(input);
			if (request.command.type === "campaign.playerView") return envelope(resultFixtures["player-view"]);
			if (request.command.type === "campaign.roll.resolve") return envelope(resultFixtures.redacted);
			if (request.command.type === "campaign.roll.request") return envelope(resultFixtures.empty, 0);
			if (request.command.type === "dice.roll") {
				return envelope(
					{
						...rollResultFixture,
						ledger: request.command.campaignId ? [{ id: "r-1", kind: "roll" }] : [],
					},
					request.command.campaignId ? 0 : undefined,
				);
			}
			return { version: 2, error: { code: "NOT_FOUND", message: "Unavailable", details: { hidden: "GM-SECRET-SENTINEL" } } };
		});
		try {
			const advertised = await client.listTools();
			for (const descriptor of PORTENTS_MCP_TOOLS) {
				const tool = advertised.tools.find((candidate) => candidate.name === descriptor.name)!;
				assert.deepEqual(tool._meta, {
					ui: { visibility: descriptor.visibility, ...(descriptor.display ? { resourceUri: "ui://portents/bridge.html" } : {}) },
				});
				if (descriptor.exposure === "gm") assert.ok(descriptor.description.startsWith(GM_RESULT_WARNING));
			}
			for (const name of ["portents_roll", "portents_unrecorded_roll"] as const) {
				const descriptor = PORTENTS_MCP_TOOLS.find((item) => item.name === name)!;
				const response = await client.callTool({ name, arguments: argumentsByName(name) });
				assert.equal(response.isError, undefined);
				assert.ok(firstText(response.content).startsWith(GM_RESULT_WARNING));
				assert.deepEqual(response.structuredContent, fixtureResponse(descriptor));
				assert.equal(descriptor.exposure, "gm");
			}
			const playerView = await client.callTool({ name: "portents_player_view", arguments: argumentsByName("portents_player_view") });
			assert.deepEqual(playerView.structuredContent, envelope(resultFixtures["player-view"]));
			assert.equal(JSON.stringify(playerView).includes("GM-SECRET-SENTINEL"), false);
			const playerResolve = await client.callTool({ name: "portents_player_roll_resolve", arguments: argumentsByName("portents_player_roll_resolve") });
			assert.deepEqual(playerResolve.structuredContent, envelope(resultFixtures.redacted));
			assert.equal(JSON.stringify(playerResolve).includes("GM-SECRET-SENTINEL"), false);
			const playerDecline = await client.callTool({ name: "portents_player_roll_decline", arguments: argumentsByName("portents_player_roll_decline") });
			assert.equal(playerDecline.isError, true);
			assert.deepEqual(playerDecline.structuredContent, { version: 2, error: { code: "NOT_FOUND", message: "The requested resource is unavailable" } });
			assert.equal(JSON.stringify(playerDecline).includes("GM-SECRET-SENTINEL"), false);
			assert.equal(firstText(playerDecline.content), JSON.stringify(playerDecline.structuredContent));
			const gmFailure = await client.callTool({ name: "portents_gm_metadata", arguments: argumentsByName("portents_gm_metadata") });
			assert.equal(gmFailure.isError, true);
			assert.ok(firstText(gmFailure.content).startsWith(GM_RESULT_WARNING));
			assert.equal(firstText(gmFailure.content), `${GM_RESULT_WARNING}\n${JSON.stringify(gmFailure.structuredContent)}`);
			assert.deepEqual(gmFailure.structuredContent, {
				version: 2,
				error: { code: "NOT_FOUND", message: "Unavailable", details: { hidden: "GM-SECRET-SENTINEL" } },
			});
			assert.equal(
				observed.some((item) => JSON.stringify(item).includes("GM-SECRET-SENTINEL")),
				false,
			);
			for (const name of [
				"portents_player_view",
				"portents_ask_roll",
				"portents_player_roll_resolve",
				"portents_player_roll_decline",
				"portents_player_roll_acknowledge",
			] as const) {
				const tool = PORTENTS_MCP_TOOLS.find((item) => item.name === name)!;
				assert.equal(tool.projection, "player");
			}
			const ask = PORTENTS_MCP_TOOLS.find((item) => item.name === "portents_ask_roll")!;
			assert.deepEqual(ask.visibility, ["model", "app"]);
			const askResponse = await client.callTool({ name: ask.name, arguments: argumentsByName(ask.name) });
			assert.ok(firstText(askResponse.content).includes(PENDING_ROLL_MESSAGE));
			const invalidPlayer = await client.callTool({ name: "portents_player_view", arguments: { campaignId, projection: "gm", audience: "gm" } });
			assert.equal(invalidPlayer.isError, true);
			assert.equal(
				observed.some((item) => JSON.stringify(item).includes('"projection":"gm"')),
				false,
			);
			assert.equal(JSON.stringify(invalidPlayer).includes("GM-SECRET-SENTINEL"), false);
		} finally {
			await client.close();
			await handler.close();
		}
	});
});
