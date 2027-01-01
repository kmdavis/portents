/**
 * Host-neutral, serializable command contract for the shared gameplay API.
 *
 * Campaign IDs are opaque boundary identities; campaign-scoped commands name
 * their campaign explicitly. The local adapter maps legacy slugs by default;
 * hosted adapters must resolve their own IDs rather than expose storage keys.
 */
import {
	ActorNotFoundError,
	assertAnalysisBudget,
	assertRollBudget,
	DiceComputationLimitError,
	EntityNotFoundError,
	InvalidKeyError,
	isResourceSegment,
	isNamespacedId,
	LIKELIHOODS,
	ORACLE_KINDS,
	parse,
	resourceProblems,
	splitRepeat,
	StorageError,
	StorageUnavailableError,
	GOAL_STATES,
	AGREEMENT_SECTIONS,
	WORLD_SECTIONS,
	isRollEventKind,
} from "@portents/core";
import type {
	Actor,
	RollEventKind,
	Frontmatter,
	Likelihood,
	OracleKind,
	RememberResourceInput,
	ResourceAudience,
	Scalar,
	TileSource,
	WorldSection,
} from "@portents/core";
export { AGREEMENT_SECTIONS, GOAL_STATES };

export const PROTOCOL_VERSION = 2 as const;

export type CampaignCommand =
	| { readonly type: "campaign.open" | "campaign.load" | "campaign.close" | "campaign.brief"; readonly campaignId: string }
	| { readonly type: "campaign.metadata"; readonly campaignId: string }
	| {
			readonly type: "journal.search";
			readonly campaignId: string;
			readonly query: string;
			readonly heading?: string;
			readonly before?: string;
			readonly limit?: number;
	  }
	| { readonly type: "journal.get"; readonly campaignId: string; readonly id: string }
	| { readonly type: "campaign.agreement"; readonly campaignId: string; readonly section: (typeof AGREEMENT_SECTIONS)[number]; readonly body: string }
	| { readonly type: "campaign.journal"; readonly campaignId: string; readonly heading: string; readonly body: string; readonly audience?: "gm" | "all" }
	| {
			readonly type: "campaign.scene";
			readonly day?: number;
			readonly campaignId: string;
			readonly summary: string;
			readonly location?: string;
			readonly time?: string;
			readonly tension?: string;
			readonly audience?: "gm" | "all";
	  }
	| { readonly type: "campaign.world"; readonly campaignId: string; readonly section?: WorldSection; readonly body?: string }
	| { readonly type: "campaign.setting"; readonly campaignId: string; readonly setting?: string }
	| { readonly type: "campaign.system"; readonly campaignId: string; readonly system: string }
	| {
			readonly type: "campaign.clock";
			readonly campaignId: string;
			readonly name: string;
			readonly filled?: number;
			readonly clearDeadline?: boolean;
			readonly dueDay?: number;
			readonly sourceId?: string;
			readonly clearSource?: boolean;
			readonly close?: "resolved" | "retired";
			readonly outcome?: string;
			readonly segments?: number;
			readonly body?: string;
			readonly audience?: "gm" | "all";
	  }
	| { readonly type: "campaign.list" }
	| {
			readonly type: "campaign.create";
			readonly name: string;
			readonly system: string;
			readonly premise?: string;
			readonly tone?: string;
			readonly safety?: string;
			readonly settingId?: string;
	  };

export type Command =
	| CampaignCommand
	| {
			readonly type: "dice.roll";
			readonly expression: string;
			readonly dc?: number;
			readonly reason?: string;
			readonly kind?: RollEventKind;
			readonly actor?: string;
			readonly campaignId?: string;
	  }
	| { readonly type: "dice.odds"; readonly expression: string; readonly dc?: number }
	| { readonly type: "deck.list" }
	| { readonly type: "deck.draw"; readonly deckId: string; readonly count?: number; readonly campaignId?: string }
	| {
			readonly type: "deck.pile";
			readonly campaignId: string;
			readonly deckId: string;
			readonly operation: "status" | "shuffle" | "recent";
			readonly count?: number;
	  }
	| {
			readonly type: "campaign.map.save";
			readonly campaignId: string;
			readonly name: string;
			readonly map: {
				readonly ascii: string;
				readonly svg: string;
				readonly seed: string;
				readonly audience?: "gm" | "all";
				readonly explored?: readonly number[];
				readonly actors?: readonly Actor[];
				readonly sightRadius?: number;
				readonly features?: readonly {
					readonly id: string;
					readonly name: string;
					readonly x: number;
					readonly y: number;
					readonly body: string;
					readonly audience?: "gm" | "all";
				}[];
			};
	  }
	| { readonly type: "table.list" }
	| { readonly type: "table.roll"; readonly tableId: string; readonly campaignId?: string }
	| {
			readonly type: "oracle.answer";
			readonly kind: OracleKind;
			readonly question?: string;
			readonly likelihood?: Likelihood;
			readonly expression?: string;
			readonly modifier?: number;
			readonly campaignId?: string;
	  }
	| { readonly type: "map.generate"; readonly rooms?: number; readonly seed?: string }
	| {
			readonly type: "map.moveActor";
			readonly tile: TileSource;
			readonly actors: readonly Actor[];
			readonly explored?: readonly number[];
			readonly sightRadius?: number;
			readonly actorId: string;
			readonly x: number;
			readonly y: number;
	  }
	| { readonly type: "sheet.list"; readonly campaignId: string }
	| {
			readonly type: "sheet.create";
			readonly campaignId: string;
			readonly character: string;
			readonly main?: boolean;
			readonly concept?: string;
			readonly status?: Readonly<Record<string, string>>;
			readonly abilities?: Readonly<Record<string, string>>;
			readonly audience?: "gm" | "all";
	  }
	| { readonly type: "sheet.visibility"; readonly campaignId: string; readonly character: string; readonly audience: "gm" | "all" }
	| { readonly type: "sheet.setMain"; readonly campaignId: string; readonly character: string }
	| { readonly type: "sheet.read"; readonly campaignId: string; readonly character?: string }
	| { readonly type: "sheet.patchStatus"; readonly campaignId: string; readonly character?: string; readonly status: Readonly<Record<string, string>> }
	| {
			readonly type: "sheet.setSection" | "sheet.appendSection";
			readonly campaignId: string;
			readonly character?: string;
			readonly section: string;
			readonly body: string;
	  }
	| {
			readonly type: "recall";
			readonly campaignId: string;
			readonly id?: string;
			readonly query?: string;
			readonly kind?: string;
			readonly limit?: number;
			readonly updateOffset?: number;
			readonly reviewOffset?: number;
			readonly goalState?: (typeof GOAL_STATES)[number];
			readonly offset?: number;
	  }
	| { readonly type: "remember"; readonly campaignId: string; readonly resource: RememberResourceInput }
	| { readonly type: "guidance.get"; readonly topic: string }
	| {
			readonly type: "campaign.roll.request";
			readonly campaignId: string;
			readonly requestId: string;
			readonly expression: string;
			readonly dc?: number;
			readonly reason: string;
			readonly kind?: RollEventKind;
			readonly actor?: string;
			readonly audience?: "gm" | "player";
	  }
	| { readonly type: "campaign.roll.resolve"; readonly campaignId: string; readonly requestId: string }
	| { readonly type: "campaign.roll.visibility"; readonly campaignId: string; readonly requestId: string; readonly audience: "gm" | "player" }
	| { readonly type: "campaign.roll.acknowledge"; readonly campaignId: string; readonly requestId: string }
	| { readonly type: "campaign.roll.decline"; readonly campaignId: string; readonly requestId: string }
	| { readonly type: "campaign.context"; readonly campaignId: string; readonly audience: "gm" | "player" }
	| { readonly type: "campaign.playerView"; readonly campaignId: string }
	| { readonly type: "ledger.verify"; readonly campaignId: string; readonly id: string };

