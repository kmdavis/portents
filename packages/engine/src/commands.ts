import {
	appendToSection,
	ResourceContractError,
	CampaignError,
	createPile,
	formatCard,
	isRollEventKind,
	isVisibleInProjection,
	resourceVisibleTo,
	queryResourceRecords,
	moveActor,
	parseTile,
	pileMatchesDeck,
	pileStatus,
	recomputeVisibility,
	recentlyDrawn,
	renderAscii,
	setSection,
	stringifySheet,
	type Actor,
	type Campaign,
	type MapView,
	type ResourceAudience,
	type Scalar,
	type TileSource,
} from "@portents/core";
import {
	isProtocolActor,
	ProtocolValidationError,
	PROTOCOL_VERSION,
	normalizeProtocolError,
	parseCommandRequest,
	type CommandResult,
	type LedgerReference,
	type PlayerViewMapFeature,
	type PlayerViewResult,
	type PlayerViewRoll,
} from "@portents/client/protocol";
import type { GameSession } from "./session.ts";

export interface CampaignIdentityMap {
	/** Convert a public campaign ID to this local session's storage slug. */
	readonly toSlug: (campaignId: string) => string;
	/** Convert a local storage slug to the public identity returned by list/create. */
	readonly toId: (campaignSlug: string) => string;
}

export interface ExecuteCommandOptions {
	readonly campaignIdentity?: CampaignIdentityMap;
	/** Trusted result of checking the saved attempt inside the campaign transaction. */
	readonly checkedDecisionAttempt?: "committed" | "uncommitted";
}

const text = (value: string): CommandResult => ({ type: "text", text: value });
function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function scalarFields(value: unknown): Record<string, Scalar> {
	const record = asRecord(value);
	if (!record) return {};
	return Object.fromEntries(
		Object.entries(record).filter(([, item]) => typeof item === "string" || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))),
	) as Record<string, Scalar>;
}

function audienceList(value: unknown): readonly ResourceAudience[] | undefined {
	if (typeof value === "string") return [value as ResourceAudience];
	return Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as ResourceAudience[]) : undefined;
}

function storedActors(value: unknown): Actor[] {
	if (typeof value !== "string") return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) && parsed.every(isProtocolActor) ? (parsed as Actor[]) : [];
	} catch {
		return [];
	}
}

function storedFeatures(value: unknown): unknown[] {
	if (typeof value !== "string") return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}
export function projectPlayerRollResult(value: unknown): PlayerViewRoll["result"] | undefined {
	const result = asRecord(value);
	if (
		!result ||
		!Array.isArray(result.lines) ||
		result.lines.length === 0 ||
		!result.lines.every((line) => typeof line === "string") ||
		!Array.isArray(result.totals) ||
		result.totals.length !== result.lines.length ||
		!result.totals.every((total) => typeof total === "number" && Number.isFinite(total)) ||
		!Array.isArray(result.ledger) ||
		result.ledger.length !== result.lines.length
	) {
		return undefined;
	}
	const ledger: LedgerReference[] = [];
	for (const ledgerEntryValue of result.ledger) {
		const entry = asRecord(ledgerEntryValue);
		if (!entry || typeof entry.id !== "string" || typeof entry.kind !== "string" || !isRollEventKind(entry.kind)) return undefined;
		ledger.push({ id: entry.id, kind: entry.kind });
	}
	return {
		lines: result.lines as string[],
		totals: result.totals as number[],
		ledger,
	};
}

function projectMapFeature(value: unknown, width: number, height: number, visible: ReadonlySet<number>): PlayerViewMapFeature | undefined {
	const feature = asRecord(value);
	if (!feature) return undefined;
	const audience = feature.audience === undefined ? undefined : typeof feature.audience === "string" ? [feature.audience as ResourceAudience] : [];
	if (
		!isVisibleInProjection(audience, "player", ["all"]) ||
		typeof feature.id !== "string" ||
		typeof feature.name !== "string" ||
		typeof feature.body !== "string" ||
		!Number.isInteger(feature.x) ||
		!Number.isInteger(feature.y) ||
		(feature.x as number) < 0 ||
		(feature.y as number) < 0 ||
		(feature.x as number) >= width ||
		(feature.y as number) >= height
	) {
		return undefined;
	}
	const index = (feature.y as number) * width + (feature.x as number);
	if (!visible.has(index)) return undefined;
	return {
		id: feature.id,
		name: feature.name,
		x: feature.x as number,
		y: feature.y as number,
		body: feature.body,
	};
}

