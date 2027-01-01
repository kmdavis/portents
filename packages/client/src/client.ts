import { assertRollBudget, formatId, isRollEventKind, parse, parseId, splitRepeat } from "@portents/core";
import {
	isJournalId,
	isProtocolActor,
	isProtocolJsonValue,
	isProtocolRecord,
	isProtocolTileSource,
	PROTOCOL_ERROR_CODES,
	ProtocolValidationError,
	PROTOCOL_VERSION,
	serializeCommandRequest,
	type CommandRequest,
	type Command,
	type CommandResponse,
	type CommandResult,
	type ResultFor,
	type RedactedResult,
	type ProtocolErrorCode,
	type ProtocolError,
} from "./protocol.ts";

export class ProtocolCommandError extends Error {
	readonly code: ProtocolErrorCode;
	readonly details: ProtocolError["details"];

	constructor(error: ProtocolError) {
		super(error.message);
		this.name = "ProtocolCommandError";
		this.code = error.code;
		this.details = error.details;
	}
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}
function isIndexArray(value: unknown): boolean {
	return Array.isArray(value) && value.every((item) => Number.isInteger(item) && Number.isFinite(item) && item >= 0);
}

function isLedger(value: unknown): boolean {
	return (
		Array.isArray(value) &&
		value.every(
			(entry) =>
				isProtocolRecord(entry) &&
				typeof entry.id === "string" &&
				typeof entry.kind === "string" &&
				Object.keys(entry).every((key) => key === "id" || key === "kind"),
		)
	);
}

interface RollLedgerReference {
	readonly id: string;
	readonly kind: string;
}

interface RollOutcome {
	readonly lines: readonly string[];
	readonly totals: readonly number[];
	readonly ledger: readonly RollLedgerReference[];
}

function isRollLedger(value: unknown, expectedKind?: string): value is RollLedgerReference[] {
	if (!Array.isArray(value)) return false;
	const seen = new Set<string>();
	return value.every((entry) => {
		if (
			!isProtocolRecord(entry) ||
			typeof entry.id !== "string" ||
			typeof entry.kind !== "string" ||
			!isRollEventKind(entry.kind) ||
			Object.keys(entry).some((key) => key !== "id" && key !== "kind")
		)
			return false;
		const parsed = parseId(entry.id);
		if (
			parsed === undefined ||
			!Number.isSafeInteger(parsed.seq) ||
			parsed.seq < 1 ||
			parsed.kind !== entry.kind ||
			seen.has(entry.id) ||
			formatId(parsed.kind, parsed.seq, parsed.writer) !== entry.id ||
			(expectedKind !== undefined && entry.kind !== expectedKind)
		)
			return false;
		seen.add(entry.id);
		return true;
	});
}

function hasRollArrays(value: unknown): value is Record<string, unknown> & { lines: string[]; totals: number[] } {
	return (
		isProtocolRecord(value) &&
		isStringArray(value.lines) &&
		Array.isArray(value.totals) &&
		value.totals.length === value.lines.length &&
		value.totals.every((item) => typeof item === "number" && Number.isFinite(item))
	);
}

function isRollFields(value: unknown, expectedCount: number | undefined, includeType: boolean): value is RollOutcome {
	if (!hasRollArrays(value) || !isRollLedger(value.ledger) || value.ledger.length !== value.lines.length) return false;
	if (expectedCount !== undefined && value.lines.length !== expectedCount) return false;
	return Object.keys(value).every((key) => key === "lines" || key === "totals" || key === "ledger" || (includeType && key === "type"));
}

function isRollOutcome(value: unknown, expectedCount?: number): value is RollOutcome {
	return isRollFields(value, expectedCount, false);
}

function expectedRepeatCount(expression: unknown): number | undefined {
	if (typeof expression !== "string") return undefined;
	try {
		const repeated = splitRepeat(expression);
		assertRollBudget(parse(repeated.expression), repeated.times);
		return repeated.times;
	} catch {
		return undefined;
	}
}

