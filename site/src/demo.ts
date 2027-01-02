/**
 * The demo's DOM layer, and nothing else.
 *
 * Every decision worth testing lives elsewhere -- provider routing in `setup.ts`, tool
 * behaviour in `tools.ts`, prompt assembly in `agent.ts`. This file wires those to
 * elements and is deliberately dull, which is the point: a bug here is visible on
 * screen, whereas a bug in the routing is not.
 */

import { guidanceTitle, parseTile, renderAsciiView } from "@portents/core";
import type { Likelihood } from "@portents/core";
import DOMPurify from "dompurify";
import { marked } from "marked";

import type { ModelMessage } from "ai";

import { buildModel, reasoningOptions, runTurn, stateDigest, systemPrompt } from "./agent.ts";
import { CampaignSelectionLock, isCurrentCampaignScope, refreshPlayerProjection } from "./campaign-scope.ts";
import { checkCitations, COMMAND_HELP, describeCitations, parseCommand } from "./commands.ts";
import { renderMarkdown } from "./markdown.ts";
import { ALWAYS_SHOWN, isHurt, PARTY_STAT_KEYS, statusOf } from "./party.ts";
import { createThinkingBlock, type ThinkingBlock } from "./thinking.ts";
import { portentsTools, type ToolTrace } from "./tools.ts";
import { Transcript } from "./transcript.ts";
import { defaultModelFor, detectProvider, loadSettings, modelsFor, saveSettings, type Settings, settingsProblems } from "./setup.ts";
import { OfflinePlayground, type OfflineRequest } from "./offline.ts";
import { checkRollRecovery, completeCampaignStartup } from "./roll-recovery.ts";
import { ServerSession } from "./server-session.ts";
import { mountCampaignPicker, mountPlayerOverview } from "./player-bridge.ts";
import type { CampaignPickerState } from "@portents/ui";
import type { PlayerViewResult } from "@portents/client/protocol";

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
const openCampaignButton = $<HTMLButtonElement>("open-campaign");
let selectedCampaignId: string | undefined;
let campaignChoices: CampaignPickerState = { kind: "loading" };
const renderCampaignChoices = mountCampaignPicker(
	$("campaign-choices"),
	(id) => {
		if (campaignPickerLock.locked || campaignChoices.kind !== "ready" || !campaignChoices.choices.some((choice) => choice.id === id)) return;
		selectedCampaignId = id;
		updateCampaignPicker();
		openCampaignButton.focus();
	},
	() => void refreshCampaigns(),
);
const campaignProblems = $("campaign-problems");
const connectionStatus = $("connection-status");
const createCampaignForm = $<HTMLFormElement>("create-campaign-form");
const transcript = $("transcript");
const sayForm = $<HTMLFormElement>("say-form");
const sayBox = $<HTMLTextAreaElement>("say");
const sendButton = $<HTMLButtonElement>("send");
const campaignLabel = $("campaign-label");
const retryRollRecoveryButton = $<HTMLButtonElement>("retry-roll-recovery");
let retryRollRecovery: (() => Promise<void>) | undefined;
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
async function rollCommand(expression: string, active = session, options: { reason?: string; dc?: number } = {}, campaignId = active?.campaign?.id) {
	if (!active) throw new Error("Connect to an authenticated server first");
	const result = await active.execute({
		type: "dice.roll",
		expression,
		...(options.reason === undefined ? {} : { reason: options.reason }),
		...(options.dc === undefined ? {} : { dc: options.dc }),
		...(campaignId ? { campaignId } : {}),
	});
	if (result.type !== "roll") throw new Error("Roll command returned an unexpected result");
	return result;
}
let history: ModelMessage[] = [];
let settings: Settings | undefined;
let busy = false;
let rollRecoveryBlocking = false;
let gmInspectorOpen = false;
let pendingGmTraces: ToolTrace[] = [];
let pendingThinking = "";
const acknowledgements = new Set<string>();
const renderOverview = mountPlayerOverview($("player-overview"));
let playerContext: PlayerViewResult | undefined;
let playerViewUnavailable = false;
let pendingMapSvg: string | undefined;
let campaignGeneration = 0;
const campaignPickerLock = new CampaignSelectionLock();

function isCurrentSession(active: ServerSession | undefined, generation: number): boolean {
	return active !== undefined && session === active && campaignGeneration === generation;
}

