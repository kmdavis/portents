/**
 * Portents as a pi extension: run a real tabletop session for one human player.
 *
 * Three things it guarantees that prompting alone cannot:
 *
 * 1. **Every random outcome comes from the shared server and lands in its
 *    append-only ledger with an id.** A number with no id was invented. The id's
 *    prefix encodes what kind of roll it was, so a fabricated citation resolves
 *    to the wrong kind and says so.
 * 2. **Campaign state belongs to the configured server**, so it survives
 *    `/compact`, `/reload`, a new session and a week off.
 * 3. **A campaign banner is re-injected into the system prompt every turn**, so
 *    the GM cannot forget whose game it is or what the player's HP is after a
 *    compaction.
 *
 * Campaign operations use the shared typed command client. This file owns the
 * Pi lifecycle, prompt, interaction and presentation; it is never a second
 * campaign storage writer.
 */
import { existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { availableSystems as listSystems, GUIDANCE_TOPICS, guidanceTopic, sessionGuidance } from "./guidance.ts";
import {
	type ContentPack,
	type ContentRegistry,
	createRegistry,
	describeRules,
	parseTile,
	renderAsciiView,
	KNOWN_SYSTEMS,
	knownSystem,
	LIKELIHOODS,
	ORACLE_KINDS,
	isRollEventKind,
	type RollEventKind,
	type WorldSection,
	WORLD_SECTIONS,
} from "@portents/core";
import { commonContent } from "@portents/content";
import { withCommandClient, type ConfiguredCommandClient } from "@portents/client/node";
import { ProtocolCommandError } from "@portents/client";
import { AGREEMENT_SECTIONS, GOAL_STATES } from "@portents/client/protocol";
import { ProtocolValidationError } from "@portents/client/protocol";
import type { Command, CommandResult, PlayerViewResult, ResultFor } from "@portents/client/protocol";

/**
 * Pi may expose a prospective session path before its first assistant turn creates
 * the file. In the pinned SessionManager, file creation flushes buffered entries;
 * later appends are synchronous.
 */
function sessionFileExists(sessionManager: ExtensionContext["sessionManager"]): boolean {
	const sessionFile = sessionManager.getSessionFile();
	return sessionFile !== undefined && existsSync(sessionFile);
}

function isRollKind(value: unknown): value is RollEventKind {
	return typeof value === "string" && isRollEventKind(value);
}

export interface PortentsExtensionOptions {
	/** Exact registry for local prose and completion labels. */
	readonly registry?: ContentRegistry;
	/** Data-only packs appended after the batteries-included bundle. */
	readonly extraPacks?: readonly ContentPack[];
	/** Inject a typed client for embedding and integration tests. */
	readonly client?: ConfiguredCommandClient;
}

interface SelectedCampaign {
	readonly id: string;
	readonly name: string;
	readonly system: string;
	readonly systemLine: string;
	readonly edition?: string;
	readonly settingId?: string;
	readonly activeCharacter?: string;
}

type CampaignContext = Extract<CommandResult, { type: "context" }>;
interface RollRecovery {
	readonly campaignId: string;
	readonly requestId: string;
	readonly expression: string;
	readonly reason: string;
	readonly kind: RollEventKind;
	readonly actor?: string;
	readonly toolCallId?: string;
	readonly dc?: number;
	readonly result: Extract<CommandResult, { type: "roll" }>;
}

interface RollDeliveryEvidence {
	readonly source: "tool-result" | "roll-message";
	readonly requestId: string;
	readonly campaignId: string;
	readonly expression: string;
	readonly reason: string;
	readonly kind?: RollEventKind;
	readonly actor?: string;
	readonly toolCallId?: string;
	readonly dc?: number;
}

/** Build an extension with additional content, while the default export stays batteries-included. */
export function createPortentsExtension(options: PortentsExtensionOptions = {}): (pi: ExtensionAPI) => void {
	if (options.registry && options.extraPacks) {
		throw new Error("createPortentsExtension accepts either registry or extraPacks, not both");
	}

	return function activate(pi: ExtensionAPI): void {
		const registry = options.registry ?? createRegistry([...commonContent, ...(options.extraPacks ?? [])]);
		const decks = registry.deckIds().map((id) => registry.requireDeck(id));
		const tables = registry.tableIds().map((id) => registry.requireTable(id));
		let campaign: SelectedCampaign | undefined;
		let recoveredRolls = new Map<string, RollRecovery>();
		const recoveryBriefShown = new Set<string>();

		function isRecord(value: unknown): value is Record<string, unknown> {
			return value !== null && typeof value === "object" && !Array.isArray(value);
		}

		function parseRollRecovery(value: unknown): RollRecovery | undefined {
			if (!isRecord(value) || typeof value.campaignId !== "string" || typeof value.requestId !== "string" || !value.requestId) return;
			if (typeof value.expression !== "string" || typeof value.reason !== "string") return;
			if (value.kind !== undefined && !isRollKind(value.kind)) return;
			if (value.actor !== undefined && typeof value.actor !== "string") return;
			if (value.toolCallId !== undefined && typeof value.toolCallId !== "string") return;
			if (value.dc !== undefined && (typeof value.dc !== "number" || !Number.isFinite(value.dc))) return;
			const result = value.result;
			if (
				!isRecord(result) ||
				result.type !== "roll" ||
				!Array.isArray(result.lines) ||
				!result.lines.every((line) => typeof line === "string") ||
				!Array.isArray(result.totals) ||
				!result.totals.every((total) => typeof total === "number" && Number.isFinite(total)) ||
				!Array.isArray(result.ledger) ||
				!result.ledger.every((reference) => isRecord(reference) && typeof reference.id === "string" && typeof reference.kind === "string")
			)
				return;
			const firstLedger = result.ledger[0];
			const kind = isRollKind(value.kind) ? value.kind : isRecord(firstLedger) && isRollKind(firstLedger.kind) ? firstLedger.kind : "roll";
			if (!result.ledger.every((reference) => isRecord(reference) && reference.kind === kind)) return;
			return {
				...(value as unknown as RollRecovery),
				kind,
				...(typeof value.actor === "string" ? { actor: value.actor } : {}),
			};
		}

		function persistedRollDeliveryEvidence(entry: unknown): RollDeliveryEvidence | undefined {
			if (!isRecord(entry)) return;
			const message = entry.type === "message" && isRecord(entry.message) ? entry.message : entry.type === "custom_message" ? entry : undefined;
			if (!message) return;
			const customType = message.customType ?? entry.customType;
			const toolResult =
				message.role === "toolResult" && message.isError !== true && message.toolName === "portents_ask_roll" && typeof message.toolCallId === "string";
			const rollMessage = (message.role === "custom" || entry.type === "custom_message") && customType === "portents-roll";
			if (!toolResult && !rollMessage) return;
			const details = isRecord(message.details) ? message.details : isRecord(entry.details) ? entry.details : undefined;
			const delivery = details && isRecord(details.portentsRollDelivery) ? details.portentsRollDelivery : undefined;
			if (
				!delivery ||
				typeof delivery.requestId !== "string" ||
				typeof delivery.campaignId !== "string" ||
				typeof delivery.expression !== "string" ||
				typeof delivery.reason !== "string" ||
				(delivery.dc !== undefined && (typeof delivery.dc !== "number" || !Number.isFinite(delivery.dc))) ||
				(delivery.kind !== undefined && !isRollKind(delivery.kind)) ||
				(delivery.actor !== undefined && typeof delivery.actor !== "string")
			)
				return;
			return {
				source: toolResult ? "tool-result" : "roll-message",
				requestId: delivery.requestId,
				campaignId: delivery.campaignId,
				expression: delivery.expression,
				reason: delivery.reason,
				...(isRollKind(delivery.kind) ? { kind: delivery.kind } : {}),
				...(typeof delivery.actor === "string" ? { actor: delivery.actor } : {}),
				...(toolResult ? { toolCallId: message.toolCallId as string } : {}),
				...(delivery.dc === undefined ? {} : { dc: delivery.dc }),
			};
		}

		function deliveryMatchesRecovery(evidence: RollDeliveryEvidence, recovery: RollRecovery): boolean {
			return (
				evidence.requestId === recovery.requestId &&
				evidence.campaignId === recovery.campaignId &&
				evidence.expression === recovery.expression &&
				evidence.reason === recovery.reason &&
				evidence.dc === recovery.dc &&
				(evidence.kind === undefined || evidence.kind === recovery.kind) &&
				(evidence.actor === undefined || recovery.actor === undefined || evidence.actor === recovery.actor) &&
				(evidence.source !== "tool-result" || recovery.toolCallId === undefined || evidence.toolCallId === recovery.toolCallId)
			);
		}

		function hasPersistedRollDelivery(entries: readonly unknown[], recovery: RollRecovery): boolean {
			for (const entry of entries) {
				const evidence = persistedRollDeliveryEvidence(entry);
				if (evidence && deliveryMatchesRecovery(evidence, recovery)) return true;
			}
			return false;
		}

		function recoveryFromEntries(entries: readonly unknown[], requestId: string): RollRecovery | undefined {
			for (const entry of entries) {
				if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== "portents-roll-recovery") continue;
				const recovery = parseRollRecovery(entry.data);
				if (recovery?.requestId === requestId) return recovery;
			}
			return undefined;
		}

		function recoveryForCampaign(campaignId: string): RollRecovery | undefined {
			for (const recovery of recoveredRolls.values()) {
				if (recovery.campaignId === campaignId) return recovery;
			}
			return undefined;
		}

		function persistRollRecovery(
			active: SelectedCampaign,
			requestId: string,
			expression: string,
			reason: string,
			dc: number | undefined,
			kind: RollEventKind,
			actor: string | undefined,
			result: Extract<CommandResult, { type: "roll" }>,
			toolCallId?: string,
		): void {
			if (recoveredRolls.has(requestId)) return;
			if (recoveryForCampaign(active.id)) {
				throw new Error("A completed player roll is still awaiting transcript delivery; recover it before resolving another roll.");
			}
			const recovery: RollRecovery = {
				campaignId: active.id,
				requestId,
				expression,
				reason,
				kind,
				...(actor === undefined ? {} : { actor }),
				...(toolCallId === undefined ? {} : { toolCallId }),
				...(dc === undefined ? {} : { dc }),
				result,
			};
			recoveredRolls.set(requestId, recovery);
			recoveryBriefShown.delete(requestId);
			pi.appendEntry("portents-roll-recovery", recovery);
		}
		function retireRollRecovery(requestId: string): void {
			if (!recoveredRolls.has(requestId)) return;
			pi.appendEntry("portents-roll-recovery-delivered", { requestId });
			recoveredRolls.delete(requestId);
			recoveryBriefShown.delete(requestId);
		}

		function persistedToolResult(entries: readonly unknown[], toolCallId: string) {
			for (const entry of entries) {
				if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
				const message = entry.message;
				if (
					message.role !== "toolResult" ||
					message.isError === true ||
					message.toolName !== "portents_ask_roll" ||
					message.toolCallId !== toolCallId ||
					!Array.isArray(message.content)
				)
					continue;
				const details = isRecord(message.details) ? message.details : undefined;
				const delivery = details && isRecord(details.portentsRollDelivery) ? details.portentsRollDelivery : undefined;
				if (
					typeof delivery?.requestId !== "string" ||
					!message.content.every((part) => isRecord(part) && part.type === "text" && typeof part.text === "string")
				)
					continue;
				return {
					content: message.content as Array<{ type: "text"; text: string }>,
					details: details ?? {},
				};
			}
			return undefined;
		}

		async function reconcileRollRecoveries(entries: readonly unknown[], sessionFileBacked: boolean): Promise<void> {
			const restored = new Map<string, RollRecovery>();
			const delivered = new Set<string>();
			const persistedDeliveries = new Set<string>();
			for (const entry of entries) {
				if (!isRecord(entry) || entry.type !== "custom") continue;
				if (entry.customType === "portents-roll-recovery") {
					const recovery = parseRollRecovery(entry.data);
					if (recovery) restored.set(recovery.requestId, recovery);
				} else if (entry.customType === "portents-roll-recovery-delivered") {
					const data = entry.data;
					if (isRecord(data) && typeof data.requestId === "string") delivered.add(data.requestId);
				}
			}
			for (const requestId of delivered) restored.delete(requestId);
			for (const entry of entries) {
				const evidence = persistedRollDeliveryEvidence(entry);
				const recovery = evidence && restored.get(evidence.requestId);
				if (evidence && recovery && deliveryMatchesRecovery(evidence, recovery)) persistedDeliveries.add(recovery.requestId);
			}
			recoveredRolls = restored;
			for (const requestId of persistedDeliveries) {
				const recovery = recoveredRolls.get(requestId);
				if (!sessionFileBacked || !recovery) continue;
				try {
					// Use a fresh command key per reconciliation; acknowledged request state makes retries idempotent across revisions.
					await command({ type: "campaign.roll.acknowledge", campaignId: recovery.campaignId, requestId });
					retireRollRecovery(requestId);
				} catch {
					// Keep the result recoverable; the next lifecycle event retries this idempotent acknowledgment.
				}
			}
			for (const requestId of recoveryBriefShown) {
				if (!recoveredRolls.has(requestId)) recoveryBriefShown.delete(requestId);
			}
		}

		function text(body: string, details: Record<string, unknown> = {}) {
			return { content: [{ type: "text" as const, text: body }], details };
		}

		function markdownBody(markdown: string): string {
			const frontmatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(markdown);
			return frontmatter ? markdown.slice(frontmatter[0].length) : markdown;
		}

		async function command<C extends Command>(value: C, requestOptions: { readonly idempotencyKey?: string } = {}): Promise<ResultFor<C>> {
			const idempotencyKey = requestOptions.idempotencyKey ?? randomUUID();
			const retry = async <T>(operation: () => Promise<T>): Promise<T> => {
				try {
					return await operation();
				} catch (error) {
					if (error instanceof ProtocolCommandError && error.code !== "INTERNAL_ERROR") throw error;
					return operation();
				}
			};
			return withCommandClient(async (client) => {
				if (value.type === "campaign.create") {
					return retry(() => client.execute(value, { idempotencyKey }));
				}
				const mutation =
					value.type === "campaign.roll.request" ||
					value.type === "campaign.roll.resolve" ||
					value.type === "campaign.roll.acknowledge" ||
					value.type === "campaign.roll.decline" ||
					value.type === "dice.roll" ||
					value.type === "deck.draw" ||
					(value.type === "deck.pile" && (value.operation === "shuffle" || value.operation === "status")) ||
					value.type === "campaign.map.save" ||
					value.type === "table.roll" ||
					value.type === "oracle.answer" ||
					value.type === "campaign.agreement" ||
					value.type === "campaign.journal" ||
					value.type === "campaign.scene" ||
					value.type === "campaign.setting" ||
					value.type === "campaign.system" ||
					value.type === "campaign.clock" ||
					value.type === "sheet.create" ||
					value.type === "sheet.setMain" ||
					value.type === "sheet.patchStatus" ||
					value.type === "sheet.setSection" ||
					value.type === "sheet.appendSection" ||
					value.type === "remember" ||
					(value.type === "campaign.world" && value.body !== undefined);
				if (!mutation || !("campaignId" in value) || value.campaignId === undefined) {
					return client.execute(value);
				}
				const current = await client.executeWithRevision({ type: "campaign.brief", campaignId: value.campaignId });
				if (current.revision === undefined) throw new Error("The server did not return a campaign revision.");
				return retry(() =>
					client.execute(value, {
						expectedRevision: current.revision,
						idempotencyKey,
					}),
				);
			}, options.client);
		}
		async function getPlayerView(campaignId: string): Promise<PlayerViewResult | undefined> {
			const result = await withCommandClient((client) => client.execute({ type: "campaign.playerView", campaignId }, { projection: "player" }), options.client);
			if (result.type === "redacted") return undefined;
			if (result.type !== "player-view") throw new Error("Campaign player view returned an unexpected result");
			return result;
		}

		function requireCampaign(): SelectedCampaign {
			if (!campaign) {
				throw new Error('No campaign loaded. Use portents_campaign with action "list" to see saved campaigns, or "create" to start one.');
			}
			return campaign;
		}

		function campaignFromContext(context: CampaignContext, id: string): SelectedCampaign {
			const metadata = context.campaign;
			return {
				id,
				name: metadata.name,
				system: metadata.system,
				systemLine: metadata.systemLine,
				...(metadata.edition ? { edition: metadata.edition } : {}),
				...(metadata.settingId ? { settingId: metadata.settingId } : {}),
				...(metadata.activeCharacter ? { activeCharacter: metadata.activeCharacter } : {}),
			};
		}

		async function getContext(): Promise<CampaignContext> {
			return command({ type: "campaign.context", campaignId: requireCampaign().id, audience: "gm" });
		}

		async function showStatus(ctx: ExtensionContext): Promise<void> {
			const active = campaign;
			if (!active) {
				if (ctx.hasUI) {
					ctx.ui.setStatus("portents", undefined);
					ctx.ui.setWidget("portents", []);
				}
				return;
			}
			const context = await command({ type: "campaign.context", campaignId: active.id, audience: "gm" });
			campaign = campaignFromContext(context, active.id);
			if (!ctx.hasUI) return;
			ctx.ui.setStatus("portents", `🎲 ${campaign.name} (${campaign.systemLine})`);
			const pending = context.pendingRoll;
			ctx.ui.setWidget("portents", pending ? [`🎲 Owed: ${pending.expression} — ${pending.reason}${pending.dc ? ` vs DC ${pending.dc}` : ""}`] : []);
		}

		async function refreshStatusSafely(ctx: ExtensionContext): Promise<void> {
			try {
				await showStatus(ctx);
			} catch (error) {
				if (ctx.hasUI) {
					const message = error instanceof Error ? error.message : String(error);
					ctx.ui.notify(`Campaign action completed, but status could not be refreshed: ${message}`, "info");
				}
			}
		}

		function formatRollLines(result: Extract<CommandResult, { type: "roll" }>, dc?: number): string {
			return result.lines
				.map((line, index) => {
					const entry = result.ledger[index];
					const prefix = entry ? `${entry.id}  ` : "";
					const display = prefix && line.startsWith(prefix) ? line.slice(prefix.length) : line;
					const clean = display.replace(/ — (?:success|failure)$/, "");
					const citation = entry ? ` \`${entry.id}\`` : "";
					const verdict = dc === undefined ? "" : ` — **${result.totals[index]! >= dc ? "success" : "failure"}** vs DC ${dc}`;
					return `${clean}${citation}${verdict}`;
				})
				.join("\n");
		}

		function rollResolveIdempotencyKey(requestId: string): string {
			const digest = createHash("sha256").update(requestId, "utf8").digest("hex");
			return `roll_resolve_${digest}`;
		}

		async function rollBatch(
			expression: string,
			rollOptions: { kind?: RollEventKind; actor?: string; reason?: string; dc?: number },
			active: SelectedCampaign | undefined = campaign,
		): Promise<{ body: string; totals: readonly number[]; ids: readonly string[] }> {
			const rollCommand: Extract<Command, { type: "dice.roll" }> = {
				type: "dice.roll",
				expression,
				...(active ? { campaignId: active.id } : {}),
				...(rollOptions.kind ? { kind: rollOptions.kind } : {}),
				...(rollOptions.actor ? { actor: rollOptions.actor } : {}),
				...(rollOptions.reason ? { reason: rollOptions.reason } : {}),
				...(rollOptions.dc === undefined ? {} : { dc: rollOptions.dc }),
			};
			const result = await command(rollCommand);
			const totals = result.totals;
			const summary =
				totals.length < 2
					? ""
					: `\n\nTotals: ${totals.join(", ")} · sum ${totals.reduce((sum, total) => sum + total, 0)} · sorted ${[...totals].sort((a, b) => b - a).join(", ")}`;
			return {
				body: formatRollLines(result, rollOptions.dc) + summary,
				totals,
				ids: result.ledger.map((entry) => entry.id),
			};
		}

		// ── Tool activation ──────────────────────────────────────────────────────

		/**
		 * What is active before a game starts.
		 *
		 * Every tool is registered up front -- pi needs them in `getAllTools()` to use
		 * native deferred loading, which keeps the prompt prefix cached when the rest
		 * switch on. But only these two are *active*, so a session that is not a game
		 * carries two tool definitions instead of ten.
		 *
		 * `portents_campaign` is the way in, and its description carries the trigger text
		 * that used to live in a skill's frontmatter. `portents_roll` is here because
		 * "roll 3d6" is a reasonable thing to ask with no campaign loaded at all.
		 */
		const PRE_CAMPAIGN_TOOLS = ["portents_campaign", "portents_roll"] as const;

		/** The rest: only meaningful once there is a campaign to act on. */
		const PLAY_TOOLS = [
			"portents_ask_roll",
			"portents_odds",
			"portents_verify_roll",
			"portents_deck",
			"portents_table",
			"portents_oracle",
			"portents_map",
			"portents_sheet",
			"portents_agreement",
			"portents_journal_search",
			"portents_journal_get",
			"portents_recall",
			"portents_remember",
			"portents_guidance",
		] as const;

		/**
		 * Switch the play tools on. Idempotent, and additive on purpose.
		 *
		 * pi's docs are explicit that a non-additive change to the active set loses
		 * deferred loading, so this never removes anything -- including on a campaign
		 * switch, where the tools are already right.
		 */
		function activatePlayTools() {
			const active = pi.getActiveTools();
			const missing = PLAY_TOOLS.filter((name) => !active.includes(name));
			if (missing.length > 0) pi.setActiveTools([...active, ...missing]);
		}

		/**
		 * Take the play tools back out, leaving everything else alone.
		 *
		 * **Subtracts rather than replaces.** `pi.setActiveTools()` governs built-in tools
		 * as well as ours, so passing the pre-campaign list literally would switch off
		 * read, bash and everything else in the session. The only safe form is
		 * "whatever is active now, minus mine".
		 *
		 * This is the one non-additive call, which costs native deferred loading. It runs
		 * at session start before any model request, so there is no prefix to invalidate.
		 */
		function deactivatePlayTools() {
			const active = pi.getActiveTools();
			if (active.some((name) => (PLAY_TOOLS as readonly string[]).includes(name))) {
				pi.setActiveTools(active.filter((name) => !(PLAY_TOOLS as readonly string[]).includes(name)));
			}
		}

		/**
		 * The single funnel for "a campaign is now loaded".
		 *
		 * Every assignment goes through here so activation cannot be forgotten at one of
		 * the four call sites that load or create one.
		 */
		function setCampaign(next: SelectedCampaign | undefined): SelectedCampaign | undefined {
			campaign = next;
			if (next) activatePlayTools();
			else deactivatePlayTools();
			return next;
		}

		// ── Session lifecycle ────────────────────────────────────────────────────

		pi.on("session_start", async (_event, ctx) => {
			setCampaign(undefined);
			recoveredRolls = new Map();
			recoveryBriefShown.clear();
			for (const entry of ctx.sessionManager.getEntries()) {
				if (entry.type !== "custom" || entry.customType !== "portents-active-campaign") continue;
				const data = entry.data as { campaignId?: string; slug?: string | null };
				const id = data?.campaignId ?? data?.slug;
				if (!id) continue;
				try {
					setCampaign(campaignFromContext(await command({ type: "campaign.context", campaignId: id, audience: "gm" }), id));
				} catch {
					setCampaign(undefined);
				}
			}
			await reconcileRollRecoveries(ctx.sessionManager.getBranch(), sessionFileExists(ctx.sessionManager));
			await showStatus(ctx);
		});
		pi.on("agent_settled", async (_event, ctx) => {
			await reconcileRollRecoveries(ctx.sessionManager.getBranch(), sessionFileExists(ctx.sessionManager));
		});

		/**
		 * The standing half of the briefing: everything that does not change while a
		 * campaign is loaded.
		 *
		 * This goes in the system prompt, and it is **byte-identical every turn** for as
		 * long as the campaign and system hold. That is the whole point. The system
		 * prompt is the front of the request, so anything volatile in it invalidates the
		 * provider's cached prefix on every single turn -- which is exactly what an
		 * earlier version of this file did, by putting HP, clocks and the last five
		 * ledger ids in here. A long session then pays full input price per turn on a
		 * transcript that only grows.
		 *
		 * The rule that came out of it: stable content at the front, volatile content at
		 * the end. See {@link volatileDigest}.
		 */
		function standingBriefing(active: SelectedCampaign): string {
			return [
				"# Active tabletop session",
				`Campaign: **${active.name}** (\`${active.id}\`) · ${describeRules(active.system, active.edition)}`,
				"",
				"Rules for this session that override your usual habits:",
				"- Never state a die result, card, or random outcome you did not get from a portents_* tool.",
				"- **Cite the ledger id only for mechanics the player can see happening to their character**: attack rolls, damage, saves, checks against a DC. Write it inline, e.g. \`19 to hit [h-42]\`.",
				"- **Never cite an id, name a tool, or describe the mechanism for world-generation randomness**: oracle answers, scene checks, table rolls, card draws. Those are your private scaffolding. Translate the result into fiction and say nothing about where it came from. Phrases like “the dice decided”, “the oracle says” or “scene: skewed” break the game. The ledger is the audit trail; the player can run /portents-status to look.",
				"- Rolls that belong to the player are asked for with portents_ask_roll, never rolled for them.",
				"- Update the persisted sheet and journal on the Portents server as play happens, not at the end.",
				"",
				"---",
				"",
				sessionGuidance(registry, active.system, active.edition),
			].join("\n");
		}

		async function volatileDigest(active: SelectedCampaign): Promise<string | undefined> {
			const context = await command({ type: "campaign.context", campaignId: active.id, audience: "gm" });
			const current = campaignFromContext(context, active.id);
			campaign = current;
			const lines: string[] = [];
			if (context.agreements) lines.push(context.agreements);
			if (context.corrections) lines.push(context.corrections);
			if (context.decisions) lines.push(context.decisions);
			if (context.encounters) lines.push(context.encounters);
			if (context.timeline) lines.push(context.timeline);
			if (context.activeGoals) lines.push(context.activeGoals);
			if (knownSystem(current.system) && !current.edition) {
				const printings = KNOWN_SYSTEMS.find((system) => system.id === current.system.toLowerCase())?.editions ?? [];
				if (printings.length > 0) {
					lines.push(
						`**Printing not recorded.** Ask the player which they want — ${printings.join(" or ")} — then set it with portents_campaign action "system".`,
					);
				}
			}
			if (current.settingId) lines.push(`Setting: ${current.settingId}. Recall named setting facts before describing them.`);
			const character = current.activeCharacter;
			if (character) {
				const sheet = context.characters.find((item) => item.name === character);
				lines.push(
					sheet
						? `Character: \`${character}\` — ${
								Object.entries(sheet.status)
									.map(([key, value]) => `${key} ${String(value)}`)
									.join(" · ") || "no status recorded"
							}`
						: `Character: \`${character}\` — **sheet missing on server**`,
				);
			} else {
				lines.push("Character: **none yet — build one with portents_sheet before play starts**");
			}
			const scene = context.scene;
			if (scene) lines.push(`Scene: ${[scene.summary, scene.location, scene.time, scene.tension].filter(Boolean).join(" · ")}`);
			if (context.clocks.length > 0) {
				lines.push(`Clocks: ${context.clocks.map((clock) => `${clock.name} ${clock.filled}/${clock.segments}`).join(" · ")}`);
			}
			if (context.pendingRoll) {
				lines.push(
					`**Waiting on the player** for ${context.pendingRoll.expression} (${context.pendingRoll.reason}). Do not roll it for them and do not assume a result.`,
				);
			}
			for (const recovery of recoveredRolls.values()) {
				if (recovery.campaignId !== active.id || recoveryBriefShown.has(recovery.requestId)) continue;
				recoveryBriefShown.add(recovery.requestId);
				lines.push(
					`**Recovered completed player roll** (${recovery.expression}, ${recovery.reason}): ` +
						`${recovery.result.lines.join(" · ")} ` +
						`[${recovery.result.ledger.map((entry) => entry.id).join(", ")}]. ` +
						`Request \`${recovery.requestId}\`; do not roll again.`,
				);
			}
			const recent = context.recentLedger.filter((entry) => entry.result !== undefined);
			if (recent.length > 0) {
				lines.push(`Recent results: ${recent.map((entry) => `\`${entry.id}\` ${entry.result}`).join(" · ")}`);
			}
			if (lines.length === 0) return undefined;
			return [`## Session state — ${current.name}`, ...lines].join("\n");
		}

		pi.on("before_agent_start", async (event, _ctx) => {
			const active = campaign;
			if (!active) return;
			const digest = await volatileDigest(active);
			return {
				systemPrompt: `${event.systemPrompt}\n\n${standingBriefing(campaign ?? active)}`,
				...(digest ? { message: { customType: "portents-state", content: digest, display: false } } : {}),
			};
		});

		// No skill is contributed, deliberately.
		//
		// A skill would be loaded in every session whether or not anyone is playing, and
		// its only real job was to be *found* when someone asks to play. A tool
		// description does that job already, so the trigger text lives on
		// `portents_campaign` and the GM guidance is injected when a game actually starts.
		// That also retires a bug: the old skill path came from `new URL(...).pathname`,
		// which percent-encodes, so any user whose checkout contained a space got a path
		// that did not resolve.

		// ── Rolling ──────────────────────────────────────────────────────────────

		const ROLL_KINDS = ["roll", "hit", "damage", "skill", "save", "death-save", "initiative"] as const;

		pi.registerTool({
			name: "portents_roll",
			label: "Roll dice",
			description: [
				"Roll dice and log the result to the campaign ledger. Use for anything the GM rolls:",
				"monster attacks, damage, saves for NPCs, random checks.",
				"Do NOT use for rolls that belong to the player — use portents_ask_roll for those.",
				"Notation: 4d6kh3, 2d20kh1 (advantage), 2d20kl1 (disadvantage), 1d8+3, 1d6x (explode), 4d6r1,",
				"1d20min10, 5d10cs>=7, d%, 4dF, floor((2d6+3)/2), 8d6 # fireball.",
				"A leading count repeats the whole expression: 6#4d6kh3 rolls six ability scores.",
				"Every result comes back with a ledger id like `h-42`. Cite it when the player can see the mechanic land.",
			].join(" "),
			promptSnippet: "Roll dice for anything the GM decides; cite the returned id",
			promptGuidelines: [
				"Use portents_roll for every die the GM rolls, and never write a result you did not get back from it.",
				"Use a leading repeat count with portents_roll for a set of identical rolls, e.g. 6#4d6kh3, rather than calling it six times.",
			],
			parameters: Type.Object({
				expression: Type.String({ description: 'Dice expression, e.g. "2d20kh1+5"' }),
				kind: Type.Optional(
					StringEnum(ROLL_KINDS, {
						description: "What sort of roll, which sets the ledger id prefix. Defaults to a generic roll.",
					}),
				),
				actor: Type.Optional(Type.String({ description: 'Who is rolling, e.g. "goblin archer"' })),
				reason: Type.Optional(Type.String({ description: "What this roll is for" })),
				dc: Type.Optional(Type.Number({ description: "Target number; the result reports success or failure" })),
			}),
			async execute(_id, params) {
				const { body } = await rollBatch(params.expression, {
					kind: params.kind as RollEventKind | undefined,
					actor: params.actor ?? "gm",
					reason: params.reason,
					dc: params.dc,
				});
				return text(body);
			},
		});

		pi.registerTool({
			name: "portents_ask_roll",
			label: "Ask player to roll",
			description: [
				"Ask the human player to roll their own dice. Puts a dialog on their screen: they confirm to roll it,",
				"or cancel to do something else instead.",
				"Use for the player character's attacks, damage, ability checks, saving throws, death saves,",
				"initiative and hit dice.",
				"The result comes back in this tool's own result, so narrate it straight away — but if the player",
				"cancels, they have chosen a different action: ask what they do instead and do not roll it for them.",
			].join(" "),
			promptSnippet: "Ask the human player to roll; they confirm or decline in a dialog",
			promptGuidelines: [
				"Use portents_ask_roll for any roll belonging to the player's character rather than rolling it yourself.",
				"portents_ask_roll returns the player's result directly, so narrate the outcome in the same turn; if it reports they declined, ask what they do instead rather than rolling it yourself.",
			],
			parameters: Type.Object({
				expression: Type.String({ description: 'What they should roll, e.g. "1d20+5"' }),
				reason: Type.String({ description: 'What it is for, e.g. "Stealth past the sentry"' }),
				kind: Type.Optional(StringEnum(ROLL_KINDS, { description: "What sort of roll, for the ledger id prefix" })),
				dc: Type.Optional(Type.Number({ description: "The DC, if the player is allowed to know it" })),
			}),
			async execute(toolCallId, params, signal, _onUpdate, ctx) {
				const entries = ctx.sessionManager.getBranch();
				const sessionFileBacked = sessionFileExists(ctx.sessionManager);
				await reconcileRollRecoveries(entries, sessionFileBacked);
				const active = requireCampaign();
				if (!sessionFileBacked) {
					return text("Player-roll requests require a persisted Pi session; no request was created.", { error: true });
				}
				const kind = (params.kind as RollEventKind | undefined) ?? "roll";
				const persisted = persistedToolResult(entries, toolCallId);
				if (persisted) {
					const details = isRecord(persisted.details) ? persisted.details : undefined;
					const delivery = details && isRecord(details.portentsRollDelivery) ? details.portentsRollDelivery : undefined;
					const storedRecovery = typeof delivery?.requestId === "string" ? recoveryFromEntries(entries, delivery.requestId) : undefined;
					if (
						!delivery ||
						delivery.campaignId !== active.id ||
						delivery.expression !== params.expression ||
						delivery.reason !== params.reason ||
						delivery.dc !== params.dc ||
						delivery.kind !== kind ||
						typeof delivery.actor !== "string" ||
						(storedRecovery?.actor !== undefined && storedRecovery.actor !== delivery.actor)
					) {
						return text("This tool call ID already has a persisted result for different roll details or campaign.", {
							error: true,
						});
					}
					return persisted;
				}
				const dc = params.dc ? ` (DC ${params.dc})` : "";
				let recovery: RollRecovery | undefined;
				for (const candidate of recoveredRolls.values()) {
					if (candidate.campaignId === active.id && candidate.toolCallId === toolCallId) {
						recovery = candidate;
						break;
					}
				}
				if (recovery) {
					if (recovery.expression !== params.expression || recovery.reason !== params.reason || recovery.dc !== params.dc || recovery.kind !== kind) {
						return text("This tool call ID is already bound to a different completed roll. Do not create another request.", {
							error: true,
							requestId: recovery.requestId,
						});
					}
					return text(`The player rolled for ${params.reason}${dc}:\n${formatRollLines(recovery.result, params.dc)}\n\nResolve it now.`, {
						recovered: true,
						portentsRollDelivery: {
							campaignId: recovery.campaignId,
							requestId: recovery.requestId,
							expression: recovery.expression,
							reason: recovery.reason,
							kind: recovery.kind,
							...(recovery.actor === undefined ? {} : { actor: recovery.actor }),
							...(recovery.dc === undefined ? {} : { dc: recovery.dc }),
						},
					});
				}
				const unresolved = recoveryForCampaign(active.id);
				if (unresolved) {
					return text(
						`A completed player roll for \`${unresolved.expression}\` is still awaiting transcript delivery. Recover it with /roll ${unresolved.expression}; do not create a replacement result.`,
						{ error: true, pending: true, requestId: unresolved.requestId },
					);
				}
				const context = await getContext();
				const actor = context.campaign.activeCharacter ?? "player";
				const requestId = randomUUID();
				try {
					await command(
						{
							type: "campaign.roll.request",
							campaignId: active.id,
							requestId,
							expression: params.expression,
							reason: params.reason,
							kind,
							actor,
							audience: "player",
							...(params.dc === undefined ? {} : { dc: params.dc }),
						},
						{ idempotencyKey: `roll_request_${requestId}` },
					);
				} catch (error) {
					const definite = error instanceof ProtocolValidationError || (error instanceof ProtocolCommandError && error.code !== "INTERNAL_ERROR");
					return text(
						definite
							? `Could not create the roll request for \`${params.expression}\`: ${(error as Error).message}. No request was accepted.`
							: `The request for \`${params.expression}\` has an ambiguous transport outcome. Check campaign context for the durable request; do not create a replacement roll.`,
						{ error: true, ...(definite ? {} : { ambiguous: true }) },
					);
				}
				await refreshStatusSafely(ctx);

				if (!ctx.hasUI) {
					return text(
						`Asked the player to roll \`${params.expression}\` for ${params.reason}${dc}. ` +
							"No interactive UI, so they will run /roll themselves. Stop here and wait — do not narrate an outcome yet.",
						{ pending: true, requestId },
					);
				}

				const confirmed = await ctx.ui.confirm(
					`🎲 ${params.reason}${dc}`,
					`The GM asks for ${params.expression}. Confirm to roll it, or cancel to do something else.`,
					{ signal },
				);

				if (!confirmed) {
					await command({ type: "campaign.roll.decline", campaignId: active.id, requestId }, { idempotencyKey: `roll_decline_${requestId}` });
					await refreshStatusSafely(ctx);
					return text(
						`The player declined to roll ${params.expression} for ${params.reason}. ` +
							"They want to do something else instead. Ask what they do — do not roll it for them, " +
							"and do not narrate the action as attempted.",
						{ declined: true },
					);
				}

				let result: Extract<CommandResult, { type: "roll" }>;
				try {
					result = await command({ type: "campaign.roll.resolve", campaignId: active.id, requestId }, { idempotencyKey: rollResolveIdempotencyKey(requestId) });
				} catch (error) {
					return text(
						`Could not resolve \`${params.expression}\`: ${(error as Error).message}. The durable request remains authoritative; do not create a replacement result.`,
						{ error: true, pending: true, requestId },
					);
				}
				persistRollRecovery(active, requestId, params.expression, params.reason, params.dc, kind, actor, result, toolCallId);
				await refreshStatusSafely(ctx);
				return text(`The player rolled for ${params.reason}${dc}:\n${formatRollLines(result, params.dc)}\n\nResolve it now.`, {
					portentsRollDelivery: {
						campaignId: active.id,
						requestId,
						expression: params.expression,
						reason: params.reason,
						kind,
						actor,
						...(params.dc === undefined ? {} : { dc: params.dc }),
					},
				});
			},
		});

		pi.registerTool({
			name: "portents_odds",
			label: "Dice odds",
			description: [
				"Probability of a dice expression: mean, spread, and the chance of meeting a DC.",
				"Use when deciding whether an encounter or DC is fair, not during narration.",
			].join(" "),
			parameters: Type.Object({
				expression: Type.String(),
				dc: Type.Optional(Type.Number({ description: "Report the chance of rolling at least this" })),
			}),
			async execute(_id, params) {
				return text(
					(
						await command({
							type: "dice.odds",
							expression: params.expression,
							...(params.dc === undefined ? {} : { dc: params.dc }),
						})
					).text,
				);
			},
		});

		pi.registerTool({
			name: "portents_guidance",
			label: "GM guidance",
			description: [
				"Read deeper GM guidance on one topic. The standing guidance is already in your context;",
				"this is the detail that is not needed every turn.",
				`Topics: ${GUIDANCE_TOPICS.join(", ")}.`,
				"Read a topic when it is about to matter — character-creation before building a sheet,",
				"combat at the start of a fight — rather than up front.",
			].join(" "),
			parameters: Type.Object({
				topic: StringEnum([...GUIDANCE_TOPICS]),
			}),
			async execute(_id, params: { topic: string }) {
				const body = guidanceTopic(params.topic);
				if (!body) {
					// Reported rather than thrown: the GM can carry on without it.
					return text(
						`No guidance file for **${params.topic}** is installed. Run the session on the standing ` +
							"guidance you already have, and tell the player the reference is missing if it matters.",
					);
				}
				return text(body);
			},
		});

		pi.registerTool({
			name: "portents_verify_roll",
			label: "Verify a roll",
			description: [
				"Look up a ledger id to confirm a roll, draw or oracle answer really happened and what it produced.",
				"Use when the player challenges a number, or when resuming and you want to check a result you cited.",
			].join(" "),
			parameters: Type.Object({ id: Type.String({ description: 'Ledger id, e.g. "h-42"' }) }),
			async execute(_id, params) {
				return text((await command({ type: "ledger.verify", campaignId: requireCampaign().id, id: params.id })).text);
			},
		});

		// ── Content ──────────────────────────────────────────────────────────────

		pi.registerTool({
			name: "portents_deck",
			label: "Draw cards",
			description: [
				"Draw from a content deck. With a campaign loaded, each deck keeps a real draw pile: a drawn card",
				"stays gone until the deck is reshuffled, and the pile persists across sessions.",
				'Call with action "list" first if you are unsure of the deck ids.',
			].join(" "),
			promptGuidelines: [
				"Use portents_deck rather than inventing card results. Keep GM-facing draws hidden and narrate only their effect; a crit or fumble card that resolves the player's own attack can be named, because they watched it happen.",
			],
			parameters: Type.Object({
				action: StringEnum(["list", "draw", "shuffle", "status", "recent"]),
				deck: Type.Optional(Type.String({ description: "Deck id, e.g. crit-hits" })),
				count: Type.Optional(Type.Number({ description: "How many cards to draw (default 1)" })),
				ephemeral: Type.Optional(Type.Boolean({ description: "Draw without consuming the saved pile. Use for one-off inspiration." })),
			}),
			async execute(_id, params) {
				if (params.action === "list") {
					return text(["Decks:", ...decks.map((item) => `- \`${item.id}\` — ${item.name}: ${item.description}`)].join("\n"));
				}
				const deck = decks.find((candidate) => candidate.id === params.deck);
				if (!deck) {
					throw new Error(`Unknown deck ${JSON.stringify(params.deck)}. Available: ${decks.map((item) => item.id).join(", ")}`);
				}
				const active = campaign;
				if (params.action === "draw") {
					const result = await command({
						type: "deck.draw",
						deckId: deck.id,
						count: params.count ?? 1,
						...(!params.ephemeral && active ? { campaignId: active.id } : {}),
					});
					const note = active && !params.ephemeral && result.reshuffled ? "\n\n_The deck ran out and was reshuffled._" : "";
					const remaining = active && !params.ephemeral ? `\n\n_${result.remaining} of ${result.total} left._` : "";
					return text(`${(result.cards ?? []).join("\n\n")}${note}${remaining}`, {
						...(result.ledger?.[0] ? { id: result.ledger[0].id } : {}),
					});
				}
				if (!active) {
					throw new Error(`"${params.action}" needs a loaded campaign, because the draw pile belongs to the campaign.`);
				}
				const operation = params.action;
				if (operation !== "status" && operation !== "shuffle" && operation !== "recent") {
					throw new Error(`Unknown deck action: ${operation}`);
				}
				const result = await command({
					type: "deck.pile",
					deckId: deck.id,
					campaignId: active.id,
					operation,
					...(params.action === "recent" ? { count: params.count ?? 5 } : {}),
				});
				if (params.action === "shuffle") {
					return text(`Shuffled **${deck.name}**. All ${result.total} cards are back in the pile.`);
				}
				if (params.action === "status") {
					return text(`**${deck.name}**: ${result.remaining} of ${result.total} left, ${result.discarded} discarded.`);
				}
				const cards = result.cards ?? [];
				return text(
					cards.length === 0 ? `Nothing drawn from **${deck.name}** yet.` : cards.map((card) => `- ${/^\*\*(.*?)\*\*/.exec(card)?.[1] ?? card}`).join("\n"),
				);
			},
		});

		pi.registerTool({
			name: "portents_table",
			label: "Roll a table",
			description: [
				"Roll on a random content table: encounters, weather, rumours, names, quest hooks, dungeon dressing,",
				"room purpose, traps, treasure, NPC mannerisms, GM moves. Entries can pull in other tables, so one",
				'roll can produce a composed result. Call with action "list" to see the table ids.',
				"Prefer this over inventing content: it keeps the world's texture out of your own defaults.",
			].join(" "),
			promptGuidelines: [
				"Use portents_table for random world content rather than inventing it, and keep the result behind the curtain: describe what it means in the fiction without quoting the entry, naming the table, or citing its ledger id to the player.",
			],
			parameters: Type.Object({
				action: StringEnum(["list", "roll"]),
				table: Type.Optional(Type.String({ description: "Table id, e.g. encounters-dungeon" })),
				count: Type.Optional(Type.Number({ description: "Roll this many times (max 10)" })),
			}),
			async execute(_id, params) {
				if (params.action === "list") {
					return text(["Tables:", ...tables.map((table) => `- \`${table.id}\` — ${table.name}`)].join("\n"));
				}
				const table = tables.find((candidate) => candidate.id === params.table);
				if (!table) {
					throw new Error(`Unknown table ${JSON.stringify(params.table)}. Available: ${tables.map((item) => item.id).join(", ")}`);
				}
				const count = Math.max(1, Math.min(params.count ?? 1, 10));
				const results: string[] = [];
				for (let index = 0; index < count; index++) {
					const result = await command({
						type: "table.roll",
						tableId: table.id,
						...(campaign ? { campaignId: campaign.id } : {}),
					});
					results.push(result.text);
				}
				return text(results.map((result) => `- ${result}`).join("\n"));
			},
		});

		pi.registerTool({
			name: "portents_oracle",
			label: "Ask the oracle",
			description: [
				"Answer a question about the world you have not already decided, using dice instead of your own",
				"judgement. This is what keeps solo play honest: when the player asks something you have no",
				"prepared answer for, roll for it rather than choosing whatever suits the story.",
			].join(" "),
			promptGuidelines: [
				"Use portents_oracle whenever the player asks about something you have not already established, instead of deciding what is convenient.",
				'Use portents_oracle with kind "scene" before framing a new scene, and kind "gm_move" when a roll fails and you need a consequence.',
				"Keep portents_oracle results hidden: narrate what they mean in the fiction and never quote the answer, the label, the ledger id, or the fact that dice were consulted.",
			],
			parameters: Type.Object({
				kind: Type.Unsafe<(typeof ORACLE_KINDS)[number]>(Object.assign(Type.String(), { enum: ORACLE_KINDS })),
				question: Type.Optional(Type.String({ description: "The question, for yes_no" })),
				likelihood: Type.Optional(
					Type.Unsafe<(typeof LIKELIHOODS)[number]>(Object.assign(Type.String({ description: "How likely a yes is" }), { enum: LIKELIHOODS })),
				),
				expression: Type.Optional(Type.String({ description: 'Dice for how_many, e.g. "2d6"' })),
				modifier: Type.Optional(Type.Number({ description: "Modifier for a reaction roll" })),
			}),
			async execute(_id, params) {
				const answer = await command({
					type: "oracle.answer",
					kind: params.kind,
					...(params.question ? { question: params.question } : {}),
					...(params.likelihood ? { likelihood: params.likelihood } : {}),
					...(params.expression ? { expression: params.expression } : {}),
					...(params.modifier === undefined ? {} : { modifier: params.modifier }),
					...(campaign ? { campaignId: campaign.id } : {}),
				});
				return text(answer.text);
			},
		});

		pi.registerTool({
			name: "portents_map",
			label: "Generate a dungeon",
			description: [
				"Generate a rooms-and-corridors dungeon as a text grid, built from 7x7 tiles that are connected by",
				"construction rather than by luck. Seeded, so the same seed regenerates the same dungeon exactly.",
				"Show the player the grid; it reads fine in a terminal.",
				"Caves, wilderness hexes and settlements are not available yet.",
			].join(" "),
			parameters: Type.Object({
				rooms: Type.Optional(Type.Number({ description: "Target room count (default 6)" })),
				seed: Type.Optional(Type.String({ description: "Reuse a seed to regenerate an existing dungeon" })),
				save_as: Type.Optional(Type.String({ description: "Save the generated map as a campaign resource" })),
			}),
			async execute(_id, params) {
				const map = await command({
					type: "map.generate",
					...(params.rooms === undefined ? {} : { rooms: params.rooms }),
					seed: params.seed ?? `m-${Date.now().toString(36)}`,
				});
				if (params.save_as && campaign) {
					await command({
						type: "campaign.map.save",
						campaignId: campaign.id,
						name: params.save_as,
						map: { ascii: map.ascii, svg: map.svg, seed: map.seed },
					});
				}
				return text(`\`\`\`\n${map.ascii}\n\`\`\`\n\n_Seed: \`${map.seed}\`_`);
			},
		});

		// ── Campaign ─────────────────────────────────────────────────────────────

		pi.registerTool({
			name: "portents_campaign",
			label: "Campaign state",
			description: [
				"Start, resume or update a solo tabletop RPG game, and run it as GM for one human player.",
				"**Use this when the player asks to play D&D or Pathfinder, run a one-shot or a campaign, start or",
				"resume a solo adventure, be their DM or GM, make a character, or continue a game already in",
				"progress.** Covers D&D 5E (both printings), Pathfinder 2E (remaster and legacy), Pathfinder 1E and",
				"generic d20 fantasy.",
				"Starting or loading a campaign activates the rest of the portents_* tools — dice, decks, oracles,",
				"tables, maps, character sheets — and briefs you on how to run a session, so you do not need to",
				"know any of that in advance.",
				"Campaign data and changes are handled by the selected authenticated Portents server.",
				'Actions: "list" saved campaigns; "create" a new one; "load" one into this Pi session by campaign ID or name; "brief" to',
				'recover context after a compaction or a break; "journal" to append what just happened; "scene" to',
				'record where the party is; "clock" to set a countdown; "world" to read or append a world section;',
				'"setting" to select predefined setting content; "system" to record which rules and printing are in play.',
				"Write to the journal at the end of every scene, not at the end of the session.",
			].join(" "),
			promptGuidelines: [
				'Use portents_campaign with action "brief" at the start of a resumed game, or any time you are unsure of the current state, instead of guessing from the conversation.',
				'Use portents_campaign with action "journal" after each scene so the game survives a new session.',
			],
			parameters: Type.Object({
				action: StringEnum(["list", "create", "open", "load", "brief", "journal", "scene", "clock", "world", "setting", "system"]),
				name: Type.Optional(Type.String({ description: "Campaign name (create) or server campaign ID (load)" })),
				system: Type.Optional(Type.String({ description: 'Rules and printing, freeform: "5e (2024)", "Call of Cthulhu 7e"' })),
				premise: Type.Optional(Type.String()),
				tone: Type.Optional(Type.String()),
				safety: Type.Optional(Type.String({ description: "Lines and veils agreed with the player" })),
				setting: Type.Optional(Type.String({ description: "Predefined setting id; omit for homebrew" })),
				heading: Type.Optional(Type.String({ description: "Journal entry heading" })),
				body: Type.Optional(Type.String({ description: "Journal or world text to append (markdown)" })),
				section: Type.Optional(StringEnum(WORLD_SECTIONS)),
				summary: Type.Optional(Type.String({ description: "Scene summary" })),
				location: Type.Optional(Type.String()),
				time: Type.Optional(Type.String()),
				tension: Type.Optional(Type.String()),
				clock_name: Type.Optional(Type.String()),
				filled: Type.Optional(Type.Number()),
				day: Type.Optional(Type.Integer({ minimum: 0 })),
				clearDeadline: Type.Optional(Type.Boolean()),
				clearSource: Type.Optional(Type.Boolean()),
				sourceId: Type.Optional(Type.String()),
				dueDay: Type.Optional(Type.Integer({ minimum: 0 })),
				close: Type.Optional(Type.Union([Type.Literal("resolved"), Type.Literal("retired")])),
				outcome: Type.Optional(Type.String()),
				segments: Type.Optional(Type.Number()),
			}),
			async execute(_id, params, _signal, _onUpdate, ctx) {
				switch (params.action) {
					case "list": {
						const { campaigns } = await command({ type: "campaign.list" });
						const settings = registry.settingIds().map((id) => registry.requireSetting(id));
						const systems = [
							"",
							"Systems available in this installation:",
							...listSystems(registry).map((entry) => `- ${entry}`),
							"",
							"Where a system has more than one printing the newer one is the default. Take it unless",
							"the player asks for the older, state which you are using in one clause, and record it.",
							"",
							"Settings available in this installation:",
							...(settings.length > 0
								? settings.map((setting) => `- **${setting.name}** — pass \`setting: "${setting.id}"\`: ${setting.summary}`)
								: ["- No predefined settings loaded; homebrew is available."]),
						];
						return text(
							[
								campaigns.length === 0 ? "No campaigns yet on this server." : "Campaigns:",
								...campaigns.map((entry) => `- \`${entry.id}\` — ${entry.name}${entry.system ? ` (${entry.system})` : ""}`),
								...systems,
							].join("\n"),
						);
					}
					case "create": {
						if (!params.name) throw new Error("Creating a campaign needs a name");
						if (!params.system) throw new Error('Creating a campaign needs a system, e.g. "5e (2024)"');
						const result = await command({
							type: "campaign.create",
							name: params.name,
							system: params.system,
							...(params.premise === undefined ? {} : { premise: params.premise }),
							...(params.tone === undefined ? {} : { tone: params.tone }),
							...(params.safety === undefined ? {} : { safety: params.safety }),
							...(params.setting === undefined ? {} : { settingId: params.setting }),
						});
						const created = result.campaigns[0]!;
						const context = await command({ type: "campaign.context", campaignId: created.id, audience: "gm" });
						const selected = campaignFromContext(context, created.id);
						setCampaign(selected);
						pi.appendEntry("portents-active-campaign", { campaignId: created.id });
						await showStatus(ctx);
						return text(
							`Created **${selected.name}** (\`${selected.id}\`), ${describeRules(selected.system, selected.edition)}.\n\nBuild a character with portents_sheet before play starts.`,
						);
					}
					case "open":
					case "load": {
						if (!params.name) throw new Error("Loading a campaign needs its server campaign ID or name");
						const { campaigns } = await command({ type: "campaign.list" });
						const selected = campaigns.find((entry) => entry.id === params.name || entry.name.toLowerCase() === params.name!.toLowerCase());
						if (!selected) throw new Error(`No campaign with ID or name ${JSON.stringify(params.name)} is available.`);
						const context = await command({ type: "campaign.context", campaignId: selected.id, audience: "gm" });
						setCampaign(campaignFromContext(context, selected.id));
						pi.appendEntry("portents-active-campaign", { campaignId: selected.id });
						await showStatus(ctx);
						return text((await command({ type: "campaign.brief", campaignId: selected.id })).text);
					}
					case "brief":
						return text((await command({ type: "campaign.brief", campaignId: requireCampaign().id })).text);
					case "journal": {
						const active = requireCampaign();
						if (!params.heading) throw new Error("A journal entry needs a heading");
						await command({ type: "campaign.journal", campaignId: active.id, heading: params.heading, body: params.body ?? "" });
						return text(`Journalled **${params.heading}**.`);
					}
					case "scene": {
						const active = requireCampaign();
						if (!params.summary) throw new Error("A scene needs a summary");
						await command({
							type: "campaign.scene",
							...(params.day === undefined ? {} : { day: params.day }),
							campaignId: active.id,
							summary: params.summary,
							...(params.location === undefined ? {} : { location: params.location }),
							...(params.time === undefined ? {} : { time: params.time }),
							...(params.tension === undefined ? {} : { tension: params.tension }),
						});
						await showStatus(ctx);
						return text(`Scene recorded: ${params.summary}`);
					}
					case "clock": {
						const active = requireCampaign();
						if (!params.clock_name) throw new Error("A clock needs a name");
						const clock = await command({
							type: "campaign.clock",
							...(params.clearDeadline === undefined ? {} : { clearDeadline: params.clearDeadline }),
							...(params.clearSource === undefined ? {} : { clearSource: params.clearSource }),
							...(params.sourceId === undefined ? {} : { sourceId: params.sourceId }),
							...(params.dueDay === undefined ? {} : { dueDay: params.dueDay }),
							...(params.close === undefined ? {} : { close: params.close }),
							...(params.outcome === undefined ? {} : { outcome: params.outcome }),
							campaignId: active.id,
							name: params.clock_name,
							...(params.filled === undefined ? {} : { filled: params.filled }),
							...(params.segments === undefined ? {} : { segments: params.segments }),
							...(params.body === undefined ? {} : { body: params.body }),
						});
						return text(`Clock **${clock.name}**: ${clock.filled}/${clock.segments}${clock.note ? ` — ${clock.note}` : ""}`);
					}
					case "world": {
						const active = requireCampaign();
						if (params.body === undefined) {
							const result = await command({
								type: "campaign.world",
								campaignId: active.id,
								...(params.section ? { section: params.section as WorldSection } : {}),
							});
							if (result.type !== "text") throw new Error("World read returned an unexpected result");
							return text(result.text);
						}
						if (!params.section) throw new Error(`A world note needs a section: ${WORLD_SECTIONS.join(", ")}`);
						await command({ type: "campaign.world", campaignId: active.id, section: params.section as WorldSection, body: params.body });
						return text(`Added to **${params.section}**.`);
					}
					case "setting": {
						const active = requireCampaign();
						await command({ type: "campaign.setting", campaignId: active.id, ...(params.setting === undefined ? {} : { setting: params.setting }) });
						await showStatus(ctx);
						return text(params.setting ? `Setting recorded: ${params.setting}` : "Predefined setting cleared.");
					}
					case "system": {
						const active = requireCampaign();
						if (!params.system) throw new Error('Recording the system needs a value, e.g. "5e (2024)"');
						await command({ type: "campaign.system", campaignId: active.id, system: params.system });
						await showStatus(ctx);
						return text(`System recorded: ${describeRules(campaign!.system, campaign!.edition)}`);
					}
					default:
						throw new Error(`Unknown campaign action ${JSON.stringify(params.action)}`);
				}
			},
		});

		pi.registerTool({
			name: "portents_sheet",
			label: "Character sheet",
			description: [
				"Read and write the character sheet, a Markdown resource in the server-backed campaign — never only in your",
				"context. Machine-readable values live in frontmatter; the `## Status` and `## Ability Scores`",
				"sections are generated from it. Everything else is ordinary markdown you can rewrite.",
				'Actions: "create" a new sheet; "read" it; "patch_status" to change HP, conditions, slots, gold and',
				'the like (values support deltas: "-7" off "22/26" gives "15/26"); "set_section" to replace a',
				'section; "append_section" to add to one; "list" the characters in this campaign.',
				"Patch the sheet the moment something changes: damage, healing, a spent slot, a new item.",
			].join(" "),
			promptGuidelines: [
				"Use portents_sheet to persist every change to the character: damage, healing, resources, inventory, level. The server-backed sheet is the source of truth, not your memory of it.",
				'Use portents_sheet with action "create" before play begins; a session must not start without a persisted sheet.',
			],
			parameters: Type.Object({
				action: StringEnum(["create", "read", "patch_status", "set_section", "append_section", "list", "set_main"]),
				character: Type.Optional(Type.String({ description: "Character name" })),
				main: Type.Optional(Type.Boolean({ description: "Make this character the main character" })),
				concept: Type.Optional(Type.String({ description: 'e.g. "Level 3 Wood Elf Ranger (Hunter)"' })),
				status: Type.Optional(
					Type.Record(Type.String(), Type.String(), {
						description: 'Status keys to set, e.g. {"HP": "-7"}. Deltas allowed.',
					}),
				),
				abilities: Type.Optional(Type.Record(Type.String(), Type.String(), { description: 'e.g. {"STR": "12 (+1)"}' })),
				section: Type.Optional(Type.String({ description: "Section heading to set or append to" })),
				body: Type.Optional(Type.String({ description: "Markdown for the section" })),
			}),
			async execute(_id, params, _signal, _onUpdate, ctx) {
				const active = requireCampaign();
				if (params.action === "list") {
					return text((await command({ type: "sheet.list", campaignId: active.id })).text);
				}
				const name = params.character ?? active.activeCharacter;
				if (params.action === "create" && !name) throw new Error("Creating a sheet needs a character name.");
				if (params.action === "set_main" && !name) throw new Error("Which character should be the main character?");

				switch (params.action) {
					case "create": {
						const result = await command({
							type: "sheet.create",
							campaignId: active.id,
							character: name!,
							...(params.concept === undefined ? {} : { concept: params.concept }),
							...(params.status === undefined ? {} : { status: params.status }),
							...(params.abilities === undefined ? {} : { abilities: params.abilities }),
							...(params.main === undefined ? {} : { main: params.main }),
						});
						await showStatus(ctx);
						const templateNote = registry.sheetFor(active.systemLine) ? "" : "\n\n_Generic scaffold used._";
						return text(`Created a sheet for **${name}**.\n\n${markdownBody(result.text)}${templateNote}`);
					}
					case "set_main": {
						await command({ type: "sheet.setMain", campaignId: active.id, character: name! });
						await showStatus(ctx);
						return text(`**${name}** is now the main character.`);
					}
					case "read":
						return text(
							markdownBody(
								(
									await command({
										type: "sheet.read",
										campaignId: active.id,
										...(params.character ? { character: params.character } : {}),
									})
								).text,
							),
						);
					case "patch_status": {
						if (!params.status) throw new Error("patch_status needs a `status` object");
						const result = await command({
							type: "sheet.patchStatus",
							campaignId: active.id,
							...(params.character ? { character: params.character } : {}),
							status: params.status,
						});
						await showStatus(ctx);
						return text(markdownBody(result.text));
					}
					case "set_section":
					case "append_section": {
						if (!params.section) throw new Error("That action needs a `section`");
						if (params.body === undefined) throw new Error("That action needs a `body`");
						await command({
							type: params.action === "set_section" ? "sheet.setSection" : "sheet.appendSection",
							campaignId: active.id,
							...(params.character ? { character: params.character } : {}),
							section: params.section,
							body: params.body,
						});
						return text(`Updated **${params.section}** on ${name ?? "the character"}'s sheet.`);
					}
					default:
						throw new Error(`Unknown sheet action ${JSON.stringify(params.action)}`);
				}
			},
		});

		pi.registerTool({
			name: "portents_agreement",
			label: "Revise table agreement",
			description:
				"Check the GM brief first. Replace one complete private section after agreement, preserving other lines. Empty body clears it. Keep temporary rulings in the journal.",
			parameters: Type.Object({ section: StringEnum([...AGREEMENT_SECTIONS]), body: Type.String({ maxLength: 2000 }) }),
			async execute(_id, params) {
				const section = AGREEMENT_SECTIONS.find((value) => value === params.section);
				if (!section) throw new Error("Unknown agreement section");
				await command({ type: "campaign.agreement", campaignId: requireCampaign().id, section, body: params.body });
				return text("Updated " + params.section);
			},
		});

		pi.registerTool({
			name: "portents_journal_search",
			label: "Search GM journal",
			description:
				"Search GM-only history for past promises and decisions. Filter by scene heading. Pass nextBefore as before for older matches. Check corrections before quoting.",
			parameters: Type.Object({
				query: Type.String(),
				heading: Type.Optional(Type.String()),
				before: Type.Optional(Type.String()),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
			}),
			async execute(_id, params) {
				return text(JSON.stringify(await command({ ...params, type: "journal.search", campaignId: requireCampaign().id })));
			},
		});
		pi.registerTool({
			name: "portents_journal_get",
			label: "Read GM journal entry",
			description: "Get exact GM journal text by ID from portents_journal_search. Keep GM-only information private.",
			parameters: Type.Object({ id: Type.String() }),
			async execute(_id, params) {
				return text(JSON.stringify(await command({ type: "journal.get", campaignId: requireCampaign().id, id: params.id })));
			},
		});
		pi.registerTool({
			name: "portents_recall",
			label: "Recall setting or campaign context",
			description: [
				"Search or read predefined-setting and campaign Markdown resources.",
				"Before describing a named place, NPC, faction, thread, or recurring ruling, query it here",
				"rather than reconstructing it from conversation memory. Pass id for an exact read.",
			].join(" "),
			promptGuidelines: [
				"Use portents_recall before returning to a named NPC, place, faction, thread, or ruling from an earlier scene or a predefined setting.",
			],
			parameters: Type.Object({
				id: Type.Optional(Type.String({ description: "Exact stable resource id to read" })),
				query: Type.Optional(Type.String({ description: "Words, name, or alias to find" })),
				kind: Type.Optional(Type.String({ description: "Optional kind such as npc, place, faction, or thread" })),
				reviewOffset: Type.Optional(Type.Integer({ minimum: 0 })),
				updateOffset: Type.Optional(Type.Integer({ minimum: 0, description: "Read more direct updates with the same exact ID and returned updateOffset" })),
				goalState: Type.Optional(StringEnum([...GOAL_STATES], { description: "Filter kind goal by state before paging" })),
				offset: Type.Optional(Type.Integer({ minimum: 0, description: "Pass nextOffset from the previous search with unchanged filters" })),
				limit: Type.Optional(Type.Number({ description: "Maximum matches, 1 to 100" })),
			}),
			async execute(_id, params) {
				const active = requireCampaign();
				const goalState = GOAL_STATES.find((state) => state === params.goalState);
				if (params.goalState !== undefined && goalState === undefined) throw new Error("Unknown goal state");
				return text(
					(
						await command({
							type: "recall",
							campaignId: active.id,
							...(params.id === undefined ? {} : { id: params.id }),
							...(params.query === undefined ? {} : { query: params.query }),
							...(params.kind === undefined ? {} : { kind: params.kind }),
							...(params.reviewOffset === undefined ? {} : { reviewOffset: params.reviewOffset }),
							...(params.updateOffset === undefined ? {} : { updateOffset: params.updateOffset }),
							...(goalState === undefined ? {} : { goalState }),
							...(params.offset === undefined ? {} : { offset: params.offset }),
							...(params.limit === undefined ? {} : { limit: params.limit }),
						})
					).text,
				);
			},
		});

		pi.registerTool({
			name: "portents_remember",
			label: "Remember campaign context",
			description: [
				"Create or replace one campaign Markdown resource under world/<kind>/<slug>.md.",
				"Use when a named NPC, place, faction, thread, ruling, or other reusable fact becomes canon.",
				"Read before replacing an existing path. Packaged setting resources are immutable.",
			].join(" "),
			promptGuidelines: [
				"Use portents_remember when a reusable fact about an NPC, place, faction, thread, or ruling becomes canon; do not leave it only in the conversation.",
			],
			parameters: Type.Object({
				path: Type.Optional(Type.String({ description: 'Existing path or destination, e.g. "npc/nesta.md"' })),
				id: Type.Optional(Type.String({ description: "Stable campaign resource id; generated when omitted" })),
				kind: Type.Optional(Type.String({ description: "Lowercase kind such as npc, place, faction, thread, ruling" })),
				name: Type.Optional(Type.String({ description: "Display name" })),
				body: Type.Optional(Type.String({ description: "Arbitrary Markdown body" })),
				aliases: Type.Optional(Type.Array(Type.String())),
				tags: Type.Optional(Type.Array(Type.String())),
				links: Type.Optional(Type.Array(Type.String())),
				audience: Type.Optional(Type.Array(Type.String({ description: '"gm", "all", or "participant/<id>"' }))),
				supersedes: Type.Optional(
					Type.String({ description: "Original resource ID this updates. Use a distinct path and set metadata.certainty to confirmed, rumor or possibility" }),
				),
				metadata: Type.Optional(
					Type.Any({
						description:
							"Additional flat frontmatter Use private correction and correction-review per core guidance. Use private kind decision for terms, state and next or outcome per core guidance. For private kind encounter use the combat topic checkpoint with round, initiative, actor, combatants, effects, terrain, phase and next. For kind goal, metadata requires origin (commitment, aspiration or private plan), state (active, paused, resolved or abandoned), progress and nextQuestion. Optional targetLevel (number), milestone and journalId. Revise by path with complete metadata.",
					}),
				),
			}),
			async execute(_id, params) {
				const active = requireCampaign();
				const written = await command({
					type: "remember",
					campaignId: active.id,
					resource: {
						...(params.path === undefined ? {} : { path: params.path }),
						...(params.id === undefined ? {} : { id: params.id }),
						...(params.kind === undefined ? {} : { kind: params.kind }),
						...(params.name === undefined ? {} : { name: params.name }),
						...(params.body === undefined ? {} : { body: params.body }),
						...(params.aliases === undefined ? {} : { aliases: params.aliases }),
						...(params.tags === undefined ? {} : { tags: params.tags }),
						...(params.links === undefined ? {} : { links: params.links }),
						...(params.audience === undefined ? {} : { audience: params.audience as Array<"all" | "gm" | `participant/${string}`> }),
						...(params.supersedes === undefined ? {} : { supersedes: params.supersedes }),
						...(params.metadata === undefined ? {} : { metadata: params.metadata }),
					},
				});
				return text(`Remembered **${written.name}** as \`${written.id}\` in \`${written.path}\`.`);
			},
		});

		// ── Commands ─────────────────────────────────────────────────────────────

		pi.registerCommand("roll", {
			description: "Roll dice (Foundry notation). 6#4d6kh3 rolls six times. Shared with the GM during a game.",
			handler: async (args, ctx) => {
				const input = args.trim();
				if (!input) {
					ctx.ui.notify("Usage: /roll 2d20kh1+5 · /roll 6#4d6kh3 · /roll 4d6kh3 # stats · /roll d%", "info");
					return;
				}
				try {
					const active = campaign;
					const entries = ctx.sessionManager.getBranch();
					const sessionFileBacked = sessionFileExists(ctx.sessionManager);
					const recoveryBeforeReconcile = active ? recoveryForCampaign(active.id) : undefined;
					const alreadyDelivered =
						recoveryBeforeReconcile !== undefined && recoveryBeforeReconcile.expression === input && hasPersistedRollDelivery(entries, recoveryBeforeReconcile);
					if (active) await reconcileRollRecoveries(entries, sessionFileBacked);
					if (alreadyDelivered) {
						if (!sessionFileBacked) {
							ctx.ui.notify(
								"This roll is already displayed, but its transcript is not yet persisted; it remains recoverable and will not be sent twice.",
								"error",
							);
						}
						return;
					}
					const recovery = active ? recoveryForCampaign(active.id) : undefined;
					if (active && recovery) {
						if (input !== recovery.expression) {
							ctx.ui.notify(`A completed player roll is awaiting recovery: ${recovery.expression}. Do not roll a replacement.`, "error");
							return;
						}
						if (!sessionFileBacked) {
							ctx.ui.notify("This completed player roll cannot be recovered until the session transcript is persisted.", "error");
							return;
						}
						pi.sendMessage(
							{
								customType: "portents-roll",
								content: `**Player rolled**\n${formatRollLines(recovery.result, recovery.dc)}\n\n_Requested for: ${recovery.reason}. Resolve it now._`,
								display: true,
								details: {
									portentsRollDelivery: {
										campaignId: recovery.campaignId,
										requestId: recovery.requestId,
										expression: recovery.expression,
										reason: recovery.reason,
										kind: recovery.kind,
										...(recovery.actor === undefined ? {} : { actor: recovery.actor }),
										...(recovery.dc === undefined ? {} : { dc: recovery.dc }),
									},
								},
							},
							{ deliverAs: ctx.isIdle() ? "followUp" : "steer", triggerTurn: true },
						);
						return;
					}
					if (active) {
						const context = await command({ type: "campaign.context", campaignId: active.id, audience: "gm" });
						const pending = context.pendingRoll;
						if (pending) {
							if (input !== pending.expression) {
								ctx.ui.notify(`A player roll is pending: ${pending.expression}. Resolve that request rather than rolling a different expression.`, "error");
								return;
							}
							if (!sessionFileBacked) {
								ctx.ui.notify("Player-roll requests require a persisted Pi session; the pending roll was not resolved.", "error");
								return;
							}
							if (pending.kind !== undefined && !isRollEventKind(pending.kind)) {
								ctx.ui.notify("The pending roll has an unsupported kind and cannot be safely resolved.", "error");
								return;
							}
							const kind = pending.kind ?? "roll";
							const actor = pending.actor;
							let requestId = pending.id;
							if (!requestId) {
								requestId = randomUUID();
								await command(
									{
										type: "campaign.roll.request",
										campaignId: active.id,
										requestId,
										expression: pending.expression,
										reason: pending.reason,
										...(pending.dc === undefined ? {} : { dc: pending.dc }),
										kind,
										...(actor === undefined ? {} : { actor }),
										audience: "player",
									},
									{ idempotencyKey: `roll_request_${requestId}` },
								);
							}
							const result = pending.result
								? { type: "roll" as const, ...pending.result }
								: await command({ type: "campaign.roll.resolve", campaignId: active.id, requestId }, { idempotencyKey: rollResolveIdempotencyKey(requestId) });
							persistRollRecovery(active, requestId, pending.expression, pending.reason, pending.dc, kind, actor, result);
							await refreshStatusSafely(ctx);
							const body = formatRollLines(result, pending.dc);
							pi.sendMessage(
								{
									customType: "portents-roll",
									content: `**Player rolled**\n${body}\n\n_Requested for: ${pending.reason}${pending.dc ? ` (DC ${pending.dc})` : ""}. Resolve it now._`,
									display: true,
									details: {
										portentsRollDelivery: {
											campaignId: active.id,
											requestId,
											expression: pending.expression,
											reason: pending.reason,
											kind,
											...(actor === undefined ? {} : { actor }),
											...(pending.dc === undefined ? {} : { dc: pending.dc }),
										},
									},
								},
								{ deliverAs: ctx.isIdle() ? "followUp" : "steer", triggerTurn: true },
							);
							return;
						}
					}
					if (active && !sessionFileBacked) {
						ctx.ui.notify("Rolls in an active campaign require a persisted Pi session; no roll was made.", "error");
						return;
					}
					const { body } = await rollBatch(input, {
						actor: campaign?.activeCharacter ?? "player",
					});
					pi.sendMessage({ customType: "portents-roll", content: `**Player rolled**\n${body}`, display: true }, { deliverAs: "followUp" });
				} catch (error) {
					ctx.ui.notify(`Bad dice expression: ${(error as Error).message}`, "error");
				}
			},
		});

		pi.registerCommand("portents", {
			description: "Start or resume a tabletop session.",
			getArgumentCompletions: async (prefix) => {
				const { campaigns } = await command({ type: "campaign.list" });
				const items = campaigns.map((entry) => ({ value: entry.id, label: `${entry.id} — ${entry.name}` })).filter((item) => item.value.startsWith(prefix));
				return items.length > 0 ? items : null;
			},
			handler: async (args, ctx) => {
				const nameOrId = args.trim();
				const { campaigns } = await command({ type: "campaign.list" });
				if (!nameOrId) {
					ctx.ui.notify(
						campaigns.length === 0
							? "No campaigns yet. Ask the GM to create one."
							: `Campaigns: ${campaigns.map((entry) => `${entry.id} (${entry.name})`).join(", ")}`,
						"info",
					);
					return;
				}
				const selected = campaigns.find((entry) => entry.id === nameOrId || entry.name.toLowerCase() === nameOrId.toLowerCase());
				if (!selected) {
					ctx.ui.notify(`No campaign with server ID or name ${JSON.stringify(nameOrId)}.`, "error");
					return;
				}
				try {
					const context = await command({ type: "campaign.context", campaignId: selected.id, audience: "gm" });
					setCampaign(campaignFromContext(context, selected.id));
					pi.appendEntry("portents-active-campaign", { campaignId: selected.id });
					await showStatus(ctx);
					pi.sendMessage(
						{ customType: "portents-brief", content: (await command({ type: "campaign.brief", campaignId: selected.id })).text, display: true },
						{ deliverAs: "followUp", triggerTurn: true },
					);
				} catch (error) {
					ctx.ui.notify((error as Error).message, "error");
				}
			},
		});

		pi.registerCommand("portents-status", {
			description: "Show the campaign's recent rolls and current state.",
			handler: async (_args, ctx) => {
				if (!campaign) {
					ctx.ui.notify("No campaign loaded.", "info");
					return;
				}
				try {
					const view = await getPlayerView(campaign.id);
					if (!view) {
						ctx.ui.notify("The server did not provide a player view.", "info");
						return;
					}
					const lines = [
						`**${view.campaign.name}** — ${view.campaign.system}`,
						...view.characters.map((character) => `Character: ${character.name}${character.concept ? ` — ${character.concept}` : ""}`),
						...(view.scene ? [`Scene: ${[view.scene.summary, view.scene.location, view.scene.time, view.scene.tension].filter(Boolean).join(" · ")}`] : []),
						...view.clocks.map((clock) => `Clock: ${clock.name} ${clock.filled}/${clock.segments}`),
						`Rolls: ${view.rolls.length}`,
						...(view.rolls.length === 0
							? ["No player-visible rolls yet."]
							: view.rolls.flatMap((roll) =>
									(roll.result?.ledger ?? []).map((entry, index) => `\`${entry.id}\` ${roll.reason}: ${roll.result?.lines[index] ?? "recorded"}`),
								)),
						...view.journal.map((entry) => `Journal — ${entry.heading}\n${entry.body}`),
						...view.resources.map((resource) => `${resource.kind}: ${resource.name}\n${resource.body}`),
						...view.maps.flatMap((map) => {
							const tile = parseTile(map.tile);
							const visible = new Set(map.visible);
							const explored = new Set([...map.discovered, ...map.explored].filter((cell) => !visible.has(cell)));
							return [
								`Map: ${map.name}\n${renderAsciiView({ map: tile, visible, explored, actors: map.actors, sightRadius: undefined })}`,
								...map.features.map((feature) => `${feature.name}: ${feature.body}`),
							];
						}),
					];
					pi.appendEntry("portents-status", { text: lines.join("\n") });
					ctx.ui.notify(lines.slice(0, 3).join(" · "), "info");
				} catch (error) {
					ctx.ui.notify((error as Error).message, "error");
				}
			},
		});

		pi.registerCommand("sheet", {
			description: "Show player-visible character sheets.",
			handler: async (_args, ctx) => {
				const active = campaign;
				if (!active) {
					ctx.ui.notify("No campaign loaded.", "info");
					return;
				}
				try {
					const view = await getPlayerView(active.id);
					if (!view) {
						ctx.ui.notify("The server did not provide a player view.", "info");
						return;
					}
					const characters = view.characters.filter((character) => character.sheet);
					if (characters.length === 0) {
						ctx.ui.notify("No player-visible character sheets.", "info");
						return;
					}
					pi.appendEntry("portents-sheet", { text: characters.map((character) => `# ${character.name}\n\n${markdownBody(character.sheet!)}`).join("\n\n") });
					ctx.ui.notify(characters.map((character) => character.name).join(", "), "info");
				} catch (error) {
					ctx.ui.notify((error as Error).message, "error");
				}
			},
		});

		pi.registerCommand("draw", {
			description: "Draw a card from a deck.",
			getArgumentCompletions: (prefix) => {
				const items = decks.map((deck) => ({ value: deck.id, label: `${deck.id} — ${deck.name}` })).filter((item) => item.value.startsWith(prefix));
				return items.length > 0 ? items : null;
			},
			handler: async (args, ctx) => {
				const deck = decks.find((candidate) => candidate.id === args.trim());
				if (!deck) {
					ctx.ui.notify(`Decks: ${decks.map((candidate) => candidate.id).join(", ")}`, "info");
					return;
				}
				try {
					const result = await command({
						type: "deck.draw",
						deckId: deck.id,
						count: 1,
						...(campaign ? { campaignId: campaign.id } : {}),
					});
					pi.sendMessage(
						{
							customType: "portents-draw",
							content: `**Drew from ${deck.name}**\n\n${(result.cards ?? []).join("\n\n")}`,
							display: true,
						},
						{ deliverAs: "followUp" },
					);
				} catch (error) {
					ctx.ui.notify((error as Error).message, "error");
				}
			},
		});

		pi.registerCommand("oracle", {
			description: "Ask the oracle a yes/no question.",
			handler: async (args, ctx) => {
				const question = args.trim();
				if (!question) {
					ctx.ui.notify("Usage: /oracle is the gate still guarded?", "info");
					return;
				}
				try {
					const answer = await command({
						type: "oracle.answer",
						kind: "yes_no",
						question,
						...(campaign ? { campaignId: campaign.id } : {}),
					});
					pi.sendMessage(
						{
							customType: "portents-oracle",
							content: `_Oracle, asked by the player:_ **${question}**\n\n${answer.text}`,
							display: true,
						},
						{ deliverAs: ctx.isIdle() ? "followUp" : "steer", triggerTurn: true },
					);
				} catch (error) {
					ctx.ui.notify((error as Error).message, "error");
				}
			},
		});
	};
}

export default createPortentsExtension();
