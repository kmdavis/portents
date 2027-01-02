import { AGREEMENT_SECTIONS, GOAL_STATES } from "@portents/client/protocol";
import type { Command, CommandResult } from "@portents/client";
import { commandOutputSchema, type JsonSchema } from "./result-schemas.ts";

export type PortentsMcpToolName =
	| "portents_campaign_list"
	| "portents_open_campaign_picker"
	| "portents_open_player_view"
	| "portents_campaign_create"
	| "portents_campaign_open"
	| "portents_gm_metadata"
	| "portents_gm_brief"
	| "portents_gm_context"
	| "portents_player_view"
	| "portents_gm_agreement"
	| "portents_journal"
	| "portents_scene"
	| "portents_setting"
	| "portents_system"
	| "portents_clock"
	| "portents_gm_world"
	| "portents_world_append"
	| "portents_roll"
	| "portents_unrecorded_roll"
	| "portents_odds"
	| "portents_decks"
	| "portents_tables"
	| "portents_deck"
	| "portents_unrecorded_deck"
	| "portents_deck_status"
	| "portents_deck_shuffle"
	| "portents_gm_deck_recent"
	| "portents_table"
	| "portents_unrecorded_table"
	| "portents_oracle"
	| "portents_unrecorded_oracle"
	| "portents_unrecorded_map"
	| "portents_map_move"
	| "portents_map_save"
	| "portents_gm_sheet_list"
	| "portents_gm_sheet_read"
	| "portents_sheet_create"
	| "portents_sheet_visibility"
	| "portents_sheet_main"
	| "portents_sheet_status"
	| "portents_sheet_section_set"
	| "portents_sheet_section_append"
	| "portents_gm_journal_search"
	| "portents_gm_journal_get"
	| "portents_gm_recall"
	| "portents_remember"
	| "portents_guidance"
	| "portents_gm_verify_roll"
	| "portents_ask_roll"
	| "portents_player_roll_resolve"
	| "portents_player_roll_decline"
	| "portents_player_roll_acknowledge"
	| "portents_gm_roll_visibility";

export interface PortentsMcpToolDescriptor {
	readonly name: PortentsMcpToolName;
	readonly description: string;
	readonly inputSchema: JsonSchema;
	readonly outputSchema: JsonSchema;
	readonly command: { readonly type: Command["type"]; readonly fixed?: Readonly<Record<string, unknown>> };
	/** Argument properties copied verbatim to command; request metadata is extracted separately. */
	readonly inputFields: readonly string[];
	readonly exposure: "gm" | "player" | "neutral";
	readonly visibility: readonly ("model" | "app")[];
	readonly annotations: {
		readonly readOnlyHint: boolean;
		readonly destructiveHint: boolean;
		readonly idempotentHint: boolean;
		readonly openWorldHint: false;
	};
	readonly projection?: "player";
	readonly display?: "picker" | "overview";
}