function isCurrentCampaign(active: ServerSession | undefined, generation: number, campaignId: string | undefined): boolean {
	return active !== undefined && isCurrentCampaignScope(session, active, campaignGeneration, generation, campaignId);
}

function setCampaignPickerBusy(pending: boolean): void {
	if (pending) {
		if (!campaignPickerLock.acquire()) return;
	} else {
		campaignPickerLock.release();
	}
	const locked = campaignPickerLock.locked;
	updateCampaignPicker();
	for (const control of createCampaignForm.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button")) {
		control.disabled = locked;
	}
	updatePendingRetryButton();
}

function updateCampaignPicker(): void {
	const locked = campaignPickerLock.locked;
	const refresh = $<HTMLButtonElement>("refresh-campaigns");
	refresh.hidden = campaignChoices.kind === "error";
	refresh.disabled = locked;
	openCampaignButton.disabled = locked || campaignChoices.kind !== "ready" || selectedCampaignId === undefined;
	renderCampaignChoices(campaignChoices, selectedCampaignId, locked);
}

function beginCampaignTransition(active: ServerSession): number | undefined {
	if (session !== active || !campaignPickerLock.locked) return undefined;
	campaignGeneration += 1;
	clearCampaignView();
	return campaignGeneration;
}

function clearCampaignView(): void {
	retryRollRecovery = undefined;
	retryRollRecoveryButton.hidden = true;
	history = [];
	busy = false;
	rollRecoveryBlocking = false;
	gmInspectorOpen = false;
	pendingGmTraces = [];
	pendingThinking = "";
	acknowledgements.clear();
	playerContext = undefined;
	playerViewUnavailable = false;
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
	renderOverview();
	$("card-roll-count").textContent = "";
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
	updateComposer();
}

function updateComposer(): void {
	const disabled = busy || rollRecoveryBlocking;
	sendButton.disabled = disabled;
	sayBox.disabled = disabled;
}

