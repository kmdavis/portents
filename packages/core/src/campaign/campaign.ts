/**
 * A campaign on disk: the state that has to survive a closed laptop.
 *
 * Everything a person would want to read is markdown they can open, edit and put
 * in git. There is no `state.json`: the campaign's volatile state lives in
 * `campaign.md`'s frontmatter, with the parts worth reading projected into prose
 * beneath it, exactly as character sheets work. One rule for the whole project is
 * easier to hold than one per file type.
 *
 * ```
 * campaigns/<slug>/
 *   campaign.md          state in frontmatter, premise and agreements in prose
 *   journal.md           append-only, one ## section per scene
 *   world.md             NPCs, Places, Threads, Factions
 *   rolls.jsonl          the ledger
 *   characters/<name>.md character sheets
 *   maps/<name>.txt      saved maps
 *   piles.json           deck draw piles
 * ```
 *
 * `piles.json` is the one file that is not markdown, and deliberately so: a list
 * of card indices has no reader. Pretending otherwise would mean a page of
 * numbers nobody can check, which is worse than admitting it is machine state.
 *
 * ## Writing at the end of a scene, not the end of a session
 *
 * Every mutating method writes through immediately rather than batching. A
 * session ends when a laptop shuts, not when someone types "goodbye", so
 * anything held in memory for later is eventually lost. The cost is more small
 * writes; the benefit is that the file on disk is always the truth.
 */

import { affectedRecords, confirmedCorrection, correctionSummary, reviewPage, validReview } from "./corrections.ts";
import { developments } from "./developments.ts";
import { splitRepeat } from "../dice/index.ts";
import { decisionProblem, isDecision } from "./decision.ts";
import { isEncounter } from "./encounter.ts";
import { activeGoals, isGoal, partyLevel } from "./goals.ts";
import { createPile, type Deck, type DrawResult, drawFromPile, type Pile, pileMatchesDeck } from "../decks/deck.ts";
import { isRollEventKind, Ledger } from "../ledger/ledger.ts";
import { appendToSectionBody, lastSections, sectionBody, sectionHeadings, setSectionBody } from "../markdown/sections.ts";
import type { Clock } from "../ports/clock.ts";
import type { RandomSource } from "../ports/random.ts";
import type { Storage } from "../ports/storage.ts";
import {
	type CampaignResourceRecord,
	formatResourceList,
	formatResourceRecord,
	formatSettingImageMap,
	MAX_RESOURCE_CHARACTERS,
	isResourceSegment,
	isNamespacedId,
	parseResourceDocument,
	queryResourcePage,
	queryResourceRecords,
	type ResourceAudience,
	type ResourceDocument,
	type ResourceQuery,
	type ResourceRecord,
	ResourceContractError,
	type SettingImageMapRecord,
	stringifyResourceDocument,
} from "../resources/index.ts";
import { type Frontmatter, parseDocument, type Scalar, stringifyDocument } from "../sheets/frontmatter.ts";
import type { ContentRegistry } from "../packs/registry.ts";
import { genericSheet, type SheetTemplate } from "../sheets/template.ts";
import {
	createSheet,
	type CreateSheetInput,
	parseSheet,
	patchStatus,
	type Sheet,
	sheetProblems,
	status,
	statusDigest,
	stringifySheet,
} from "../sheets/sheet.ts";
import {
	defaultEdition,
	describeRules,
	type Edition,
	formatSystem,
	knownSystem,
	parseSystem,
	resolveSystemLine,
	type RulesSystem,
	systemLabel,
} from "./editions.ts";

// A level-two heading starts a sibling in campaign.md. Nest user headings instead.
function overviewProse(value?: string): string {
	return (value ?? "")
		.replace(/\r\n?/g, "\n")
		.trim()
		.replace(/^##(?=\s)/gm, "###");
}

export const AGREEMENT_SECTIONS = ["Table agreements", "Premise", "Tone", "Preferences", "House rules"] as const;
export const WORLD_SECTIONS = ["NPCs", "Places", "Threads", "Factions"] as const;
const JOURNAL_AUDIENCE_MARKER = "<!-- portents:journal-audience:all:v1 -->";
const JOURNAL_AUDIENCE_ESCAPE = `\\${JOURNAL_AUDIENCE_MARKER}`;
const JOURNAL_INDEX_VERSION = 1;
interface JournalIndexEntry {
	readonly start: number;
	readonly end: number;
	readonly heading: string;
	readonly body: string;
	readonly audience: "gm" | "all";
}

interface JournalIndex {
	readonly version: number;
	readonly entries: readonly JournalIndexEntry[];
}

function parseJournalIndex(text: string | undefined): JournalIndexEntry[] {
	if (text === undefined) return [];
	try {
		const index = JSON.parse(text) as JournalIndex;
		if (
			index.version !== JOURNAL_INDEX_VERSION ||
			!Array.isArray(index.entries) ||
			index.entries.some(
				(entry) =>
					!Number.isSafeInteger(entry.start) ||
					!Number.isSafeInteger(entry.end) ||
					entry.start < 0 ||
					entry.end < entry.start ||
					typeof entry.heading !== "string" ||
					typeof entry.body !== "string" ||
					(entry.audience !== "gm" && entry.audience !== "all"),
			)
		) {
			return [];
		}
		return [...index.entries];
	} catch {
		return [];
	}
}
function legacyJournalEntries(text: string): JournalEntry[] {
	return text
		.split(/^## /m)
		.slice(1)
		.map((section): JournalEntry => {
			const newline = section.indexOf("\n");
			const heading = (newline < 0 ? section : section.slice(0, newline)).trim();
			const body = newline < 0 ? "" : section.slice(newline + 1).replace(/^\s*_[^_\r\n]+_\s*(?:\r?\n|$)\s*/, "");
			return {
				heading,
				body: body.trim().replaceAll(JOURNAL_AUDIENCE_ESCAPE, JOURNAL_AUDIENCE_MARKER),
				audience: "gm",
			};
		});
}

export type WorldSection = (typeof WORLD_SECTIONS)[number];

export class CampaignError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CampaignError";
	}
}

export class EntityNotFoundError extends Error {
	readonly kind = "not-found" as const;
	readonly entity: "campaign" | "character" | "resource";
	readonly identifier: string;
	constructor(entity: "campaign" | "character" | "resource", identifier: string) {
		super(`No ${entity} ${JSON.stringify(identifier)} exists`);
		this.name = "EntityNotFoundError";
		this.entity = entity;
		this.identifier = identifier;
	}
}

// ── Slugs and keys ───────────────────────────────────────────────────────────

/**
 * A campaign's directory name.
 *
 * Never derived twice: the slug is stored in the campaign's own frontmatter, so a
 * later change to this function cannot orphan an existing campaign.
 */
export function slugify(name: string): string {
	const slug = name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60)
		.replace(/-+$/g, "");
	if (!slug) throw new CampaignError(`Cannot make a directory name from ${JSON.stringify(name)}`);
	return slug;
}

export const CAMPAIGN_ROOT = "campaigns";

export function campaignKeys(slug: string) {
	const dir = `${CAMPAIGN_ROOT}/${slug}`;
	return {
		dir,
		journalIndex: `${dir}/journal-index.json`,
		overview: `${dir}/campaign.md`,
		journal: `${dir}/journal.md`,
		world: `${dir}/world.md`,
		rolls: `${dir}/rolls.jsonl`,
		piles: `${dir}/piles.json`,
		action: (id: string) => `${dir}/actions/${id}.json`,
		resourceRoot: `${dir}/world`,
		resource: (path: string) => `${dir}/world/${path}`,
		character: (name: string) => `${dir}/characters/${slugify(name)}.md`,
		map: (name: string) => `${dir}/maps/${slugify(name)}.txt`,
	};
}

// ── State ────────────────────────────────────────────────────────────────────

export function campaignResourcePath(kind: string, slug: string): string {
	if (!isResourceSegment(kind)) {
		throw new CampaignError(`Resource kind must be a lowercase folder name, got ${JSON.stringify(kind)}`);
	}
	if (!isResourceSegment(slug)) {
		throw new CampaignError(`Resource slug must be lowercase letters, digits and hyphens, got ${JSON.stringify(slug)}`);
	}
	return `${kind}/${slug}.md`;
}