const s = (description?: string): JsonSchema => ({ type: "string", ...(description ? { description } : {}) });
const n = (description?: string): JsonSchema => ({ type: "number", ...(description ? { description } : {}) });
const integer = (minimum?: number): JsonSchema => ({ type: "integer", maximum: Number.MAX_SAFE_INTEGER, ...(minimum === undefined ? {} : { minimum }) });
const bool: JsonSchema = { type: "boolean" };
const enumString = (values: readonly string[]): JsonSchema => ({ type: "string", enum: values });
const stringRecord: JsonSchema = { type: "object", additionalProperties: { type: "string" } };
const scalar: JsonSchema = { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }] };
const closed = (properties: Record<string, JsonSchema>, required: readonly string[] = []): JsonSchema => ({
	type: "object",
	properties,
	required: [...required],
	additionalProperties: false,
});
const actor: JsonSchema = closed(
	{
		id: s(),
		name: s(),
		x: integer(Number.MIN_SAFE_INTEGER),
		y: integer(Number.MIN_SAFE_INTEGER),
		kind: enumString(["pc", "ally", "neutral", "foe", "object"]),
		glyph: s(),
		colour: s(),
		sees: bool,
		sightRadius: { ...n(), minimum: 0 },
	},
	["id", "name", "x", "y", "kind"],
);
const tile: JsonSchema = closed({ id: s(), name: s(), tags: { type: "array", items: s() }, note: s(), art: { type: "array", items: s() } }, [
	"id",
	"name",
	"art",
]);
const feature: JsonSchema = closed(
	{
		id: { type: "string", minLength: 1 },
		name: { type: "string", minLength: 1 },
		x: integer(Number.MIN_SAFE_INTEGER),
		y: integer(Number.MIN_SAFE_INTEGER),
		body: s(),
		audience: enumString(["gm", "all"]),
	},
	["id", "name", "x", "y", "body"],
);
const map: JsonSchema = closed(
	{
		ascii: s(),
		svg: s(),
		seed: s(),
		audience: enumString(["gm", "all"]),
		explored: { type: "array", items: integer(0) },
		actors: { type: "array", items: actor },
		sightRadius: { ...n(), minimum: 0 },
		features: { type: "array", items: feature },
	},
	["ascii", "svg", "seed"],
);
const resource: JsonSchema = closed({
	supersedes: s("Resource ID updated by this campaign account. Set metadata.certainty to confirmed, rumor or possibility."),
	path: s(),
	id: s(),
	kind: s(),
	name: s(),
	body: s(),
	aliases: { type: "array", items: s() },
	tags: { type: "array", items: s() },
	links: { type: "array", items: s() },
	audience: { type: "array", items: { anyOf: [enumString(["all", "gm"]), { type: "string", pattern: "^participant/[a-z0-9]+(?:[._-][a-z0-9]+)*$" }] } },
	metadata: {
		type: "object",
		propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_ -]*$" },
		additionalProperties: { anyOf: [scalar, { type: "array", items: scalar }, { type: "object", additionalProperties: scalar }] },
	},
});
const fields = {
	campaignId: s(),
	name: s(),
	system: s(),
	premise: s(),
	tone: s(),
	safety: s(),
	settingId: s(),
	heading: s(),
	body: s(),
	summary: s(),
	location: s(),
	time: s(),
	tension: s(),
	setting: s(),
	filled: n(),
	day: integer(0),
	clearDeadline: { type: "boolean" },
	dueDay: integer(0),
	clearSource: { type: "boolean" },
	sourceId: s("Linked fact ID for correction review"),
	close: { type: "string", enum: ["resolved", "retired"] },
	outcome: s(),
	segments: integer(1),
	section: s(),
	expression: { type: "string", minLength: 1 },
	dc: n(),
	reason: s(),
	kind: s(),
	actor: { type: "string", pattern: "\\S" },
	requestId: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" },
	deckId: s(),
	count: integer(1),
	tableId: s(),
	question: s(),
	likelihood: enumString(["certain", "very likely", "likely", "even", "unlikely", "very unlikely", "impossible"]),
	modifier: n(),
	rooms: integer(1),
	seed: s(),
	tile,
	actors: { type: "array", items: actor },
	explored: { type: "array", items: integer(0) },
	sightRadius: { ...n(), minimum: 0 },
	actorId: s(),
	x: integer(Number.MIN_SAFE_INTEGER),
	y: integer(Number.MIN_SAFE_INTEGER),
	character: s(),
	main: bool,
	concept: s(),
	status: stringRecord,
	abilities: stringRecord,
	audience: enumString(["gm", "all", "player"]),
	id: s(),
	before: s(),
	query: s(),
	limit: integer(1),
	updateOffset: integer(0),
	reviewOffset: integer(0),
	goalState: enumString(GOAL_STATES),
	offset: integer(0),
	topic: s(),
	resource,
	map,
} satisfies Record<string, JsonSchema>;
const fieldSchema = (spec: Spec, field: string): JsonSchema => {
	if (field === "section" && spec.type === "campaign.agreement") return enumString(AGREEMENT_SECTIONS);
	if (field === "section" && spec.type === "campaign.world") return enumString(["NPCs", "Places", "Threads", "Factions"]);
	if (field === "audience" && spec.type === "campaign.roll.visibility") return enumString(["gm", "player"]);
	if (field === "audience" && spec.type === "campaign.roll.request") return enumString(["gm", "player"]);
	if (
		field === "audience" &&
		(spec.type === "campaign.journal" ||
			spec.type === "campaign.scene" ||
			spec.type === "campaign.clock" ||
			spec.type === "sheet.create" ||
			spec.type === "sheet.visibility")
	)
		return enumString(["gm", "all"]);
	if (field === "kind" && (spec.type === "dice.roll" || spec.type === "campaign.roll.request"))
		return enumString(["roll", "hit", "damage", "skill", "save", "death-save", "initiative"]);
	if (field === "kind" && spec.type === "oracle.answer") return enumString(["yes_no", "meaning", "how_many", "reaction", "scene", "gm_move"]);
	return fields[field as keyof typeof fields]!;
};

