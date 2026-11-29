/**
 * A session facade over the engine, with no DOM in it.
 *
 * This is what a UI sits on, and deliberately not a UI itself. Everything here
 * returns values, so it can be driven by a browser, a hosted page, a worker, or
 * a test, and the tests assert on results rather than on pixels.
 *
 * **Storage defaults to IndexedDB and can be replaced.** This package is for
 * browsers, and IndexedDB is what a browser has, so requiring it explicitly was
 * friction for the common case. Pass `storage` to override -- a hosted UI backed
 * by a key-value service supplies an adapter for that and the session cannot tell
 * the difference. The only requirement is the `Storage` contract, which the
 * published conformance suite lets any adapter prove it satisfies.
 *
 * It also gives the IndexedDB adapter a consumer to be tested through, closing a
 * gap the library's README admitted: Node has no IndexedDB, so `BrowserStorage`
 * typechecked and bundled with nothing proving it worked.
 */

import {
	analyze,
	assertRollBudget,
	Campaign,
	type CampaignDeps,
	chanceOf,
	type ContentPack,
	type ContentRegistry,
	createRegistry,
	createView,
	type Deck,
	deckSize,
	drawEphemeral,
	formatCard,
	formatDistribution,
	formatRoll,
	generateDungeon,
	oracleAnswer,
	type OracleKind,
	parseTileSet,
	renderAsciiView,
	renderSvg,
	revealAll,
	rollExpression,
	rollTable,
	formatTableResult,
	type EventKind,
	type Storage,
	type RandomSource,
	seededRandomSource,
	splitRepeat,
	systemClock,
	type Likelihood,
	type Table,
} from "@portents/core";
import { BrowserStorage } from "@portents/core/browser";
import { commonContent, dungeonTiles } from "@portents/content";
import { GUIDANCE_TOPICS, guidanceTopic } from "@portents/guidance";
import type { LedgerReference } from "./protocol.ts";

export interface SessionOptions {
	/**
	 * Where state goes. Any adapter satisfying the `Storage` contract.
	 *
	 * Defaults to IndexedDB via {@link BrowserStorage}, which is the right answer
	 * in a browser and the reason this package exists. Override it for anywhere
	 * else: a hosted page backed by a key-value service, a worker, a test.
	 */
	readonly storage?: Storage;
	/** IndexedDB database name for the default adapter. Ignored if `storage` is given. */
	readonly database?: string;
	/** Fixed seed for reproducible output. Omit for real randomness. */
	readonly seed?: string;
	/** Explicit source of entropy. Mutually exclusive with `seed`. */
	readonly random?: RandomSource;
	/** Exact prebuilt registry. Mutually exclusive with extraPacks. */
	readonly registry?: ContentRegistry;
	/** Data-only packs appended after the batteries-included bundle. */
	readonly extraPacks?: readonly ContentPack[];
}

export interface RollOutcome {
	readonly lines: readonly string[];
	readonly totals: readonly number[];
	readonly ids: readonly string[];
}

export interface DrawOutcome {
	readonly cards: readonly string[];
	readonly total: number;
	readonly remaining: number;
	readonly reshuffled: boolean;
	readonly ledger?: LedgerReference;
}

export interface TextOutcome {
	readonly text: string;
	readonly ledger?: LedgerReference;
}

export interface MapOutcome {
	readonly ascii: string;
	readonly svg: string;
	readonly seed: string;
}

/**
 * One session.
 *
 * Holds an optional campaign, so a caller works with or without one: someone who
 * just wants to roll dice should not have to create a campaign first, and someone
 * running a game should get their state persisted.
 */
export class WebSession {
	readonly registry: ContentRegistry;
	readonly #deps: CampaignDeps;
	#campaign: Campaign | undefined;

