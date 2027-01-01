/**
 * The model side of the demo: build a client from settings, then run a GM turn.
 *
 * DOM-free, so the interesting parts are testable and the UI stays a thin layer over
 * it -- the same split `ServerSession` uses, and for the same reason.
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { type ContentRegistry } from "@portents/core";
import { CORE_GUIDANCE } from "@portents/guidance";
import { type LanguageModel, type ModelMessage, stepCountIs, streamText, type Tool } from "ai";
import type { ServerSession } from "./server-session.ts";
import { detectProvider, MODELS, type Settings } from "./setup.ts";

/**
 * Build a language model from the visitor's settings.
 *
 * Inference stays in the browser; the campaign server never receives this key.
 * Provider SDKs are explicitly configured for browser use, so the key travels
 * directly from this page to the selected provider.
 */
/**
 * Provider options, keyed by provider name.
 *
 * The SDK's own `ProviderOptions` is not exported, so this mirrors the shape it
 * accepts: a JSON-ish value per provider.
 */
export type ReasoningOptions = Record<string, Record<string, unknown>>;

/**
 * Provider options that make a model return its reasoning.
 *
 * Both vendors compute reasoning by default on these models and neither *returns* it
 * unless asked, which is why the demo showed no thinking at all:
 *
 * - OpenAI needs `reasoningSummary`. `reasoningEffort` alone changes how hard the model
 *   thinks, not whether you are told about it.
 * - Anthropic needs `thinking: { type: "enabled" }` with a token budget.
 *
 * Only sent for models in our own catalogue. A custom gateway pointed at some other
 * model would otherwise be handed options it may reject, turning a working setup into
 * a request that fails.
 */
export function reasoningOptions(settings: Settings): ReasoningOptions | undefined {
	const known = MODELS.find((model) => model.id === settings.model);
	if (!known) return undefined;

	if (known.wire === "anthropic") {
		// A budget, not a cap on usefulness: below about a thousand tokens the summaries
		// are too terse to tell you anything about how a ruling was reached.
		return { anthropic: { thinking: { type: "enabled", budgetTokens: 4096 } } };
	}
	return { openai: { reasoningEffort: "medium", reasoningSummary: "auto" } };
}

export function buildModel(settings: Settings): LanguageModel {
	const provider = detectProvider(settings.apiKey, settings.baseUrl);

	if (provider.wire === "anthropic") {
		const anthropic = createAnthropic({
			apiKey: settings.apiKey,
			...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}),
			headers: {
				// Anthropic refuses direct browser calls without this opt-in. The spelling is
				// from pi's own model layer, which sends the same header.
				"anthropic-dangerous-direct-browser-access": "true",
			},
		});
		return anthropic(settings.model);
	}

	const openai = createOpenAI({
		apiKey: settings.apiKey,
		...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}),
	});
	return openai(settings.model);
}

/**
 * The system prompt for a turn.
 *
 * Assembled the same way the pi extension assembles its standing briefing, from the
 * same two sources: harness-neutral guidance from `@portents/guidance`, and the system
 * in play from the content registry. Stable for a given campaign, so a provider that
 * caches prompt prefixes can.
 *
 * Volatile state is deliberately **not** here. It goes in a message, for the reason
 * documented at length on the pi extension's `standingBriefing`: anything changing in
 * the system prompt invalidates the cached prefix on every single turn.
 */
export function systemPrompt(registry: ContentRegistry, session: ServerSession): string {
	const campaign = session.campaign;
	const parts: string[] = [
		"You are the game master of a solo tabletop RPG, played through a chat window.",
		"",
		"The authenticated server owns campaign state. Player-visible views use the server's player-safe",
		"projection. This browser hosts the model, and its local transcript is in memory only, not durable.",
		"Keep replies short -- two or three paragraphs at most -- and end by handing control back.",
		"",
		// Repeated here, at the top and in four lines, because it is the rule that
		// actually broke in play. The same instruction exists in the guidance below, but
		// a hundred and fifty lines in, and a model asked to be brief reached for prose
		// instead: "make an Arcana check: 1d20+0, DC 13" with no tool call, then a
		// reported result citing an id from a previous session.
		"## The two rules that matter most here",
		"",
		"1. **Never ask for a roll in prose.** If the player's character rolls something, call",
		"   `portents_ask_roll`. It saves a pending request; an empty success is not a result. Retain",
		"   its request id, inspect player-visible state, and wait for explicit continuation.",
		"2. **Cite exact ledger ids returned for this event.** Earlier ids describe earlier events;",
		"   never reuse one to support a new result.",
		"The player may also roll for themselves with `/roll`. When they do, the result arrives as a",
		"message from them; use it and do not ask again.",
		"",
		CORE_GUIDANCE,
	];

	if (campaign) {
		const found = registry.guidanceFor(campaign.systemLine) ?? registry.guidanceFor(campaign.system);
		parts.push(
			"---",
			found
				? `# System guidance: ${found.id}\n\n${found.body}`
				: [
						`# System guidance: none loaded for ${JSON.stringify(campaign.systemLine)}`,
						"",
						"No content pack claims this system. Make rulings that favour the fiction, say plainly",
						"that they are rulings rather than rules, and stay consistent with earlier ones.",
					].join("\n"),
		);
	} else {
		parts.push(
			"# No campaign is open",
			"",
			'Use the browser campaign picker to create or switch campaigns. `portents_campaign { action: "list" }`',
			"only inspects available campaigns; it does not create or select one. Then run session zero.",
		);
	}

	return parts.join("\n\n");
}