function rollOutcomeMatchesExpression(value: unknown, expression: unknown): value is RollOutcome {
	const expectedCount = expectedRepeatCount(expression);
	return expectedCount !== undefined && isRollOutcome(value, expectedCount);
}

function isContextRollAction(value: unknown): boolean {
	return (
		isProtocolRecord(value) &&
		typeof value.requestId === "string" &&
		/^[A-Za-z0-9_-]{1,128}$/.test(value.requestId) &&
		typeof value.expression === "string" &&
		typeof value.reason === "string" &&
		(value.dc === undefined || (typeof value.dc === "number" && Number.isFinite(value.dc))) &&
		(value.status === "pending" || value.status === "completed" || value.status === "acknowledged") &&
		(value.result === undefined || rollOutcomeMatchesExpression(value.result, value.expression)) &&
		(value.status === "pending") === (value.result === undefined) &&
		Object.keys(value).every((key) => ["requestId", "expression", "reason", "dc", "status", "result"].includes(key))
	);
}

function sameRollOutcome(left: unknown, right: unknown): boolean {
	if (!isRollOutcome(left) || !isRollOutcome(right) || left.lines.length !== right.lines.length) return false;
	for (let index = 0; index < left.lines.length; index += 1) {
		if (
			left.lines[index] !== right.lines[index] ||
			left.totals[index] !== right.totals[index] ||
			left.ledger[index]?.id !== right.ledger[index]?.id ||
			left.ledger[index]?.kind !== right.ledger[index]?.kind
		)
			return false;
	}
	return true;
}

function contextRollsCorrelate(value: Record<string, unknown>): boolean {
	const pending = value.pendingRoll;
	const action = value.rollAction;
	if (action === undefined) {
		return pending === undefined || (isProtocolRecord(pending) && pending.id === undefined && pending.result === undefined);
	}
	if (!isProtocolRecord(action)) return false;
	if (action.status === "acknowledged") return pending === undefined;
	if (
		!isProtocolRecord(pending) ||
		pending.id !== action.requestId ||
		pending.expression !== action.expression ||
		pending.reason !== action.reason ||
		pending.dc !== action.dc
	)
		return false;
	if (action.status === "pending") return pending.result === undefined;
	if (action.status !== "completed") return false;
	if (value.audience === "gm") {
		if (!sameRollOutcome(pending.result, action.result)) return false;
	} else if (value.audience !== "player" || pending.result !== undefined) return false;
	const expectedKind = typeof pending.kind === "string" ? pending.kind : "roll";
	return isRollLedger(action.result && isProtocolRecord(action.result) ? action.result.ledger : undefined, expectedKind);
}

function isRecentLedger(value: unknown): boolean {
	return (
		Array.isArray(value) &&
		value.every(
			(entry) =>
				isProtocolRecord(entry) &&
				typeof entry.id === "string" &&
				typeof entry.kind === "string" &&
				(entry.reason === undefined || typeof entry.reason === "string") &&
				(entry.result === undefined || typeof entry.result === "string") &&
				Object.keys(entry).every((key) => ["id", "kind", "reason", "result"].includes(key)),
		)
	);
}
function scalarRecord(value: unknown): boolean {
	return (
		isProtocolRecord(value) &&
		Object.values(value).every((item) => typeof item === "string" || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item)))
	);
}

function isPlayerViewRoll(value: unknown): boolean {
	return (
		isProtocolRecord(value) &&
		typeof value.requestId === "string" &&
		/^[A-Za-z0-9_-]{1,128}$/.test(value.requestId) &&
		typeof value.expression === "string" &&
		typeof value.reason === "string" &&
		(value.dc === undefined || (typeof value.dc === "number" && Number.isFinite(value.dc))) &&
		(value.status === "pending" || value.status === "completed" || value.status === "acknowledged") &&
		(value.result === undefined || isRollFields(value.result, expectedRepeatCount(value.expression), false)) &&
		(value.status === "pending") === (value.result === undefined) &&
		Object.keys(value).every((key) => ["requestId", "expression", "reason", "dc", "status", "result"].includes(key))
	);
}