export function assertCampaignResourcePath(path: string): string {
	const parts = path.split("/");
	if (parts.length !== 2 || !parts[1].endsWith(".md")) {
		throw new CampaignError(`Resource path must look like "npc/nesta.md", got ${JSON.stringify(path)}`);
	}
	const slug = parts[1].slice(0, -3);
	const canonical = campaignResourcePath(parts[0], slug);
	if (canonical !== path) throw new CampaignError(`Resource path must be canonical, got ${JSON.stringify(path)}`);
	return path;
}

export interface Scene {
	readonly summary: string;
	readonly location?: string;
	readonly time?: string;
	/** Freeform: "calm", "tense", "combat round 3". */
	readonly tension?: string;
	/** Missing legacy policy is GM-only. */
	readonly audience?: "gm" | "all";
}

export interface CampaignClock {
	readonly name: string;
	readonly filled: number;
	readonly segments: number;
	readonly note?: string;
	/** Missing legacy policy is GM-only. */
	readonly audience?: "gm" | "all";
}
export interface JournalEntry {
	readonly heading: string;
	readonly body: string;
	readonly audience: "gm" | "all";
}
export interface PendingRoll {
	readonly id?: string;
	readonly expression: string;
	readonly reason: string;
	/** Ledger event kind and attributed roller, retained while approval is pending. */
	readonly kind?: string;
	readonly actor?: string;
	readonly dc?: number;
	readonly requestedAt: string;
}

export interface DurableRollAction {
	readonly id: string;
	readonly expression: string;
	readonly reason: string;
	readonly dc?: number;
	readonly kind?: string;
	readonly actor?: string;
	/** Only explicitly player-visible requests are returned to player context. */
	readonly audience?: "gm" | "player";
	readonly status: "pending" | "completed" | "acknowledged" | "declined";
	readonly result?: {
		readonly lines: readonly string[];
		readonly totals: readonly number[];
		readonly ledger: readonly { readonly id: string; readonly kind: string }[];
	};
}

export interface CampaignSummary {
	readonly slug: string;
	readonly name: string;
	readonly system: RulesSystem;
	readonly edition?: Edition;
	/** The line as written: `"5e (2024)"`. */
	readonly systemLine?: string;
	readonly updatedAt?: string;
	readonly scene?: string;
	readonly settingId?: string;
}

export interface CreateCampaignInput {
	readonly name: string;
	/** Freeform, and may carry its printing: `"5e"`, `"5e (2024)"`, `"Call of Cthulhu 7e"`. */
	readonly system: string;
	/** An alternative to putting the printing in {@link system}. Supplying both, in conflict, is an error. */
	readonly edition?: string;
	readonly premise?: string;
	readonly tone?: string;
	/** Lines and veils agreed before play. */
	readonly safety?: string;
	/** Predefined setting selected independently from the rules system. */
	readonly settingId?: string;
}

export interface RememberResourceInput {
	readonly path?: string;
	readonly id?: string;
	readonly kind?: string;
	readonly name?: string;
	readonly body?: string;
	readonly aliases?: readonly string[];
	readonly tags?: readonly string[];
	readonly links?: readonly string[];
	readonly audience?: readonly ResourceAudience[];
	readonly supersedes?: string;
	readonly metadata?: Frontmatter;
}

export interface CampaignDeps {
	readonly storage: Storage;
	readonly clock: Clock;
	readonly random?: RandomSource;
	/**
	 * Content, if the caller wants system-appropriate sheet scaffolds. Optional:
	 * without it a new character gets whatever sections the caller names.
	 */
	readonly registry?: ContentRegistry;
}

function requireString(data: Frontmatter, key: string, where: string): string {
	const value = data[key];
	if (typeof value !== "string" || value === "") {
		throw new CampaignError(`${where} has no "${key}" in its frontmatter`);
	}
	return value;
}

function asMap(value: unknown): Record<string, Scalar> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
	return value as Record<string, Scalar>;
}

function progressBar(filled: number, segments: number): string {
	const safe = Math.max(0, Math.min(filled, segments));
	return `${"▰".repeat(safe)}${"▱".repeat(Math.max(0, segments - safe))}`;
}

/**
 * Clocks are stored as `name: "3/6 note"` so a whole clock is one readable line
 * in frontmatter, and a person can advance one by hand without counting commas.
 */
function parseClockValue(name: string, value: Scalar, audience: unknown): CampaignClock {
	const text = String(value);
	const match = text.match(/^\s*(\d+)\s*\/\s*(\d+)\s*(.*)$/);
	if (!match) {
		throw new CampaignError(`Clock ${JSON.stringify(name)} should look like "3/6" or "3/6 note", got ${JSON.stringify(text)}`);
	}
	const note = match[3].trim();
	return {
		name,
		filled: Number.parseInt(match[1], 10),
		segments: Number.parseInt(match[2], 10),
		...(note ? { note } : {}),
		...(audience === "all" ? { audience: "all" } : {}),
	};
}

function formatClockValue(clock: CampaignClock): string {
	return `${clock.filled}/${clock.segments}${clock.note ? ` ${clock.note}` : ""}`;
}

// ── The campaign ─────────────────────────────────────────────────────────────

export class Campaign {
	readonly #deps: CampaignDeps;
	readonly #keys: ReturnType<typeof campaignKeys>;
	#data: Frontmatter;
	#body: string;
	#ledger: Ledger;

	private constructor(deps: CampaignDeps, slug: string, data: Frontmatter, body: string, ledger: Ledger) {
		this.#deps = deps;
		this.#keys = campaignKeys(slug);
		this.#data = data;
		this.#body = body;
		this.#ledger = ledger;
	}

	// ── Lifecycle ──────────────────────────────────────────────────────────

	static async create(deps: CampaignDeps, input: CreateCampaignInput): Promise<Campaign> {
		if (!input.name.trim()) throw new CampaignError("A campaign needs a name");
		const slug = slugify(input.name);
		const keys = campaignKeys(slug);
		if (await deps.storage.exists(keys.overview)) {
			throw new CampaignError(`Campaign "${slug}" already exists`);
		}

		const { system, edition } = resolveSystemLine(input.system, input.edition);
		const setting = input.settingId ? deps.registry?.requireSetting(input.settingId) : undefined;
		if (input.settingId && !setting) {
			throw new CampaignError(`Setting ${JSON.stringify(input.settingId)} needs a loaded content registry`);
		}
		const now = deps.clock.iso();
		const data: Frontmatter = {
			name: input.name.trim(),
			slug,
			// One freeform line: "5e (2024)". A system and its printing are one fact
			// about a table, and two keys made the frontmatter read like a form.
			system: formatSystem(system, edition),
			...(setting ? { setting: setting.id } : {}),
			createdAt: now,
			updatedAt: now,
			counters: { sessions: 0, rolls: 0, draws: 0 },
		};

		const body = [
			`# ${input.name.trim().replace(/[\r\n]+/g, " ")}`,
			"",
			"## Rules",
			"",
			"<!-- portents:generated system -->",
			"",
			describeRules(system, edition),
			"",
			"## Setting",
			"",
			"<!-- portents:generated setting -->",
			"",
			setting ? `**${setting.name}.** ${setting.summary}` : "_No predefined setting._",
			"",
			"## Premise",
			"",
			overviewProse(input.premise) || "_TBD_",
			"",
			"## Tone",
			"",
			overviewProse(input.tone) || "_TBD_",
			"",
			"## Table agreements",
			"",
			overviewProse(input.safety) || "_Lines and veils: TBD_",
			"",
		].join("\n");

		const campaign = new Campaign(deps, slug, data, body, await Ledger.open({ storage: deps.storage, key: keys.rolls, clock: deps.clock }));
		await campaign.#save();
		await deps.storage.write(keys.journal, `# ${input.name.trim()} — Journal\n\nOne section per scene, oldest first.\n`);
		await deps.storage.write(keys.world, ["# World", "", ...WORLD_SECTIONS.flatMap((section) => [`## ${section}`, "", "_TBD_", ""])].join("\n"));
		return campaign;
	}

	static async open(deps: CampaignDeps, slug: string): Promise<Campaign> {
		const keys = campaignKeys(slug);
		const text = await deps.storage.read(keys.overview);
		if (text === undefined) throw new EntityNotFoundError("campaign", slug);
		const doc = parseDocument(text);
		requireString(doc.data, "name", `Campaign "${slug}"`);
		const stored = doc.data.slug;
		if (typeof stored === "string" && stored !== slug) {
			throw new CampaignError(
				`Campaign at ${keys.overview} calls itself "${stored}" but was opened as "${slug}"; ` + "the directory was renamed without updating the frontmatter",
			);
		}
		return new Campaign(deps, slug, doc.data, doc.body, await Ledger.open({ storage: deps.storage, key: keys.rolls, clock: deps.clock }));
	}

