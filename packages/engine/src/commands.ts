import {
	isRollEventKind,
	appendToSection,
	createPile,
	formatCard,
	formatResourceList,
	moveActor,
	pileMatchesDeck,
	pileStatus,
	parseTile,
	recentlyDrawn,
	setSection,
	stringifySheet,
	type Campaign,
	type MapView,
	type Scalar,
} from "@portents/core";
import {
	ProtocolValidationError,
	PROTOCOL_VERSION,
	normalizeProtocolError,
	parseCommandRequest,
	type CommandResult,
	type LedgerReference,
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
}

const text = (value: string): CommandResult => ({ type: "text", text: value });

function fail(error: unknown): never {
	throw normalizeProtocolError(error);
}

/** Validate and execute one versioned command against the local session facade. */
export async function executeCommand(session: GameSession, input: unknown, options: ExecuteCommandOptions = {}): Promise<CommandResult> {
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
			case "campaign.journal":
				await (await getCampaign(command.campaignId)).journal(command.heading, command.body);
				return { type: "empty" };
			case "campaign.scene":
				await (await getCampaign(command.campaignId)).setScene({
					summary: command.summary,
					...(command.location === undefined ? {} : { location: command.location }),
					...(command.time === undefined ? {} : { time: command.time }),
					...(command.tension === undefined ? {} : { tension: command.tension }),
				});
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
				const clock = await (await getCampaign(command.campaignId)).setClock(command.name, command.filled ?? 0, command.segments, command.body);
				return { type: "clock", name: clock.name, filled: clock.filled, segments: clock.segments, ...(clock.note === undefined ? {} : { note: clock.note }) };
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
				const saved = await campaign.rememberResource({
					kind: "map",
					name: command.name,
					body: command.map.ascii,
					metadata: { svg: command.map.svg, seed: command.map.seed },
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
					if (
						!sheet ||
						typeof sheet.data.name !== "string" ||
						(!gm && sheet.data.audience !== "all" && !(Array.isArray(sheet.data.audience) && sheet.data.audience.includes("all")))
					)
						continue;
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
				const resources = (await campaign.queryResources({ audience: gm ? "gm" : "all", limit: 100 })).map(({ resource }) => ({
					id: resource.id,
					kind: resource.kind,
					name: resource.name,
					body: resource.body,
				}));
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
									...(latestAction.result ? { result: latestAction.result } : {}),
								},
							}
						: {}),
					...(gm && campaign.scene ? { scene: campaign.scene as unknown as Readonly<Record<string, string>> } : {}),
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
					...(gm ? { recentJournal: await campaign.recentJournal(3) } : {}),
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
					},
					command.main === undefined ? {} : { active: command.main },
				);
				return text(stringifySheet(sheet));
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
					return text(await campaign.requireRecallById(command.id));
				}
				const records = await campaign.queryResources({
					text: command.query,
					kind: command.kind,
					limit: command.limit,
					audience: "gm",
				});
				return text(formatResourceList(records));
			}
			case "remember": {
				const written = await (await getCampaign(command.campaignId)).rememberResource(command.resource);
				return { type: "remembered", id: written.resource.id, name: written.resource.name, path: written.path };
			}
		}
	} catch (error) {
		fail(error);
	}
}
