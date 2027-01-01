import type { CommandResult, ProtocolErrorCode } from "@portents/client/protocol";

/** JSON Schema data accepted by the low-level MCP SDK's raw schemas. */
export interface JsonSchema {
	readonly [key: string]: unknown;
}

const str = { type: "string" } as const;
const num = { type: "number" } as const;
const nnInt = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const strings = { type: "array", items: str } as const;
const numbers = { type: "array", items: num } as const;
const scalar: JsonSchema = { anyOf: [str, num, { type: "boolean" }, { type: "null" }] };
const ledgerRef: JsonSchema = obj({ id: str, kind: str }, ["id", "kind"]);
const ledgerRefs: JsonSchema = { type: "array", items: ledgerRef };
const rollPayload: JsonSchema = obj({ lines: strings, totals: numbers, ledger: ledgerRefs }, ["lines", "totals", "ledger"]);
const scalarRecord: JsonSchema = { type: "object", additionalProperties: scalar };
const stringRecord: JsonSchema = { type: "object", additionalProperties: str };
function obj(properties: Record<string, JsonSchema>, required: readonly string[], extras = false): JsonSchema {
	return { type: "object", properties, required, additionalProperties: extras };
}
function variant(type: string, properties: Record<string, JsonSchema>, required: readonly string[]): JsonSchema {
	return obj({ type: { const: type }, ...properties }, ["type", ...required]);
}

const tile = obj({ id: str, name: str, tags: strings, note: str, art: strings }, ["id", "name", "art"]);
const actor = obj(
	{
		id: str,
		name: str,
		x: num,
		y: num,
		kind: { enum: ["pc", "ally", "neutral", "foe", "object"] },
		glyph: str,
		colour: str,
		sees: { type: "boolean" },
		sightRadius: { type: "number", minimum: 0 },
	},
	["id", "name", "x", "y", "kind"],
);
const playerFeature = obj({ id: str, name: str, x: num, y: num, body: str }, ["id", "name", "x", "y", "body"]);
const playerMap = obj(
	{
		id: str,
		name: str,
		tile,
		discovered: { type: "array", items: nnInt },
		explored: { type: "array", items: nnInt },
		visible: { type: "array", items: nnInt },
		actors: { type: "array", items: actor },
		features: { type: "array", items: playerFeature },
	},
	["id", "name", "tile", "discovered", "explored", "visible", "actors", "features"],
);
const playerRoll = obj(
	{
		requestId: str,
		expression: str,
		reason: str,
		dc: num,
		status: { enum: ["pending", "completed", "acknowledged"] },
		result: rollPayload,
	},
	["requestId", "expression", "reason", "status"],
);
const contextCampaign = obj(
	{
		name: str,
		system: str,
		systemLine: str,
		edition: str,
		settingId: str,
		activeCharacter: str,
		sessions: nnInt,
		rolls: nnInt,
		draws: nnInt,
	},
	["name", "system", "systemLine"],
);
const contextRollAction = obj(
	{
		requestId: str,
		expression: str,
		reason: str,
		dc: num,
		status: { enum: ["pending", "completed", "acknowledged"] },
		result: rollPayload,
	},
	["requestId", "expression", "reason", "status"],
);
const contextPendingRoll = obj(
	{
		id: str,
		expression: str,
		reason: str,
		dc: num,
		kind: str,
		actor: str,
		requestedAt: str,
		result: rollPayload,
	},
	["expression", "reason", "requestedAt"],
);
const playerResource = obj({ id: str, kind: str, name: str, body: str }, ["id", "kind", "name", "body"]);
const playerClock = obj({ name: str, filled: num, segments: num, note: str }, ["name", "filled", "segments"]);
const scene = obj({ summary: str, location: str, time: str, tension: str }, ["summary"]);