	constructor(options: SessionOptions = {}) {
		if (options.seed !== undefined && options.random !== undefined) {
			throw new Error("WebSession accepts either seed or random, not both");
		}
		if (options.registry && options.extraPacks) {
			throw new Error("WebSession accepts either registry or extraPacks, not both");
		}
		this.registry = options.registry ?? createRegistry([...commonContent, ...(options.extraPacks ?? [])]);
		this.#deps = {
			// `??` avoids building an adapter nobody will use. It is not what makes
			// this work off a browser: BrowserStorage's constructor is inert and only
			// throws when read from, so eager construction would be harmless too. An
			// earlier comment here claimed the laziness was load-bearing, and a
			// mutation test showed it was not.
			storage: options.storage ?? new BrowserStorage({ database: options.database ?? "portents" }),
			clock: systemClock,
			random: options.random ?? (options.seed === undefined ? undefined : seededRandomSource(options.seed)),
			registry: this.registry,
		};
	}

	get campaign(): Campaign | undefined {
		return this.#campaign;
	}

	get decks(): readonly Deck[] {
		return this.registry.deckIds().map((id) => this.registry.requireDeck(id));
	}

	get tables(): readonly Table[] {
		return this.registry.tableIds().map((id) => this.registry.requireTable(id));
	}

	// ── Campaigns ──────────────────────────────────────────────────────────

	async listCampaigns() {
		return Campaign.list(this.#deps);
	}

	async createCampaign(
		name: string,
		system: string,
		options: { premise?: string; tone?: string; safety?: string; settingId?: string } = {},
	): Promise<Campaign> {
		this.#campaign = await Campaign.create(this.#deps, { name, system, ...options });
		return this.#campaign;
	}

	/** Open without changing the campaign selected by this interactive facade. */
	async loadCampaign(slug: string): Promise<Campaign> {
		return Campaign.open(this.#deps, slug);
	}

	async openCampaign(slug: string): Promise<Campaign> {
		this.#campaign = await this.loadCampaign(slug);
		return this.#campaign;
	}

	closeCampaign(): void {
		this.#campaign = undefined;
	}

	// ── Dice ───────────────────────────────────────────────────────────────

	/**
	 * Roll, and record to the campaign's ledger when there is one.
	 *
	 * The ids come back so a caller can show them: a number with no id is exactly
	 * the thing the ledger exists to make impossible, wherever it runs.
	 */
	async roll(
		input: string,
		options: { dc?: number; reason?: string; kind?: EventKind; actor?: string; record?: boolean; campaign?: Campaign } = {},
	): Promise<RollOutcome> {
		const { times, expression } = splitRepeat(input);
		const parsed = assertRollBudget(expression, times);
		const lines: string[] = [];
		const totals: number[] = [];
		const ids: string[] = [];
		const campaign = options.record === false ? undefined : (options.campaign ?? this.#campaign);

		for (let i = 0; i < times; i++) {
			const result = rollExpression(parsed, { rng: this.#deps.random });
			const formatted = formatRoll(result);
			totals.push(result.total);
			const verdict = options.dc === undefined ? "" : result.total >= options.dc ? " — success" : " — failure";
			if (campaign) {
				const entry = await campaign.ledger.append({
					kind: options.kind ?? "roll",
					request: expression,
					...(options.reason ? { reason: options.reason } : {}),
					...(options.actor ? { actor: options.actor } : {}),
					result: formatted,
					total: result.total,
					...(options.dc === undefined ? {} : { dc: options.dc }),
					...(options.dc === undefined ? {} : { outcome: result.total >= options.dc ? ("success" as const) : ("failure" as const) }),
				});
				ids.push(entry.id);
				await campaign.bumpCounter("rolls");
				lines.push(`${entry.id}  ${formatted}${verdict}`);
			} else {
				lines.push(`${formatted}${verdict}`);
			}
		}
		return { lines, totals, ids };
	}

	odds(expression: string, dc?: number): string {
		const distribution = analyze(expression);
		const lines = [formatDistribution(distribution, expression)];
		if (dc !== undefined) {
			lines.push(`Chance of ${dc} or more: ${(chanceOf(distribution, dc, "atLeast") * 100).toFixed(1)}%`);
		}
		return lines.join("\n\n");
	}

	// ── Content ────────────────────────────────────────────────────────────

	/** Draw, persisting the pile when a campaign is open so cards stay drawn. */
	async draw(deckId: string, count = 1, options: { record?: boolean; campaign?: Campaign } = {}): Promise<string[]> {
		return [...(await this.drawOutcome(deckId, count, options)).cards];
	}

	async drawOutcome(deckId: string, count = 1, options: { record?: boolean; campaign?: Campaign } = {}): Promise<DrawOutcome> {
		const deck = this.registry.requireDeck(deckId);
		const campaign = options.record === false ? undefined : (options.campaign ?? this.#campaign);
		if (!campaign) {
			const cards = drawEphemeral(deck, { count, rng: this.#deps.random });
			const total = deckSize(deck);
			return {
				cards: cards.map((card) => formatCard(card)),
				total,
				remaining: total - cards.length,
				reshuffled: false,
			};
		}
		const result = await campaign.draw(deck, count);
		const entry = await campaign.ledger.append({
			kind: "card",
			request: deck.id,
			result: result.cards.map((card) => card.name).join(", "),
		});
		return {
			cards: result.cards.map((card) => formatCard(card)),
			total: result.total,
			remaining: result.remaining,
			reshuffled: result.reshuffled,
			ledger: { id: entry.id, kind: entry.kind },
		};
	}

	async rollTable(tableId: string, options: { record?: boolean; campaign?: Campaign } = {}): Promise<string> {
		return (await this.rollTableOutcome(tableId, options)).text;
	}

	async rollTableOutcome(tableId: string, options: { record?: boolean; campaign?: Campaign } = {}): Promise<TextOutcome> {
		const table = this.registry.requireTable(tableId);
		const text = formatTableResult(rollTable(table, { rng: this.#deps.random, registry: this.registry }));
		const campaign = options.record === false ? undefined : (options.campaign ?? this.#campaign);
		if (!campaign) return { text };
		const entry = await campaign.ledger.append({ kind: "table", request: table.id, result: text });
		return { text, ledger: { id: entry.id, kind: entry.kind } };
	}

	async oracle(
		kind: OracleKind,
		question?: string,
		likelihood?: Likelihood,
		options: { record?: boolean; campaign?: Campaign; expression?: string; modifier?: number } = {},
	): Promise<string> {
		return (await this.oracleOutcome(kind, question, likelihood, options)).text;
	}

	async oracleOutcome(
		kind: OracleKind,
		question?: string,
		likelihood?: Likelihood,
		options: { record?: boolean; campaign?: Campaign; expression?: string; modifier?: number } = {},
	): Promise<TextOutcome> {
		const answer = oracleAnswer({
			kind,
			question,
			...(likelihood ? { likelihood } : {}),
			...(options.expression === undefined ? {} : { expression: options.expression }),
			...(options.modifier === undefined ? {} : { modifier: options.modifier }),
			rng: this.#deps.random,
			registry: this.registry,
		});
		const campaign = options.record === false ? undefined : (options.campaign ?? this.#campaign);
		if (!campaign) return { text: answer.text };
		const entry = await campaign.ledger.append({
			kind: "oracle",
			request: kind,
			reason: question,
			result: answer.text,
			...(options.expression === undefined && options.modifier === undefined
				? {}
				: {
						data: {
							...(options.expression === undefined ? {} : { expression: options.expression }),
							...(options.modifier === undefined ? {} : { modifier: options.modifier }),
						},
					}),
		});
		return { text: answer.text, ledger: { id: entry.id, kind: entry.kind } };
	}

	/** Deck ids available, sorted. For a harness that lists them to a model. */
	deckIds(): string[] {
		return this.registry.deckIds();
	}

	/** Table ids available, sorted. */
	tableIds(): string[] {
		return this.registry.tableIds();
	}

	/**
	 * Deep GM guidance on one topic.
	 *
	 * Comes from `@portents/guidance`, the same prose the pi extension uses, which is
	 * why that package had to stop reading its markdown off disk.
	 */
	guidance(topic: string): string {
		return guidanceTopic(topic) ?? `No guidance ships under "${topic}". Available: ${GUIDANCE_TOPICS.join(", ")}.`;
	}

	/**
	 * Look up a ledger id.
	 *
	 * The audit trail is the point of the ledger, so a player who asks "did that 19
	 * really happen" gets a real answer rather than reassurance.
	 */
	verify(id: string): string {
		if (!this.#campaign) return "No campaign is open, so nothing has been recorded yet.";
		// `describe` already distinguishes "never rolled" from "mislabelled", which the
		// ledger's prefix-as-checksum design exists to make possible.
		return this.#campaign.ledger.describe(id);
	}

	/**
	 * A dungeon, as both text and vector.
	 *
	 * Both come from the library's own renderers, which the tile suite proves describe
	 * the same tile, so the picture cannot disagree with the grid.
	 */
	map(options: { rooms?: number; seed?: string } = {}): MapOutcome {
		const seed = options.seed ?? Math.random().toString(36).slice(2, 10);
		const side = Math.max(2, Math.min(Math.ceil(Math.sqrt(options.rooms ?? 6)), 6));
		const dungeon = generateDungeon(parseTileSet(dungeonTiles), {
			cols: side,
			rows: side,
			seed,
			rng: seededRandomSource(seed),
		});
		return {
			ascii: renderAsciiView(revealAll(createView(dungeon.map))),
			svg: renderSvg(dungeon.map),
			seed,
		};
	}
}