export interface CommandRequest {
	readonly version: number;
	readonly command: Command;
	/** Output policy only; never grants authorization or participant membership. */
	readonly projection?: "player";
	readonly expectedRevision?: number;
	readonly idempotencyKey?: string;
}
export interface PlayerViewCharacter {
	readonly name: string;
	readonly concept?: string;
	readonly status: Readonly<Record<string, Scalar>>;
	readonly abilities: Readonly<Record<string, Scalar>>;
	readonly sheet?: string;
}
export interface PlayerViewResource {
	readonly id: string;
	readonly kind: string;
	readonly name: string;
	readonly body: string;
}
export interface PlayerViewMapFeature {
	readonly id: string;
	readonly name: string;
	readonly x: number;
	readonly y: number;
	readonly body: string;
}
export interface PlayerViewMap {
	readonly id: string;
	readonly name: string;
	readonly tile: TileSource;
	/** Persisted terrain-discovery indexes. */
	readonly discovered: readonly number[];
	/** Remembered terrain indexes, excluding cells currently visible. */
	readonly explored: readonly number[];
	readonly visible: readonly number[];
	readonly actors: readonly Actor[];
	readonly features: readonly PlayerViewMapFeature[];
}
export interface PlayerViewRoll {
	readonly requestId: string;
	readonly expression: string;
	readonly reason: string;
	readonly dc?: number;
	readonly status: "pending" | "completed" | "acknowledged";
	readonly result?: { readonly lines: readonly string[]; readonly totals: readonly number[]; readonly ledger: readonly LedgerReference[] };
}
export interface PlayerViewResult {
	readonly type: "player-view";
	readonly campaign: { readonly name: string; readonly system: string };
	readonly characters: readonly PlayerViewCharacter[];
	readonly scene?: { readonly summary: string; readonly location?: string; readonly time?: string; readonly tension?: string };
	readonly clocks: readonly { readonly name: string; readonly filled: number; readonly segments: number; readonly note?: string }[];
	readonly journal: readonly { readonly heading: string; readonly body: string }[];
	readonly resources: readonly PlayerViewResource[];
	readonly maps: readonly PlayerViewMap[];
	readonly rolls: readonly PlayerViewRoll[];
}
export interface RedactedResult {
	readonly type: "redacted";
}
export interface LedgerReference {
	readonly id: string;
	readonly kind: string;
}
export type CommandResult =
	| { readonly type: "text"; readonly text: string; readonly ledger?: readonly LedgerReference[] }
	| {
			readonly type: "campaign-metadata";
			readonly campaign: {
				readonly name: string;
				readonly system: string;
				readonly systemLine: string;
				readonly edition?: string;
				readonly settingId?: string;
				readonly activeCharacter?: string;
				readonly sessions: number;
				readonly rolls: number;
				readonly draws: number;
			};
	  }
	| { readonly type: "roll"; readonly lines: readonly string[]; readonly totals: readonly number[]; readonly ledger: readonly LedgerReference[] }
	| {
			readonly type: "deck-state";
			readonly deckId: string;
			readonly total: number;
			readonly remaining: number;
			readonly discarded: number;
			readonly shuffledAt?: string;
			readonly cards?: readonly string[];
			readonly reshuffled?: boolean;
			readonly ledger?: readonly LedgerReference[];
	  }
	| { readonly type: "map"; readonly ascii: string; readonly svg: string; readonly seed: string }
	| {
			readonly type: "map-view";
			readonly tile: TileSource;
			readonly actors: readonly Actor[];
			readonly explored: readonly number[];
			readonly visible: readonly number[];
			readonly sightRadius?: number;
	  }
	| {
			readonly type: "journal-matches";
			readonly matches: readonly { readonly id: string; readonly heading: string; readonly snippet: string }[];
			readonly nextBefore?: string;
	  }
	| { readonly type: "journal-entry"; readonly id: string; readonly heading: string; readonly body: string; readonly audience: "gm" | "all" }
	| { readonly type: "campaigns"; readonly campaigns: readonly { readonly id: string; readonly name: string; readonly system?: string }[] }
	| { readonly type: "catalog"; readonly ids: readonly string[] }
	| { readonly type: "clock"; readonly name: string; readonly filled: number; readonly segments: number; readonly note?: string }
	| { readonly type: "remembered"; readonly id: string; readonly name: string; readonly path: string; readonly ledger?: LedgerReference }
	| {
			readonly type: "context";
			readonly campaign: {
				readonly name: string;
				readonly system: string;
				readonly systemLine: string;
				readonly edition?: string;
				readonly settingId?: string;
				readonly activeCharacter?: string;
				readonly sessions?: number;
				readonly rolls?: number;
				readonly draws?: number;
			};
			readonly audience: "gm" | "player";
			readonly scene?: Readonly<Record<string, string>>;
			readonly characters: readonly { readonly name: string; readonly status: Readonly<Record<string, Scalar>>; readonly sheet?: string }[];
			readonly clocks: readonly { readonly name: string; readonly filled: number; readonly segments: number }[];
			readonly pendingRoll?: {
				readonly id?: string;
				readonly expression: string;
				readonly reason: string;
				readonly dc?: number;
				readonly kind?: string;
				readonly actor?: string;
				readonly requestedAt: string;
				readonly result?: { readonly lines: readonly string[]; readonly totals: readonly number[]; readonly ledger: readonly LedgerReference[] };
			};
			readonly rollAction?: {
				readonly requestId: string;
				readonly expression: string;
				readonly reason: string;
				readonly dc?: number;
				readonly status: "pending" | "completed" | "acknowledged";
				readonly result?: { readonly lines: readonly string[]; readonly totals: readonly number[]; readonly ledger: readonly LedgerReference[] };
			};
			readonly agreements?: string;
			readonly activeGoals?: string;
			readonly timeline?: string;
			readonly corrections?: string;
			readonly decisions?: string;
			readonly encounters?: string;
			readonly recentJournal?: string;
			readonly recentLedger: readonly (LedgerReference & { readonly result?: string; readonly reason?: string })[];
			readonly resources: readonly { readonly id: string; readonly kind: string; readonly name: string; readonly body: string }[];
	  }
	| { readonly type: "empty" }
	| PlayerViewResult
	| RedactedResult;