type ResultType = CommandResult["type"];
const resultTypes: Readonly<Record<Command["type"], readonly ResultType[]>> = {
	"campaign.load": ["text"],
	"campaign.close": ["empty"],
	"campaign.list": ["campaigns"],
	"campaign.create": ["campaigns"],
	"campaign.open": ["text"],
	"campaign.brief": ["text"],
	"campaign.metadata": ["campaign-metadata"],
	"campaign.context": ["context"],
	"campaign.playerView": ["player-view"],
	"campaign.agreement": ["empty"],
	"campaign.journal": ["empty"],
	"campaign.scene": ["empty"],
	"campaign.setting": ["empty"],
	"campaign.system": ["empty"],
	"campaign.clock": ["clock"],
	"campaign.world": ["text", "empty"],
	"campaign.map.save": ["remembered"],
	"campaign.roll.request": ["empty"],
	"campaign.roll.resolve": ["roll"],
	"campaign.roll.decline": ["empty"],
	"campaign.roll.acknowledge": ["empty"],
	"campaign.roll.visibility": ["empty"],
	"dice.roll": ["roll"],
	"dice.odds": ["text"],
	"deck.list": ["catalog"],
	"deck.draw": ["deck-state"],
	"deck.pile": ["deck-state"],
	"table.list": ["catalog"],
	"table.roll": ["text"],
	"oracle.answer": ["text"],
	"map.generate": ["map"],
	"map.moveActor": ["map-view"],
	"sheet.list": ["text"],
	"sheet.create": ["text"],
	"sheet.visibility": ["empty"],
	"sheet.setMain": ["empty"],
	"sheet.read": ["text"],
	"sheet.patchStatus": ["text"],
	"sheet.setSection": ["empty"],
	"sheet.appendSection": ["empty"],
	"journal.search": ["journal-matches"],
	"journal.get": ["journal-entry"],
	recall: ["text"],
	remember: ["remembered"],
	"guidance.get": ["text"],
	"ledger.verify": ["text"],
};

const playerProjection = ["model", "app"] as const;
const playerApp = ["app"] as const;
const model = ["model"] as const;
const spoiler = "SPOILERS: GM-facing data is visible to the host model, platform, and potentially the user. This is not a secrecy boundary. ";
type Exposure = PortentsMcpToolDescriptor["exposure"];
type Visibility = PortentsMcpToolDescriptor["visibility"];
type Hints = PortentsMcpToolDescriptor["annotations"];
type Spec = {
	name: PortentsMcpToolName;
	description: string;
	type: Command["type"];
	fields?: readonly string[];
	fixed?: Readonly<Record<string, unknown>>;
	exposure: Exposure;
	visibility?: Visibility;
	projection?: "player";
	display?: "picker" | "overview";
	readOnly?: boolean;
	destructive?: boolean;
	idempotent?: boolean;
	required?: readonly string[];
	results?: readonly ResultType[];
};