/**
 * The state a turn needs to know about that changes between turns.
 *
 * Sent as a message rather than in the system prompt, so the prefix stays cacheable.
 */
export async function stateDigest(session: ServerSession): Promise<string | undefined> {
	const campaign = session.campaign;
	if (!campaign) return undefined;

	const context = await session.refreshContext("gm");
	if (!context) return undefined;

	const lines = [`## Session state — ${campaign.name} (${campaign.systemLine})`];
	if (campaign.settingId) lines.push(`Setting: ${campaign.settingId}. Recall named setting facts before describing them.`);

	if (context.characters.length > 0) {
		const details = context.characters
			.map((entry) => {
				const status = Object.entries(entry.status)
					.map(([key, value]) => `${key} ${value}`)
					.join(", ");
				return `${entry.name}${entry.name === campaign.activeCharacter ? " (active)" : ""} — ${status || "no status recorded"}`;
			})
			.join(" · ");
		lines.push(`Characters: ${details}`);
	} else if (campaign.activeCharacter) {
		lines.push(`Character: ${campaign.activeCharacter} — **sheet missing**`);
	} else {
		lines.push("Character: **none yet — build one before play starts**");
	}

	if (context.scene) lines.push(`Scene: ${Object.values(context.scene).filter(Boolean).join(" · ")}`);
	if (context.corrections) lines.push(context.corrections);
	if (context.decisions) lines.push(context.decisions);
	if (context.encounters) lines.push(context.encounters);
	if (context.timeline) lines.push(context.timeline);
	if (context.clocks.length > 0) {
		lines.push(`Clocks: ${context.clocks.map((clock) => `${clock.name} ${clock.filled}/${clock.segments}`).join(" · ")}`);
	}
	const pending = context.pendingRoll;
	if (pending) {
		lines.push(
			`Waiting on the player for ${pending.expression} (${pending.reason})${pending.dc === undefined ? "" : `, DC ${pending.dc}`}. Do not assume a result.`,
		);
	}
	if (context.rollAction?.status === "pending") {
		lines.push(
			`Pending roll action: ${context.rollAction.requestId} — ${context.rollAction.expression} (${context.rollAction.reason}). Do not create a replacement roll.`,
		);
	}
	if (context.recentLedger.length > 0) {
		lines.push(`Recent results: ${context.recentLedger.map((entry) => `${entry.id} ${entry.result ?? ""}`.trim()).join(" · ")}`);
	}
	return lines.join("\n");
}

export interface TurnHandlers {
	/** Called with each chunk of the GM's prose. */
	onText: (delta: string) => void;
	/**
	 * Called with each chunk of the model's reasoning, where a model emits it.
	 *
	 * Kept separate from prose because it is not narration and must not be rendered as
	 * such: reasoning routinely says what the oracle returned and what the GM decided
	 * not to do, which is exactly the material the secrecy rule keeps off the table.
	 */
	onReasoning?: (delta: string) => void;
	/** Called when a step finishes, so the UI can show what the tools did. */
	onStep?: () => void;
}

/**
 * Run one GM turn: stream prose, let the model call tools, stop when it stops.
 *
 * `stopWhen: stepCountIs(12)` bounds a runaway loop. Twelve is generous for a normal
 * turn -- a fight round might use five or six -- and a bound that never fires is worth
 * more than one tuned to the average, because the failure it prevents is an endless
 * billed loop rather than a truncated reply.
 */
export async function runTurn(options: {
	model: LanguageModel;
	system: string;
	messages: ModelMessage[];
	tools: Record<string, Tool>;
	handlers: TurnHandlers;
	providerOptions?: ReasoningOptions;
}): Promise<ModelMessage[]> {
	const result = streamText({
		model: options.model,
		system: options.system,
		messages: options.messages,
		tools: options.tools,
		...(options.providerOptions ? { providerOptions: options.providerOptions as never } : {}),
		stopWhen: stepCountIs(12),
		onStepFinish: () => options.handlers.onStep?.(),
	});

	// fullStream rather than textStream, so reasoning parts are visible. Providers that
	// emit none simply never produce those parts.
	for await (const part of result.fullStream) {
		if (part.type === "abort") continue;
		if (part.type === "text-delta") options.handlers.onText(part.text);
		else if (part.type === "reasoning-delta") options.handlers.onReasoning?.(part.text);
	}

	// The full message list, tool calls and results included, so the next turn has the
	// same history the model just saw.
	return (await result.response).messages;
}