function isPlayerViewResult(value: Record<string, unknown>): boolean {
	return (
		value.type === "player-view" &&
		isProtocolRecord(value.campaign) &&
		typeof value.campaign.name === "string" &&
		typeof value.campaign.system === "string" &&
		Object.keys(value.campaign).every((key) => key === "name" || key === "system") &&
		Array.isArray(value.characters) &&
		value.characters.every(
			(character) =>
				isProtocolRecord(character) &&
				typeof character.name === "string" &&
				(character.concept === undefined || typeof character.concept === "string") &&
				scalarRecord(character.status) &&
				scalarRecord(character.abilities) &&
				(character.sheet === undefined || typeof character.sheet === "string") &&
				Object.keys(character).every((key) => ["name", "concept", "status", "abilities", "sheet"].includes(key)),
		) &&
		(value.scene === undefined ||
			(isProtocolRecord(value.scene) &&
				typeof value.scene.summary === "string" &&
				(value.scene.location === undefined || typeof value.scene.location === "string") &&
				(value.scene.time === undefined || typeof value.scene.time === "string") &&
				(value.scene.tension === undefined || typeof value.scene.tension === "string") &&
				Object.keys(value.scene).every((key) => ["summary", "location", "time", "tension"].includes(key)))) &&
		Array.isArray(value.clocks) &&
		value.clocks.every(
			(clock) =>
				isProtocolRecord(clock) &&
				typeof clock.name === "string" &&
				Number.isSafeInteger(clock.filled) &&
				Number.isSafeInteger(clock.segments) &&
				(clock.note === undefined || typeof clock.note === "string") &&
				Object.keys(clock).every((key) => ["name", "filled", "segments", "note"].includes(key)),
		) &&
		Array.isArray(value.journal) &&
		value.journal.every(
			(entry) =>
				isProtocolRecord(entry) &&
				typeof entry.heading === "string" &&
				typeof entry.body === "string" &&
				Object.keys(entry).every((key) => key === "heading" || key === "body"),
		) &&
		Array.isArray(value.resources) &&
		value.resources.every(
			(resource) =>
				isProtocolRecord(resource) &&
				typeof resource.id === "string" &&
				typeof resource.kind === "string" &&
				typeof resource.name === "string" &&
				typeof resource.body === "string" &&
				Object.keys(resource).every((key) => ["id", "kind", "name", "body"].includes(key)),
		) &&
		Array.isArray(value.maps) &&
		value.maps.every(
			(map) =>
				isProtocolRecord(map) &&
				typeof map.id === "string" &&
				typeof map.name === "string" &&
				isProtocolTileSource(map.tile) &&
				isIndexArray(map.discovered) &&
				isIndexArray(map.explored) &&
				isIndexArray(map.visible) &&
				Array.isArray(map.actors) &&
				map.actors.every(isProtocolActor) &&
				Array.isArray(map.features) &&
				map.features.every(
					(feature) =>
						isProtocolRecord(feature) &&
						typeof feature.id === "string" &&
						typeof feature.name === "string" &&
						Number.isInteger(feature.x) &&
						Number.isInteger(feature.y) &&
						typeof feature.body === "string" &&
						Object.keys(feature).every((key) => ["id", "name", "x", "y", "body"].includes(key)),
				) &&
				Object.keys(map).every((key) => ["id", "name", "tile", "discovered", "explored", "visible", "actors", "features"].includes(key)),
		) &&
		Array.isArray(value.rolls) &&
		value.rolls.every(isPlayerViewRoll) &&
		Object.keys(value).every((key) => ["type", "campaign", "characters", "scene", "clocks", "journal", "resources", "maps", "rolls"].includes(key))
	);
}