	/** Every campaign found, newest activity first. */
	static async list(deps: CampaignDeps): Promise<CampaignSummary[]> {
		const keys = await deps.storage.list(`${CAMPAIGN_ROOT}/`);
		const overviews = keys.filter((key) => key.endsWith("/campaign.md"));
		const summaries: CampaignSummary[] = [];
		for (const key of overviews) {
			const text = await deps.storage.read(key);
			if (text === undefined) continue;
			try {
				const { data } = parseDocument(text);
				const slug = typeof data.slug === "string" ? data.slug : key.split("/").at(-2)!;
				const line = typeof data.system === "string" ? data.system : "generic";
				const { system, edition } = parseSystem(line);
				const scene = asMap(data.scene).summary;
				summaries.push({
					slug,
					name: typeof data.name === "string" ? data.name : slug,
					system,
					...(edition ? { edition } : {}),
					systemLine: line,
					...(typeof data.updatedAt === "string" ? { updatedAt: data.updatedAt } : {}),
					...(scene ? { scene: String(scene) } : {}),
					...(typeof data.setting === "string" ? { settingId: data.setting } : {}),
				});
			} catch {
				// A campaign whose frontmatter will not parse still exists. Skipping it
				// silently would make it invisible and unrecoverable, so report it.
				const slug = key.split("/").at(-2)!;
				summaries.push({ slug, name: `${slug} (unreadable frontmatter)`, system: "generic" });
			}
		}
		return summaries.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
	}

	// ── Identity ───────────────────────────────────────────────────────────

	get slug(): string {
		return this.#keys.dir.split("/").at(-1)!;
	}

	get name(): string {
		return String(this.#data.name);
	}

	/** The system alone: `"5e"` from `5e (2024)`. */
	get system(): RulesSystem {
		return this.#parsedSystem().system;
	}

	/** The printing alone: `"2024"` from `5e (2024)`. */
	get edition(): Edition | undefined {
		return this.#parsedSystem().edition;
	}

	/** The whole line as written: `"5e (2024)"`. */
	get systemLine(): string {
		return typeof this.#data.system === "string" ? this.#data.system : "generic";
	}

	#parsedSystem(): { system: string; edition?: string } {
		try {
			return parseSystem(this.systemLine);
		} catch {
			return { system: "generic" };
		}
	}

	get keys() {
		return this.#keys;
	}

	get ledger(): Ledger {
		return this.#ledger;
	}