type TextResult = Extract<CommandResult, { readonly type: "text" }>;
type EmptyResult = Extract<CommandResult, { readonly type: "empty" }>;
type CampaignsResult = Extract<CommandResult, { readonly type: "campaigns" }>;
type CatalogResult = Extract<CommandResult, { readonly type: "catalog" }>;
type RollResult = Extract<CommandResult, { readonly type: "roll" }>;
type MapResult = Extract<CommandResult, { readonly type: "map" }>;
type MapViewResult = Extract<CommandResult, { readonly type: "map-view" }>;
type ClockResult = Extract<CommandResult, { readonly type: "clock" }>;
type RememberedResult = Extract<CommandResult, { readonly type: "remembered" }>;

export interface CommandResultMap {
	"campaign.open": TextResult;
	"campaign.load": TextResult;
	"campaign.close": EmptyResult;
	"campaign.brief": TextResult;
	"journal.search": Extract<CommandResult, { type: "journal-matches" }>;
	"journal.get": Extract<CommandResult, { type: "journal-entry" }>;
	"campaign.agreement": EmptyResult;
	"campaign.journal": EmptyResult;
	"campaign.scene": EmptyResult;
	"campaign.world": TextResult | EmptyResult;
	"campaign.setting": EmptyResult;
	"campaign.system": EmptyResult;
	"campaign.clock": ClockResult;
	"campaign.list": CampaignsResult;
	"campaign.create": CampaignsResult;
	"campaign.metadata": Extract<CommandResult, { readonly type: "campaign-metadata" }>;
	"campaign.map.save": RememberedResult;
	"campaign.roll.request": EmptyResult;
	"campaign.roll.resolve": RollResult;
	"campaign.roll.visibility": EmptyResult;
	"campaign.roll.acknowledge": EmptyResult;
	"campaign.roll.decline": EmptyResult;
	"campaign.context": Extract<CommandResult, { readonly type: "context" }>;
	"campaign.playerView": PlayerViewResult;
	"dice.roll": RollResult;
	"dice.odds": TextResult;
	"deck.list": CatalogResult;
	"deck.draw": Extract<CommandResult, { readonly type: "deck-state" }>;
	"deck.pile": Extract<CommandResult, { readonly type: "deck-state" }>;
	"table.list": CatalogResult;
	"table.roll": TextResult;
	"oracle.answer": TextResult;
	"map.generate": MapResult;
	"map.moveActor": MapViewResult;
	"sheet.list": TextResult;
	"sheet.create": TextResult;
	"sheet.setMain": EmptyResult;
	"sheet.read": TextResult;
	"sheet.patchStatus": TextResult;
	"sheet.setSection": EmptyResult;
	"sheet.appendSection": EmptyResult;
	"sheet.visibility": EmptyResult;
	recall: TextResult;
	remember: RememberedResult;
	"guidance.get": TextResult;
	"ledger.verify": TextResult;
}
export type ResultFor<C extends Command> = CommandResultMap[C["type"]];

