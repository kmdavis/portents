/**
 * The demo's DOM layer, and nothing else.
 *
 * Every decision worth testing lives elsewhere -- provider routing in `setup.ts`, tool
 * behaviour in `tools.ts`, prompt assembly in `agent.ts`. This file wires those to
 * elements and is deliberately dull, which is the point: a bug here is visible on
 * screen, whereas a bug in the routing is not.
 */

import { guidanceTitle } from "@portents/core";
import type { Likelihood } from "@portents/core";
import DOMPurify from "dompurify";
import { marked } from "marked";

import type { ModelMessage } from "ai";

import { buildModel, reasoningOptions, runTurn, stateDigest, systemPrompt } from "./agent.ts";
import { checkCitations, COMMAND_HELP, describeCitations, parseCommand } from "./commands.ts";
import { renderMarkdown } from "./markdown.ts";
import { ALWAYS_SHOWN, isHurt, PARTY_STAT_KEYS, statusOf } from "./party.ts";
import { createThinkingBlock, type ThinkingBlock } from "./thinking.ts";
import { portentsTools, type ToolTrace } from "./tools.ts";
import { Transcript } from "./transcript.ts";
import { defaultModelFor, detectProvider, loadSettings, modelsFor, saveSettings, type Settings, settingsProblems } from "./setup.ts";
import { OfflinePlayground, type OfflineRequest } from "./offline.ts";
import { ServerSession, type CampaignContext } from "./server-session.ts";

const $ = <T extends HTMLElement>(id: string): T => {
	const found = document.getElementById(id);
	if (!found) throw new Error(`missing element #${id}`);
	return found as T;
};