	get counters(): { sessions: number; rolls: number; draws: number } {
		const stored = asMap(this.#data.counters);
		return {
			sessions: Number(stored.sessions ?? 0),
			rolls: Number(stored.rolls ?? 0),
			draws: Number(stored.draws ?? 0),
		};
	}

	get scene(): Scene | undefined {
		const stored = asMap(this.#data.scene);
		if (!stored.summary) return undefined;
		return {
			summary: String(stored.summary),
			...(stored.location ? { location: String(stored.location) } : {}),
			...(stored.time ? { time: String(stored.time) } : {}),
			...(stored.tension ? { tension: String(stored.tension) } : {}),
			...(stored.audience === "all" ? { audience: "all" } : {}),
		};
	}

	get fictionDay(): number {
		const day = this.#data.fictionDay;
		if (day === undefined) return 0;
		if (typeof day !== "number" || !Number.isSafeInteger(day) || day < 0) throw new CampaignError("Invalid fiction day");
		return day;
	}

	/** GM-only. Deadlines prompt a decision, never an automatic event. */
	timeline(): string {
		const day = this.fictionDay;
		const lines: string[] = [];
		const deadlines = asMap(this.#data.clockDeadlines);
		for (const clock of this.clocks) {
			const due = Object.hasOwn(deadlines, clock.name) ? deadlines[clock.name] : undefined;
			const full = clock.filled === clock.segments;
			if (typeof due === "number" || full) {
				const when = typeof due === "number" ? (due <= day ? "DUE" : "scheduled") + " day " + due : "";
				lines.push(`- ${clock.name}: ${when}${full ? " FULL" : ""} — unresolved. ${clock.note ?? ""}`);
			}
		}
		const history = Object.entries(asMap(this.#data.clockOutcomes));
		if (history.length) lines.push("Recent clock outcomes", ...history.slice(-3).map(([name, result]) => `- ${name}: ${result}`));
		if (!lines.length && this.#data.fictionDay === undefined) return "";
		return ["Fiction day " + day, ...lines].join("\n");
	}

	get clocks(): CampaignClock[] {
		const audiences = asMap(this.#data.clockAudience);
		return Object.entries(asMap(this.#data.clocks)).map(([name, value]) => parseClockValue(name, value, audiences[name]));
	}

	get pendingRoll(): PendingRoll | undefined {
		const stored = asMap(this.#data.pendingRoll);
		if (!stored.expression) return undefined;
		if (stored.kind !== undefined && !isRollEventKind(String(stored.kind))) throw new CampaignError("Pending roll kind is invalid");
		if (stored.actor !== undefined && (typeof stored.actor !== "string" || !stored.actor.trim())) throw new CampaignError("Pending roll actor is invalid");
		return {
			...(typeof stored.id === "string" ? { id: String(stored.id) } : {}),
			expression: String(stored.expression),
			reason: String(stored.reason ?? ""),
			...(stored.kind ? { kind: String(stored.kind) } : {}),
			...(stored.actor ? { actor: String(stored.actor) } : {}),
			...(stored.dc === undefined ? {} : { dc: Number(stored.dc) }),
			requestedAt: String(stored.requestedAt ?? ""),
		};
	}
	get lastRollActionId(): string | undefined {
		const id = this.#data.lastRollActionId;
		return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : undefined;
	}

	get activeCharacter(): string | undefined {
		const value = this.#data.activeCharacter;
		return typeof value === "string" ? value : undefined;
	}

	get settingId(): string | undefined {
		const value = this.#data.setting;
		return typeof value === "string" ? value : undefined;
	}

	// ── Writing ────────────────────────────────────────────────────────────

	async #save(): Promise<void> {
		this.#data = { ...this.#data, updatedAt: this.#deps.clock.iso() };
		this.#syncSections();
		await this.#deps.storage.write(this.#keys.overview, stringifyDocument({ data: this.#data, body: this.#body }));
	}

	/**
	 * Project state into prose, the same contract as a character sheet: marked as
	 * generated, frontmatter canonical.
	 */
	#syncSections(): void {
		const scene = this.scene;
		if (scene) {
			const lines = ["<!-- portents:generated scene -->", "", scene.summary];
			const facts = [
				scene.location ? `**Where.** ${scene.location}` : undefined,
				scene.time ? `**When.** ${scene.time}` : undefined,
				scene.tension ? `**Mood.** ${scene.tension}` : undefined,
			].filter(Boolean);
			if (facts.length > 0) lines.push("", facts.join("  \n"));
			this.#body = setSectionBody(this.#body, "Current scene", lines.join("\n"));
		}

		const clocks = this.clocks;
		if (clocks.length > 0) {
			const lines = ["<!-- portents:generated clocks -->", ""];
			for (const clock of clocks) {
				const note = clock.note ? ` — ${clock.note}` : "";
				lines.push(`- **${clock.name}** ${progressBar(clock.filled, clock.segments)} ${clock.filled}/${clock.segments}${note}`);
			}
			this.#body = setSectionBody(this.#body, "Clocks", lines.join("\n"));
		}
	}

	async setScene(scene: Scene, day?: number): Promise<void> {
		if (!scene.summary.trim()) throw new CampaignError("A scene needs a summary");
		if (day !== undefined && (!Number.isSafeInteger(day) || day < this.fictionDay)) throw new CampaignError("Fiction day must be a nondecreasing integer");
		const existing = this.scene;
		this.#data = {
			...this.#data,
			...(day === undefined ? {} : { fictionDay: day }),
			scene: {
				summary: scene.summary.trim(),
				...(scene.location ? { location: scene.location } : {}),
				...(scene.time ? { time: scene.time } : {}),
				...(scene.tension ? { tension: scene.tension } : {}),
				audience: scene.audience ?? existing?.audience ?? "gm",
			},
		};
		await this.#save();
	}

	/** Create or update a clock. `filled` may exceed nothing: it is clamped to the range. */
	async setClock(
		name: string,
		filled?: number,
		segments?: number,
		note?: string,
		audience?: "gm" | "all",
		options: {
			readonly dueDay?: number;
			readonly clearDeadline?: boolean;
			readonly sourceId?: string;
			readonly clearSource?: boolean;
			readonly close?: "resolved" | "retired";
			readonly outcome?: string;
		} = {},
	): Promise<CampaignClock> {
		const trimmed = name.trim();
		if (!trimmed) throw new CampaignError("A clock needs a name");
		const existing = this.clocks.find((clock) => clock.name.toLowerCase() === trimmed.toLowerCase());
		const outcomes = asMap(this.#data.clockOutcomes);
		if (Object.keys(outcomes).some((key) => key.toLowerCase() === trimmed.toLowerCase())) throw new CampaignError("Clock already closed. Use a new name.");
		if (options.close && (!existing || !options.outcome?.trim() || !["resolved", "retired"].includes(options.close)))
			throw new CampaignError("Closing requires an existing clock and outcome");
		if (options.outcome !== undefined && (/[\r\n]/.test(options.outcome) || options.outcome.length > 500))
			throw new CampaignError("Clock outcome must be a single line up to 500 characters");
		if (options.clearDeadline && options.dueDay !== undefined) throw new CampaignError("Choose a deadline or clear it");
		if (!options.close && options.outcome !== undefined) throw new CampaignError("Outcome requires closure");
		if (options.dueDay !== undefined && (!Number.isSafeInteger(options.dueDay) || options.dueDay < 0)) throw new CampaignError("Invalid deadline");
		const total = segments ?? existing?.segments;
		if (total === undefined) throw new CampaignError(`New clock ${JSON.stringify(trimmed)} needs a segment count`);
		if (!Number.isInteger(total) || total < 1) throw new CampaignError(`Clock segments must be a positive integer, got ${total}`);
		const visibility = audience ?? existing?.audience ?? "gm";

		const clock: CampaignClock = {
			name: existing?.name ?? trimmed,
			filled: Math.max(0, Math.min(Math.trunc(filled ?? existing?.filled ?? 0), total)),
			segments: total,
			...((note ?? existing?.note) ? { note: note ?? existing?.note } : {}),
			...(visibility === "all" ? { audience: "all" } : {}),
		};
		const sources = { ...asMap(this.#data.clockSources) };
		if (options.clearSource && options.sourceId !== undefined) throw new CampaignError("Choose a source or clear it");
		if (options.clearSource) delete sources[clock.name];
		if (options.sourceId !== undefined) {
			if (!isNamespacedId(options.sourceId)) throw new CampaignError("Use a resource ID as clock source");
			sources[clock.name] = options.sourceId;
		}
		const deadlines = { ...asMap(this.#data.clockDeadlines) };
		if (options.clearDeadline) delete deadlines[clock.name];
		if (options.dueDay !== undefined) deadlines[clock.name] = options.dueDay;
		const clocks = { ...asMap(this.#data.clocks), [clock.name]: formatClockValue(clock) };
		const audiences = { ...asMap(this.#data.clockAudience), [clock.name]: visibility };
		if (options.close) {
			delete clocks[clock.name];
			delete audiences[clock.name];
			delete deadlines[clock.name];
			delete sources[clock.name];
			this.#data = {
				...this.#data,
				clockOutcomes: { ...outcomes, [clock.name]: `${options.close} day ${this.fictionDay} (${clock.filled}/${clock.segments}) — ${options.outcome}` },
			};
			if (!Object.keys(clocks).length) this.#body = setSectionBody(this.#body, "Clocks", "<!-- portents:generated clocks -->\n\n_None._");
		}
		this.#data = {
			...this.#data,
			clocks,
			clockAudience: audiences,
			...(this.#data.clockSources || options.sourceId !== undefined ? { clockSources: sources } : {}),
			...(this.#data.clockDeadlines || options.dueDay !== undefined ? { clockDeadlines: deadlines } : {}),
		};
		await this.#save();
		return clock;
	}

	/** Advance a clock by `steps`, returning it. Filling one is usually a plot event. */
	async tickClock(name: string, steps = 1): Promise<CampaignClock> {
		const existing = this.clocks.find((clock) => clock.name.toLowerCase() === name.trim().toLowerCase());
		if (!existing) throw new CampaignError(`No clock named ${JSON.stringify(name)}`);
		return this.setClock(existing.name, existing.filled + steps, existing.segments);
	}

	async removeClock(name: string): Promise<boolean> {
		const stored = asMap(this.#data.clocks);
		const key = Object.keys(stored).find((candidate) => candidate.toLowerCase() === name.trim().toLowerCase());
		if (key === undefined) return false;
		const { [key]: _removed, ...rest } = stored;
		const audiences = asMap(this.#data.clockAudience);
		const { [key]: _removedAudience, ...remainingAudiences } = audiences;
		const { [key]: _source, ...remainingSources } = asMap(this.#data.clockSources);
		const { [key]: _deadline, ...remainingDeadlines } = asMap(this.#data.clockDeadlines);
		this.#data = {
			...this.#data,
			clocks: rest,
			clockAudience: remainingAudiences,
			...(this.#data.clockSources ? { clockSources: remainingSources } : {}),
			...(this.#data.clockDeadlines ? { clockDeadlines: remainingDeadlines } : {}),
		};
		this.#body = setSectionBody(this.#body, "Clocks", Object.keys(rest).length === 0 ? "<!-- portents:generated clocks -->\n\n_None._" : "");
		await this.#save();
		return true;
	}

	async setPendingRoll(pending: Omit<PendingRoll, "requestedAt"> | undefined): Promise<void> {
		this.#data = {
			...this.#data,
			pendingRoll: pending
				? {
						...(pending.id === undefined ? {} : { id: pending.id }),
						expression: pending.expression,
						reason: pending.reason,
						...(pending.kind ? { kind: pending.kind } : {}),
						...(pending.actor ? { actor: pending.actor } : {}),
						...(pending.dc === undefined ? {} : { dc: pending.dc }),
						requestedAt: this.#deps.clock.iso(),
					}
				: {},
		};
		await this.#save();
	}
	async acknowledgeRollAction(id: string): Promise<void> {
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new CampaignError("Roll request ID is invalid");
		this.#data = { ...this.#data, pendingRoll: {}, lastRollActionId: id };
		await this.#save();
	}

	async readRollAction(id: string): Promise<DurableRollAction | undefined> {
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new CampaignError("Roll request ID is invalid");
		const text = await this.#deps.storage.read(this.#keys.action(id));
		if (text === undefined) return undefined;
		const action: unknown = JSON.parse(text);
		if (!action || typeof action !== "object" || Array.isArray(action)) throw new CampaignError(`Roll action ${id} is corrupt`);
		const record = action as Record<string, unknown>;
		if (
			record.id !== id ||
			typeof record.expression !== "string" ||
			!record.expression.trim() ||
			typeof record.reason !== "string" ||
			(record.dc !== undefined && (typeof record.dc !== "number" || !Number.isFinite(record.dc))) ||
			(record.kind !== undefined && (typeof record.kind !== "string" || !isRollEventKind(record.kind))) ||
			(record.actor !== undefined && (typeof record.actor !== "string" || !record.actor.trim())) ||
			(typeof record.audience !== "undefined" && record.audience !== "gm" && record.audience !== "player") ||
			typeof record.status !== "string" ||
			!["pending", "completed", "acknowledged", "declined"].includes(record.status)
		) {
			throw new CampaignError(`Roll action ${id} is corrupt`);
		}
		if (record.status === "completed" || record.status === "acknowledged") {
			const result = record.result;
			if (!result || typeof result !== "object" || Array.isArray(result)) throw new CampaignError(`Roll action ${id} is corrupt`);
			const outcome = result as Record<string, unknown>;
			if (
				!Array.isArray(outcome.lines) ||
				outcome.lines.length === 0 ||
				!outcome.lines.every((line) => typeof line === "string") ||
				!Array.isArray(outcome.totals) ||
				outcome.totals.length !== outcome.lines.length ||
				!outcome.totals.every((total) => typeof total === "number" && Number.isFinite(total)) ||
				!Array.isArray(outcome.ledger) ||
				outcome.ledger.length !== outcome.lines.length ||
				!outcome.ledger.every(
					(entry) =>
						entry !== null &&
						typeof entry === "object" &&
						!Array.isArray(entry) &&
						typeof (entry as Record<string, unknown>).id === "string" &&
						typeof (entry as Record<string, unknown>).kind === "string" &&
						isRollEventKind((entry as Record<string, unknown>).kind as string),
				)
			) {
				throw new CampaignError(`Roll action ${id} is corrupt`);
			}
		} else if (record.result !== undefined) {
			throw new CampaignError(`Roll action ${id} is corrupt`);
		}
		return action as DurableRollAction;
	}
	async listRollActions(): Promise<DurableRollAction[]> {
		const prefix = `${this.#keys.dir}/actions/`;
		const ids = (await this.#deps.storage.list(prefix))
			.filter((key) => key.startsWith(prefix) && key.endsWith(".json"))
			.map((key) => key.slice(prefix.length, -".json".length))
			.filter((id) => /^[A-Za-z0-9_-]{1,128}$/.test(id))
			.sort();
		const actions: DurableRollAction[] = [];
		for (const id of ids) {
			const action = await this.readRollAction(id);
			if (action) actions.push(action);
		}
		return actions;
	}

	async writeRollAction(action: DurableRollAction): Promise<void> {
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(action.id)) throw new CampaignError("Roll request ID is invalid");
		await this.#deps.storage.write(this.#keys.action(action.id), `${JSON.stringify(action)}\n`);
	}

	/**
	 * Record the rules and printing, e.g. `"5e (2024)"`.
	 *
	 * Validated the same way as at creation, so a typo cannot be written to a
	 * campaign that already has play in it.
	 */
	async setSystem(line: string, edition?: string): Promise<void> {
		const { system, edition: resolved } = resolveSystemLine(line, edition);
		this.#data = { ...this.#data, system: formatSystem(system, resolved) };
		this.#body = setSectionBody(this.#body, "Rules", `<!-- portents:generated system -->\n\n${describeRules(system, resolved)}`);
		await this.#save();
	}

	async setSetting(settingId: string | undefined): Promise<void> {
		const setting = settingId ? this.#deps.registry?.requireSetting(settingId) : undefined;
		if (settingId && !setting) throw new CampaignError(`Setting ${JSON.stringify(settingId)} needs a loaded content registry`);
		this.#data = { ...this.#data };
		if (setting) this.#data.setting = setting.id;
		else delete this.#data.setting;
		this.#body = setSectionBody(
			this.#body,
			"Setting",
			`<!-- portents:generated setting -->\n\n${setting ? `**${setting.name}.** ${setting.summary}` : "_No predefined setting._"}`,
		);
		await this.#save();
	}

	async setActiveCharacter(name: string | undefined): Promise<void> {
		this.#data = { ...this.#data };
		if (name === undefined) delete this.#data.activeCharacter;
		else this.#data.activeCharacter = name;
		await this.#save();
	}

	async bumpCounter(which: "sessions" | "rolls" | "draws", by = 1): Promise<number> {
		const counters = this.counters;
		const next = { ...counters, [which]: counters[which] + by };
		this.#data = { ...this.#data, counters: next };
		await this.#save();
		return next[which];
	}

	/** Never compete with the recent-scene or resource budget. */
	agreements(): string {
		const headings = sectionHeadings(this.#body).map((h) => h.toLowerCase());
		const known = new Set([...AGREEMENT_SECTIONS, "Rules", "Setting", "Current scene", "Clocks"].map((h) => h.toLowerCase()));
		const ambiguous = new Set(headings).size !== headings.length || headings.some((heading) => !known.has(heading));
		const current = AGREEMENT_SECTIONS.flatMap((section) => {
			const body = sectionBody(this.#body, section);
			return body && body !== "_TBD_" && body !== "_Lines and veils: TBD_" ? [`## ${section}\n\n${body}`] : [];
		});
		if (ambiguous)
			current.unshift(
				"**Review campaign.md before play.** Unexpected or duplicate headings may hide table boundaries. Confirm the full agreements with the table.",
			);
		return current.join("\n\n");
	}

	/** Replace a prose section of the overview. Premise, Tone, Table agreements. */
	async setOverviewSection(heading: string, body: string): Promise<void> {
		this.#body = setSectionBody(this.#body, heading, overviewProse(body));
		await this.#save();
	}

	// ── Journal ────────────────────────────────────────────────────────────

	/**
	 * Append a scene to the journal.
	 *
	 * Append-only, because a journal that can be rewritten is a journal nobody can
	 * trust, and the ledger ids cited in it must keep pointing at what they meant.
	 */
	async journal(heading: string, body: string, audience: "gm" | "all" = "gm"): Promise<void> {
		if (!heading.trim()) throw new CampaignError("A journal entry needs a heading");
		const stamp = this.#deps.clock.iso().replace("T", " ").slice(0, 16);
		const entry = `\n## ${heading.trim()}\n\n_${stamp}_\n\n${body.trim()}\n`;
		const journal = (await this.#deps.storage.read(this.#keys.journal)) ?? "";
		const entries = parseJournalIndex(await this.#deps.storage.read(this.#keys.journalIndex));
		const start = journal.length;
		await this.#deps.storage.append(this.#keys.journal, entry);
		entries.push({
			start,
			end: start + entry.length,
			heading: heading.trim(),
			body: body.trim(),
			audience,
		});
		await this.#deps.storage.write(this.#keys.journalIndex, JSON.stringify({ version: JOURNAL_INDEX_VERSION, entries }));
		await this.#save();
	}

	async readJournal(): Promise<string> {
		return (await this.#deps.storage.read(this.#keys.journal)) ?? "";
	}

	/** The last `count` scenes, newest last. */
	async recentJournal(count = 3): Promise<string> {
		return lastSections(await this.readJournal(), count);
	}

	async journalEntries(count = 10): Promise<JournalEntry[]> {
		if (!Number.isSafeInteger(count) || count < 1) return [];
		const journal = await this.readJournal();
		const indexed = parseJournalIndex(await this.#deps.storage.read(this.#keys.journalIndex));
		const result: JournalEntry[] = [];
		let cursor = 0;
		for (const entry of indexed) {
			if (entry.start < cursor || entry.end > journal.length) continue;
			result.push(...legacyJournalEntries(journal.slice(cursor, entry.start)));
			result.push({ heading: entry.heading, body: entry.body, audience: entry.audience });
			cursor = entry.end;
		}
		result.push(...legacyJournalEntries(journal.slice(cursor)));
		return result.filter((entry) => entry.heading.length > 0).slice(-count);
	}

	// ── World ──────────────────────────────────────────────────────────────

	async readWorld(): Promise<string> {
		return (await this.#deps.storage.read(this.#keys.world)) ?? "";
	}

	async addToWorld(section: WorldSection, body: string): Promise<void> {
		if (!WORLD_SECTIONS.includes(section)) {
			throw new CampaignError(`Unknown world section ${JSON.stringify(section)}. Known: ${WORLD_SECTIONS.join(", ")}`);
		}
		const world = await this.readWorld();
		await this.#deps.storage.write(this.#keys.world, appendToSectionBody(world, section, body));
		await this.#save();
	}

	async worldSection(section: WorldSection): Promise<string> {
		return sectionBody(await this.readWorld(), section) ?? "";
	}

	// ── Topic resources ────────────────────────────────────────────────────

	async listResources(kind?: string): Promise<CampaignResourceRecord[]> {
		if (kind && !isResourceSegment(kind)) throw new CampaignError(`Invalid resource kind ${JSON.stringify(kind)}`);
		const prefix = `${this.#keys.resourceRoot}/${kind ? `${kind}/` : ""}`;
		const keys = await this.#deps.storage.list(prefix);
		const records: CampaignResourceRecord[] = [];
		for (const key of keys.filter((candidate) => candidate.endsWith(".md"))) {
			const path = key.slice(this.#keys.resourceRoot.length + 1);
			assertCampaignResourcePath(path);
			const markdown = await this.#deps.storage.read(key);
			if (markdown === undefined) continue;
			records.push({
				origin: "campaign",
				campaignSlug: this.slug,
				path,
				immutable: false,
				resource: parseResourceDocument(markdown),
			});
		}
		return records;
	}

	async readResource(path: string): Promise<CampaignResourceRecord | undefined> {
		assertCampaignResourcePath(path);
		const markdown = await this.#deps.storage.read(this.#keys.resource(path));
		if (markdown === undefined) return undefined;
		return {
			origin: "campaign",
			campaignSlug: this.slug,
			path,
			immutable: false,
			resource: parseResourceDocument(markdown),
		};
	}

	async writeResource(path: string, resource: ResourceDocument, checkedAttempt?: "committed" | "uncommitted"): Promise<CampaignResourceRecord> {
		assertCampaignResourcePath(path);
		const [kind] = path.split("/");
		const expectedPrefix = `campaign/${this.slug}/`;
		const problems: string[] = [];
		const prior = await this.readResource(path);
		const records = await this.allResources();
		if (prior && prior.resource.id !== resource.id) problems.push("Resource ID cannot change");
		if (records.some((r) => r.resource.id === resource.id && (r.origin === "pack" || r.path !== path)))
			problems.push("Resource ID already belongs to another path");
		if (
			resource.supersedes &&
			resource.metadata?.certainty !== undefined &&
			!["confirmed", "rumor", "possibility"].some((value) => value === resource.metadata?.certainty)
		)
			problems.push("Update certainty must be confirmed, rumor or possibility");
		if (resource.supersedes && resource.metadata?.certainty === "possibility" && resource.audience?.some((value) => value !== "gm"))
			problems.push("Possibilities must remain GM-only");
		if (resource.kind === "correction" || resource.kind === "correction-review") {
			if (resource.audience?.some((a) => a !== "gm") || resource.id.length > 240 || resource.name.length > 120 || prior)
				problems.push("Use a new private correction or review with a unique ID and path");
			if (resource.kind === "correction") {
				if (
					!confirmedCorrection(resource) ||
					!resource.supersedes ||
					resource.supersedes === resource.id ||
					(!records.some((r) => r.resource.id === resource.supersedes) && !this.#packagedResource(resource.supersedes))
				)
					problems.push("Corrections require an existing source, confirmed account and reason");
				else {
					const affected = affectedRecords(resource.supersedes, records, asMap(this.#data.clockSources));
					if (affected.some((id) => id.length > 500)) problems.push("Dependency ID too long");
					resource = { ...resource, metadata: { ...resource.metadata, affected } };
				}
			} else if (!validReview(resource, records)) problems.push("Review an outstanding correction target with verdict valid or revised and a reason");
		}
		if (resource.kind === "decision") {
			if (resource.audience?.some((a) => a !== "gm") || resource.supersedes) problems.push("Decisions are GM-only");
			if (resource.id.length > 240 || resource.name.length > 120) problems.push("Use a short name and unique stable decision ID");
			const problem = decisionProblem(prior?.resource, resource);
			if (!problem) {
				const { receiptHistory: _history, legacyMetadata: _legacy, recoveryReason, ...metadata } = resource.metadata!;
				const previous = prior?.resource.metadata;
				const history = Array.isArray(previous?.receiptHistory) ? previous.receiptHistory : [];
				if (metadata.state === "archived") {
					resource = { ...resource, body: prior!.resource.body, metadata: { ...metadata, legacyMetadata: JSON.stringify(previous ?? {}) } };
				} else if (previous?.state === "applying") {
					if (checkedAttempt !== (recoveryReason === undefined ? "committed" : "uncommitted"))
						throw new ResourceContractError("Decision attempt needs server verification", [
							"The original sheet attempt must be checked before leaving applying",
						]);
					const event =
						recoveryReason === undefined
							? { verified: previous.retryKey, revision: previous.expectedRevision, character: previous.character, patch: previous.patch }
							: { uncommitted: previous.retryKey, revision: previous.expectedRevision, reason: recoveryReason };
					resource = { ...resource, metadata: { ...metadata, receiptHistory: [...history, JSON.stringify(event)] } };
				} else {
					resource = { ...resource, metadata: { ...metadata, ...(history.length ? { receiptHistory: history } : {}) } };
				}
			}
			if (problem) problems.push(problem);
		}
		if (resource.kind === "encounter") {
			if (!isEncounter(resource.metadata))
				problems.push("Invalid encounter. Supply round, ordered initiative, current actor, combatants, effects, terrain, phase, evidence and next decision.");
			if (resource.audience?.some((a) => a !== "gm") || resource.supersedes) problems.push("Encounters are private checkpoints");
			if (resource.id.length > 240 || resource.name.length > 120) problems.push("Encounter ID or name too long");
		}
		if (resource.kind === "goal") {
			if (!isGoal(resource.metadata)) problems.push("Goals need origin, state, progress and nextQuestion. Check targetLevel, milestone and journalId.");
			if (resource.metadata?.origin === "plan" && resource.audience?.some((value) => value !== "gm")) problems.push("Tentative GM plans must remain GM-only");
			if (resource.name.length > 120 || resource.id.length > 240) problems.push("Use a goal name up to 120 characters and ID up to 240 characters");
		}
		if (resource.settingId) {
			problems.push("campaign resources must not claim to be immutable packaged setting canon");
		}
		if (!resource.id.startsWith(expectedPrefix)) {
			problems.push(`campaign resource id must start with ${JSON.stringify(expectedPrefix)}`);
		}
		if (resource.kind !== kind) {
			problems.push(`resource kind ${JSON.stringify(resource.kind)} does not match path folder ${JSON.stringify(kind)}`);
		}
		if (problems.length > 0) throw new ResourceContractError(`Invalid campaign resource ${JSON.stringify(resource.id)}`, problems);
		const serialized = stringifyResourceDocument(resource);
		if (serialized.length > MAX_RESOURCE_CHARACTERS)
			throw new ResourceContractError("Invalid resource file", ["Serialized resource exceeds the size limit. Shorten the account before retrying."]);
		const parsed = parseResourceDocument(serialized);
		await this.#deps.storage.write(this.#keys.resource(path), serialized);
		await this.#save();
		return { origin: "campaign", campaignSlug: this.slug, path, immutable: false, resource: parsed };
	}

	async rememberResource(input: RememberResourceInput, checkedAttempt?: "committed" | "uncommitted"): Promise<CampaignResourceRecord> {
		let existing = input.path ? await this.readResource(input.path) : undefined;
		if (!input.path && input.kind && input.name) {
			existing = await this.readResource(campaignResourcePath(input.kind, slugify(input.name)));
		}
		if (existing?.resource.kind === "decision" && !input.path) throw new CampaignError("Recall the decision and revise by path");
		if (existing?.resource.kind === "encounter" && !input.path) throw new CampaignError("Recall the encounter and use its path to revise it");
		if (existing?.resource.kind === "goal" && !input.path)
			throw new CampaignError("Goal already exists. Review its exact ID and supply its path to revise it.");
		const kind = input.kind ?? existing?.resource.kind;
		const name = input.name ?? existing?.resource.name;
		if (!kind) throw new CampaignError("Remembering a resource needs a kind");
		if (!name) throw new CampaignError("Remembering a resource needs a name");
		const slug = slugify(name);
		const path = input.path ?? campaignResourcePath(kind, slug);
		const aliases = input.aliases ?? existing?.resource.aliases;
		const tags = input.tags ?? existing?.resource.tags;
		const links = input.links ?? existing?.resource.links;
		const audience = input.audience ?? existing?.resource.audience;
		const supersedes = input.supersedes ?? existing?.resource.supersedes;
		const metadata = input.metadata ?? existing?.resource.metadata;
		return this.writeResource(
			path,
			{
				schemaVersion: 1,
				id: input.id ?? existing?.resource.id ?? `campaign/${this.slug}/${kind}/${slug}`,
				kind,
				name,
				...(aliases ? { aliases } : {}),
				...(tags ? { tags } : {}),
				...(links ? { links } : {}),
				...(audience ? { audience } : {}),
				...(supersedes ? { supersedes } : {}),
				...(metadata ? { metadata } : {}),
				body: input.body ?? existing?.resource.body ?? "",
			},
			checkedAttempt,
		);
	}

	async resourceById(id: string): Promise<ResourceRecord | undefined> {
		const local = (await this.listResources()).find((record) => record.resource.id === id);
		return local ?? this.#packagedResource(id);
	}

	#packagedResource(id: string): ResourceRecord | undefined {
		const resource = this.#deps.registry?.resource(id);
		if (!resource) return undefined;
		return {
			origin: "pack",
			packId: this.#deps.registry!.ownerOf("resource", id)!,
			immutable: true,
			resource,
		};
	}

	async allResources(kind?: string): Promise<ResourceRecord[]> {
		const local = await this.listResources(kind);
		const packaged =
			this.settingId && this.#deps.registry
				? this.#deps.registry
						.resourcesForSetting(this.settingId)
						.filter((resource) => kind === undefined || resource.kind === kind)
						.map(
							(resource): ResourceRecord => ({
								origin: "pack",
								packId: this.#deps.registry!.ownerOf("resource", resource.id)!,
								immutable: true,
								resource,
							}),
						)
				: [];
		return [...local, ...packaged];
	}

	async correctionSummary(): Promise<string> {
		const corrections = await this.listResources("correction");
		if (!corrections.length) return "";
		return correctionSummary([...corrections, ...(await this.listResources("correction-review"))]);
	}
	async decisionSummary(): Promise<string> {
		const lines: string[] = [];
		for (const { resource } of await this.listResources("decision")) {
			const m = resource.metadata;
			if (!isDecision(m)) {
				lines.push(`Incomplete decision ${resource.id}. Ask for clarification.`);
				continue;
			}
			if (m.state === "completed" || m.state === "declined" || m.state === "archived") continue;
			const next = m.state === "applying" ? "Verify original receipt before continuing" : m.next;
			lines.push(`Recall ${resource.id} — ${resource.name} (${m.state}). ${next}`);
		}
		if (!lines.length) return "";
		return ["## Unfinished decisions", ...lines.slice(0, 3), ...(lines.length > 3 ? ['More decisions. Page recall by kind "decision".'] : [])].join("\n");
	}

	async encounterSummary(): Promise<string> {
		const lines: string[] = [];
		for (const { resource } of await this.listResources("encounter")) {
			const m = resource.metadata;
			if (!isEncounter(m)) {
				lines.push(`Incomplete encounter ${resource.id}. Ask for clarification before continuing.`);
				continue;
			}
			if (m.phase === "retired") continue;
			lines.push(`Recall ${resource.id} — round ${m.round}, ${m.actor} (${m.phase}). Next: ${m.next}`);
		}
		if (!lines.length) return "";
		return ["## Interrupted encounters", ...lines.slice(0, 3), ...(lines.length > 3 ? ['More encounters. Page recall by kind "encounter".'] : [])].join("\n");
	}

	async #encounterEvidence(resource: ResourceDocument): Promise<string> {
		const data = resource.metadata;
		const unclear = "\nInsufficient evidence. Ask for clarification before continuing.";
		if (!isEncounter(data)) return unclear;
		let id = data.ledgerId;
		let evidence = "";
		if (typeof data.requestId === "string") {
			const action = await this.readRollAction(data.requestId);
			if (action?.status === "pending" && data.phase === "decision" && id === undefined) return "\nPending request. Wait for the player.";
			if (!action || !action.result) return unclear;
			const reference =
				id === undefined ? (action.result.ledger.length === 1 ? action.result.ledger[0] : undefined) : action.result.ledger.find((ref) => ref.id === id);
			if (!reference) return unclear;
			const verified = this.ledger.verify(reference.id);
			if (
				verified.status !== "found" ||
				verified.entry.id !== reference.id ||
				verified.entry.kind !== reference.kind ||
				verified.entry.actor !== action.actor ||
				verified.entry.reason !== (action.reason || undefined) ||
				verified.entry.dc !== action.dc ||
				verified.entry.request !== splitRepeat(action.expression).expression ||
				verified.entry.kind !== (action.kind ?? "roll") ||
				verified.entry.total !== action.result.totals[action.result.ledger.indexOf(reference)]
			)
				return unclear;
			id = reference.id;
			evidence = `\nRecovered ${action.status} request ${action.id}: ${action.reason}`;
		}
		if (typeof id === "string") {
			const result = this.ledger.verify(id);
			if (result.status !== "found" || result.entry.id !== id) return unclear;
			evidence += `\n${this.ledger.describe(id)}`;
		}
		return evidence;
	}

	async goalSummary(): Promise<string> {
		const goals = await this.listResources("goal");
		if (!goals.length) return "";
		const statuses = [];
		for (const name of await this.listCharacters()) {
			const sheet = await this.readCharacter(name);
			statuses.push(sheet ? status(sheet) : {});
		}
		return activeGoals(
			goals.map((record) => record.resource),
			partyLevel(statuses),
		);
	}

	async queryResources(query: ResourceQuery = {}): Promise<ResourceRecord[]> {
		return queryResourceRecords(await this.allResources(query.kind), query);
	}

	settingImageMaps(): SettingImageMapRecord[] {
		if (!this.settingId || !this.#deps.registry) return [];
		return this.#deps.registry.imageMapsForSetting(this.settingId).map((map) => ({
			packId: this.#deps.registry!.ownerOf("image-map", map.id)!,
			map,
		}));
	}

	/** Search for the GM. Include updates of other kinds even when filtering the initial matches. */
	async recallForGM(query: Omit<ResourceQuery, "audience">): Promise<string> {
		const records = await this.allResources();
		const { matches, nextOffset } = queryResourcePage(records, { ...query, audience: "gm" });
		return formatResourceList(matches, nextOffset) + developments(matches, records);
	}

	async recallById(id: string, updateOffset = 0, reviewOffset = 0): Promise<string | undefined> {
		const records = await this.allResources();
		const resource = records.find((record) => record.resource.id === id) ?? this.#packagedResource(id);

		if (resource)
			return (
				formatResourceRecord(resource) +
				developments([resource], records, updateOffset) +
				reviewPage(resource.resource, records, reviewOffset) +
				(resource.resource.kind === "encounter" ? await this.#encounterEvidence(resource.resource) : "")
			);
		const map = this.settingImageMaps().find((record) => record.map.id === id);
		return map ? formatSettingImageMap(map) : undefined;
	}

	async requireRecallById(id: string, updateOffset = 0, reviewOffset = 0): Promise<string> {
		const result = await this.recallById(id, updateOffset, reviewOffset);
		if (result === undefined) throw new EntityNotFoundError("resource", id);
		return result;
	}

	// ── Characters ─────────────────────────────────────────────────────────

	async listCharacters(): Promise<string[]> {
		const keys = await this.#deps.storage.list(`${this.#keys.dir}/characters/`);
		return keys.filter((key) => key.endsWith(".md")).map((key) => key.split("/").at(-1)!.replace(/\.md$/, ""));
	}

	async readCharacter(name: string): Promise<Sheet | undefined> {
		const text = await this.#deps.storage.read(this.#keys.character(name));
		return text === undefined ? undefined : parseSheet(text);
	}

	async requireCharacter(name: string): Promise<Sheet> {
		const sheet = await this.readCharacter(name);
		if (!sheet) throw new EntityNotFoundError("character", name);
		return sheet;
	}

	async writeCharacter(sheet: Sheet): Promise<void> {
		const name = sheet.data.name;
		if (typeof name !== "string" || !name.trim()) throw new CampaignError("A character sheet needs a name");
		await this.#deps.storage.write(this.#keys.character(name), stringifySheet(sheet));
	}

	/**
	 * Sections for a new character in this campaign's system.
	 *
	 * A declared template if some pack claims the system, otherwise the generic
	 * scaffold, otherwise nothing. Never a guess: a wrong heading is written to a
	 * file the player hand-edits and then keeps.
	 */
	sheetTemplate(): SheetTemplate | undefined {
		const registry = this.#deps.registry;
		if (!registry) return undefined;
		return registry.sheetFor(this.systemLine) ?? genericSheet([...registry.sheetIds()].map((id) => registry.sheet(id)!));
	}

	async createCharacter(input: CreateSheetInput, options: { active?: boolean } = {}): Promise<Sheet> {
		const key = this.#keys.character(input.name);
		if (await this.#deps.storage.exists(key)) {
			throw new CampaignError(`Character "${input.name}" already exists in this campaign`);
		}
		// The template only fills gaps: an explicit sections or status list from the
		// caller wins, because they know something the pack does not.
		const template = input.sections === undefined ? this.sheetTemplate() : undefined;
		const sheet = createSheet({
			...input,
			...(template ? { sections: template.sections } : {}),
			...(template?.status && !input.status ? { status: Object.fromEntries(template.status.map((key) => [key, ""])) } : {}),
		});
		await this.writeCharacter(sheet);

		// Omitting `active` makes this the active character only when there is not one
		// already, so the first character created becomes the main one and later ones do
		// not displace it.
		//
		// This used to be `options.active !== false`, which made every new character
		// active. That was harmless while a campaign had one character and wrong the moment
		// guidance started recommending sidekicks: creating a sidekick silently stole the
		// main character's slot, which is the sheet the GM patches by default and the one
		// every briefing reports.
		const shouldActivate = options.active ?? this.activeCharacter === undefined;
		if (shouldActivate) await this.setActiveCharacter(input.name);
		return sheet;
	}

	/** Patch a character's status and write it back. The commonest edit during play. */
	async patchCharacter(name: string, patch: Record<string, Scalar | null>): Promise<Sheet> {
		const sheet = await this.readCharacter(name);
		if (!sheet) throw new EntityNotFoundError("character", name);
		const patched = patchStatus(sheet, patch);
		await this.writeCharacter(patched);
		return patched;
	}

	// ── Deck piles ─────────────────────────────────────────────────────────

	async #readPiles(): Promise<Record<string, Pile>> {
		const text = await this.#deps.storage.read(this.#keys.piles);
		if (text === undefined) return {};
		try {
			const parsed = JSON.parse(text) as Record<string, Pile>;
			return parsed && typeof parsed === "object" ? parsed : {};
		} catch {
			// Opaque machine state: a corrupt pile file costs a reshuffle, not a
			// campaign, so recover rather than refuse to load the game.
			return {};
		}
	}

	async pileFor(deck: Deck): Promise<Pile | undefined> {
		return (await this.#readPiles())[deck.id];
	}

	async savePile(deckId: string, pile: Pile): Promise<void> {
		const piles = await this.#readPiles();
		await this.#deps.storage.write(this.#keys.piles, `${JSON.stringify({ ...piles, [deckId]: pile }, null, "\t")}\n`);
	}

	/**
	 * Draw from a deck, persisting the pile so a card stays gone until a reshuffle.
	 *
	 * The pile is the campaign's, not the deck's, which is why this lives here and
	 * `drawFromPile` stays pure.
	 */
	async draw(deck: Deck, count = 1): Promise<DrawResult> {
		const options = this.#pileOptions();
		const existing = await this.pileFor(deck);
		// A pile that no longer matches its deck means the deck was edited between
		// sessions. Rebuilding costs a reshuffle; refusing would strand the game.
		const pile = existing && pileMatchesDeck(deck, existing) ? existing : createPile(deck, options);
		const result = drawFromPile(deck, pile, { ...options, count });
		await this.savePile(deck.id, result.pile);
		await this.bumpCounter("draws", result.cards.length);
		return result;
	}

	async reshuffle(deck: Deck): Promise<Pile> {
		const pile = createPile(deck, this.#pileOptions());
		await this.savePile(deck.id, pile);
		return pile;
	}

	#pileOptions() {
		const rng = this.#deps.random;
		if (!rng) throw new CampaignError("Drawing needs a RandomSource; pass one when opening the campaign");
		return { rng, now: () => this.#deps.clock.iso() };
	}

	// ── The resume brief ───────────────────────────────────────────────────

	/**
	 * Everything needed to pick the game back up.
	 *
	 * The single most important method here. A solo game lives or dies on whether
	 * the GM can recover its state after a break or a context compaction, and a GM
	 * that quietly forgets the scene invents a different one -- which the player
	 * experiences as the world changing behind their back.
	 */
	async brief(options: { scenes?: number; rolls?: number } = {}): Promise<string> {
		const lines: string[] = [`# ${this.name}`, "", `_${describeRules(this.system, this.edition)}_`];
		if (this.settingId) {
			const setting = this.#deps.registry?.setting(this.settingId);
			lines.push("", `**Setting.** ${setting ? setting.name : this.settingId}`);
			const maps = this.settingImageMaps();
			if (maps.length > 0) lines.push(`**Setting maps.** ${maps.map((record) => `\`${record.map.id}\``).join(", ")}`);
		}

		const agreements = this.agreements();
		if (agreements) lines.push("", agreements);
		const corrections = await this.correctionSummary();
		if (corrections) lines.push("", corrections);
		const decisions = await this.decisionSummary();
		if (decisions) lines.push("", decisions);
		const encounters = await this.encounterSummary();
		if (encounters) lines.push("", encounters);
		const goals = await this.goalSummary();
		if (goals) lines.push("", goals);
		const timeline = this.timeline();
		if (timeline) lines.push("", timeline);
		const scene = this.scene;
		lines.push("", "## Where we are", "");
		if (scene) {
			lines.push(scene.summary);
			const facts = [
				scene.location ? `**Where.** ${scene.location}` : undefined,
				scene.time ? `**When.** ${scene.time}` : undefined,
				scene.tension ? `**Mood.** ${scene.tension}` : undefined,
			].filter(Boolean);
			if (facts.length > 0) lines.push("", facts.join("  \n"));
		} else {
			lines.push("_No scene recorded. Ask the player where they left off rather than inventing one._");
		}

		const active = this.activeCharacter;
		if (active) {
			const sheet = await this.readCharacter(active);
			if (sheet) {
				const digest = statusDigest(sheet);
				lines.push("", "## Character", "", `**${active}** — ${digest || "no status recorded"}`);
				const problems = sheetProblems(sheet);
				if (problems.length > 0) lines.push("", `_Sheet needs attention: ${problems[0]}_`);
			}
		}

		const clocks = this.clocks;
		if (clocks.length > 0) {
			lines.push("", "## Clocks", "");
			for (const clock of clocks) {
				const note = clock.note ? ` — ${clock.note}` : "";
				lines.push(`- **${clock.name}** ${progressBar(clock.filled, clock.segments)} ${clock.filled}/${clock.segments}${note}`);
			}
		}

		const pending = this.pendingRoll;
		if (pending) {
			const dc = pending.dc ? ` (DC ${pending.dc})` : "";
			lines.push("", "## Waiting on", "", `The player still owes a roll: ${pending.expression} for ${pending.reason}${dc}.`);
		}

		const recent = await this.recentJournal(options.scenes ?? 2);
		if (recent) lines.push("", "## Recently", "", recent);

		const rolls = this.#ledger.recent(options.rolls ?? 5);
		if (rolls.length > 0) {
			lines.push("", "## Last rolls", "");
			for (const entry of rolls) lines.push(`- \`${entry.id}\` ${entry.reason ?? entry.kind}: ${entry.result}`);
		}

		const problems = await this.problems();
		if (problems.length > 0) {
			lines.push("", "## Problems", "");
			for (const problem of problems) lines.push(`- ${problem}`);
		}

		return `${lines.join("\n")}\n`;
	}

	/** Everything inconsistent about the campaign on disk. */
	async problems(): Promise<string[]> {
		const problems = this.#ledger.problems();
		if (typeof this.#data.name !== "string" || this.#data.name === "") {
			problems.push("the campaign has no name in its frontmatter");
		}
		if (this.#data.system === undefined) problems.push("the campaign has no system recorded");
		if (this.settingId && !this.#deps.registry?.setting(this.settingId)) {
			problems.push(`the campaign setting ${JSON.stringify(this.settingId)} is not loaded`);
		}
		// Only for a system whose printings are known: an unusual system is nobody's
		// business to second-guess.
		if (knownSystem(this.system) && defaultEdition(this.system) && this.edition === undefined) {
			problems.push(
				`${systemLabel(this.system)} has more than one printing but none is recorded; ` +
					`write it as "${formatSystem(this.system, defaultEdition(this.system))}" before character creation`,
			);
		}
		for (const clock of this.clocks) {
			if (clock.filled >= clock.segments) problems.push(`clock "${clock.name}" is full and should resolve or be removed`);
		}
		const active = this.activeCharacter;
		if (active && !(await this.#deps.storage.exists(this.#keys.character(active)))) {
			problems.push(`the active character "${active}" has no sheet on disk`);
		}
		return problems;
	}

	/** Section headings in the overview, for a caller that wants to show them. */
	overviewSections(): string[] {
		return sectionHeadings(this.#body);
	}

	async overviewSection(heading: string): Promise<string | undefined> {
		return sectionBody(this.#body, heading);
	}
}