async function projectPlayerView(campaign: Campaign): Promise<PlayerViewResult> {
	const characters: PlayerViewResult["characters"][number][] = [];
	for (const name of await campaign.listCharacters()) {
		const sheet = await campaign.readCharacter(name);
		if (!sheet || !isVisibleInProjection(audienceList(sheet.data.audience), "player") || typeof sheet.data.name !== "string") continue;
		const status = scalarFields(sheet.data.status);
		const abilities = scalarFields(sheet.data.abilities);
		characters.push({
			name: sheet.data.name,
			...(typeof sheet.data.concept === "string" ? { concept: sheet.data.concept } : {}),
			status,
			abilities,
			sheet: stringifySheet({
				data: {
					name: sheet.data.name,
					...(typeof sheet.data.concept === "string" ? { concept: sheet.data.concept } : {}),
					status,
					abilities,
				},
				body: sheet.body,
			}),
		});
	}

	const scene = campaign.scene;
	const visibleScene =
		scene && isVisibleInProjection(scene.audience ? [scene.audience] : undefined, "player")
			? {
					summary: scene.summary,
					...(scene.location === undefined ? {} : { location: scene.location }),
					...(scene.time === undefined ? {} : { time: scene.time }),
					...(scene.tension === undefined ? {} : { tension: scene.tension }),
				}
			: undefined;
	const clocks = campaign.clocks
		.filter((clock) => isVisibleInProjection(clock.audience ? [clock.audience] : undefined, "player"))
		.map(({ name, filled, segments, note }) => ({ name, filled, segments, ...(note === undefined ? {} : { note }) }));
	const journal = (await campaign.journalEntries(50))
		.filter((entry) => isVisibleInProjection([entry.audience], "player"))
		.map(({ heading, body }) => ({ heading, body }));
	const resources = (await campaign.allResources())
		.filter(({ resource }) => resource.kind !== "map" && resourceVisibleTo(resource, "all"))
		.sort((left, right) => (left.resource.id < right.resource.id ? -1 : left.resource.id > right.resource.id ? 1 : 0))
		.map(({ resource }) => ({ id: resource.id, kind: resource.kind, name: resource.name, body: resource.body }));

	const maps: PlayerViewResult["maps"][number][] = [];
	for (const { resource } of await campaign.allResources("map")) {
		if (!resourceVisibleTo(resource, "all")) continue;
		const tileSource: TileSource = { id: resource.id, name: resource.name, art: resource.body.split("\n") };
		let tile;
		try {
			tile = parseTile(tileSource);
		} catch {
			continue;
		}
		const metadata = resource.metadata ?? {};
		const rawDiscovery = metadata.explored;
		const discovered =
			Array.isArray(rawDiscovery) &&
			rawDiscovery.every(
				(index) =>
					typeof index === "number" &&
					Number.isSafeInteger(index) &&
					index >= 0 &&
					index < tile.width * tile.height &&
					tile.cells[Math.floor(index / tile.width)]?.[index % tile.width] !== "void",
			)
				? [...new Set(rawDiscovery as number[])].sort((left, right) => left - right)
				: [];
		const actors = storedActors(metadata.actors).filter(
			(actor) =>
				Number.isInteger(actor.x) &&
				Number.isInteger(actor.y) &&
				actor.x >= 0 &&
				actor.y >= 0 &&
				actor.x < tile.width &&
				actor.y < tile.height &&
				tile.cells[actor.y]?.[actor.x] !== "void",
		);
		const isPartyActor = (actor: Actor) => actor.kind === "pc" || actor.kind === "ally";
		const visibilityActors = actors.map((actor) => (isPartyActor(actor) ? actor : { ...actor, sees: false }));
		const sightRadius =
			typeof metadata.sightRadius === "number" && Number.isFinite(metadata.sightRadius) && metadata.sightRadius >= 0 ? metadata.sightRadius : 0;
		const initial: MapView = { map: tile, explored: new Set(discovered), visible: new Set(), actors: visibilityActors, sightRadius };
		const current = recomputeVisibility(initial);
		const visible = [...current.visible].sort((left, right) => left - right);
		const visibleSet = new Set(visible);
		const terrainKnown = new Set([...discovered, ...visible]);
		const maskedAscii = renderAscii(tile)
			.split("\n")
			.map((row, y) => [...row].map((glyph, x) => (terrainKnown.has(y * tile.width + x) ? glyph : " ")).join(""));
		const playerTile: TileSource = { id: resource.id, name: resource.name, art: maskedAscii };
		const party = actors
			.filter((actor) => isPartyActor(actor) || visibleSet.has(actor.y * tile.width + actor.x))
			.map((actor) => ({
				id: actor.id,
				name: actor.name,
				x: actor.x,
				y: actor.y,
				kind: actor.kind,
				...(actor.glyph === undefined ? {} : { glyph: actor.glyph }),
				...(actor.colour === undefined ? {} : { colour: actor.colour }),
			}));
		maps.push({
			id: resource.id,
			name: resource.name,
			tile: playerTile,
			discovered,
			explored: discovered.filter((index) => !visibleSet.has(index)),
			visible,
			actors: party,
			features: storedFeatures(metadata.features)
				.map((feature) => projectMapFeature(feature, tile.width, tile.height, visibleSet))
				.filter((feature): feature is PlayerViewMapFeature => feature !== undefined),
		});
	}

	const rolls: Array<PlayerViewResult["rolls"][number]> = [];
	for (const action of await campaign.listRollActions()) {
		if (action.audience !== "player" || action.status === "declined") continue;
		const result = projectPlayerRollResult(action.result);
		rolls.push({
			requestId: action.id,
			expression: action.expression,
			reason: action.reason,
			...(action.dc === undefined ? {} : { dc: action.dc }),
			status: action.status,
			...(result === undefined ? {} : { result }),
		});
	}

	return {
		type: "player-view",
		campaign: { name: campaign.name, system: campaign.systemLine },
		characters,
		...(visibleScene ? { scene: visibleScene } : {}),
		clocks,
		journal,
		resources,
		maps,
		rolls,
	};
}