export const PROTOCOL_ERROR_CODES = [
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
export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number];
export interface ProtocolError {
	readonly code: ProtocolErrorCode;
	readonly message: string;
	readonly details?: Readonly<Record<string, unknown>>;
}
export interface CommandResponse {
	readonly version: number;
	readonly result?: CommandResult;
	readonly error?: ProtocolError;
	readonly revision?: number;
}

export class ProtocolValidationError extends Error {
	readonly code: ProtocolErrorCode;
	readonly details: Readonly<Record<string, unknown>> | undefined;
	constructor(message: string, code: ProtocolErrorCode = "INVALID_INPUT", details?: Readonly<Record<string, unknown>>) {
		super(message);
		this.name = "ProtocolValidationError";
		this.code = code;
		this.details = details;
	}
}

/** Convert typed core failures to safe, stable protocol failures. */
export function normalizeProtocolError(error: unknown): ProtocolValidationError {
	if (error instanceof ProtocolValidationError) return error;
	if (error instanceof DiceComputationLimitError) {
		return new ProtocolValidationError(error.message, "INVALID_INPUT", { reason: "DICE_BUDGET_EXCEEDED" });
	}
	if (error instanceof EntityNotFoundError || error instanceof ActorNotFoundError) {
		return new ProtocolValidationError("Requested resource was not found", "NOT_FOUND", {
			entity: error.entity,
			identifier: error.identifier,
		});
	}
	if (error instanceof StorageUnavailableError) {
		return new ProtocolValidationError("Storage operation failed", "STORAGE_FAILURE", {
			...(error.details.operation ? { operation: error.details.operation } : {}),
		});
	}
	if (error instanceof InvalidKeyError) {
		return new ProtocolValidationError("Storage key is invalid", "INVALID_INPUT");
	}
	if (error instanceof StorageError) {
		return new ProtocolValidationError("Storage operation failed", "STORAGE_FAILURE");
	}
	return new ProtocolValidationError("Unexpected command failure", "INTERNAL_ERROR");
}