function isResult(value: unknown): value is CommandResult {
	if (!isProtocolRecord(value) || typeof value.type !== "string") return false;
	switch (value.type) {
		case "text":
			return (
				typeof value.text === "string" &&
				(value.ledger === undefined || isLedger(value.ledger)) &&
				Object.keys(value).every((key) => key === "type" || key === "text" || key === "ledger")
			);
		case "campaign-metadata":
			return (
				isProtocolRecord(value.campaign) &&
				typeof value.campaign.name === "string" &&
				typeof value.campaign.system === "string" &&
				typeof value.campaign.systemLine === "string" &&
				typeof value.campaign.sessions === "number" &&
				Number.isFinite(value.campaign.sessions) &&
				typeof value.campaign.rolls === "number" &&
				Number.isFinite(value.campaign.rolls) &&
				typeof value.campaign.draws === "number" &&
				Number.isFinite(value.campaign.draws) &&
				Object.keys(value.campaign).every((key) =>
					["name", "system", "systemLine", "edition", "settingId", "activeCharacter", "sessions", "rolls", "draws"].includes(key),
				) &&
				(value.campaign.edition === undefined || typeof value.campaign.edition === "string") &&
				(value.campaign.settingId === undefined || typeof value.campaign.settingId === "string") &&
				(value.campaign.activeCharacter === undefined || typeof value.campaign.activeCharacter === "string") &&
				Object.keys(value).every((key) => key === "type" || key === "campaign")
			);
		case "roll":
			return (
				hasRollArrays(value) &&
				Array.isArray(value.ledger) &&
				(value.ledger.length === 0 ? isLedger(value.ledger) : isRollFields(value, undefined, true)) &&
				Object.keys(value).every((key) => key === "type" || key === "lines" || key === "totals" || key === "ledger")
			);
		case "map":
			return (
				typeof value.ascii === "string" &&
				typeof value.svg === "string" &&
				typeof value.seed === "string" &&
				Object.keys(value).every((key) => key === "type" || key === "ascii" || key === "svg" || key === "seed")
			);
		case "map-view":
			return (
				isProtocolTileSource(value.tile) &&
				Array.isArray(value.actors) &&
				value.actors.every(isProtocolActor) &&
				isIndexArray(value.explored) &&
				isIndexArray(value.visible) &&
				(value.sightRadius === undefined || (typeof value.sightRadius === "number" && Number.isFinite(value.sightRadius) && value.sightRadius >= 0)) &&
				Object.keys(value).every((key) => ["type", "tile", "actors", "explored", "visible", "sightRadius"].includes(key))
			);
		case "campaigns":
			return (
				Array.isArray(value.campaigns) &&
				value.campaigns.every(
					(campaign) =>
						isProtocolRecord(campaign) &&
						typeof campaign.id === "string" &&
						typeof campaign.name === "string" &&
						(campaign.system === undefined || typeof campaign.system === "string") &&
						Object.keys(campaign).every((key) => key === "id" || key === "name" || key === "system"),
				) &&
				Object.keys(value).every((key) => key === "type" || key === "campaigns")
			);
		case "catalog":
			return isStringArray(value.ids) && Object.keys(value).every((key) => key === "type" || key === "ids");
		case "clock":
			return (
				typeof value.name === "string" &&
				typeof value.filled === "number" &&
				Number.isFinite(value.filled) &&
				typeof value.segments === "number" &&
				Number.isFinite(value.segments) &&
				Object.keys(value).every((key) => key === "type" || key === "name" || key === "filled" || key === "segments" || key === "note") &&
				(value.note === undefined || typeof value.note === "string")
			);
		case "deck-state":
			return (
				typeof value.deckId === "string" &&
				typeof value.total === "number" &&
				Number.isSafeInteger(value.total) &&
				value.total >= 0 &&
				typeof value.remaining === "number" &&
				Number.isSafeInteger(value.remaining) &&
				value.remaining >= 0 &&
				typeof value.discarded === "number" &&
				Number.isSafeInteger(value.discarded) &&
				value.discarded >= 0 &&
				(value.shuffledAt === undefined || typeof value.shuffledAt === "string") &&
				(value.cards === undefined || isStringArray(value.cards)) &&
				(value.reshuffled === undefined || typeof value.reshuffled === "boolean") &&
				(value.ledger === undefined || isLedger(value.ledger)) &&
				Object.keys(value).every((key) => ["type", "deckId", "total", "remaining", "discarded", "shuffledAt", "cards", "reshuffled", "ledger"].includes(key))
			);
		case "remembered":
			return (
				typeof value.id === "string" &&
				typeof value.name === "string" &&
				typeof value.path === "string" &&
				(value.ledger === undefined ||
					(isProtocolRecord(value.ledger) &&
						typeof value.ledger.id === "string" &&
						typeof value.ledger.kind === "string" &&
						Object.keys(value.ledger).every((key) => key === "id" || key === "kind"))) &&
				Object.keys(value).every((key) => ["type", "id", "name", "path", "ledger"].includes(key))
			);
		case "context":
			return (
				(value.audience === "gm" || value.audience === "player") &&
				isProtocolRecord(value.campaign) &&
				typeof value.campaign.name === "string" &&
				typeof value.campaign.system === "string" &&
				typeof value.campaign.systemLine === "string" &&
				(value.campaign.sessions === undefined || (typeof value.campaign.sessions === "number" && Number.isFinite(value.campaign.sessions))) &&
				(value.campaign.rolls === undefined || (typeof value.campaign.rolls === "number" && Number.isFinite(value.campaign.rolls))) &&
				(value.campaign.draws === undefined || (typeof value.campaign.draws === "number" && Number.isFinite(value.campaign.draws))) &&
				(value.campaign.edition === undefined || typeof value.campaign.edition === "string") &&
				(value.campaign.settingId === undefined || typeof value.campaign.settingId === "string") &&
				(value.campaign.activeCharacter === undefined || typeof value.campaign.activeCharacter === "string") &&
				Object.keys(value.campaign).every((key) =>
					["name", "system", "systemLine", "edition", "settingId", "activeCharacter", "sessions", "rolls", "draws"].includes(key),
				) &&
				(value.audience === "gm" ||
					(value.campaign.edition === undefined &&
						value.campaign.settingId === undefined &&
						value.campaign.activeCharacter === undefined &&
						value.campaign.sessions === undefined &&
						value.campaign.rolls === undefined &&
						value.campaign.draws === undefined)) &&
				Array.isArray(value.characters) &&
				value.characters.every(
					(character) =>
						isProtocolRecord(character) &&
						typeof character.name === "string" &&
						isProtocolRecord(character.status) &&
						Object.values(character.status).every(
							(item) => typeof item === "string" || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item)),
						) &&
						(character.sheet === undefined || typeof character.sheet === "string") &&
						Object.keys(character).every((key) => key === "name" || key === "status" || key === "sheet"),
				) &&
				Array.isArray(value.clocks) &&
				value.clocks.every(
					(clock) =>
						isProtocolRecord(clock) &&
						typeof clock.name === "string" &&
						typeof clock.filled === "number" &&
						Number.isFinite(clock.filled) &&
						typeof clock.segments === "number" &&
						Number.isFinite(clock.segments) &&
						Object.keys(clock).every((key) => key === "name" || key === "filled" || key === "segments"),
				) &&
				Array.isArray(value.recentLedger) &&
				isRecentLedger(value.recentLedger) &&
				Array.isArray(value.resources) &&
				value.resources.every(
					(resource) =>
						isProtocolRecord(resource) &&
						typeof resource.id === "string" &&
						typeof resource.kind === "string" &&
						typeof resource.name === "string" &&
						typeof resource.body === "string" &&
						Object.keys(resource).every((key) => ["id", "kind", "name", "body"].includes(key)),
				) &&
				(value.scene === undefined ||
					(isProtocolRecord(value.scene) &&
						Object.values(value.scene).every((item) => typeof item === "string") &&
						Object.keys(value.scene).every((key) => ["summary", "location", "time", "tension"].includes(key)))) &&
				(value.pendingRoll === undefined ||
					(isProtocolRecord(value.pendingRoll) &&
						(value.pendingRoll.id === undefined || typeof value.pendingRoll.id === "string") &&
						typeof value.pendingRoll.expression === "string" &&
						typeof value.pendingRoll.reason === "string" &&
						(value.pendingRoll.dc === undefined || (typeof value.pendingRoll.dc === "number" && Number.isFinite(value.pendingRoll.dc))) &&
						(value.pendingRoll.kind === undefined || (typeof value.pendingRoll.kind === "string" && isRollEventKind(value.pendingRoll.kind))) &&
						(value.pendingRoll.actor === undefined || typeof value.pendingRoll.actor === "string") &&
						typeof value.pendingRoll.requestedAt === "string" &&
						(value.pendingRoll.result === undefined || rollOutcomeMatchesExpression(value.pendingRoll.result, value.pendingRoll.expression)) &&
						Object.keys(value.pendingRoll).every((key) => ["id", "expression", "reason", "dc", "kind", "actor", "requestedAt", "result"].includes(key)))) &&
				(value.rollAction === undefined || isContextRollAction(value.rollAction)) &&
				contextRollsCorrelate(value) &&
				(value.audience !== "player" || value.pendingRoll === undefined || (isProtocolRecord(value.pendingRoll) && typeof value.pendingRoll.id === "string")) &&
				(value.agreements === undefined || typeof value.agreements === "string") &&
				(value.corrections === undefined || typeof value.corrections === "string") &&
				(value.decisions === undefined || typeof value.decisions === "string") &&
				(value.encounters === undefined || typeof value.encounters === "string") &&
				(value.timeline === undefined || typeof value.timeline === "string") &&
				(value.activeGoals === undefined || typeof value.activeGoals === "string") &&
				(value.recentJournal === undefined || typeof value.recentJournal === "string") &&
				Object.keys(value).every((key) =>
					[
						"type",
						"audience",
						"campaign",
						"scene",
						"characters",
						"clocks",
						"pendingRoll",
						"rollAction",
						"agreements",
						"activeGoals",
						"timeline",
						"corrections",
						"decisions",
						"encounters",
						"recentJournal",
						"recentLedger",
						"resources",
					].includes(key),
				) &&
				(value.audience !== "player" ||
					(value.scene === undefined &&
						value.agreements === undefined &&
						value.corrections === undefined &&
						value.decisions === undefined &&
						value.encounters === undefined &&
						value.timeline === undefined &&
						value.activeGoals === undefined &&
						value.recentJournal === undefined &&
						value.clocks.length === 0 &&
						value.recentLedger.length === 0))
			);
		case "journal-entry":
			return (
				isJournalId(value.id) &&
				typeof value.heading === "string" &&
				typeof value.body === "string" &&
				(value.audience === "gm" || value.audience === "all") &&
				Object.keys(value).length === 5
			);
		case "journal-matches":
			return (
				Array.isArray(value.matches) &&
				value.matches.length <= 20 &&
				value.matches.every(
					(m) =>
						isProtocolRecord(m) &&
						Object.keys(m).length === 3 &&
						isJournalId(m.id) &&
						typeof m.heading === "string" &&
						m.heading.length <= 120 &&
						typeof m.snippet === "string" &&
						m.snippet.length <= 240,
				) &&
				(value.nextBefore === undefined || (isJournalId(value.nextBefore) && value.nextBefore === value.matches.at(-1)?.id)) &&
				Object.keys(value).every((k) => ["type", "matches", "nextBefore"].includes(k))
			);
		case "player-view":
			return isPlayerViewResult(value);
		case "redacted":
			return Object.keys(value).length === 1;
		case "empty":
			return Object.keys(value).length === 1;
		default:
			return false;
	}
}