const specs: readonly Spec[] = [
	{
		name: "portents_campaign_list",
		description: "List campaigns available to the authenticated owner.",
		type: "campaign.list",
		exposure: "neutral",
		visibility: playerProjection,
		readOnly: true,
	},
	{
		name: "portents_open_campaign_picker",
		description: "Display the campaign picker for the authenticated owner.",
		type: "campaign.list",
		exposure: "neutral",
		display: "picker",
		readOnly: true,
	},
	{
		name: "portents_open_player_view",
		description: "Display the player-visible overview of the specified campaign.",
		type: "campaign.playerView",
		fields: ["campaignId"],
		required: ["campaignId"],
		exposure: "player",
		projection: "player",
		display: "overview",
		readOnly: true,
	},
	{
		name: "portents_campaign_create",
		description: "Create a campaign. Supply a stable idempotency key; reuse it if delivery is ambiguous.",
		type: "campaign.create",
		fields: ["name", "system", "premise", "tone", "safety", "settingId"],
		exposure: "neutral",
		required: ["name", "system"],
		destructive: false,
		idempotent: true,
	},
	{
		name: "portents_campaign_open",
		description: "Open the explicitly identified campaign and return its canonical name, system text, and revision; this does not select a global campaign.",
		type: "campaign.open",
		fields: ["campaignId"],
		exposure: "neutral",
		readOnly: true,
		required: ["campaignId"],
	},
	{
		name: "portents_gm_metadata",
		description: spoiler + "Read campaign metadata.",
		type: "campaign.metadata",
		fields: ["campaignId"],
		exposure: "gm",
		readOnly: true,
		required: ["campaignId"],
	},
	{
		name: "portents_gm_brief",
		description: spoiler + "Read the campaign brief.",
		type: "campaign.brief",
		fields: ["campaignId"],
		exposure: "gm",
		readOnly: true,
		required: ["campaignId"],
	},
	{
		name: "portents_gm_context",
		description: spoiler + "Read full GM context.",
		type: "campaign.context",
		fields: ["campaignId"],
		fixed: { audience: "gm" },
		exposure: "gm",
		readOnly: true,
		required: ["campaignId"],
	},
	{
		name: "portents_player_view",
		description: "Read the strict player-visible campaign projection. This output is not an authorization grant.",
		type: "campaign.playerView",
		fields: ["campaignId"],
		exposure: "player",
		visibility: playerProjection,
		projection: "player",
		readOnly: true,
		required: ["campaignId"],
	},
	{
		name: "portents_gm_agreement",
		description: spoiler + "Review the GM brief first. Replace one complete private overview section (up to 2000 characters). Empty body clears it.",
		type: "campaign.agreement",
		fields: ["campaignId", "section", "body"],
		exposure: "gm",
		destructive: true,
		idempotent: true,
		required: ["campaignId", "section", "body"],
	},
	{
		name: "portents_journal",
		description: "Append a journal entry; audience defaults to GM-only unless explicitly set to all.",
		type: "campaign.journal",
		fields: ["campaignId", "heading", "body", "audience"],
		exposure: "neutral",
		destructive: false,
		idempotent: true,
		required: ["campaignId", "heading", "body"],
	},
	{
		name: "portents_scene",
		description: "Set the campaign scene. Audience is required on every write; choose all to make it player-visible or gm to keep it GM-only.",
		type: "campaign.scene",
		fields: ["campaignId", "summary", "location", "time", "tension", "audience", "day"],
		exposure: "neutral",
		destructive: true,
		idempotent: true,
		required: ["campaignId", "summary", "audience"],
	},
	{
		name: "portents_setting",
		description: "Set the campaign setting.",
		type: "campaign.setting",
		fields: ["campaignId", "setting"],
		exposure: "neutral",
		destructive: true,
		idempotent: true,
		required: ["campaignId"],
	},
	{
		name: "portents_system",
		description: "Set the campaign rules system.",
		type: "campaign.system",
		fields: ["campaignId", "system"],
		exposure: "neutral",
		destructive: true,
		idempotent: true,
		required: ["campaignId", "system"],
	},
	{
		name: "portents_clock",
		description: spoiler + "Set a clock, optional absolute dueDay or close with a private outcome. Omit filled to preserve progress.",
		type: "campaign.clock",
		fields: ["campaignId", "name", "filled", "segments", "body", "audience", "dueDay", "clearDeadline", "sourceId", "clearSource", "close", "outcome"],
		exposure: "gm",
		destructive: true,
		idempotent: true,
		required: ["campaignId", "name"],
	},
	{
		name: "portents_gm_world",
		description: spoiler + "Read the full campaign world, optionally for one section.",
		type: "campaign.world",
		fields: ["campaignId", "section"],
		exposure: "gm",
		readOnly: true,
		required: ["campaignId"],
		results: ["text"],
	},
	{
		name: "portents_world_append",
		description: "Append text to a named campaign world section.",
		type: "campaign.world",
		fields: ["campaignId", "section", "body"],
		exposure: "neutral",
		destructive: false,
		idempotent: true,
		required: ["campaignId", "section", "body"],
		results: ["empty"],
	},
	{
		name: "portents_roll",
		description:
			spoiler +
			"Make a recorded dice roll. Reuse the campaign, original revision, and stable idempotency key after ambiguous delivery; a new key is a new roll.",
		type: "dice.roll",
		fields: ["expression", "dc", "reason", "kind", "actor", "campaignId"],
		exposure: "gm",
		destructive: false,
		idempotent: true,
		required: ["expression", "campaignId"],
		results: ["roll"],
	},
	{
		name: "portents_unrecorded_roll",
		description:
			spoiler +
			"Make an unrecorded dice roll with no ledger or durable replay. Repeating it executes a new roll; this may expose GM-facing reasons, event kinds, actor information, and results.",
		type: "dice.roll",
		fields: ["expression", "dc", "reason", "kind", "actor"],
		exposure: "gm",
		readOnly: true,
		idempotent: false,
		required: ["expression"],
		results: ["roll"],
	},
	{
		name: "portents_odds",
		description: "Analyze dice odds without changing campaign state.",
		type: "dice.odds",
		fields: ["expression", "dc"],
		exposure: "neutral",
		readOnly: true,
		required: ["expression"],
	},
	{ name: "portents_decks", description: "List available deck identifiers.", type: "deck.list", exposure: "neutral", readOnly: true },
	{ name: "portents_tables", description: "List available table identifiers.", type: "table.list", exposure: "neutral", readOnly: true },
	{
		name: "portents_deck",
		description: spoiler + "Draw cards from a campaign-recorded deck. Retain the original revision and stable key for retries.",
		type: "deck.draw",
		fields: ["deckId", "count", "campaignId"],
		exposure: "gm",
		destructive: false,
		idempotent: true,
		required: ["deckId", "campaignId"],
	},
	{
		name: "portents_unrecorded_deck",
		description: spoiler + "Draw cards without campaign persistence, ledger citation, or durable replay. Repeating the call draws anew.",
		type: "deck.draw",
		fields: ["deckId", "count"],
		exposure: "gm",
		readOnly: true,
		idempotent: false,
		required: ["deckId"],
	},
	{
		name: "portents_deck_status",
		description: spoiler + "Read or initialize campaign deck-pile status; status may initialize and is classified as a mutation.",
		type: "deck.pile",
		fields: ["campaignId", "deckId"],
		fixed: { operation: "status" },
		exposure: "gm",
		destructive: true,
		idempotent: true,
		required: ["campaignId", "deckId"],
	},
	{
		name: "portents_deck_shuffle",
		description: spoiler + "Shuffle a campaign deck pile.",
		type: "deck.pile",
		fields: ["campaignId", "deckId"],
		fixed: { operation: "shuffle" },
		exposure: "gm",
		destructive: true,
		idempotent: true,
		required: ["campaignId", "deckId"],
	},
	{
		name: "portents_gm_deck_recent",
		description: spoiler + "Read recent campaign deck-pile activity.",
		type: "deck.pile",
		fields: ["campaignId", "deckId", "count"],
		fixed: { operation: "recent" },
		exposure: "gm",
		readOnly: true,
		required: ["campaignId", "deckId"],
	},
	{
		name: "portents_table",
		description: spoiler + "Roll on a campaign-recorded table; retries require the same revision and key.",
		type: "table.roll",
		fields: ["tableId", "campaignId"],
		exposure: "gm",
		destructive: false,
		idempotent: true,
		required: ["tableId", "campaignId"],
	},
	{
		name: "portents_unrecorded_table",
		description: spoiler + "Roll on a table without persistence, ledger citation, or durable replay. Repeating executes a new roll.",
		type: "table.roll",
		fields: ["tableId"],
		exposure: "gm",
		readOnly: true,
		idempotent: false,
		required: ["tableId"],
	},
	{
		name: "portents_oracle",
		description: spoiler + "Answer an oracle question with a campaign-recorded result; retries require the same revision and key.",
		type: "oracle.answer",
		fields: ["kind", "question", "likelihood", "expression", "modifier", "campaignId"],
		exposure: "gm",
		destructive: false,
		idempotent: true,
		required: ["kind", "campaignId"],
	},
	{
		name: "portents_unrecorded_oracle",
		description: spoiler + "Answer an oracle question without persistence, ledger citation, or durable replay. Repeating executes a new answer.",
		type: "oracle.answer",
		fields: ["kind", "question", "likelihood", "expression", "modifier"],
		exposure: "gm",
		readOnly: true,
		idempotent: false,
		required: ["kind"],
	},
	{
		name: "portents_unrecorded_map",
		description: spoiler + "Generate a map on supplied inputs without persistence or durable replay.",
		type: "map.generate",
		fields: ["rooms", "seed"],
		exposure: "gm",
		readOnly: true,
		required: [],
	},
	{
		name: "portents_map_move",
		description: spoiler + "Move an actor in the supplied map data and return a computation; this does not persist the map.",
		type: "map.moveActor",
		fields: ["tile", "actors", "explored", "sightRadius", "actorId", "x", "y"],
		exposure: "gm",
		readOnly: true,
		required: ["tile", "actors", "actorId", "x", "y"],
	},
	{
		name: "portents_map_save",
		description: spoiler + "Persist the explicitly supplied map payload; this does not generate or move actors implicitly.",
		type: "campaign.map.save",
		fields: ["campaignId", "name", "map"],
		exposure: "gm",
		destructive: true,
		idempotent: true,
		required: ["campaignId", "name", "map"],
	},
	{
		name: "portents_gm_sheet_list",
		description: spoiler + "List campaign character sheets.",
		type: "sheet.list",
		fields: ["campaignId"],
		exposure: "gm",
		readOnly: true,
		required: ["campaignId"],
	},
	{
		name: "portents_gm_sheet_read",
		description: spoiler + "Read a character sheet, optionally selecting its character.",
		type: "sheet.read",
		fields: ["campaignId", "character"],
		exposure: "gm",
		readOnly: true,
		required: ["campaignId"],
	},
	{
		name: "portents_sheet_create",
		description: spoiler + "Create a campaign character sheet; the result may contain sheet text.",
		type: "sheet.create",
		fields: ["campaignId", "character", "main", "concept", "status", "abilities", "audience"],
		exposure: "gm",
		destructive: false,
		idempotent: true,
		required: ["campaignId", "character"],
	},
	{
		name: "portents_sheet_visibility",
		description: "Change a character sheet audience.",
		type: "sheet.visibility",
		fields: ["campaignId", "character", "audience"],
		exposure: "neutral",
		destructive: true,
		idempotent: true,
		required: ["campaignId", "character", "audience"],
	},
	{
		name: "portents_sheet_main",
		description: "Set the campaign's main character sheet.",
		type: "sheet.setMain",
		fields: ["campaignId", "character"],
		exposure: "neutral",
		destructive: true,
		idempotent: true,
		required: ["campaignId", "character"],
	},
	{
		name: "portents_sheet_status",
		description: spoiler + "Replace a character's status fields; the result may contain sheet text.",
		type: "sheet.patchStatus",
		fields: ["campaignId", "character", "status"],
		exposure: "gm",
		destructive: true,
		idempotent: true,
		required: ["campaignId", "status"],
	},
	{
		name: "portents_sheet_section_set",
		description: "Replace a character sheet section.",
		type: "sheet.setSection",
		fields: ["campaignId", "character", "section", "body"],
		exposure: "neutral",
		destructive: true,
		idempotent: true,
		required: ["campaignId", "section", "body"],
	},
	{
		name: "portents_sheet_section_append",
		description: "Append text to a character sheet section.",
		type: "sheet.appendSection",
		fields: ["campaignId", "character", "section", "body"],
		exposure: "neutral",
		destructive: false,
		idempotent: true,
		required: ["campaignId", "section", "body"],
	},
	{
		name: "portents_gm_verify_roll",
		description: spoiler + "Verify an exact canonical ledger citation.",
		type: "ledger.verify",
		fields: ["campaignId", "id"],
		exposure: "gm",
		readOnly: true,
		required: ["campaignId", "id"],
	},
	{
		name: "portents_ask_roll",
		description:
			"Save a player-visible pending roll request; it does not roll or resolve. Roll request saved; awaiting explicit resolution. Disconnecting does not decline or roll it. Without an MCP App, continue in an existing native client connected to this server and campaign, then refresh portents_player_view. Retain request ID and retry metadata across ambiguous delivery.",
		type: "campaign.roll.request",
		fields: ["campaignId", "requestId", "expression", "dc", "reason", "kind", "actor"],
		fixed: { audience: "player" },
		exposure: "player",
		visibility: playerProjection,
		projection: "player",
		destructive: false,
		idempotent: true,
		required: ["campaignId", "requestId", "expression", "reason"],
	},
	{
		name: "portents_player_roll_resolve",
		description: "Resolve an eligible player-audience pending roll through the restricted player lifecycle path.",
		type: "campaign.roll.resolve",
		fields: ["campaignId", "requestId"],
		exposure: "player",
		visibility: playerApp,
		projection: "player",
		destructive: false,
		idempotent: true,
		required: ["campaignId", "requestId"],
		results: ["roll", "redacted"],
	},
	{
		name: "portents_player_roll_decline",
		description: "Decline an eligible player-audience pending roll through the restricted player lifecycle path.",
		type: "campaign.roll.decline",
		fields: ["campaignId", "requestId"],
		exposure: "player",
		visibility: playerApp,
		projection: "player",
		destructive: false,
		idempotent: true,
		required: ["campaignId", "requestId"],
	},
	{
		name: "portents_player_roll_acknowledge",
		description: "Acknowledge an eligible completed player-audience roll through the restricted player lifecycle path.",
		type: "campaign.roll.acknowledge",
		fields: ["campaignId", "requestId"],
		exposure: "player",
		visibility: playerApp,
		projection: "player",
		destructive: false,
		idempotent: true,
		required: ["campaignId", "requestId"],
	},
	{
		name: "portents_gm_roll_visibility",
		description: spoiler + "Change the persisted audience of a roll action.",
		type: "campaign.roll.visibility",
		fields: ["campaignId", "requestId", "audience"],
		exposure: "gm",
		destructive: true,
		idempotent: true,
		required: ["campaignId", "requestId", "audience"],
	},
	{
		name: "portents_gm_journal_search",
		description: spoiler + "Find journal text newest first. Filter by scene heading, limit 1–20. Pass nextBefore as before to page back.",
		type: "journal.search",
		fields: ["campaignId", "query", "heading", "before", "limit"],
		exposure: "gm",
		readOnly: true,
		required: ["campaignId", "query"],
	},
	{
		name: "portents_gm_journal_get",
		description: spoiler + "Read the exact journal entry by campaign-local ID from journal search.",
		type: "journal.get",
		fields: ["campaignId", "id"],
		exposure: "gm",
		readOnly: true,
		required: ["campaignId", "id"],
	},
	{
		name: "portents_gm_recall",
		description:
			spoiler +
			"Search or retrieve records with linked developments. For more correction targets use reviewOffset. For more direct updates pass the same ID and returned updateOffset. Use kind goal with goalState active for active goals. Pass nextOffset as offset for more matches.",
		type: "recall",
		fields: ["campaignId", "id", "query", "kind", "limit", "goalState", "offset", "updateOffset", "reviewOffset"],
		exposure: "gm",
		readOnly: true,
		required: ["campaignId"],
	},
	{
		name: "portents_remember",
		description:
			spoiler +
			"Persist a campaign resource for recall. Use private correction and correction-review per core guidance. Use private kind decision for terms, state and next or outcome per core guidance. For private kind encounter use the combat topic checkpoint with round, initiative, actor, combatants, effects, terrain, phase and next. For kind goal, metadata requires origin (commitment, aspiration or private plan), state (active, paused, resolved or abandoned), progress and nextQuestion. Optional targetLevel (number), milestone and journalId. Revise by path with complete metadata.",
		type: "remember",
		fields: ["campaignId", "resource"],
		exposure: "gm",
		destructive: false,
		idempotent: true,
		required: ["campaignId", "resource"],
	},
	{
		name: "portents_guidance",
		description: "Read advisory system guidance for a topic; guidance is not an authorization or secrecy boundary.",
		type: "guidance.get",
		fields: ["topic"],
		exposure: "neutral",
		readOnly: true,
		required: ["topic"],
	},
];