function deferred<T>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void } {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const setupSection = $("setup");
const gameSection = $("game");
const form = $<HTMLFormElement>("setup-form");
const keyInput = $<HTMLInputElement>("api-key");
const baseInput = $<HTMLInputElement>("base-url");
const modelSelect = $<HTMLSelectElement>("model");
const serverUrlInput = $<HTMLInputElement>("server-url");
const serverTokenInput = $<HTMLInputElement>("server-token");
const providerHint = $("provider-hint");
const problemList = $("setup-problems");
const campaignPicker = $("campaign-picker");
const campaignSelect = $<HTMLSelectElement>("campaign-select");
const campaignProblems = $("campaign-problems");
const connectionStatus = $("connection-status");
const createCampaignForm = $<HTMLFormElement>("create-campaign-form");
const transcript = $("transcript");
const sayForm = $<HTMLFormElement>("say-form");
const sayBox = $<HTMLTextAreaElement>("say");
const sendButton = $<HTMLButtonElement>("send");
const campaignLabel = $("campaign-label");
const mapPane = $("map-pane");
const mapHolder = $("map-holder");
const toggleMapButton = $<HTMLButtonElement>("toggle-map");
const rollDialog = $<HTMLDialogElement>("roll-dialog");
const ledgerDialog = $<HTMLDialogElement>("ledger-dialog");
const gmWarning = $<HTMLDialogElement>("gm-warning");
const gmHeader = $("gm-header");
const toggleGmButton = $<HTMLButtonElement>("toggle-gm");
const offlinePanel = $("offline-playground");
const offlineForm = $<HTMLFormElement>("offline-form");

let session: ServerSession | undefined;
const offlinePlayground = new OfflinePlayground();
async function rollCommand(expression: string, active = session, options: { reason?: string; dc?: number } = {}) {
	if (!active) throw new Error("Connect to an authenticated server first");
	const result = await active.execute({
		type: "dice.roll",
		expression,
		...(options.reason === undefined ? {} : { reason: options.reason }),
		...(options.dc === undefined ? {} : { dc: options.dc }),
		...(active.campaign ? { campaignId: active.campaign.id } : {}),
	});
	if (result.type !== "roll") throw new Error("Roll command returned an unexpected result");
	return result;
}
let history: ModelMessage[] = [];
let settings: Settings | undefined;
let busy = false;
let gmInspectorOpen = false;
let pendingGmTraces: ToolTrace[] = [];
let pendingThinking = "";
const acknowledgements = new Set<string>();
let playerContext: CampaignContext | undefined;
let pendingMapSvg: string | undefined;
let campaignGeneration = 0;

function isCurrentSession(active: ServerSession | undefined, generation: number): boolean {
	return active !== undefined && session === active && campaignGeneration === generation;
}

function clearCampaignState(): void {
	campaignGeneration += 1;
	session = undefined;
	history = [];
	busy = false;
	gmInspectorOpen = false;
	pendingGmTraces = [];
	pendingThinking = "";
	acknowledgements.clear();
	playerContext = undefined;
	pendingMapSvg = undefined;
	openThinking = undefined;
	view.clear();
	transcript.classList.remove("with-gm");
	gmHeader.hidden = true;
	toggleGmButton.setAttribute("aria-pressed", "false");
	$("gm-context-details").hidden = true;
	$("gm-context").textContent = "";
	mapHolder.replaceChildren();
	mapPane.hidden = true;
	toggleMapButton.hidden = true;
	$("ledger-body").replaceChildren();
	$("card-campaign").textContent = "No campaign";
	$("card-system").textContent = "Nothing open yet";
	$("card-state").replaceChildren();
	$("card-clocks").textContent = "";
	$("card-clocks").hidden = true;
	$("player-journal").textContent = "";
	$("player-journal").hidden = true;
	$("player-resources").replaceChildren();
	$("player-resources").hidden = true;
	$("party").replaceChildren();
	campaignLabel.textContent = "No campaign";
	if (rollDialog.open) rollDialog.close("cancel");
	if (gmWarning.open) gmWarning.close("cancel");
	if (ledgerDialog.open) ledgerDialog.close("cancel");
	sendButton.disabled = false;
	sayBox.disabled = false;
}

// ── Setup ────────────────────────────────────────────────────────────────────

/** Repopulate the model list for whatever the key looks like now. */
function refreshModels(): void {
	const provider = detectProvider(keyInput.value, baseInput.value);
	providerHint.textContent = keyInput.value.trim() ? `Detected: ${provider.label}` : "Recognised from the prefix.";

	const wanted = modelSelect.value;
	const offered = modelsFor(provider);
	modelSelect.replaceChildren(
		...offered.map((model) => {
			const option = document.createElement("option");
			option.value = model.id;
			option.textContent = model.recommended ? `${model.label} (recommended)` : model.label;
			return option;
		}),
	);
	// Keep an explicit choice if it is still on offer, otherwise take the default.
	modelSelect.value = offered.some((model) => model.id === wanted) ? wanted : defaultModelFor(provider);
}

keyInput.addEventListener("input", refreshModels);
baseInput.addEventListener("input", refreshModels);

async function refreshCampaigns(active = session, generation = campaignGeneration): Promise<void> {
	if (!active || !isCurrentSession(active, generation)) return;
	try {
		const listed = await active.execute({ type: "campaign.list" });
		if (!isCurrentSession(active, generation)) return;
		if (listed.type !== "campaigns") throw new Error("Campaign list returned an unexpected result");
		campaignSelect.replaceChildren(
			...listed.campaigns.map((campaign) => {
				const option = document.createElement("option");
				option.value = campaign.id;
				option.textContent = `${campaign.name} · ${campaign.system ?? ""}`;
				return option;
			}),
		);
		$<HTMLButtonElement>("open-campaign").disabled = listed.campaigns.length === 0;
		connectionStatus.textContent = `${listed.campaigns.length} server campaign${listed.campaigns.length === 1 ? "" : "s"} available.`;
		campaignProblems.replaceChildren();
		campaignProblems.hidden = true;
	} catch (error) {
		if (!isCurrentSession(active, generation)) return;
		campaignProblems.textContent = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
		campaignProblems.hidden = false;
		updatePendingRetryButton();
	}
}
function updatePendingRetryButton(): void {
	const button = $<HTMLButtonElement>("retry-pending");
	try {
		button.hidden = !session?.hasPendingCommand;
	} catch {
		button.hidden = true;
	}
}

form.addEventListener("submit", (event) => {
	event.preventDefault();
	const generation = ++campaignGeneration;
	const credential = serverTokenInput.value.trim();
	serverTokenInput.value = "";
	const candidate: Settings = {
		apiKey: keyInput.value.trim(),
		model: modelSelect.value,
		endpoint: serverUrlInput.value.trim(),
		...(baseInput.value.trim() ? { baseUrl: baseInput.value.trim() } : {}),
	};
	const problems = settingsProblems(candidate);
	if (!candidate.endpoint) problems.push("A Portents server endpoint is required.");
	if (!credential) problems.push("A Portents bearer credential is required for this connection.");
	problemList.replaceChildren(
		...problems.map((problem) => {
			const item = document.createElement("li");
			item.textContent = problem;
			return item;
		}),
	);
	problemList.hidden = problems.length === 0;
	if (problems.length > 0) return;

	try {
		saveSettings(candidate);
		settings = candidate;
		connectionStatus.textContent = "Connecting to the server…";
		void ServerSession.connect(candidate.endpoint!, credential)
			.then((active) => {
				if (campaignGeneration !== generation) return;
				session = active;
				campaignPicker.hidden = false;
				form.hidden = true;
				updatePendingRetryButton();
				if (!active.hasPendingCommand) void refreshCampaigns(active, generation);
			})
			.catch((error) => {
				if (campaignGeneration !== generation) return;
				problemList.textContent = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
				problemList.hidden = false;
				connectionStatus.textContent = "";
				updatePendingRetryButton();
			});
	} catch (error) {
		problemList.textContent = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
		problemList.hidden = false;
		updatePendingRetryButton();
	}
});

$<HTMLButtonElement>("refresh-campaigns").addEventListener("click", () => void refreshCampaigns());
$<HTMLButtonElement>("retry-pending").addEventListener("click", () => void retryPendingCommand());
$<HTMLButtonElement>("open-campaign").addEventListener("click", () => {
	const id = campaignSelect.value;
	const active = session;
	const generation = campaignGeneration;
	if (!active || !id) return;
	void active
		.execute({ type: "campaign.open", campaignId: id })
		.then(() => {
			if (isCurrentSession(active, generation)) return startSelectedCampaign(active, generation);
		})
		.catch((error) => {
			if (!isCurrentSession(active, generation)) return;
			campaignProblems.textContent = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
			campaignProblems.hidden = false;
			updatePendingRetryButton();
		});
});
createCampaignForm.addEventListener("submit", (event) => {
	event.preventDefault();
	const active = session;
	const generation = campaignGeneration;
	if (!active) return;
	void active
		.execute({
			type: "campaign.create",
			name: $<HTMLInputElement>("new-campaign-name").value.trim(),
			system: $<HTMLInputElement>("new-campaign-system").value.trim(),
		})
		.then(() => {
			if (isCurrentSession(active, generation)) return startSelectedCampaign(active, generation);
		})
		.catch((error) => {
			if (!isCurrentSession(active, generation)) return;
			campaignProblems.textContent = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
			campaignProblems.hidden = false;
			updatePendingRetryButton();
		});
});

$<HTMLButtonElement>("reset").addEventListener("click", () => {
	clearCampaignState();
	gameSection.hidden = true;
	campaignPicker.hidden = true;
	form.hidden = false;
	setupSection.hidden = false;
	serverTokenInput.value = "";
	campaignSelect.replaceChildren();
	$<HTMLButtonElement>("open-campaign").disabled = true;
	connectionStatus.textContent = "";
	campaignProblems.replaceChildren();
	campaignProblems.hidden = true;
});

// ── Transcript ───────────────────────────────────────────────────────────────

const view = new Transcript({
	root: transcript,
	render: renderProse,
	onChange: () => scrollDown(),
});

function scrollDown(): void {
	transcript.scrollTop = transcript.scrollHeight;
}
function safeSvg(svgText: string): SVGSVGElement | undefined {
	const clean = DOMPurify.sanitize(svgText, { USE_PROFILES: { svg: true, svgFilters: true } });
	const parsed = new DOMParser().parseFromString(clean, "image/svg+xml");
	if (parsed.documentElement.nodeName !== "svg" || parsed.querySelector("parsererror")) return undefined;
	return document.importNode(parsed.documentElement, true) as unknown as SVGSVGElement;
}

function renderMapPreview(svgText: string): void {
	const svg = safeSvg(svgText);
	if (!svg) return;
	mapHolder.replaceChildren(svg);
	mapPane.hidden = false;
	toggleMapButton.hidden = false;
}

/**
 * Render the GM's prose as markdown.
 *
 * `marked` and `DOMPurify` rather than the small transform this used to have. That
 * transform handled bold, code and paragraphs, and silently dropped lists -- which the
 * guidance asks the GM to produce constantly ("ask five questions, in one message"), so
 * the first real session came back as a wall of run-together numbers.
 *
 * The policy and the render step live in `markdown.ts`, where they are tested.
 */
function renderProse(target: HTMLElement, text: string): void {
	target.innerHTML = renderMarkdown(text, marked as never, DOMPurify as never);
}

/**
 * Show what the tools did, without spoiling the game.
 *
 * Public calls are named; GM-facing ones are counted but not described. Listing
 * "oracle: is the gate guarded?" in the transcript would defeat the secrecy rule
 * through the very interface meant to uphold it, while hiding them completely would
 * hide the dice the demo exists to prove are real.
 */
/**
 * Record a tool call in the GM pane.
 *
 * Separate from the transcript summary on purpose. The transcript counts secret calls
 * without describing them; this shows everything, and is off by default. Both are
 * needed: the game requires the mechanism hidden, and accountability requires it
 * reachable. Defaulting it off and putting it behind a labelled toggle lets the player
 * decide which they want, one session at a time.
 */
function logGmEvent(trace: ToolTrace): void {
	if (!gmInspectorOpen) {
		pendingGmTraces.push(trace);
		return;
	}
	const event = document.createElement("div");
	event.className = trace.secret ? "gm-event secret" : "gm-event";

	const head = document.createElement("div");
	head.className = "what";
	const tool = document.createElement("span");
	tool.className = "tool";
	tool.textContent = trace.name;
	head.append(tool);
	event.append(head);

	const summary = document.createElement("p");
	summary.textContent = trace.summary;
	event.append(summary);

	if (trace.detail) {
		// Rendered, not printed. A table result arrives as markdown, so a raw cell read
		// "**Names: Human / Common**: Alric Oakenshield".
		const detail = document.createElement("div");
		renderProse(detail, trace.detail);
		event.append(detail);
	}

	// Into this turn's gutter, so it sits level with the exchange it belonged to. The
	// turn number it used to carry was unusable once the transcript grew past a screen.
	view.aside(event);
}

/**
 * The model's reasoning, collapsed.
 *
 * Collapsed rather than shown, even inside the GM pane, and for a stronger reason than
 * tidiness: reasoning says out loud what the oracle returned and which branch the GM
 * discarded. A player who opens it has chosen to; one who is glancing at a roll should
 * not have the next scene spoiled in passing.
 *
 * One block per turn, appended to, because reasoning arrives in many small deltas.
 */
let openThinking: ThinkingBlock | undefined;

function logThinking(delta: string): void {
	if (!gmInspectorOpen) {
		pendingThinking += delta;
		return;
	}
	if (!openThinking) {
		openThinking = createThinkingBlock(renderProse);
		view.aside(openThinking.details);
	}
	openThinking.append(delta);
}

function renderTraces(traces: readonly ToolTrace[]): void {
	if (traces.length === 0) return;
	const line = document.createElement("p");
	line.className = "tools";

	for (const trace of traces) logGmEvent(trace);

	const open = traces.filter((trace) => !trace.secret);
	for (const trace of open) {
		const chip = document.createElement("code");
		chip.textContent = trace.summary;
		line.append(chip, " ");
	}
	const hidden = traces.length - open.length;
	if (hidden > 0) line.append(`+${hidden} behind the screen`);
	// Its own block, so the next prose sits below it rather than absorbing it.
	view.addElement(line);
}

/**
 * A caution rather than a failure.
 *
 * Used for citation problems, which do not stop the turn: the fiction may still be
 * fine, and the player is the one who decides whether to challenge it.
 */
function showWarning(message: string): void {
	const box = document.createElement("div");
	box.className = "caution";
	renderProse(box, `**Check this.** ${message}`);
	view.addElement(box);
}

function showError(message: string): void {
	const box = document.createElement("div");
	box.className = "error";
	box.append(document.createTextNode(message));
	let hasPending = false;
	try {
		hasPending = Boolean(session?.hasPendingCommand);
	} catch {}
	if (hasPending) {
		const retry = document.createElement("button");
		retry.className = "chip";
		retry.textContent = "Retry the exact pending server command";
		retry.addEventListener("click", () => void retryPendingCommand());
		box.append(document.createElement("br"), retry);
		$<HTMLButtonElement>("retry-pending").hidden = false;
	}
	view.addElement(box);
}

async function retryPendingCommand(): Promise<void> {
	const active = session;
	const generation = campaignGeneration;
	if (!active) return;
	try {
		const result = await active.retryPending();
		if (!isCurrentSession(active, generation)) return;
		if (!result) {
			updatePendingRetryButton();
			return;
		}
		if (active.campaign) {
			if (campaignPicker.hidden) {
				const recovered = await recoverRollAction(active, generation);
				if (!isCurrentSession(active, generation)) return;
				await refreshCard(active, generation);
				if (recovered) {
					displayRecoveredMessage(recovered, active, generation);
					showWarning("The roll result was recovered. The interrupted model turn was not restored; continue with a new message.");
				} else {
					showWarning("The exact saved request received a server response and state was refreshed. No model turn was replayed.");
				}
			} else {
				await startSelectedCampaign(active, generation);
			}
		} else {
			await refreshCampaigns(active, generation);
			if (!isCurrentSession(active, generation)) return;
			showWarning("The exact saved request received a server response. No model turn was replayed; review server state before continuing.");
		}
		updatePendingRetryButton();
	} catch (error) {
		if (!isCurrentSession(active, generation)) return;
		showError(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
		updatePendingRetryButton();
	}
}

// ── The player's own rolls ───────────────────────────────────────────────────

/**
 * Ask the human to roll, and return what happened.
 *
 * A cancel is a real answer, not an error: they have chosen to do something else, and
 * the GM is told so rather than being left to assume a failed attempt.
 */
async function askRoll(
	active: ServerSession,
	generation: number,
	expression: string,
	reason: string,
	dc?: number,
	resolved?: (requestId: string) => void,
): Promise<string> {
	if (!isCurrentSession(active, generation) || !active.campaign) throw new Error("A durable player roll needs an open server campaign");
	const campaignId = active.campaign.id;
	const requestId = crypto.randomUUID();
	await active.execute({
		type: "campaign.roll.request",
		campaignId,
		requestId,
		expression,
		reason,
		...(dc === undefined ? {} : { dc }),
		audience: "player",
	});
	if (!isCurrentSession(active, generation)) throw new Error("The campaign changed while waiting for the roll.");
	$("roll-reason").textContent = dc === undefined ? reason : `${reason} (DC ${dc})`;
	$("roll-expression").textContent = expression;
	const { promise, resolve } = deferred<string>();
	rollDialog.addEventListener("close", () => resolve(rollDialog.returnValue), { once: true });
	rollDialog.showModal();
	const choice = await promise;
	if (!isCurrentSession(active, generation)) throw new Error("The campaign changed while waiting for the roll.");
	if (choice !== "roll") {
		await active.execute({ type: "campaign.roll.decline", campaignId, requestId });
		if (!isCurrentSession(active, generation)) throw new Error("The campaign changed while declining the roll.");
		return "The player declined this roll — they are doing something else instead. Ask them what, and do not narrate the original action as attempted.";
	}
	const outcome = await active.execute({ type: "campaign.roll.resolve", campaignId, requestId });
	if (!isCurrentSession(active, generation)) throw new Error("The campaign changed while resolving the roll.");
	if (outcome.type !== "roll") throw new Error("Roll resolution returned an unexpected result");
	const formatted = `**Rolled ${expression}** — ${reason}\n\n${outcome.lines.map((line) => `- ${line}`).join("\n")}`;
	view.add("turn roll", formatted);
	resolved?.(requestId);
	void refreshCard(active, generation);
	return outcome.lines.join("\n");
}

// ── A turn ───────────────────────────────────────────────────────────────────

/**
 * The system as a person would say it.
 *
 * `campaign.systemLine` is the stored line -- "5e (2014)" -- which is what a tool takes
 * as a parameter, not what a header should say. The guidance document for that system
 * carries a proper title, and the GM's own prose already used it, so the chrome saying
 * "5e (2014)" while the GM said "D&D 5E (2014 printing)" was the UI disagreeing with
 * the game.
 */
function systemTitle(campaign: { readonly systemLine: string; readonly system: string }): string {
	if (!session) return campaign.systemLine;
	const found = session.registry.guidanceFor(campaign.systemLine) ?? session.registry.guidanceFor(campaign.system);
	return found ? guidanceTitle(found) : campaign.systemLine;
}

function updateChrome(): void {
	const campaign = playerContext?.campaign;
	campaignLabel.textContent = campaign && session ? `${campaign.name} · ${systemTitle(campaign)}` : "No campaign";
}

/** Render only the server's player-audience projection into the ordinary UI. */
async function refreshCard(active = session, generation = campaignGeneration): Promise<void> {
	if (!active || !isCurrentSession(active, generation)) return;
	const context = await active.refreshContext("player");
	if (!isCurrentSession(active, generation)) return;
	playerContext = context;
	const campaign = context?.campaign;
	$("card-campaign").textContent = campaign?.name ?? "No campaign";
	$("card-system").textContent = campaign ? systemTitle(campaign) : "Nothing open yet";

	const rows: Array<[string, string]> = [];
	if (campaign?.settingId) rows.push(["Setting", active.registry.setting(campaign.settingId)?.name ?? campaign.settingId]);
	if (context?.scene?.location) rows.push(["Location", context.scene.location]);
	if (context?.scene?.summary) rows.push(["Scene", context.scene.summary]);
	if (context) rows.push(["Rolls", String(context.recentLedger.length || context.rollAction?.result?.ledger.length || 0)]);

	const list = $("card-state");
	list.replaceChildren();
	for (const [label, value] of rows) {
		const dt = document.createElement("dt");
		dt.textContent = label;
		const dd = document.createElement("dd");
		dd.textContent = value;
		list.append(dt, dd);
	}

	const clocks = context?.clocks ?? [];
	const clockLine = $("card-clocks");
	clockLine.hidden = clocks.length === 0;
	clockLine.textContent = clocks.map((clock) => `${clock.name} ${clock.filled}/${clock.segments}`).join(" · ");
	const journal = $("player-journal");
	journal.hidden = !context?.recentJournal;
	journal.textContent = context?.recentJournal ?? "";
	const resources = $("player-resources");
	resources.replaceChildren();
	const visibleResources = context?.resources ?? [];
	if (visibleResources.length > 0) {
		const title = document.createElement("h2");
		title.textContent = "Player-visible resources";
		resources.append(title);
	}
	for (const resource of visibleResources) {
		const heading = document.createElement("h3");
		heading.textContent = `${resource.kind}: ${resource.name}`;
		const body = document.createElement("pre");
		body.textContent = resource.body;
		resources.append(heading, body);
	}
	resources.hidden = visibleResources.length === 0;
	await refreshParty();
	if (isCurrentSession(active, generation)) updateChrome();
}

/** Render party status only from context.characters in the player projection. */
async function refreshParty(): Promise<void> {
	const party = $("party");
	const context = playerContext;
	if (!context) {
		party.replaceChildren();
		return;
	}
	const active = context.campaign.activeCharacter;
	const members = [...context.characters].sort((left, right) => {
		const leftActive = active !== undefined && active === left.name;
		const rightActive = active !== undefined && active === right.name;
		if (leftActive !== rightActive) return leftActive ? -1 : 1;
		return left.name.localeCompare(right.name);
	});
	const blocks: HTMLElement[] = [];
	for (const member of members) {
		const isActive = active === member.name;
		const block = document.createElement("section");
		block.className = isActive ? "pc active" : "pc";
		const heading = document.createElement("h3");
		heading.textContent = member.name;
		block.append(heading);
		const role = document.createElement("span");
		role.className = "role";
		role.textContent = isActive || members.length === 1 ? "main" : active === undefined ? "" : "sidekick";
		if (role.textContent) block.append(role);
		const status = statusOf(member.status);
		const stats = document.createElement("dl");
		for (const key of PARTY_STAT_KEYS) {
			const value = status[key];
			const missing = value === undefined || value === null || !String(value).trim();
			if (missing && !ALWAYS_SHOWN.includes(key)) continue;
			const dt = document.createElement("dt");
			dt.textContent = key;
			const dd = document.createElement("dd");
			dd.textContent = missing ? "not recorded" : String(value);
			if (missing) dd.classList.add("unset");
			if (!missing && key === "HP" && isHurt(String(value))) dd.classList.add("hurt");
			stats.append(dt, dd);
		}
		if (stats.childElementCount > 0) block.append(stats);
		if (member.sheet) {
			const details = document.createElement("details");
			const summary = document.createElement("summary");
			summary.textContent = "Player-visible character sheet";
			const contents = document.createElement("pre");
			contents.textContent = member.sheet;
			details.append(summary, contents);
			block.append(details);
		}
		blocks.push(block);
	}
	party.replaceChildren(...blocks);
}

/** Show only records the authenticated server includes in its player projection. */
async function openLedger(active = session, generation = campaignGeneration): Promise<void> {
	if (!active || !isCurrentSession(active, generation)) return;
	const context = await active.refreshContext("player");
	if (!isCurrentSession(active, generation)) return;
	playerContext = context;
	const body = $("ledger-body");
	body.replaceChildren();
	const playerRoll = context?.rollAction;
	const entries = context?.recentLedger.length
		? context.recentLedger
		: playerRoll?.result
			? playerRoll.result.ledger.map((entry, index) => ({
					...entry,
					reason: playerRoll.reason,
					result: playerRoll.result?.lines[index],
				}))
			: [];
	if (entries.length === 0) {
		const empty = document.createElement("p");
		empty.id = "ledger-empty";
		empty.textContent = "No player-visible roll history has been recorded.";
		body.append(empty);
	} else {
		const table = document.createElement("table");
		const head = document.createElement("thead");
		const headRow = document.createElement("tr");
		for (const label of ["Id", "What", "Result"]) {
			const th = document.createElement("th");
			th.textContent = label;
			headRow.append(th);
		}
		head.append(headRow);
		table.append(head);
		const tbody = document.createElement("tbody");
		for (const entry of [...entries].reverse()) {
			const row = document.createElement("tr");
			const id = document.createElement("td");
			id.textContent = entry.id;
			const what = document.createElement("td");
			what.textContent = entry.reason ?? entry.kind;
			const result = document.createElement("td");
			if (entry.result) renderProse(result, entry.result);
			else result.textContent = "Recorded; result not included in the player view.";
			row.append(id, what, result);
			tbody.append(row);
		}
		table.append(tbody);
		body.append(table);
	}
	ledgerDialog.showModal();
}

async function send(text: string, options: { show?: boolean; active?: ServerSession; generation?: number } = {}): Promise<void> {
	const active = options.active ?? session;
	const generation = options.generation ?? campaignGeneration;
	const modelSettings = settings;
	if (!active || !isCurrentSession(active, generation) || busy || !modelSettings) return;
	const campaignId = active.campaign?.id;
	busy = true;
	sendButton.disabled = true;
	sayBox.disabled = true;
	view.startTurn(text && options.show !== false ? text : undefined);
	openThinking = undefined;
	const previousHistory = [...history];
	if (text) history.push({ role: "user", content: text });

	const turnAcknowledgements = new Set(acknowledgements);
	let prose = "";
	const waiting = document.createElement("div");
	waiting.className = "waiting";
	waiting.setAttribute("aria-label", "The GM is thinking");
	waiting.append(...[0, 1, 2].map(() => document.createElement("span")));
	view.pending(waiting);

	let turnCompleted = false;
	try {
		const digest = await stateDigest(active);
		if (!isCurrentSession(active, generation)) return;
		const messages = digest ? [...history, { role: "user" as const, content: digest }] : history;
		const beforeContext = await active.refreshContext("gm");
		if (!isCurrentSession(active, generation)) return;
		const idsBefore = new Set((beforeContext?.recentLedger ?? []).map((entry) => entry.id));
		const traces: ToolTrace[] = [];
		const tools = portentsTools(
			active,
			(trace) => traces.push(trace),
			() => isCurrentSession(active, generation),
		);
		tools.portents_ask_roll = {
			...tools.portents_ask_roll,
			execute: async ({ expression, reason, dc }: { expression: string; reason: string; dc?: number }) =>
				askRoll(active, generation, expression, reason, dc, (requestId) => {
					acknowledgements.add(requestId);
					turnAcknowledgements.add(requestId);
				}),
		} as typeof tools.portents_ask_roll;

		// Generated maps are previews only. Persisting a campaign map is a separate server command.
		tools.portents_map = {
			...tools.portents_map,
			execute: async (args: { rooms?: number; seed?: string }) => {
				if (!isCurrentSession(active, generation)) throw new Error("The campaign changed before generating the map.");
				const result = await active.execute({ type: "map.generate", rooms: args.rooms ?? 9, ...(args.seed ? { seed: args.seed } : {}) });
				if (!isCurrentSession(active, generation)) throw new Error("The campaign changed while generating the map.");
				if (result.type !== "map") throw new Error("Map command returned an unexpected result");
				pendingMapSvg = result.svg;
				if (gmInspectorOpen) renderMapPreview(pendingMapSvg);
				return result.ascii;
			},
		} as typeof tools.portents_map;

		const produced = await runTurn({
			model: buildModel(modelSettings),
			...(reasoningOptions(modelSettings) ? { providerOptions: reasoningOptions(modelSettings) } : {}),
			system: systemPrompt(active.registry, active),
			messages,
			tools,
			handlers: {
				onText: (delta) => {
					if (!isCurrentSession(active, generation)) return;
					waiting.remove();
					openThinking = undefined;
					prose += delta;
					view.stream(delta);
				},
				onReasoning: (delta) => {
					if (isCurrentSession(active, generation)) logThinking(delta);
				},
				onStep: () => {
					if (!isCurrentSession(active, generation)) return;
					renderTraces(traces.splice(0));
					updateChrome();
					void refreshCard(active, generation);
					scrollDown();
				},
			},
		});
		if (!isCurrentSession(active, generation)) return;
		history = [...history, ...produced];
		turnCompleted = true;
		renderTraces(traces.splice(0));

		// The result is now in the visible transcript and the completed model turn.
		for (const requestId of turnAcknowledgements) {
			if (!campaignId) throw new Error("Cannot acknowledge a roll without an open campaign.");
			if (!isCurrentSession(active, generation)) return;
			await active.execute({ type: "campaign.roll.acknowledge", campaignId, requestId });
			if (!isCurrentSession(active, generation)) return;
			acknowledgements.delete(requestId);
		}

		const afterContext = await active.refreshContext("gm");
		if (!isCurrentSession(active, generation)) return;
		const all = (afterContext?.recentLedger ?? []).map((entry) => entry.id);
		const problems = checkCitations(prose, {
			thisTurn: all.filter((id) => !idsBefore.has(id)),
			known: all,
		});
		if (problems.length > 0) showWarning(describeCitations(problems));
	} catch (error) {
		if (!isCurrentSession(active, generation)) return;
		if (!turnCompleted) {
			history = previousHistory;
			showWarning("This model turn did not finish. Server commands that committed remain; the browser will not replay the prompt automatically.");
		}
		showError(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
	} finally {
		waiting.remove();
		if (isCurrentSession(active, generation)) {
			view.end();
			busy = false;
			sendButton.disabled = false;
			sayBox.disabled = false;
			updateChrome();
			void refreshCard(active, generation);
			sayBox.focus();
		}
	}
}

/**
 * Handle a slash command, or return false if this is ordinary speech.
 *
 * `/roll` exists because a player typed it, reasonably, and the demo passed it to the
 * model as text -- which then reported a result nobody had rolled. A command the player
 * expects and the harness ignores is worse than no command at all.
 */
async function runCommand(text: string, active: ServerSession | undefined, generation: number): Promise<boolean> {
	if (!isCurrentSession(active, generation)) return true;
	const command = parseCommand(text);
	if (!command) return false;

	view.startTurn(text);

	switch (command.kind) {
		case "roll": {
			try {
				const outcome = await rollCommand(command.expression, active);
				if (!isCurrentSession(active, generation)) return true;
				view.add("turn roll", `**Rolled ${command.expression}**\n\n${outcome.lines.map((line) => `- ${line}`).join("\n")}`);
				// The GM is told, so it can use the number rather than asking again.
				history.push({
					role: "user",
					content: `I rolled ${command.expression} myself: ${outcome.lines.join("; ")}`,
				});
				void refreshCard(active, generation);
			} catch (error) {
				if (isCurrentSession(active, generation)) view.add("turn player", `Could not roll that: ${(error as Error).message}`);
			}
			return true;
		}
		case "ledger":
			void openLedger(active, generation);
			return true;
		case "status":
			// A brief is the GM's job, so this becomes a request rather than a local read.
			void send("Re-brief me: where do things stand, and whose turn is it?", { active, generation });
			return true;
		case "help":
			view.add("turn gm", COMMAND_HELP);
			return true;
		case "unknown":
			view.add("turn gm", `Unknown command \`${command.name}\`.\n\n${COMMAND_HELP}`);
			return true;
	}
}

sayForm.addEventListener("submit", (event) => {
	event.preventDefault();
	const text = sayBox.value.trim();
	if (!text || busy) return;
	sayBox.value = "";
	const active = session;
	const generation = campaignGeneration;
	void (async () => {
		if (await runCommand(text, active, generation)) return;
		await send(text, { active, generation });
	})();
});

// Enter sends, shift+enter makes a newline. A chat box that needs a mouse is a chore.
sayBox.addEventListener("keydown", (event) => {
	if (event.key === "Enter" && !event.shiftKey) {
		event.preventDefault();
		sayForm.requestSubmit();
	}
});

toggleMapButton.addEventListener("click", () => {
	mapPane.hidden = !mapPane.hidden;
});

$<HTMLButtonElement>("open-ledger").addEventListener("click", () => void openLedger());
$<HTMLButtonElement>("ledger-close").addEventListener("click", () => ledgerDialog.close());

toggleGmButton.addEventListener("click", () => {
	if (gmInspectorOpen) {
		void setGmPane(false);
	} else {
		gmWarning.showModal();
	}
});
gmWarning.addEventListener("close", () => {
	if (gmWarning.returnValue === "open") {
		const active = session;
		const generation = campaignGeneration;
		void setGmPane(true, active, generation).catch((error) => {
			if (!isCurrentSession(active, generation)) return;
			void setGmPane(false, active, generation);
			showError(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
		});
	}
});

async function setGmPane(open: boolean, active = session, generation = campaignGeneration): Promise<void> {
	if (!active || !isCurrentSession(active, generation)) return;
	gmInspectorOpen = open;
	transcript.classList.toggle("with-gm", open);
	gmHeader.hidden = !open;
	toggleGmButton.setAttribute("aria-pressed", String(open));
	const contextDetails = $<HTMLDetailsElement>("gm-context-details");
	const contextText = $<HTMLPreElement>("gm-context");
	if (!open) {
		contextDetails.hidden = true;
		contextText.textContent = "";
		mapPane.hidden = true;
		toggleMapButton.hidden = true;
		return;
	}
	const context = await active.refreshContext("gm");
	if (!isCurrentSession(active, generation) || !gmInspectorOpen) return;
	contextDetails.hidden = false;
	contextText.textContent = context ? JSON.stringify(context, null, 2) : "No campaign context.";
	for (const trace of pendingGmTraces.splice(0)) logGmEvent(trace);
	if (pendingThinking) {
		const waiting = pendingThinking;
		pendingThinking = "";
		logThinking(waiting);
	}
	if (pendingMapSvg) renderMapPreview(pendingMapSvg);
}
async function refreshOfflineCatalog(): Promise<void> {
	const operation = $<HTMLSelectElement>("offline-operation").value;
	const list = $("offline-catalog");
	list.replaceChildren();
	if (operation !== "table.roll" && operation !== "deck.draw") return;
	try {
		const catalogs = await offlinePlayground.catalogs();
		const ids = operation === "table.roll" ? catalogs.tables : catalogs.decks;
		list.replaceChildren(
			...ids.map((id) => {
				const option = document.createElement("option");
				option.value = id;
				return option;
			}),
		);
	} catch (error) {
		$("offline-result").textContent = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	}
}

function toggleOffline(): void {
	offlinePanel.hidden = !offlinePanel.hidden;
	if (!offlinePanel.hidden) void refreshOfflineCatalog();
}
$<HTMLButtonElement>("toggle-offline").addEventListener("click", toggleOffline);
$<HTMLButtonElement>("toggle-offline-setup").addEventListener("click", toggleOffline);

offlineForm.addEventListener("submit", (event) => {
	event.preventDefault();
	const operation = $<HTMLSelectElement>("offline-operation").value;
	const input = $<HTMLInputElement>("offline-input").value.trim();
	let request: OfflineRequest;
	switch (operation) {
		case "dice.roll":
		case "dice.odds":
			request = { operation, expression: input };
			break;
		case "oracle.answer":
			request = {
				operation,
				question: input,
				likelihood: $<HTMLSelectElement>("offline-likelihood").value as Likelihood,
			};
			break;
		case "table.roll":
			request = { operation, tableId: input };
			break;
		case "deck.draw":
			request = { operation, deckId: input };
			break;
		case "map.generate":
			request = { operation };
			break;
		default:
			return;
	}
	const output = $("offline-result");
	const map = $("offline-map");
	output.textContent = "Working offline…";
	map.replaceChildren();
	void offlinePlayground
		.run(request)
		.then((result) => {
			if (result.type === "map") {
				output.textContent = result.ascii;
				const svg = safeSvg(result.svg);
				if (svg) map.replaceChildren(svg);
			} else if (result.type === "roll") {
				output.textContent = result.lines.join("\n");
			} else if (result.type === "deck-state") {
				output.textContent = result.cards?.join("\n") ?? "No cards drawn.";
			} else if (result.type === "text") {
				output.textContent = result.text;
			} else {
				output.textContent = JSON.stringify(result, null, 2);
			}
		})
		.catch((error) => {
			output.textContent = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
		});
});

function displayRecoveredMessage(message: string, active: ServerSession, generation: number): void {
	if (!isCurrentSession(active, generation)) return;
	history.push({ role: "user", content: message });
	view.startTurn("Recovered a server-side roll action.");
	view.add("turn roll", message);
	view.end();
}
async function recoverRollAction(active = session, generation = campaignGeneration): Promise<string | undefined> {
	const campaignId = active?.campaign?.id;
	if (!active || !campaignId || !isCurrentSession(active, generation)) return undefined;
	const context = await active.refreshContext("player");
	if (!isCurrentSession(active, generation)) return undefined;
	const action = context?.rollAction;
	if (!action || action.status === "acknowledged") return undefined;
	if (action.status === "pending") {
		$("roll-reason").textContent = action.dc === undefined ? action.reason : `${action.reason} (DC ${action.dc})`;
		$("roll-expression").textContent = action.expression;
		const { promise, resolve } = deferred<string>();
		rollDialog.addEventListener("close", () => resolve(rollDialog.returnValue), { once: true });
		rollDialog.showModal();
		const choice = await promise;
		if (!isCurrentSession(active, generation)) return undefined;
		if (choice !== "roll") {
			await active.execute({ type: "campaign.roll.decline", campaignId, requestId: action.requestId });
			return "I chose to do something else instead of making the pending roll.";
		}
	}
	const result = await active.execute({ type: "campaign.roll.resolve", campaignId, requestId: action.requestId });
	if (!isCurrentSession(active, generation)) return undefined;
	if (result.type !== "roll") throw new Error("Recovered roll returned an unexpected result");
	acknowledgements.add(action.requestId);
	return `I rolled ${action.expression} myself: ${result.lines.join("; ")}`;
}

async function startSelectedCampaign(active = session, generation = campaignGeneration): Promise<void> {
	if (!active?.campaign || !isCurrentSession(active, generation)) return;
	setupSection.hidden = true;
	campaignPicker.hidden = true;
	showGame(active, generation);
	const recovered = await recoverRollAction(active, generation);
	if (!isCurrentSession(active, generation)) return;
	if (recovered) {
		displayRecoveredMessage(recovered, active, generation);
		showWarning("The server roll was recovered. The previous model turn was not restored; continue with a new message.");
	} else {
		void send("Begin. Check the selected server campaign and greet me, then continue play.", {
			show: false,
			active,
			generation,
		});
	}
}

// ── Start ────────────────────────────────────────────────────────────────────

function showGame(active = session, generation = campaignGeneration): void {
	if (!active || !isCurrentSession(active, generation)) return;
	setupSection.hidden = true;
	gameSection.hidden = false;
	updateChrome();
	void refreshCard(active, generation);
	sayBox.focus();
}

settings = loadSettings();
if (settings) {
	keyInput.value = settings.apiKey;
	baseInput.value = settings.baseUrl ?? "";
	serverUrlInput.value = settings.endpoint ?? "";
	refreshModels();
	modelSelect.value = settings.model;
	setupSection.hidden = false;
} else {
	refreshModels();
	setupSection.hidden = false;
}