/** Schemas for every discriminant in the canonical CommandResult union. */
export const commandResultSchemas: Readonly<Record<CommandResult["type"], JsonSchema>> = {
	"journal-entry": variant("journal-entry", { id: str, heading: str, body: str, audience: { enum: ["gm", "all"] } }, ["id", "heading", "body", "audience"]),
	"journal-matches": variant(
		"journal-matches",
		{
			matches: {
				type: "array",
				maxItems: 20,
				items: obj({ id: str, heading: { ...str, maxLength: 120 }, snippet: { ...str, maxLength: 240 } }, ["id", "heading", "snippet"]),
			},
			nextBefore: str,
		},
		["matches"],
	),
	text: variant("text", { text: str, ledger: ledgerRefs }, ["text"]),
	"campaign-metadata": variant(
		"campaign-metadata",
		{
			campaign: obj(
				{
					name: str,
					system: str,
					systemLine: str,
					edition: str,
					settingId: str,
					activeCharacter: str,
					sessions: nnInt,
					rolls: nnInt,
					draws: nnInt,
				},
				["name", "system", "systemLine", "sessions", "rolls", "draws"],
			),
		},
		["campaign"],
	),
	roll: variant("roll", { lines: strings, totals: numbers, ledger: ledgerRefs }, ["lines", "totals", "ledger"]),
	"deck-state": variant(
		"deck-state",
		{
			deckId: str,
			total: nnInt,
			remaining: nnInt,
			discarded: nnInt,
			shuffledAt: str,
			cards: strings,
			reshuffled: { type: "boolean" },
			ledger: ledgerRefs,
		},
		["deckId", "total", "remaining", "discarded"],
	),
	map: variant("map", { ascii: str, svg: str, seed: str }, ["ascii", "svg", "seed"]),
	"map-view": variant(
		"map-view",
		{
			tile,
			actors: { type: "array", items: actor },
			explored: { type: "array", items: nnInt },
			visible: { type: "array", items: nnInt },
			sightRadius: nnInt,
		},
		["tile", "actors", "explored", "visible"],
	),
	campaigns: variant("campaigns", { campaigns: { type: "array", items: obj({ id: str, name: str, system: str }, ["id", "name"]) } }, ["campaigns"]),
	catalog: variant("catalog", { ids: strings }, ["ids"]),
	clock: variant("clock", { name: str, filled: num, segments: num, note: str }, ["name", "filled", "segments"]),
	remembered: variant("remembered", { id: str, name: str, path: str, ledger: ledgerRef }, ["id", "name", "path"]),
	context: variant(
		"context",
		{
			campaign: contextCampaign,
			audience: { enum: ["gm", "player"] },
			scene: stringRecord,
			characters: { type: "array", items: obj({ name: str, status: scalarRecord, sheet: str }, ["name", "status"]) },
			clocks: {
				type: "array",
				items: { type: "object", properties: { name: str, filled: num, segments: num }, required: ["name", "filled", "segments"], additionalProperties: false },
			},
			pendingRoll: contextPendingRoll,
			rollAction: contextRollAction,
			agreements: str,
			activeGoals: str,
			timeline: str,
			corrections: str,
			decisions: str,
			encounters: str,
			recentJournal: str,
			recentLedger: { type: "array", items: obj({ id: str, kind: str, result: str, reason: str }, ["id", "kind"]) },
			resources: { type: "array", items: obj({ id: str, kind: str, name: str, body: str }, ["id", "kind", "name", "body"]) },
		},
		["campaign", "audience", "characters", "clocks", "recentLedger", "resources"],
	),
	empty: variant("empty", {}, []),
	"player-view": variant(
		"player-view",
		{
			campaign: obj({ name: str, system: str }, ["name", "system"]),
			characters: {
				type: "array",
				items: obj({ name: str, concept: str, status: scalarRecord, abilities: scalarRecord, sheet: str }, ["name", "status", "abilities"]),
			},
			scene,
			clocks: { type: "array", items: playerClock },
			journal: { type: "array", items: obj({ heading: str, body: str }, ["heading", "body"]) },
			resources: { type: "array", items: playerResource },
			maps: { type: "array", items: playerMap },
			rolls: { type: "array", items: playerRoll },
		},
		["campaign", "characters", "clocks", "journal", "resources", "maps", "rolls"],
	),
	redacted: variant("redacted", {}, []),
};

const errorCodes: readonly ProtocolErrorCode[] = [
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
];
export const commandErrorSchema: JsonSchema = obj(
	{
		version: { const: 2 },
		error: obj({ code: { enum: errorCodes }, message: str, details: { type: "object", additionalProperties: true } }, ["code", "message"]),
		revision: nnInt,
	},
	["version", "error"],
);

/** Envelope contract for a tool's possible successful result variants and canonical protocol errors. */
export function commandOutputSchema(resultTypes: readonly CommandResult["type"][]): JsonSchema {
	return {
		type: "object",
		oneOf: [
			{
				...obj(
					{
						version: { const: 2 },
						result: { oneOf: resultTypes.map((type) => commandResultSchemas[type]) },
						revision: nnInt,
					},
					["version", "result"],
				),
			},
			commandErrorSchema,
		],
	};
}

export const buildCommandResponseSchema = commandOutputSchema;