const mutation = (spec: Spec): boolean =>
	!(
		spec.readOnly ||
		spec.name === "portents_unrecorded_roll" ||
		spec.name === "portents_unrecorded_deck" ||
		spec.name === "portents_unrecorded_table" ||
		spec.name === "portents_unrecorded_oracle" ||
		spec.name === "portents_unrecorded_map" ||
		spec.name === "portents_map_move"
	);
const metadataFields = (spec: Spec): { properties: Record<string, JsonSchema>; required: string[] } => {
	if (!mutation(spec)) return { properties: {}, required: [] };
	const create = spec.name === "portents_campaign_create";
	return {
		properties: {
			...(!create ? { expectedRevision: integer(0) } : {}),
			idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" },
		},
		required: create ? ["idempotencyKey"] : ["expectedRevision", "idempotencyKey"],
	};
};
const inputSchema = (spec: Spec): JsonSchema => {
	const properties: Record<string, JsonSchema> = {};
	for (const field of spec.fields ?? []) properties[field] = fieldSchema(spec, field);
	if (spec.display === "overview") properties.panel = enumString(["overview"]);
	const metadata = metadataFields(spec);
	Object.assign(properties, metadata.properties);
	const required = [...(spec.required ?? []), ...metadata.required];
	const schema = closed(properties, required);
	return {
		...schema,
		...(spec.type === "oracle.answer"
			? {
					allOf: [
						{
							if: { properties: { kind: { const: "reaction" } }, required: ["kind"] },
							then: { properties: { modifier: { type: "integer", maximum: Number.MAX_SAFE_INTEGER, minimum: Number.MIN_SAFE_INTEGER } } },
						},
					],
				}
			: {}),
		description: "Arguments for the fixed Portents command. Server-semantic execution and resource bounds remain authoritative.",
	};
};