function fail(error: unknown): never {
	throw normalizeProtocolError(error);
}

/** Validate and execute one versioned command against the local session facade. */
async function executeCommandRaw(session: GameSession, input: unknown, options: ExecuteCommandOptions = {}): Promise<CommandResult> {
	const request = parseCommandRequest(input);
	if (request.version !== PROTOCOL_VERSION) {
		throw new ProtocolValidationError("Unsupported protocol version", "UNSUPPORTED_VERSION");
	}
	const command = request.command;
	const resolveSlug = options.campaignIdentity?.toSlug ?? ((id: string) => id);
	const resolveId = options.campaignIdentity?.toId ?? ((slug: string) => slug);
	const getCampaign = async (id: string): Promise<Campaign> => {
		const slug = resolveSlug(id);
		if (!slug) throw new ProtocolValidationError("Campaign ID does not resolve", "NOT_FOUND");
		const campaign = session.campaign?.slug === slug ? session.campaign : await session.loadCampaign(slug);
		if (campaign.slug !== slug) throw new ProtocolValidationError("Campaign ID does not resolve", "NOT_FOUND");
		return campaign;
	};
	const campaignIdFor = (slug: string): string => {
		const id = resolveId(slug);
		if (!id) throw new ProtocolValidationError("Campaign identity mapping returned an empty ID", "INTERNAL_ERROR");
		return id;
	};

	try {
		switch (command.type) {
			case "campaign.open":
			case "campaign.load": {
				const slug = resolveSlug(command.campaignId);
				if (!slug) throw new ProtocolValidationError("Campaign ID does not resolve", "NOT_FOUND");
				const campaign = await session.openCampaign(slug);
				return text(`${campaign.name} (${campaign.systemLine})`);
			}
			case "campaign.close": {
				const campaign = await getCampaign(command.campaignId);
				if (session.campaign?.slug === campaign.slug) session.closeCampaign();
				return { type: "empty" };
			}
			case "campaign.metadata": {
				const campaign = await getCampaign(command.campaignId);
				return {
					type: "campaign-metadata",
					campaign: {
						name: campaign.name,
						system: campaign.system,
						systemLine: campaign.systemLine,
						...(campaign.edition === undefined ? {} : { edition: campaign.edition }),
						...(campaign.settingId === undefined ? {} : { settingId: campaign.settingId }),
						...(campaign.activeCharacter === undefined ? {} : { activeCharacter: campaign.activeCharacter }),
						...campaign.counters,
					},
				};
			}
			case "campaign.brief":
				return text(await (await getCampaign(command.campaignId)).brief());
			case "campaign.list":
				return {
					type: "campaigns",
					campaigns: (await session.listCampaigns()).map((campaign) => ({
						id: campaignIdFor(campaign.slug),
						name: campaign.name,
						system: campaign.systemLine,
					})),
				};
			case "campaign.create": {
				const campaign = await session.createCampaign(command.name, command.system, {
					premise: command.premise,
					tone: command.tone,
					safety: command.safety,
					settingId: command.settingId,
				});
				return {
					type: "campaigns",
					campaigns: [{ id: campaignIdFor(campaign.slug), name: campaign.name, system: campaign.systemLine }],
				};
			}
			case "journal.get":
			case "journal.search": {
				const campaign = await getCampaign(command.campaignId);
				// Use the same legacy/index boundaries as player view. Positions are stable under append.
				const entries = await campaign.journalEntries(Number.MAX_SAFE_INTEGER);
				if (command.type === "journal.get") {
					const entry = entries[Number(command.id.slice(2)) - 1];
					if (!entry) throw new ProtocolValidationError("Journal entry not found", "NOT_FOUND");
					return { type: "journal-entry", id: command.id, ...entry };
				}
				const term = command.query.trim().toLowerCase();
				const heading = command.heading?.trim().toLowerCase();
				const matches: { id: string; heading: string; snippet: string }[] = [];
				const end = command.before ? Number(command.before.slice(2)) - 1 : entries.length;
				for (let i = Math.min(end, entries.length) - 1; i >= 0; i--) {
					const entry = entries[i]!;
					const title = entry.heading.toLowerCase();
					if (heading && !title.includes(heading)) continue;
					const index = entry.body.toLowerCase().indexOf(term);
					if (index < 0 && !title.includes(term)) continue;
					if (matches.length === (command.limit ?? 10)) return { type: "journal-matches", matches, nextBefore: matches[matches.length - 1]!.id };
					const context = Math.min(60, Math.max(0, 240 - term.length));
					const start = Math.max(0, index - context);
					matches.push({ id: `j-${i + 1}`, heading: entry.heading.slice(0, 120), snippet: entry.body.slice(start, start + 240) });
				}
				return { type: "journal-matches", matches };
			}
			case "campaign.agreement":
				await (await getCampaign(command.campaignId)).setOverviewSection(command.section, command.body);
				return { type: "empty" };
			case "campaign.journal":
				await (await getCampaign(command.campaignId)).journal(command.heading, command.body, command.audience);
				return { type: "empty" };
			case "campaign.scene":
				await (await getCampaign(command.campaignId)).setScene(
					{
						summary: command.summary,
						...(command.location === undefined ? {} : { location: command.location }),
						...(command.time === undefined ? {} : { time: command.time }),
						...(command.tension === undefined ? {} : { tension: command.tension }),
						...(command.audience === undefined ? {} : { audience: command.audience }),
					},
					command.day,
				);
				return { type: "empty" };
			case "campaign.world": {
				const campaign = await getCampaign(command.campaignId);
				if (command.body === undefined) {
					return text(command.section ? await campaign.worldSection(command.section) : await campaign.readWorld());
				}
				if (!command.section) throw new ProtocolValidationError("World updates require a section");
				await campaign.addToWorld(command.section, command.body);
				return { type: "empty" };
			}
			case "campaign.setting":
				await (await getCampaign(command.campaignId)).setSetting(command.setting);
				return { type: "empty" };
			case "campaign.system":
				await (await getCampaign(command.campaignId)).setSystem(command.system);
				return { type: "empty" };
			case "campaign.clock": {
				const clock = await (await getCampaign(command.campaignId)).setClock(
					command.name,
					command.filled,
					command.segments,
					command.body,
					command.audience,
					command,
				);
				return {
					type: "clock",
					name: clock.name,
					filled: clock.filled,
					segments: clock.segments,
					...(clock.note === undefined ? {} : { note: clock.note }),
				};
			}
			case "dice.roll": {
				const campaign = command.campaignId === undefined ? undefined : await getCampaign(command.campaignId);
				const outcome = await session.roll(command.expression, {
					dc: command.dc,
					reason: command.reason,
					kind: command.kind,
					actor: command.actor,
					record: campaign !== undefined,
					...(campaign ? { campaign } : {}),
				});
				const ledger: LedgerReference[] = outcome.ids.map((id) => ({ id, kind: command.kind ?? "roll" }));
				return { type: "roll", lines: outcome.lines, totals: outcome.totals, ledger };
			}
			case "deck.pile": {
				const operation = command.operation;
				const campaign = await getCampaign(command.campaignId);
				const deck = session.registry.requireDeck(command.deckId);
				let pile = await campaign.pileFor(deck);
				let reshuffled = false;
				if (operation === "shuffle") {
					pile = await campaign.reshuffle(deck);
					reshuffled = true;
				} else if (!pile || !pileMatchesDeck(deck, pile)) {
					pile = createPile(deck);
					reshuffled = true;
					if (operation === "status") await campaign.savePile(deck.id, pile);
				}
				const shuffleEntry =
					operation === "shuffle"
						? await campaign.ledger.append({
								kind: "shuffle",
								request: deck.id,
								result: `Shuffled ${deck.name}; ${pile.draw.length} cards returned to the draw pile`,
							})
						: undefined;
				return {
					type: "deck-state",
					...pileStatus(deck, pile),
					reshuffled,
					...(operation === "recent" ? { cards: recentlyDrawn(deck, pile, command.count ?? 5).map((card) => formatCard(card)) } : {}),
					...(shuffleEntry ? { ledger: [{ id: shuffleEntry.id, kind: shuffleEntry.kind }] } : {}),
				};
			}
			case "campaign.map.save": {
				const campaign = await getCampaign(command.campaignId);
				const oldMap = (await campaign.listResources("map")).find(({ resource }) => resource.name.toLowerCase() === command.name.trim().toLowerCase());
				const normalizeMapArt = (art: string) => art.replace(/\r?\n$/, "");
				const unchanged = oldMap !== undefined && normalizeMapArt(oldMap.resource.body) === normalizeMapArt(command.map.ascii);
				const oldMetadata = unchanged ? (oldMap?.resource.metadata ?? {}) : {};
				const source: TileSource = { id: `campaign/${campaign.slug}/map`, name: command.name, art: command.map.ascii.split("\n") };
				const tile = parseTile(source);
				const validCell = (index: number) =>
					Number.isSafeInteger(index) &&
					index >= 0 &&
					index < tile.width * tile.height &&
					tile.cells[Math.floor(index / tile.width)]?.[index % tile.width] !== "void";
				if (command.map.explored?.some((index) => !validCell(index))) {
					throw new ProtocolValidationError("Map discovery indexes are outside traversable terrain");
				}
				if (
					command.map.actors?.some(
						(actor) => actor.x < 0 || actor.y < 0 || actor.x >= tile.width || actor.y >= tile.height || tile.cells[actor.y]?.[actor.x] === "void",
					) ||
					new Set(command.map.actors?.map((actor) => actor.id) ?? []).size !== (command.map.actors?.length ?? 0)
				) {
					throw new ProtocolValidationError("Map actors must have unique IDs and valid terrain positions");
				}
				if (
					command.map.features?.some(
						(feature) => feature.x < 0 || feature.y < 0 || feature.x >= tile.width || feature.y >= tile.height || tile.cells[feature.y]?.[feature.x] === "void",
					)
				) {
					throw new ProtocolValidationError("Map features must be on valid terrain positions");
				}
				const actors = command.map.actors ?? (unchanged ? storedActors(oldMetadata.actors) : []);
				const previousVisibility = unchanged
					? recomputeVisibility({
							map: tile,
							actors: storedActors(oldMetadata.actors).filter((actor) => actor.kind === "pc" || actor.kind === "ally"),
							explored: new Set(),
							visible: new Set(),
							sightRadius: typeof oldMetadata.sightRadius === "number" ? oldMetadata.sightRadius : 0,
						}).visible
					: new Set<number>();
				const explored = new Set<number>([
					...(unchanged && Array.isArray(oldMetadata.explored)
						? oldMetadata.explored.filter((index): index is number => typeof index === "number" && validCell(index))
						: []),
					...previousVisibility,
					...(command.map.explored ?? []),
				]);
				const visibility = recomputeVisibility({
					map: tile,
					actors: actors.filter((actor) => actor.kind === "pc" || actor.kind === "ally"),
					explored,
					visible: new Set(),
					sightRadius: command.map.sightRadius ?? (unchanged && typeof oldMetadata.sightRadius === "number" ? oldMetadata.sightRadius : 0),
				});
				for (const index of visibility.visible) explored.add(index);
				const metadata = {
					...oldMetadata,
					svg: command.map.svg,
					seed: command.map.seed,
					...(explored.size > 0 ? { explored: [...explored].sort((a, b) => a - b) } : {}),
					...(command.map.actors === undefined
						? unchanged && oldMetadata.actors !== undefined
							? { actors: oldMetadata.actors }
							: {}
						: { actors: JSON.stringify(command.map.actors) }),
					...(command.map.features === undefined ? {} : { features: JSON.stringify(command.map.features) }),
					...(command.map.sightRadius === undefined
						? unchanged && typeof oldMetadata.sightRadius === "number"
							? { sightRadius: oldMetadata.sightRadius }
							: {}
						: { sightRadius: command.map.sightRadius }),
				};
				const saved = await campaign.rememberResource({
					kind: "map",
					name: command.name,
					body: command.map.ascii,
					...(command.map.audience === undefined ? {} : { audience: [command.map.audience] }),
					metadata,
				});
				const rows = command.map.ascii.split("\n");
				const cols = rows.reduce((maximum, row) => Math.max(maximum, row.length), 0);
				const entry = await campaign.ledger.append({
					kind: "map",
					request: "dungeon",
					result: `seed ${command.map.seed}`,
					data: { seed: command.map.seed, savedAs: saved.resource.id, cols, rows: rows.length },
				});
				return { type: "remembered", id: saved.resource.id, name: saved.resource.name, path: saved.path, ledger: { id: entry.id, kind: entry.kind } };
			}
			case "dice.odds":
				return text(session.odds(command.expression, command.dc));
			case "deck.list":
				return { type: "catalog", ids: session.deckIds() };
			case "table.list":
				return { type: "catalog", ids: session.tableIds() };
			case "deck.draw": {
				const campaign = command.campaignId === undefined ? undefined : await getCampaign(command.campaignId);
				const outcome = await session.drawOutcome(command.deckId, command.count, {
					record: campaign !== undefined,
					...(campaign ? { campaign } : {}),
				});
				return {
					type: "deck-state",
					deckId: command.deckId,
					total: outcome.total,
					remaining: outcome.remaining,
					discarded: outcome.total - outcome.remaining,
					cards: outcome.cards,
					reshuffled: outcome.reshuffled,
					...(outcome.ledger ? { ledger: [outcome.ledger] } : {}),
				};
			}
			case "table.roll": {
				const campaign = command.campaignId === undefined ? undefined : await getCampaign(command.campaignId);
				const outcome = await session.rollTableOutcome(command.tableId, {
					record: campaign !== undefined,
					...(campaign ? { campaign } : {}),
				});
				return { type: "text", text: outcome.text, ...(outcome.ledger ? { ledger: [outcome.ledger] } : {}) };
			}
			case "oracle.answer": {
				const campaign = command.campaignId === undefined ? undefined : await getCampaign(command.campaignId);
				const outcome = await session.oracleOutcome(command.kind, command.question, command.likelihood, {
					record: campaign !== undefined,
					expression: command.expression,
					modifier: command.modifier,
					...(campaign ? { campaign } : {}),
				});
				return { type: "text", text: outcome.text, ...(outcome.ledger ? { ledger: [outcome.ledger] } : {}) };
			}
			case "map.generate":
				return { type: "map", ...session.map({ rooms: command.rooms, seed: command.seed }) };
			case "map.moveActor": {
				const tile = parseTile(command.tile);
				const explored = new Set(command.explored ?? []);
				if ([...explored].some((index) => index >= tile.width * tile.height)) {
					throw new ProtocolValidationError("Explored cell index is outside the map");
				}
				const view: MapView = {
					map: tile,
					actors: command.actors,
					explored,
					visible: new Set(),
					sightRadius: command.sightRadius,
				};
				const moved = moveActor(view, command.actorId, { x: command.x, y: command.y });
				return {
					type: "map-view",
					tile: command.tile,
					actors: moved.actors,
					explored: [...moved.explored].sort((a, b) => a - b),
					visible: [...moved.visible].sort((a, b) => a - b),
					...(moved.sightRadius === undefined ? {} : { sightRadius: moved.sightRadius }),
				};
			}
			case "campaign.roll.request": {
				const campaign = await getCampaign(command.campaignId);
				if (await campaign.readRollAction(command.requestId))
					throw new ProtocolValidationError("Roll request ID has already been used", "IDEMPOTENCY_CONFLICT");
				const legacy = campaign.pendingRoll;
				if (legacy?.id) throw new ProtocolValidationError("Campaign already has a pending roll", "STALE_REVISION");
				if (
					legacy &&
					(legacy.expression !== command.expression ||
						legacy.reason !== command.reason ||
						legacy.dc !== command.dc ||
						(legacy.kind ?? "roll") !== (command.kind ?? "roll") ||
						legacy.actor !== command.actor)
				) {
					throw new ProtocolValidationError("A legacy pending roll can only be resumed with its original details", "IDEMPOTENCY_CONFLICT");
				}
				const action = {
					id: command.requestId,
					expression: command.expression,
					reason: command.reason,
					...(command.dc === undefined ? {} : { dc: command.dc }),
					...(command.kind === undefined ? {} : { kind: command.kind }),
					...(command.actor === undefined ? {} : { actor: command.actor }),
					...(command.audience === undefined ? {} : { audience: command.audience }),
					status: "pending" as const,
				};
				await campaign.writeRollAction(action);
				await campaign.setPendingRoll(action);
				return { type: "empty" };
			}
			case "campaign.roll.resolve": {
				const campaign = await getCampaign(command.campaignId);
				const action = await campaign.readRollAction(command.requestId);
				if (!action) throw new ProtocolValidationError("Roll request was not found", "NOT_FOUND");
				if ((action.status === "completed" || action.status === "acknowledged") && action.result) {
					return { type: "roll", ...action.result };
				}
				const pending = campaign.pendingRoll;
				if (!pending || pending.id !== command.requestId || action.status !== "pending") {
					throw new ProtocolValidationError("Roll request is no longer pending", "STALE_REVISION");
				}
				if (action.kind !== undefined && !isRollEventKind(action.kind)) {
					throw new ProtocolValidationError("Stored roll kind is unsupported", "INVALID_INPUT");
				}
				const outcome = await session.roll(action.expression, {
					dc: action.dc,
					reason: action.reason,
					kind: action.kind,
					actor: action.actor,
					record: true,
					campaign,
				});
				const result = { lines: outcome.lines, totals: outcome.totals, ledger: outcome.ids.map((id) => ({ id, kind: action.kind ?? "roll" })) };
				await campaign.writeRollAction({ ...action, status: "completed", result });
				return { type: "roll", ...result };
			}
			case "campaign.roll.visibility": {
				const campaign = await getCampaign(command.campaignId);
				const action = await campaign.readRollAction(command.requestId);
				if (!action) throw new ProtocolValidationError("Roll request was not found", "NOT_FOUND");
				await campaign.writeRollAction({ ...action, audience: command.audience });
				return { type: "empty" };
			}
			case "campaign.roll.acknowledge": {
				const campaign = await getCampaign(command.campaignId);
				const action = await campaign.readRollAction(command.requestId);
				if (!action || (action.status !== "completed" && action.status !== "acknowledged")) {
					throw new ProtocolValidationError("Roll result is not awaiting acknowledgement", "STALE_REVISION");
				}
				if (action.status === "acknowledged") return { type: "empty" };
				if (campaign.pendingRoll?.id !== command.requestId) {
					throw new ProtocolValidationError("Roll result is not awaiting acknowledgement", "STALE_REVISION");
				}
				await campaign.writeRollAction({ ...action, status: "acknowledged" });
				await campaign.acknowledgeRollAction(command.requestId);
				return { type: "empty" };
			}
			case "campaign.roll.decline": {
				const campaign = await getCampaign(command.campaignId);
				const action = await campaign.readRollAction(command.requestId);
				if (!action || action.status !== "pending" || campaign.pendingRoll?.id !== command.requestId) {
					throw new ProtocolValidationError("Roll request is no longer pending", "STALE_REVISION");
				}
				await campaign.writeRollAction({ ...action, status: "declined" });
				await campaign.setPendingRoll(undefined);
				return { type: "empty" };
			}
			case "campaign.playerView": {
				const campaign = await getCampaign(command.campaignId);
				return await projectPlayerView(campaign);
			}
			case "campaign.context": {
				const campaign = await getCampaign(command.campaignId);
				const gm = command.audience === "gm";
				const latestAction = campaign.pendingRoll
					? campaign.pendingRoll.id
						? await campaign.readRollAction(campaign.pendingRoll.id)
						: undefined
					: campaign.lastRollActionId
						? await campaign.readRollAction(campaign.lastRollActionId)
						: undefined;
				const characters: { name: string; status: Record<string, Scalar>; sheet?: string }[] = [];
				for (const name of await campaign.listCharacters()) {
					const sheet = await campaign.readCharacter(name);
					if (!sheet || typeof sheet.data.name !== "string" || (!gm && !isVisibleInProjection(audienceList(sheet.data.audience), "player"))) continue;
					const rawStatus = sheet.data.status;
					const status =
						rawStatus && typeof rawStatus === "object" && !Array.isArray(rawStatus)
							? (Object.fromEntries(
									Object.entries(rawStatus).filter(
										([, value]) => typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)),
									),
								) as Record<string, Scalar>)
							: {};
					characters.push({ name: sheet.data.name, status, ...(!gm && sheet.body ? { sheet: sheet.body } : {}) });
				}
				const corrections = gm ? await campaign.correctionSummary() : "";
				const decisions = gm ? await campaign.decisionSummary() : "";
				const encounters = gm ? await campaign.encounterSummary() : "";
				const records = (await campaign.allResources()).filter(
					({ resource }) =>
						resource.kind !== "correction" &&
						resource.kind !== "correction-review" &&
						resource.kind !== "decision" &&
						resource.kind !== "encounter" &&
						resource.kind !== "goal" &&
						(gm || resource.kind !== "map"),
				);
				const resources = queryResourceRecords(records, { audience: gm ? "gm" : "all", limit: 100 }).map(({ resource }) => ({
					id: resource.id,
					kind: resource.kind,
					name: resource.name,
					body: resource.body,
				}));
				const actionResult = latestAction ? (gm ? latestAction.result : projectPlayerRollResult(latestAction.result)) : undefined;
				return {
					type: "context",
					campaign: {
						name: campaign.name,
						system: campaign.system,
						systemLine: campaign.systemLine,
						...(gm && campaign.edition !== undefined ? { edition: campaign.edition } : {}),
						...(gm && campaign.settingId !== undefined ? { settingId: campaign.settingId } : {}),
						...(gm && campaign.activeCharacter !== undefined ? { activeCharacter: campaign.activeCharacter } : {}),
						...(gm ? campaign.counters : {}),
					},
					audience: command.audience,
					...(latestAction && latestAction.status !== "declined" && (gm || latestAction.audience === "player")
						? {
								rollAction: {
									requestId: latestAction.id,
									expression: latestAction.expression,
									reason: latestAction.reason,
									...(latestAction.dc === undefined ? {} : { dc: latestAction.dc }),
									status: latestAction.status,
									...(actionResult === undefined ? {} : { result: actionResult }),
								},
							}
						: {}),
					...(gm && campaign.scene
						? {
								scene: {
									summary: campaign.scene.summary,
									...(campaign.scene.location === undefined ? {} : { location: campaign.scene.location }),
									...(campaign.scene.time === undefined ? {} : { time: campaign.scene.time }),
									...(campaign.scene.tension === undefined ? {} : { tension: campaign.scene.tension }),
								},
							}
						: {}),
					characters,
					clocks: gm ? campaign.clocks.map(({ name, filled, segments }) => ({ name, filled, segments })) : [],
					...(gm && campaign.pendingRoll
						? {
								pendingRoll: await (async () => {
									const pending = campaign.pendingRoll!;
									const action = pending.id ? await campaign.readRollAction(pending.id) : undefined;
									return {
										...pending,
										...(action?.status === "completed" && action.result ? { result: action.result } : {}),
									};
								})(),
							}
						: !gm && campaign.pendingRoll?.id && (await campaign.readRollAction(campaign.pendingRoll.id))?.audience === "player"
							? { pendingRoll: campaign.pendingRoll }
							: {}),
					...(gm
						? {
								agreements: campaign.agreements(),
								activeGoals: await campaign.goalSummary(),
								...(corrections ? { corrections } : {}),
								...(decisions ? { decisions } : {}),
								...(encounters ? { encounters } : {}),
								...(campaign.timeline() ? { timeline: campaign.timeline() } : {}),
								recentJournal: await campaign.recentJournal(3),
							}
						: {}),
					recentLedger: gm
						? campaign.ledger
								.recent(10)
								.map(({ id, kind, reason, result }) => ({ id, kind, ...(reason === undefined ? {} : { reason }), ...(result === undefined ? {} : { result }) }))
						: [],
					resources,
				};
			}
			case "guidance.get":
				return text(session.guidance(command.topic));
			case "ledger.verify":
				return text((await getCampaign(command.campaignId)).ledger.describe(command.id));
			case "sheet.list": {
				const names = await (await getCampaign(command.campaignId)).listCharacters();
				return text(names.length ? `Characters: ${names.join(", ")}` : "No characters yet.");
			}
			case "sheet.create": {
				const campaign = await getCampaign(command.campaignId);
				const sheet = await campaign.createCharacter(
					{
						name: command.character,
						...(command.concept === undefined ? {} : { concept: command.concept }),
						...(command.status === undefined ? {} : { status: command.status }),
						...(command.abilities === undefined ? {} : { abilities: command.abilities }),
						...(command.audience === undefined ? {} : { meta: { audience: command.audience } }),
					},
					command.main === undefined ? {} : { active: command.main },
				);
				return text(stringifySheet(sheet));
			}
			case "sheet.visibility": {
				const campaign = await getCampaign(command.campaignId);
				const sheet = await campaign.requireCharacter(command.character);
				await campaign.writeCharacter({ ...sheet, data: { ...sheet.data, audience: command.audience } });
				return { type: "empty" };
			}
			case "sheet.setMain":
				await (await getCampaign(command.campaignId)).setActiveCharacter(command.character);
				return { type: "empty" };
			case "sheet.read": {
				const campaign = await getCampaign(command.campaignId);
				const name = command.character ?? campaign.activeCharacter;
				if (!name) return text("No active character.");
				const sheet = await campaign.readCharacter(name);
				return text(sheet ? stringifySheet(sheet) : `No sheet on disk for ${name}.`);
			}
			case "sheet.patchStatus": {
				const campaign = await getCampaign(command.campaignId);
				const name = command.character ?? campaign.activeCharacter;
				if (!name) throw new ProtocolValidationError("Patching status needs a character");
				return text(stringifySheet(await campaign.patchCharacter(name, command.status)));
			}
			case "sheet.setSection":
			case "sheet.appendSection": {
				const campaign = await getCampaign(command.campaignId);
				const name = command.character ?? campaign.activeCharacter;
				if (!name) throw new ProtocolValidationError("Updating a sheet needs a character");
				const sheet = await campaign.requireCharacter(name);
				const next =
					command.type === "sheet.setSection" ? setSection(sheet, command.section, command.body) : appendToSection(sheet, command.section, command.body);
				await campaign.writeCharacter(next);
				return { type: "empty" };
			}
			case "recall": {
				const campaign = await getCampaign(command.campaignId);
				if (command.id !== undefined) {
					return text(await campaign.requireRecallById(command.id, command.updateOffset, command.reviewOffset));
				}
				return text(
					await campaign.recallForGM({ text: command.query, kind: command.kind, goalState: command.goalState, limit: command.limit, offset: command.offset }),
				);
			}
			case "remember": {
				const campaign = await getCampaign(command.campaignId);
				const written = await campaign.rememberResource(command.resource, options.checkedDecisionAttempt).catch((error: unknown) => {
					if (error instanceof ResourceContractError || error instanceof CampaignError)
						throw new ProtocolValidationError("Invalid resource or revision. Recall the original and check path, audience and required metadata.");
					throw error;
				});
				return { type: "remembered", id: written.resource.id, name: written.resource.name, path: written.path };
			}
		}
	} catch (error) {
		fail(error);
	}
}
/** Enforce output projection in every shared-executor caller, not only HTTP. */
export async function executeCommand(session: GameSession, input: unknown, options: ExecuteCommandOptions = {}): Promise<CommandResult> {
	const request = parseCommandRequest(input);
	if (request.projection !== "player") return executeCommandRaw(session, request, options);

	if (request.command.type === "journal.get" || request.command.type === "journal.search") return { type: "redacted" };
	const result = await executeCommandRaw(session, request, options);
	if (
		request.command.type === "campaign.playerView" ||
		(request.command.type === "campaign.context" && request.command.audience === "player") ||
		result.type === "empty"
	) {
		return result;
	}
	if (request.command.type === "campaign.roll.resolve" && result.type === "roll") {
		const slug = options.campaignIdentity?.toSlug(request.command.campaignId) ?? request.command.campaignId;
		const campaign = await session.loadCampaign(slug);
		const action = await campaign.readRollAction(request.command.requestId);
		if (action?.audience === "player" && (action.status === "completed" || action.status === "acknowledged") && action.result !== undefined) {
			const safeResult = projectPlayerRollResult(result);
			if (safeResult !== undefined) return { type: "roll", ...safeResult };
		}
	}
	return { type: "redacted" };
}