function validateDiceExpression(expression: string, purpose: "roll" | "analysis"): void {
	try {
		if (purpose === "roll") {
			const repeated = splitRepeat(expression);
			assertRollBudget(parse(repeated.expression), repeated.times);
		} else {
			assertAnalysisBudget(parse(expression));
		}
	} catch (error) {
		if (error instanceof DiceComputationLimitError) throw normalizeProtocolError(error);
		throw new ProtocolValidationError("Dice expression is invalid");
	}
}
export const isProtocolRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const string = (value: unknown): value is string => typeof value === "string";
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const bool = (value: unknown): value is boolean => typeof value === "boolean";
const stringMap = (value: unknown): boolean => isProtocolRecord(value) && Object.values(value).every(string);
const actorKinds = ["pc", "ally", "neutral", "foe", "object"] as const;
export function isProtocolActor(value: unknown): value is Actor {
	return (
		isProtocolRecord(value) &&
		Object.keys(value).every((key) => ["id", "name", "x", "y", "kind", "glyph", "colour", "sees", "sightRadius"].includes(key)) &&
		string(value.id) &&
		string(value.name) &&
		Number.isInteger(value.x) &&
		Number.isInteger(value.y) &&
		typeof value.kind === "string" &&
		actorKinds.includes(value.kind as (typeof actorKinds)[number]) &&
		(value.glyph === undefined || string(value.glyph)) &&
		(value.colour === undefined || string(value.colour)) &&
		(value.sees === undefined || bool(value.sees)) &&
		(value.sightRadius === undefined || (finite(value.sightRadius) && value.sightRadius >= 0))
	);
}
export function isProtocolTileSource(value: unknown): value is TileSource {
	return (
		isProtocolRecord(value) &&
		Object.keys(value).every((key) => ["id", "name", "tags", "note", "art"].includes(key)) &&
		string(value.id) &&
		string(value.name) &&
		Array.isArray(value.art) &&
		value.art.every(string) &&
		(value.tags === undefined || (Array.isArray(value.tags) && value.tags.every(string))) &&
		(value.note === undefined || string(value.note))
	);
}
const numberArray = (value: unknown): boolean => Array.isArray(value) && value.every((item) => Number.isInteger(item) && Number.isFinite(item) && item >= 0);
const isScalar = (value: unknown): boolean => typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
function isFrontmatter(value: unknown): value is Frontmatter {
	return (
		isProtocolRecord(value) &&
		Object.entries(value).every(
			([key, item]) =>
				/^[A-Za-z_][A-Za-z0-9_ -]*$/.test(key) &&
				(isScalar(item) || (Array.isArray(item) && item.every(isScalar)) || (isProtocolRecord(item) && Object.values(item).every(isScalar))),
		)
	);
}
function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(string);
}
function isRememberResourceInput(value: unknown): value is RememberResourceInput {
	if (
		!isProtocolRecord(value) ||
		Object.keys(value).some((key) => !["path", "id", "kind", "name", "body", "aliases", "tags", "links", "audience", "supersedes", "metadata"].includes(key))
	)
		return false;
	for (const key of ["path", "id", "kind", "name", "body", "supersedes"]) {
		if (Object.hasOwn(value, key) && !string(value[key])) return false;
	}
	if (value.path !== undefined && (!string(value.path) || value.path.length === 0)) return false;
	if (value.kind !== undefined && (!string(value.kind) || !isResourceSegment(value.kind))) return false;
	if (value.name !== undefined && (!string(value.name) || !value.name.trim())) return false;
	for (const key of ["aliases", "tags", "links"]) {
		if (Object.hasOwn(value, key) && !isStringArray(value[key])) return false;
	}
	if (
		Object.hasOwn(value, "audience") &&
		(!Array.isArray(value.audience) ||
			!value.audience.every(
				(item): item is ResourceAudience => string(item) && (item === "all" || item === "gm" || /^participant\/[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(item)),
			))
	)
		return false;
	if (Object.hasOwn(value, "metadata") && !isFrontmatter(value.metadata)) return false;
	if (value.path === undefined && (!string(value.kind) || !string(value.name))) return false;
	const input = value as unknown as RememberResourceInput;
	return (
		resourceProblems({
			schemaVersion: 1,
			id: input.id ?? "campaign/protocol/resource",
			kind: input.kind ?? "note",
			name: input.name ?? "resource",
			body: input.body ?? "",
			...(input.aliases === undefined ? {} : { aliases: input.aliases }),
			...(input.tags === undefined ? {} : { tags: input.tags }),
			...(input.links === undefined ? {} : { links: input.links }),
			...(input.audience === undefined ? {} : { audience: input.audience }),
			...(input.supersedes === undefined ? {} : { supersedes: input.supersedes }),
			...(input.metadata === undefined ? {} : { metadata: input.metadata }),
		}).length === 0
	);
}
const oneOf = (values: readonly string[], value: unknown): boolean => typeof value === "string" && values.includes(value);

/** Reject values that JSON cannot represent faithfully, including cycles. */
export function isProtocolJsonValue(value: unknown, ancestors = new Set<object>()): boolean {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (typeof value !== "object") return false;
	if (ancestors.has(value)) return false;
	ancestors.add(value);
	let valid = false;
	if (Array.isArray(value)) {
		valid =
			Object.keys(value).length === value.length &&
			Object.keys(value).every((key) => /^(0|[1-9]\d*)$/.test(key) && Number(key) < value.length) &&
			value.every((item) => isProtocolJsonValue(item, ancestors));
	} else {
		const prototype = Object.getPrototypeOf(value);
		valid =
			(prototype === Object.prototype || prototype === null) &&
			Reflect.ownKeys(value).every(
				(key) =>
					typeof key === "string" &&
					Object.prototype.propertyIsEnumerable.call(value, key) &&
					isProtocolJsonValue((value as Record<string, unknown>)[key], ancestors),
			);
	}
	ancestors.delete(value);
	return valid;
}

const fields: Readonly<Record<string, readonly string[]>> = {
	"campaign.open": ["campaignId"],
	"campaign.load": ["campaignId"],
	"campaign.close": ["campaignId"],
	"campaign.brief": ["campaignId"],
	"campaign.metadata": ["campaignId"],
	"journal.search": ["campaignId", "query", "heading", "before", "limit"],
	"journal.get": ["campaignId", "id"],
	"campaign.agreement": ["campaignId", "section", "body"],
	"campaign.journal": ["campaignId", "heading", "body", "audience"],
	"campaign.scene": ["campaignId", "summary", "location", "time", "tension", "audience", "day"],
	"campaign.world": ["campaignId", "section", "body"],
	"campaign.setting": ["campaignId", "setting"],
	"campaign.system": ["campaignId", "system"],
	"campaign.clock": ["campaignId", "name", "filled", "segments", "body", "audience", "dueDay", "clearDeadline", "sourceId", "clearSource", "close", "outcome"],
	"campaign.list": [],
	"campaign.create": ["name", "system", "premise", "tone", "safety", "settingId"],
	"campaign.roll.request": ["campaignId", "requestId", "expression", "dc", "reason", "audience", "kind", "actor"],
	"campaign.roll.resolve": ["campaignId", "requestId"],
	"campaign.roll.visibility": ["campaignId", "requestId", "audience"],
	"campaign.roll.acknowledge": ["campaignId", "requestId"],
	"campaign.roll.decline": ["campaignId", "requestId"],
	"campaign.context": ["campaignId", "audience"],
	"campaign.playerView": ["campaignId"],
	"campaign.map.save": ["campaignId", "name", "map"],
	"dice.roll": ["expression", "dc", "reason", "kind", "actor", "campaignId"],
	"dice.odds": ["expression", "dc"],
	"deck.list": [],
	"deck.draw": ["deckId", "count", "campaignId"],
	"deck.pile": ["campaignId", "deckId", "operation", "count"],
	"table.list": [],
	"table.roll": ["tableId", "campaignId"],
	"oracle.answer": ["kind", "question", "likelihood", "expression", "modifier", "campaignId"],
	"map.generate": ["rooms", "seed"],
	"map.moveActor": ["tile", "actors", "explored", "sightRadius", "actorId", "x", "y"],
	"sheet.list": ["campaignId"],
	"sheet.create": ["campaignId", "character", "main", "concept", "status", "abilities", "audience"],
	"sheet.setMain": ["campaignId", "character"],
	"sheet.visibility": ["campaignId", "character", "audience"],
	"sheet.read": ["campaignId", "character"],
	"sheet.patchStatus": ["campaignId", "character", "status"],
	"sheet.setSection": ["campaignId", "character", "section", "body"],
	"sheet.appendSection": ["campaignId", "character", "section", "body"],
	recall: ["campaignId", "id", "query", "kind", "limit", "updateOffset", "reviewOffset", "goalState", "offset"],
	remember: ["campaignId", "resource"],
	"guidance.get": ["topic"],
	"ledger.verify": ["campaignId", "id"],
};
const required: Readonly<Record<string, readonly string[]>> = {
	"campaign.open": ["campaignId"],
	"campaign.load": ["campaignId"],
	"campaign.close": ["campaignId"],
	"campaign.brief": ["campaignId"],
	"campaign.metadata": ["campaignId"],
	"journal.search": ["campaignId", "query"],
	"journal.get": ["campaignId", "id"],
	"campaign.agreement": ["campaignId", "section", "body"],
	"campaign.journal": ["campaignId", "heading", "body"],
	"campaign.scene": ["campaignId", "summary"],
	"campaign.world": ["campaignId"],
	"campaign.setting": ["campaignId"],
	"campaign.system": ["campaignId", "system"],
	"campaign.clock": ["campaignId", "name"],
	"campaign.create": ["name", "system"],
	"campaign.roll.request": ["campaignId", "requestId", "expression", "reason"],
	"campaign.roll.resolve": ["campaignId", "requestId"],
	"campaign.roll.visibility": ["campaignId", "requestId", "audience"],
	"campaign.roll.acknowledge": ["campaignId", "requestId"],
	"campaign.roll.decline": ["campaignId", "requestId"],
	"campaign.context": ["campaignId", "audience"],
	"campaign.playerView": ["campaignId"],
	"campaign.map.save": ["campaignId", "name", "map"],
	"dice.roll": ["expression"],
	"dice.odds": ["expression"],
	"deck.draw": ["deckId"],
	"deck.pile": ["campaignId", "deckId", "operation"],
	"table.roll": ["tableId"],
	"oracle.answer": ["kind"],
	"map.moveActor": ["tile", "actors", "actorId", "x", "y"],
	"sheet.list": ["campaignId"],
	"sheet.create": ["campaignId", "character"],
	"sheet.setMain": ["campaignId", "character"],
	"sheet.visibility": ["campaignId", "character", "audience"],
	"sheet.read": ["campaignId"],
	"sheet.patchStatus": ["campaignId", "status"],
	"sheet.setSection": ["campaignId", "section", "body"],
	"sheet.appendSection": ["campaignId", "section", "body"],
	recall: ["campaignId"],
	remember: ["campaignId", "resource"],
	"guidance.get": ["topic"],
	"ledger.verify": ["campaignId", "id"],
};
const stringFields = [
	"campaignId",
	"requestId",
	"audience",
	"name",
	"system",
	"heading",
	"body",
	"summary",
	"location",
	"time",
	"tension",
	"section",
	"setting",
	"settingId",
	"premise",
	"tone",
	"safety",
	"expression",
	"reason",
	"deckId",
	"tableId",
	"kind",
	"actor",
	"question",
	"likelihood",
	"seed",
	"actorId",
	"character",
	"concept",
	"id",
	"query",
	"topic",
];
export function isJournalId(value: unknown): value is string {
	return typeof value === "string" && /^j-[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value.slice(2)));
}
const numberFields = ["dc", "filled", "segments", "count", "rooms", "limit", "x", "y", "sightRadius", "modifier"];