const tools = specs.map((spec): PortentsMcpToolDescriptor => {
	const results = spec.results ?? resultTypes[spec.type];
	const annotations: Hints = {
		readOnlyHint: !mutation(spec),
		destructiveHint:
			spec.destructive ??
			(mutation(spec) &&
				![
					"portents_campaign_create",
					"portents_journal",
					"portents_world_append",
					"portents_sheet_create",
					"portents_sheet_section_append",
					"portents_ask_roll",
				].includes(spec.name)),
		idempotentHint:
			spec.idempotent ??
			!["portents_unrecorded_roll", "portents_unrecorded_deck", "portents_unrecorded_table", "portents_unrecorded_oracle", "portents_unrecorded_map"].includes(
				spec.name,
			),
		openWorldHint: false,
	};
	return {
		name: spec.name,
		description: spec.description,
		inputSchema: inputSchema(spec),
		outputSchema: commandOutputSchema(results),
		command: { type: spec.type, ...(spec.fixed ? { fixed: spec.fixed } : {}) },
		inputFields: spec.fields ?? [],
		exposure: spec.exposure,
		visibility: spec.visibility ?? model,
		annotations,
		...(spec.projection ? { projection: spec.projection } : {}),
		...(spec.display ? { display: spec.display } : {}),
	};
});