/** Validate a reply from an HTTP or other transport binding. */
export function parseCommandResponse(value: unknown): CommandResponse {
	if (!isProtocolJsonValue(value)) throw new ProtocolValidationError("Response must contain only JSON values");
	if (!isProtocolRecord(value) || !Number.isInteger(value.version) || value.version !== PROTOCOL_VERSION) {
		throw new ProtocolValidationError("Unsupported or invalid protocol response version", "UNSUPPORTED_VERSION");
	}
	if (Object.keys(value).some((key) => !["version", "result", "error", "revision"].includes(key))) {
		throw new ProtocolValidationError("Response contains an unknown field");
	}
	if (Object.hasOwn(value, "revision") && (typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 0)) {
		throw new ProtocolValidationError("Response revision must be a non-negative safe integer");
	}
	if ((value.result === undefined) === (value.error === undefined)) {
		throw new ProtocolValidationError("Response must contain exactly one result or error");
	}
	if (value.result !== undefined) {
		if (!isResult(value.result)) throw new ProtocolValidationError("Response result does not match the protocol schema");
	} else {
		const error = value.error;
		if (
			!isProtocolRecord(error) ||
			!PROTOCOL_ERROR_CODES.includes(error.code as ProtocolErrorCode) ||
			typeof error.message !== "string" ||
			(error.details !== undefined && !isProtocolRecord(error.details)) ||
			Object.keys(error).some((key) => key !== "code" && key !== "message" && key !== "details")
		) {
			throw new ProtocolValidationError("Response error does not match the protocol schema");
		}
	}
	return value as unknown as CommandResponse;
}