function clearCampaignState(): void {
	campaignGeneration += 1;
	session = undefined;
	clearCampaignView();
	setCampaignPickerBusy(false);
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

async function refreshCampaigns(active = session, generation = campaignGeneration, lockHeld = false): Promise<void> {
	if (!active || !isCurrentSession(active, generation) || campaignPickerLock.locked !== lockHeld) return;
	if (!lockHeld) setCampaignPickerBusy(true);
	const previousSelection = selectedCampaignId;
	selectedCampaignId = undefined;
	campaignChoices = { kind: "loading" };
	updateCampaignPicker();
	try {
		const listed = await active.execute({ type: "campaign.list" });
		if (!isCurrentSession(active, generation)) return;
		if (listed.type !== "campaigns") throw new Error("Campaign list returned an unexpected result");
		const choices = listed.campaigns;
		campaignChoices = choices.length ? { kind: "ready", choices } : { kind: "empty" };
		selectedCampaignId = choices.some(({ id }) => id === previousSelection) ? previousSelection : undefined;
		updateCampaignPicker();
		connectionStatus.textContent = `${listed.campaigns.length} server campaign${listed.campaigns.length === 1 ? "" : "s"} available.`;
		campaignProblems.replaceChildren();
		campaignProblems.hidden = true;
	} catch (error) {
		if (!isCurrentSession(active, generation)) return;
		campaignChoices = { kind: "error" };
		selectedCampaignId = undefined;
		connectionStatus.textContent = "";
		updateCampaignPicker();
	} finally {
		if (!lockHeld && isCurrentSession(active, generation)) setCampaignPickerBusy(false);
	}
}
function updatePendingRetryButton(): void {
	let hasPending = false;
	try {
		hasPending = Boolean(session?.hasPendingCommand);
	} catch {}
	for (const button of [$<HTMLButtonElement>("retry-pending"), ...transcript.querySelectorAll<HTMLButtonElement>("[data-retry-pending]")]) {
		button.hidden = !hasPending;
		button.disabled = campaignPickerLock.locked;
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
				selectedCampaignId = undefined;
				campaignChoices = { kind: "loading" };
				updateCampaignPicker();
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
openCampaignButton.addEventListener("click", () => {
	const id = selectedCampaignId;
	const active = session;
	if (!active || !id || campaignPickerLock.locked) return;
	setCampaignPickerBusy(true);
	const generation = beginCampaignTransition(active);
	if (generation === undefined) {
		setCampaignPickerBusy(false);
		return;
	}
	void active
		.execute({ type: "campaign.open", campaignId: id })
		.then(() => {
			if (!isCurrentSession(active, generation)) return;
			if (active.campaign?.id !== id) throw new Error("The server opened a different campaign than the one selected.");
			return startSelectedCampaign(active, generation, id);
		})
		.catch((error) => {
			if (!isCurrentSession(active, generation)) return;
			campaignProblems.textContent = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
			campaignProblems.hidden = false;
			updatePendingRetryButton();
		})
		.finally(() => {
			if (isCurrentSession(active, generation)) setCampaignPickerBusy(false);
		});
});
createCampaignForm.addEventListener("submit", (event) => {
	event.preventDefault();
	const active = session;
	if (!active || campaignPickerLock.locked) return;
	const name = $<HTMLInputElement>("new-campaign-name").value.trim();
	const system = $<HTMLInputElement>("new-campaign-system").value.trim();
	setCampaignPickerBusy(true);
	const generation = beginCampaignTransition(active);
	if (generation === undefined) {
		setCampaignPickerBusy(false);
		return;
	}
	void active
		.execute({ type: "campaign.create", name, system })
		.then(() => {
			if (!isCurrentSession(active, generation)) return;
			const campaignId = active.campaign?.id;
			if (!campaignId) throw new Error("The server did not return the created campaign.");
			return startSelectedCampaign(active, generation, campaignId);
		})
		.catch((error) => {
			if (!isCurrentSession(active, generation)) return;
			campaignProblems.textContent = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
			campaignProblems.hidden = false;
			updatePendingRetryButton();
		})
		.finally(() => {
			if (isCurrentSession(active, generation)) setCampaignPickerBusy(false);
		});
});

$<HTMLButtonElement>("reset").addEventListener("click", () => {
	clearCampaignState();
	gameSection.hidden = true;
	campaignPicker.hidden = true;
	form.hidden = false;
	setupSection.hidden = false;
	serverTokenInput.value = "";
	selectedCampaignId = undefined;
	campaignChoices = { kind: "loading" };
	updateCampaignPicker();
	connectionStatus.textContent = "";
	campaignProblems.replaceChildren();
	campaignProblems.hidden = true;
});

window.addEventListener("focus", () => {
	if (!session || campaignPickerLock.locked || busy || rollRecoveryBlocking) return;
	if (!campaignPicker.hidden) {
		try {
			if (!session.hasPendingCommand) void refreshCampaigns();
		} catch (error) {
			campaignProblems.textContent = error instanceof Error ? error.message : String(error);
			campaignProblems.hidden = false;
			updatePendingRetryButton();
		}
	} else if (!gameSection.hidden) {
		void refreshCard();
	}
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

function showError(message: string): boolean {
	const box = document.createElement("div");
	box.className = "error";
	box.append(document.createTextNode(message));
	let hasPending = false;
	try {
		hasPending = Boolean(session?.hasPendingCommand);
	} catch {}
	if (hasPending) {
		transcript.querySelector("[data-retry-pending]")?.remove();
		const retry = document.createElement("button");
		retry.className = "chip";
		retry.dataset.retryPending = "";
		retry.textContent = "Retry the exact pending server command";
		retry.addEventListener("click", () => void retryPendingCommand());
		box.append(document.createElement("br"), retry);
	}
	view.addElement(box);
	updatePendingRetryButton();
	return hasPending;
}

async function retryPendingCommand(): Promise<void> {
	const active = session;
	let generation = campaignGeneration;
	if (!active || campaignPickerLock.locked) return;
	const previousCampaignId = active.campaign?.id;
	setCampaignPickerBusy(true);
	try {
		const result = await active.retryPending();
		if (!isCurrentSession(active, generation)) return;
		if (!result) {
			updatePendingRetryButton();
			return;
		}
		const campaignChanged = active.campaign?.id !== previousCampaignId;
		if (campaignChanged) {
			const nextGeneration = beginCampaignTransition(active);
			if (nextGeneration === undefined) return;
			generation = nextGeneration;
		}
		if (active.campaign) {
			const campaignId = active.campaign.id;
			if (campaignPicker.hidden && !campaignChanged) {
				await checkAfterPendingRetry(active, generation, campaignId);
			} else {
				await startSelectedCampaign(active, generation, campaignId);
			}
		} else {
			await refreshCampaigns(active, generation, true);
			if (!isCurrentSession(active, generation)) return;
			showWarning("The exact saved request received a server response. No model turn was replayed; review server state before continuing.");
		}
		updatePendingRetryButton();
	} catch (error) {
		if (!isCurrentSession(active, generation)) return;
		const campaignId = active.campaign?.id;
		if (rollRecoveryBlocking && campaignId && !gameSection.hidden) {
			reportRollRecoveryError(error, () => checkAfterPendingRetry(active, generation, campaignId));
		} else {
			showError(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
		}
	} finally {
		if (isCurrentSession(active, generation)) setCampaignPickerBusy(false);
	}
}

// ── The player's own rolls ───────────────────────────────────────────────────

function showRollDialog(expression: string, reason: string, dc?: number): Promise<string> {
	$("roll-reason").textContent = dc === undefined ? reason : `${reason} (DC ${dc})`;
	$("roll-expression").textContent = expression;
	const { promise, resolve } = deferred<string>();
	// Dismissal without a new value can retain the previous choice.
	rollDialog.returnValue = "cancel";
	rollDialog.addEventListener("close", () => resolve(rollDialog.returnValue), { once: true });
	rollDialog.showModal();
	return promise;
}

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
	campaignId = active.campaign?.id,
): Promise<string> {
	if (!campaignId || !isCurrentCampaign(active, generation, campaignId)) {
		throw new Error("A durable player roll needs an open server campaign");
	}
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
	if (!isCurrentCampaign(active, generation, campaignId)) throw new Error("The campaign changed while waiting for the roll.");
	const choice = await showRollDialog(expression, reason, dc);
	if (!isCurrentCampaign(active, generation, campaignId)) throw new Error("The campaign changed while waiting for the roll.");
	if (choice === "unavailable") throw new Error("Player view unavailable.");
	if (choice !== "roll") {
		await active.execute({ type: "campaign.roll.decline", campaignId, requestId });
		if (!isCurrentCampaign(active, generation, campaignId)) throw new Error("The campaign changed while declining the roll.");
		return "The player declined this roll — they are doing something else instead. Ask them what, and do not narrate the original action as attempted.";
	}
	const outcome = await active.execute({ type: "campaign.roll.resolve", campaignId, requestId });
	if (!isCurrentCampaign(active, generation, campaignId)) throw new Error("The campaign changed while resolving the roll.");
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
	campaignLabel.textContent =
		campaign && session
			? `${campaign.name} · ${systemTitle({ systemLine: campaign.system, system: campaign.system })}`
			: playerViewUnavailable
				? "Player view unavailable"
				: "No campaign";
}

/** Render only the server's player-audience projection into the ordinary UI. */
async function refreshCard(active = session, generation = campaignGeneration): Promise<PlayerViewResult | undefined> {
	const campaignId = active?.campaign?.id;
	if (!active || !campaignId || !isCurrentCampaign(active, generation, campaignId)) return;
	return refreshPlayerProjection(
		() => active.refreshPlayerView(),
		() => isCurrentCampaign(active, generation, campaignId),
		renderPlayerCard,
	);
}

function renderPlayerCard(context?: PlayerViewResult): void {
	playerContext = context;
	playerViewUnavailable = !context;
	renderOverview(context);
	if (!context) {
		$("ledger-body").replaceChildren();
		if (ledgerDialog.open) ledgerDialog.close();
		if (rollDialog.open) rollDialog.close("unavailable");
		$("roll-reason").textContent = "";
		$("roll-expression").textContent = "";
	}
	$("card-roll-count").textContent = context ? `Rolls: ${context.rolls.length}` : "";

	const clocks = context?.clocks ?? [];
	const clockLine = $("card-clocks");
	clockLine.hidden = clocks.length === 0;
	clockLine.textContent = clocks.map((clock) => `${clock.name} ${clock.filled}/${clock.segments}`).join(" · ");
	const journal = $("player-journal");
	const journalText = context?.journal.map((entry) => `## ${entry.heading}\n\n${entry.body}`).join("\n\n");
	journal.hidden = !journalText;
	journal.textContent = journalText ?? "";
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
	for (const map of context?.maps ?? []) {
		const heading = document.createElement("h3");
		heading.textContent = `Map: ${map.name}`;
		const terrain = parseTile(map.tile);
		const visible = new Set(map.visible);
		const explored = new Set([...map.discovered, ...map.explored].filter((cell) => !visible.has(cell)));
		const drawing = document.createElement("pre");
		drawing.textContent = renderAsciiView({
			map: terrain,
			visible,
			explored,
			actors: map.actors,
			sightRadius: undefined,
		});
		resources.append(heading, drawing);
		for (const feature of map.features) {
			const item = document.createElement("p");
			item.textContent = `${feature.name}: ${feature.body}`;
			resources.append(item);
		}
	}
	resources.hidden = resources.childElementCount === 0;
	refreshParty();
	updateChrome();
}

/** Render party status only from context.characters in the player projection. */
function refreshParty(): void {
	const party = $("party");
	const context = playerContext;
	if (!context) {
		party.replaceChildren();
		return;
	}
	const members = [...context.characters].sort((left, right) => left.name.localeCompare(right.name));
	const blocks: HTMLElement[] = [];
	for (const member of members) {
		const block = document.createElement("section");
		const heading = document.createElement("h3");
		heading.textContent = member.name;
		block.append(heading);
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
	const campaignId = active?.campaign?.id;
	if (!active || !campaignId) return;
	const context = await refreshCard(active, generation);
	if (!context || !isCurrentCampaign(active, generation, campaignId)) return;
	const body = $("ledger-body");
	body.replaceChildren();
	const entries = (context?.rolls ?? []).flatMap((roll) =>
		(roll.result?.ledger ?? []).map((entry, index) => ({
			id: entry.id,
			reason: roll.reason,
			result: roll.result?.lines[index],
		})),
	);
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
			what.textContent = entry.reason;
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

async function send(text: string, options: { show?: boolean; active?: ServerSession; generation?: number; campaignId?: string } = {}): Promise<void> {
	const active = options.active ?? session;
	const generation = options.generation ?? campaignGeneration;
	const modelSettings = settings;
	const campaignId = options.campaignId ?? active?.campaign?.id;
	if (!active || !campaignId || !isCurrentCampaign(active, generation, campaignId) || busy || rollRecoveryBlocking || !modelSettings) return;
	busy = true;
	updateComposer();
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
		if (!isCurrentCampaign(active, generation, campaignId)) return;
		const messages = digest ? [...history, { role: "user" as const, content: digest }] : history;
		const beforeContext = await active.refreshContext("gm");
		if (!isCurrentCampaign(active, generation, campaignId)) return;
		const idsBefore = new Set((beforeContext?.recentLedger ?? []).map((entry) => entry.id));
		const traces: ToolTrace[] = [];
		const tools = portentsTools(
			active,
			(trace) => traces.push(trace),
			() => isCurrentCampaign(active, generation, campaignId),
		);
		tools.portents_ask_roll = {
			...tools.portents_ask_roll,
			execute: async ({ expression, reason, dc }: { expression: string; reason: string; dc?: number }) =>
				askRoll(
					active,
					generation,
					expression,
					reason,
					dc,
					(requestId) => {
						acknowledgements.add(requestId);
						turnAcknowledgements.add(requestId);
					},
					campaignId,
				),
		} as typeof tools.portents_ask_roll;

		// Generated maps are previews only. Persisting a campaign map is a separate server command.
		tools.portents_map = {
			...tools.portents_map,
			execute: async (args: { rooms?: number; seed?: string }) => {
				if (!isCurrentCampaign(active, generation, campaignId)) throw new Error("The campaign changed before generating the map.");
				const result = await active.execute({ type: "map.generate", rooms: args.rooms ?? 9, ...(args.seed ? { seed: args.seed } : {}) });
				if (!isCurrentCampaign(active, generation, campaignId)) throw new Error("The campaign changed while generating the map.");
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
					if (!isCurrentCampaign(active, generation, campaignId)) return;
					waiting.remove();
					openThinking = undefined;
					prose += delta;
					view.stream(delta);
				},
				onReasoning: (delta) => {
					if (isCurrentCampaign(active, generation, campaignId)) logThinking(delta);
				},
				onStep: () => {
					if (!isCurrentCampaign(active, generation, campaignId)) return;
					renderTraces(traces.splice(0));
					updateChrome();
					void refreshCard(active, generation);
					scrollDown();
				},
			},
		});
		if (!isCurrentCampaign(active, generation, campaignId)) return;
		history = [...history, ...produced];
		turnCompleted = true;
		renderTraces(traces.splice(0));

		// The result is now in the visible transcript and the completed model turn.
		for (const requestId of turnAcknowledgements) {
			if (!isCurrentCampaign(active, generation, campaignId)) return;
			await active.execute({ type: "campaign.roll.acknowledge", campaignId, requestId });
			if (!isCurrentCampaign(active, generation, campaignId)) return;
			acknowledgements.delete(requestId);
		}

		const afterContext = await active.refreshContext("gm");
		if (!isCurrentCampaign(active, generation, campaignId)) return;
		const all = (afterContext?.recentLedger ?? []).map((entry) => entry.id);
		const problems = checkCitations(prose, {
			thisTurn: all.filter((id) => !idsBefore.has(id)),
			known: all,
		});
		if (problems.length > 0) showWarning(describeCitations(problems));
	} catch (error) {
		if (!isCurrentCampaign(active, generation, campaignId)) return;
		if (!turnCompleted) {
			history = previousHistory;
			showWarning("This model turn did not finish. Server commands that committed remain; the browser will not replay the prompt automatically.");
		}
		showError(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
	} finally {
		waiting.remove();
		if (isCurrentCampaign(active, generation, campaignId)) {
			view.end();
			busy = false;
			updateComposer();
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
async function runCommand(text: string, active: ServerSession | undefined, generation: number, campaignId: string | undefined): Promise<boolean> {
	if (rollRecoveryBlocking || !isCurrentCampaign(active, generation, campaignId)) return true;
	const command = parseCommand(text);
	if (!command) return false;

	view.startTurn(text);

	switch (command.kind) {
		case "roll": {
			try {
				const outcome = await rollCommand(command.expression, active, {}, campaignId);
				if (!isCurrentCampaign(active, generation, campaignId)) return true;
				view.add("turn roll", `**Rolled ${command.expression}**\n\n${outcome.lines.map((line) => `- ${line}`).join("\n")}`);
				// The GM is told, so it can use the number rather than asking again.
				history.push({
					role: "user",
					content: `I rolled ${command.expression} myself: ${outcome.lines.join("; ")}`,
				});
				void refreshCard(active, generation);
			} catch (error) {
				if (isCurrentCampaign(active, generation, campaignId)) view.add("turn player", `Could not roll that: ${(error as Error).message}`);
			}
			return true;
		}
		case "ledger":
			void openLedger(active, generation);
			return true;
		case "status":
			// A brief is the GM's job, so this becomes a request rather than a local read.
			void send("Re-brief me: where do things stand, and whose turn is it?", { active, generation, campaignId });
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
	if (!text || busy || rollRecoveryBlocking) return;
	sayBox.value = "";
	const active = session;
	const generation = campaignGeneration;
	const campaignId = active?.campaign?.id;
	void (async () => {
		if (await runCommand(text, active, generation, campaignId)) return;
		await send(text, { active, generation, campaignId });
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

function displayRecoveredMessage(message: string, active: ServerSession, generation: number, campaignId: string): void {
	if (!isCurrentCampaign(active, generation, campaignId)) return;
	history.push({ role: "user", content: message });
	view.startTurn("Recovered a server-side roll action.");
	view.add("turn roll", message);
	view.end();
}
function recoverRollAction(active: ServerSession, generation: number, campaignId: string) {
	const isCurrent = () => isCurrentCampaign(active, generation, campaignId);
	return checkRollRecovery({
		read: () => refreshCard(active, generation),
		isCurrent,
		choose: (roll) => showRollDialog(roll.expression, roll.reason, roll.dc),
		finish: async (roll, rollDice) => {
			if (!rollDice) {
				await active.execute({ type: "campaign.roll.decline", campaignId, requestId: roll.requestId });
				return "I chose to do something else instead of making the pending roll.";
			}
			const result = roll.result ?? (await active.execute({ type: "campaign.roll.resolve", campaignId, requestId: roll.requestId }));
			if (!("lines" in result)) throw new Error("Recovered roll returned an unexpected result");
			if (isCurrent()) acknowledgements.add(roll.requestId);
			return `I rolled ${roll.expression} myself: ${result.lines.join("; ")}`;
		},
	});
}

function offerRollRecoveryCheck(retry: () => Promise<void>): void {
	retryRollRecovery = retry;
	retryRollRecoveryButton.hidden = false;
}

function pauseForRollRecovery(retry: () => Promise<void>): void {
	showWarning("Could not check for an unfinished roll. Retry the recovery check to continue.");
	offerRollRecoveryCheck(retry);
}

function reportRollRecoveryError(error: unknown, retry: () => Promise<void>): void {
	retryRollRecovery = undefined;
	retryRollRecoveryButton.hidden = true;
	if (!showError(error instanceof Error ? error.message : String(error))) offerRollRecoveryCheck(retry);
}

retryRollRecoveryButton.addEventListener("click", () => {
	const retry = retryRollRecovery;
	retryRollRecovery = undefined;
	retryRollRecoveryButton.hidden = true;
	void retry?.();
});

async function runRollRecoveryCheck(active: ServerSession, generation: number, campaignId: string, retry: () => Promise<void>) {
	const isCurrent = () => isCurrentCampaign(active, generation, campaignId);
	if (!isCurrent()) return;
	setRollRecoveryBlocking(true);
	try {
		return await recoverRollAction(active, generation, campaignId);
	} catch (error) {
		if (isCurrent()) reportRollRecoveryError(error, retry);
	}
}

async function checkAfterPendingRetry(active: ServerSession, generation: number, campaignId: string): Promise<void> {
	const retry = () => checkAfterPendingRetry(active, generation, campaignId);
	const outcome = await runRollRecoveryCheck(active, generation, campaignId, retry);
	if (!outcome || !isCurrentCampaign(active, generation, campaignId)) return;
	if (outcome.kind === "unavailable") {
		pauseForRollRecovery(retry);
		return;
	}
	if (outcome.kind === "recovered") {
		await refreshCard(active, generation);
		if (!isCurrentCampaign(active, generation, campaignId)) return;
		displayRecoveredMessage(outcome.message, active, generation, campaignId);
		showWarning("The roll result was recovered. The interrupted model turn was not restored; continue with a new message.");
	} else {
		showWarning("The exact saved request received a server response and state was refreshed. No model turn was replayed.");
	}
	setRollRecoveryBlocking(false);
}

function setRollRecoveryBlocking(blocked: boolean): void {
	rollRecoveryBlocking = blocked;
	updateComposer();
}

async function startSelectedCampaign(active = session, generation = campaignGeneration, campaignId = active?.campaign?.id): Promise<void> {
	if (!active || !campaignId || !isCurrentCampaign(active, generation, campaignId)) return;
	setRollRecoveryBlocking(true);
	setupSection.hidden = true;
	campaignPicker.hidden = true;
	showGame(active, generation, campaignId);
	await checkCampaignStartup(active, generation, campaignId);
}

async function checkCampaignStartup(active: ServerSession, generation: number, campaignId: string): Promise<void> {
	const retry = () => checkCampaignStartup(active, generation, campaignId);
	const outcome = await runRollRecoveryCheck(active, generation, campaignId, retry);
	if (!outcome || !isCurrentCampaign(active, generation, campaignId)) return;
	if (outcome.kind !== "unavailable") setRollRecoveryBlocking(false);
	completeCampaignStartup(outcome, {
		pause: () => pauseForRollRecovery(retry),
		showRecovered: (message) => {
			displayRecoveredMessage(message, active, generation, campaignId);
			showWarning("The server roll was recovered. The previous model turn was not restored; continue with a new message.");
		},
		greet: () => {
			void send("Begin. Check the selected server campaign and greet me, then continue play.", {
				show: false,
				active,
				generation,
				campaignId,
			});
		},
	});
}

// ── Start ────────────────────────────────────────────────────────────────────

function showGame(active = session, generation = campaignGeneration, campaignId = active?.campaign?.id): void {
	if (!active || !campaignId || !isCurrentCampaign(active, generation, campaignId)) return;
	setupSection.hidden = true;
	gameSection.hidden = false;
	updateChrome();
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