/** Parse untrusted data, rejecting unknown fields and values outside JSON. */
export function parseCommandRequest(value: unknown): CommandRequest {
	if (!isProtocolRecord(value) || !Number.isInteger(value.version) || !isProtocolRecord(value.command)) {
		throw new ProtocolValidationError("Expected a versioned command request");
	}
	if (Object.keys(value).some((key) => !["version", "command", "projection", "expectedRevision", "idempotencyKey"].includes(key))) {
		throw new ProtocolValidationError("Request contains an unknown field");
	}
	if (Object.hasOwn(value, "projection") && value.projection !== "player") {
		throw new ProtocolValidationError("projection must be player");
	}
	if (
		Object.hasOwn(value, "expectedRevision") &&
		(typeof value.expectedRevision !== "number" || !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 0)
	) {
		throw new ProtocolValidationError("expectedRevision must be a non-negative safe integer");
	}
	if (
		Object.hasOwn(value, "idempotencyKey") &&
		(typeof value.idempotencyKey !== "string" || value.idempotencyKey.length < 1 || value.idempotencyKey.length > 256)
	) {
		throw new ProtocolValidationError("idempotencyKey must be a non-empty string of at most 256 characters");
	}
	if (value.version !== PROTOCOL_VERSION) {
		throw new ProtocolValidationError(`Unsupported protocol version: ${String(value.version)}`, "UNSUPPORTED_VERSION");
	}
	const c = value.command;
	const type = c.type;
	if (!string(type)) throw new ProtocolValidationError("Command type must be a string");
	if (!Object.hasOwn(fields, type)) throw new ProtocolValidationError(`Unknown command type: ${type}`);
	const allowed = fields[type]!;
	if (Object.keys(c).some((key) => key !== "type" && !allowed.includes(key))) throw new ProtocolValidationError("Command contains an unknown field");
	for (const key of stringFields) if (Object.hasOwn(c, key) && !string(c[key])) throw new ProtocolValidationError(`${key} must be a string`);
	for (const key of numberFields) if (Object.hasOwn(c, key) && !finite(c[key])) throw new ProtocolValidationError(`${key} must be a finite number`);
	if (Object.hasOwn(c, "main") && !bool(c.main)) throw new ProtocolValidationError("main must be a boolean");
	if (Object.hasOwn(c, "status") && !stringMap(c.status)) throw new ProtocolValidationError("status must be a string map");
	if (Object.hasOwn(c, "abilities") && !stringMap(c.abilities)) throw new ProtocolValidationError("abilities must be a string map");
	if (Object.hasOwn(c, "resource") && !isRememberResourceInput(c.resource))
		throw new ProtocolValidationError("resource must match the remember-resource schema");
	if (Object.hasOwn(c, "tile") && !isProtocolTileSource(c.tile)) throw new ProtocolValidationError("tile must be a tile source");
	if (Object.hasOwn(c, "actors") && (!Array.isArray(c.actors) || !c.actors.every(isProtocolActor)))
		throw new ProtocolValidationError("actors must be valid map actors");
	if (Object.hasOwn(c, "explored") && !numberArray(c.explored)) throw new ProtocolValidationError("explored must be an array of non-negative cell indexes");
	if (Object.hasOwn(c, "sightRadius") && (!finite(c.sightRadius) || c.sightRadius < 0)) throw new ProtocolValidationError("sightRadius must be non-negative");
	if (
		Object.hasOwn(c, "map") &&
		(!isProtocolRecord(c.map) ||
			Object.keys(c.map).some((key) => !["ascii", "svg", "seed", "audience", "explored", "actors", "sightRadius", "features"].includes(key)) ||
			!string(c.map.ascii) ||
			!string(c.map.svg) ||
			!string(c.map.seed) ||
			(c.map.audience !== undefined && !oneOf(["gm", "all"], c.map.audience)) ||
			(c.map.explored !== undefined && !numberArray(c.map.explored)) ||
			(c.map.actors !== undefined && (!Array.isArray(c.map.actors) || !c.map.actors.every(isProtocolActor))) ||
			(c.map.sightRadius !== undefined && (!finite(c.map.sightRadius) || c.map.sightRadius < 0)) ||
			(c.map.features !== undefined &&
				(!Array.isArray(c.map.features) ||
					!c.map.features.every(
						(feature) =>
							isProtocolRecord(feature) &&
							Object.keys(feature).every((key) => ["id", "name", "x", "y", "body", "audience"].includes(key)) &&
							string(feature.id) &&
							feature.id.length > 0 &&
							string(feature.name) &&
							feature.name.length > 0 &&
							Number.isInteger(feature.x) &&
							Number.isInteger(feature.y) &&
							string(feature.body) &&
							(feature.audience === undefined || oneOf(["gm", "all"], feature.audience)),
					))))
	) {
		throw new ProtocolValidationError("map must include valid ASCII, SVG and seed data");
	}
	if ((type === "dice.roll" || type === "campaign.roll.request") && c.kind !== undefined && (typeof c.kind !== "string" || !isRollEventKind(c.kind))) {
		throw new ProtocolValidationError("Roll kind is unsupported");
	}
	if ((type === "dice.roll" || type === "campaign.roll.request") && c.actor !== undefined && (typeof c.actor !== "string" || !c.actor.trim())) {
		throw new ProtocolValidationError("Roll actor must not be empty");
	}
	if ((type === "dice.roll" || type === "dice.odds") && typeof c.expression === "string") {
		validateDiceExpression(c.expression, type === "dice.roll" ? "roll" : "analysis");
	}
	if (
		["campaign.journal", "campaign.scene", "campaign.clock", "sheet.create", "sheet.visibility"].includes(type) &&
		c.audience !== undefined &&
		!oneOf(["gm", "all"], c.audience)
	) {
		throw new ProtocolValidationError("Visibility audience must be all or gm");
	}
	if (type === "campaign.roll.visibility" && !oneOf(["gm", "player"], c.audience)) {
		throw new ProtocolValidationError("Roll audience must be gm or player");
	}
	if (type === "campaign.roll.request") {
		if (c.audience !== undefined && !oneOf(["gm", "player"], c.audience)) {
			throw new ProtocolValidationError("Roll audience must be gm or player");
		}
		if (typeof c.expression !== "string" || !c.expression.trim() || typeof c.requestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(c.requestId)) {
			throw new ProtocolValidationError("Roll requests need a valid ID and non-empty expression");
		}
		validateDiceExpression(c.expression, "roll");
	} else if (type.startsWith("campaign.roll.") && (typeof c.requestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(c.requestId))) {
		throw new ProtocolValidationError("Roll requests need a valid ID");
	}
	if (type === "campaign.context" && !oneOf(["gm", "player"], c.audience)) {
		throw new ProtocolValidationError("Context audience must be gm or player");
	}
	if (type === "oracle.answer" && (!oneOf(ORACLE_KINDS, c.kind) || (c.likelihood !== undefined && !oneOf(LIKELIHOODS, c.likelihood)))) {
		throw new ProtocolValidationError("Oracle kind or likelihood is unsupported");
	}
	if (type === "oracle.answer" && c.kind === "reaction" && c.modifier !== undefined && !Number.isInteger(c.modifier)) {
		throw new ProtocolValidationError("Reaction modifier must be an integer");
	}
	if (
		type === "campaign.agreement" &&
		(!oneOf(AGREEMENT_SECTIONS, c.section) || typeof c.body !== "string" || c.body.length > 2000 || /^##\s/m.test(c.body.trim()) || c.body.includes("\r"))
	)
		throw new ProtocolValidationError("Choose one agreement section and supply up to 2000 characters without level-two headings");
	if (type === "campaign.world" && c.section !== undefined && !oneOf(WORLD_SECTIONS, c.section)) {
		throw new ProtocolValidationError("Unknown campaign world section");
	}
	if (type === "map.moveActor" && (!Number.isInteger(c.x) || !Number.isInteger(c.y))) {
		throw new ProtocolValidationError("Map coordinates must be integers");
	}
	if (type === "deck.draw" && c.count !== undefined && (typeof c.count !== "number" || !Number.isInteger(c.count) || c.count < 1)) {
		throw new ProtocolValidationError("Draw count must be a positive integer");
	}
	if (type === "deck.pile" && c.operation === "recent" && c.count !== undefined && (typeof c.count !== "number" || !Number.isInteger(c.count) || c.count < 1)) {
		throw new ProtocolValidationError("Recent deck count must be a positive integer");
	}
	if (type === "deck.pile" && !oneOf(["status", "shuffle", "recent"], c.operation)) {
		throw new ProtocolValidationError("Deck pile operation must be status, shuffle or recent");
	}
	if (c.clearDeadline !== undefined && (typeof c.clearDeadline !== "boolean" || (c.clearDeadline && c.dueDay !== undefined)))
		throw new ProtocolValidationError("Choose a deadline or clear it");
	if (c.clearSource !== undefined && (typeof c.clearSource !== "boolean" || (c.clearSource && c.sourceId !== undefined)))
		throw new ProtocolValidationError("Choose a clock source or clear it");
	if (type === "campaign.clock" && c.sourceId !== undefined && (typeof c.sourceId !== "string" || !isNamespacedId(c.sourceId)))
		throw new ProtocolValidationError("Expected a clock source resource ID");
	if (
		type === "recall" &&
		c.reviewOffset !== undefined &&
		(typeof c.id !== "string" || !c.id.trim() || typeof c.reviewOffset !== "number" || !Number.isSafeInteger(c.reviewOffset) || c.reviewOffset < 0)
	)
		throw new ProtocolValidationError("Use reviewOffset with an exact correction ID");
	for (const day of [c.day, c.dueDay])
		if (day !== undefined && (typeof day !== "number" || !Number.isSafeInteger(day) || day < 0))
			throw new ProtocolValidationError("Expected a nonnegative fiction day");
	if (
		type === "campaign.clock" &&
		(c.close !== undefined || c.outcome !== undefined) &&
		(!oneOf(["resolved", "retired"], c.close) || typeof c.outcome !== "string" || !c.outcome.trim() || c.outcome.length > 500 || /[\r\n]/.test(c.outcome))
	)
		throw new ProtocolValidationError("Closing a clock requires resolved or retired and a short outcome");
	if (type === "campaign.clock" && c.segments !== undefined && (typeof c.segments !== "number" || !Number.isInteger(c.segments) || c.segments < 1)) {
		throw new ProtocolValidationError("Clock segments must be a positive integer");
	}
	if (type === "map.generate" && c.rooms !== undefined && (typeof c.rooms !== "number" || !Number.isInteger(c.rooms) || c.rooms < 1)) {
		throw new ProtocolValidationError("Map room count must be a positive integer");
	}
	if (type === "journal.get" && !isJournalId(c.id)) throw new ProtocolValidationError("Invalid journal ID");
	if (type === "journal.search") {
		if (
			typeof c.query !== "string" ||
			!c.query.trim() ||
			c.query.length > 256 ||
			(c.heading !== undefined && (typeof c.heading !== "string" || !c.heading.trim() || c.heading.length > 256))
		)
			throw new ProtocolValidationError("Journal search terms must contain 1–256 characters");
		if (c.before !== undefined && !isJournalId(c.before)) throw new ProtocolValidationError("Invalid journal cursor");
		if (c.limit !== undefined && (typeof c.limit !== "number" || !Number.isInteger(c.limit) || c.limit < 1 || c.limit > 20))
			throw new ProtocolValidationError("Journal limit must be an integer from 1 to 20");
	}
	if (
		type === "recall" &&
		c.updateOffset !== undefined &&
		(typeof c.id !== "string" || !c.id.trim() || typeof c.updateOffset !== "number" || !Number.isSafeInteger(c.updateOffset) || c.updateOffset < 0)
	)
		throw new ProtocolValidationError("An update offset requires an exact resource ID and a nonnegative safe integer");
	if (type === "recall") {
		if (c.goalState !== undefined && (c.kind !== "goal" || c.id !== undefined || !oneOf(GOAL_STATES, c.goalState)))
			throw new ProtocolValidationError("Use goalState with a goal list, not an exact ID");
		if (c.offset !== undefined && (c.id !== undefined || typeof c.offset !== "number" || !Number.isSafeInteger(c.offset) || c.offset < 0))
			throw new ProtocolValidationError("List offset must be a nonnegative safe integer without an exact ID");
	}
	if (type === "recall" && c.limit !== undefined && (typeof c.limit !== "number" || !Number.isInteger(c.limit) || c.limit < 1)) {
		throw new ProtocolValidationError("Recall limit must be a positive integer");
	}
	for (const key of required[type] ?? []) {
		const valid =
			key === "status"
				? stringMap(c[key])
				: key === "resource"
					? isRememberResourceInput(c[key])
					: key === "tile"
						? isProtocolTileSource(c[key])
						: key === "actors"
							? Array.isArray(c[key]) && (c[key] as unknown[]).every(isProtocolActor)
							: key === "map"
								? isProtocolRecord(c[key]) && string(c[key].ascii) && string(c[key].svg) && string(c[key].seed)
								: key === "x" || key === "y"
									? finite(c[key])
									: string(c[key]);
		if (!Object.hasOwn(c, key) || !valid) throw new ProtocolValidationError(`Missing or invalid required field for ${type}: ${key}`);
	}
	if (!isProtocolJsonValue(value)) throw new ProtocolValidationError("Command request must contain only JSON values");
	return value as unknown as CommandRequest;
}

/** Serialize only validated requests. */
export function serializeCommandRequest(value: unknown): string {
	const request = parseCommandRequest(value);
	try {
		const encoded = JSON.stringify(request);
		if (encoded === undefined) throw new Error("not serializable");
		return encoded;
	} catch {
		throw new ProtocolValidationError("Command request is not serializable");
	}
}