function expectedResultTypes(command: Command): readonly CommandResult["type"][] {
	switch (command.type) {
		case "campaign.roll.request":
		case "campaign.roll.visibility":
		case "campaign.roll.acknowledge":
		case "campaign.roll.decline":
			return ["empty"];
		case "campaign.roll.resolve":
			return ["roll"];
		case "journal.search":
			return ["journal-matches"];
		case "journal.get":
			return ["journal-entry"];
		case "campaign.context":
			return ["context"];
		case "campaign.playerView":
			return ["player-view"];
		case "campaign.open":
		case "campaign.load":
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
			return ["text"];
		case "campaign.metadata":
			return ["campaign-metadata"];
		case "campaign.map.save":
			return ["remembered"];
		case "campaign.close":
		case "campaign.agreement":
		case "campaign.journal":
		case "campaign.scene":
		case "campaign.setting":
		case "campaign.system":
		case "sheet.setMain":
		case "sheet.visibility":
		case "sheet.setSection":
		case "sheet.appendSection":
			return ["empty"];
		case "campaign.world":
			return command.body === undefined ? ["text"] : ["empty"];
		case "campaign.list":
		case "campaign.create":
			return ["campaigns"];
		case "campaign.clock":
			return ["clock"];
		case "dice.roll":
			return ["roll"];
		case "deck.draw":
		case "deck.pile":
			return ["deck-state"];
		case "deck.list":
		case "table.list":
			return ["catalog"];
		case "map.generate":
			return ["map"];
		case "map.moveActor":
			return ["map-view"];
		case "remember":
			return ["remembered"];
		default: {
			const unreachable: never = command;
			return unreachable;
		}
	}
}
function rollResultMatchesCommand(command: Command, result: Extract<CommandResult, { type: "roll" }>): boolean {
	switch (command.type) {
		case "dice.roll": {
			const count = expectedRepeatCount(command.expression);
			if (count === undefined || result.lines.length !== count) return false;
			if (command.campaignId === undefined) return result.ledger.length === 0;
			const expectedKind = command.kind ?? "roll";
			return result.ledger.length === count && result.ledger.every((entry) => entry.kind === expectedKind);
		}
		case "campaign.roll.resolve":
			return result.ledger.length > 0;
		default:
			return true;
	}
}