export const PORTENTS_MCP_TOOLS: readonly PortentsMcpToolDescriptor[] = Object.freeze(tools);

/** Every shared command is mapped; load/close are deliberately local-session-only. */
export const PORTENTS_MCP_COMMAND_COVERAGE = {
	"campaign.open": "portents_campaign_open",
	"campaign.load": "local-session-only",
	"campaign.close": "local-session-only",
	"campaign.brief": "portents_gm_brief",
	"campaign.metadata": "portents_gm_metadata",
	"campaign.agreement": "portents_gm_agreement",
	"campaign.journal": "portents_journal",
	"campaign.scene": "portents_scene",
	"campaign.world": "portents_gm_world+portents_world_append",
	"campaign.setting": "portents_setting",
	"campaign.system": "portents_system",
	"campaign.clock": "portents_clock",
	"campaign.list": "portents_campaign_list+portents_open_campaign_picker",
	"campaign.create": "portents_campaign_create",
	"campaign.roll.request": "portents_ask_roll",
	"campaign.roll.resolve": "portents_player_roll_resolve",
	"campaign.roll.visibility": "portents_gm_roll_visibility",
	"campaign.roll.acknowledge": "portents_player_roll_acknowledge",
	"campaign.roll.decline": "portents_player_roll_decline",
	"campaign.context": "portents_gm_context",
	"campaign.playerView": "portents_player_view+portents_open_player_view",
	"campaign.map.save": "portents_map_save",
	"dice.roll": "portents_roll+portents_unrecorded_roll",
	"dice.odds": "portents_odds",
	"deck.list": "portents_decks",
	"deck.draw": "portents_deck+portents_unrecorded_deck",
	"deck.pile": "portents_deck_status+portents_deck_shuffle+portents_gm_deck_recent",
	"table.list": "portents_tables",
	"table.roll": "portents_table+portents_unrecorded_table",
	"oracle.answer": "portents_oracle+portents_unrecorded_oracle",
	"map.generate": "portents_unrecorded_map",
	"map.moveActor": "portents_map_move",
	"sheet.list": "portents_gm_sheet_list",
	"sheet.create": "portents_sheet_create",
	"sheet.visibility": "portents_sheet_visibility",
	"sheet.setMain": "portents_sheet_main",
	"sheet.read": "portents_gm_sheet_read",
	"sheet.patchStatus": "portents_sheet_status",
	"sheet.setSection": "portents_sheet_section_set",
	"sheet.appendSection": "portents_sheet_section_append",
	"journal.search": "portents_gm_journal_search",
	"journal.get": "portents_gm_journal_get",
	recall: "portents_gm_recall",
	remember: "portents_remember",
	"guidance.get": "portents_guidance",
	"ledger.verify": "portents_gm_verify_roll",
} satisfies Record<Command["type"], string>;