/** Validate a response envelope and its correspondence to the originating request. */
export function parseCommandResponseForRequest(request: CommandRequest, value: unknown): CommandResponse {
	const response = parseCommandResponse(value);
	if (response.error !== undefined) return response;
	if (response.result === undefined) throw new ProtocolValidationError("Protocol response has no result");
	const { command } = request;
	if (command.type === "journal.get" && response.result.type === "journal-entry" && response.result.id !== command.id)
		throw new ProtocolValidationError("Journal ID does not match request");
	if (command.type === "campaign.context" && response.result.type === "context" && response.result.audience !== command.audience) {
		throw new ProtocolValidationError("Response context audience does not match the command");
	}
	if (response.result.type === "redacted") {
		if (request.projection !== "player") throw new ProtocolValidationError("Redacted results require the player projection");
	} else if (!expectedResultTypes(command).includes(response.result.type)) {
		throw new ProtocolValidationError("Response result does not match the command type");
	}
	if (response.result.type === "roll" && !rollResultMatchesCommand(command, response.result)) {
		throw new ProtocolValidationError("Roll response does not match the command");
	}
	return response;
}

/** A typed client over a transport that accepts a JSON request body. */
export function createCommandClient(transport: (body: string) => Promise<unknown>): CommandClient {
	async function send<C extends Command>(command: C, options?: CommandClientOptions): Promise<{ result: ResultFor<C> | RedactedResult; revision?: number }> {
		const request: CommandRequest = {
			version: PROTOCOL_VERSION,
			command,
			...options,
		};
		const response = parseCommandResponseForRequest(request, await transport(serializeCommandRequest(request)));
		if (response.error !== undefined) throw new ProtocolCommandError(response.error);
		if (response.result === undefined) throw new ProtocolValidationError("Protocol response has no result");
		return { result: response.result as ResultFor<C> | RedactedResult, ...(response.revision === undefined ? {} : { revision: response.revision }) };
	}
	const execute = async (command: Command, options?: CommandClientOptions) => (await send(command, options)).result;
	const executeWithRevision = async (command: Command, options?: CommandClientOptions) => send(command, options);
	return {
		execute: execute as CommandClient["execute"],
		executeWithRevision: executeWithRevision as CommandClient["executeWithRevision"],
	};
}

export interface CommandClientOptions {
	readonly expectedRevision?: number;
	readonly idempotencyKey?: string;
	readonly projection?: "player";
}

export interface CommandClient {
	execute<C extends Command>(command: C, options?: Omit<CommandClientOptions, "projection"> & { readonly projection?: never }): Promise<ResultFor<C>>;
	execute<C extends Command>(command: C, options: CommandClientOptions & { readonly projection: "player" }): Promise<ResultFor<C> | RedactedResult>;
	execute<C extends Command>(command: C, options?: CommandClientOptions): Promise<ResultFor<C> | RedactedResult>;
	executeWithRevision<C extends Command>(
		command: C,
		options?: Omit<CommandClientOptions, "projection"> & { readonly projection?: never },
	): Promise<{ result: ResultFor<C>; revision?: number }>;
	executeWithRevision<C extends Command>(
		command: C,
		options: CommandClientOptions & { readonly projection: "player" },
	): Promise<{ result: ResultFor<C> | RedactedResult; revision?: number }>;
	executeWithRevision<C extends Command>(command: C, options?: CommandClientOptions): Promise<{ result: ResultFor<C> | RedactedResult; revision?: number }>;
}
