import { App } from "@modelcontextprotocol/ext-apps";
import { parseCommandResponseForRequest, PROTOCOL_VERSION } from "@portents/client";
import type { PlayerViewRoll } from "@portents/client/protocol";
import {
	campaignChoiceLabel,
	campaignOverviewModel,
	PlayerInteractionSession,
	type CampaignOverviewModel,
	type CampaignPickerState,
	type InteractionState,
	type PendingUiAttempt,
} from "@portents/ui";
import { Button, CampaignOverview, CampaignPicker, Card, RequestedRoll, Status, UiProvider } from "@portents/ui/react";
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { createAppBridge, validCampaignId } from "./bridge.ts";

const element = document.querySelector<HTMLElement>("#app");
const resourceId = document.querySelector<HTMLMetaElement>('meta[name="portents-resource"]')?.content;
if (!element || !resourceId) throw new Error("App resource configuration is missing");
const root = createRoot(element);
const app = new App({ name: "Portents", version: "0.0.0" }, {});
let storage: Storage | undefined;
try {
	const slot = "portents.app.storage-probe";
	sessionStorage.setItem(slot, "1");
	sessionStorage.removeItem(slot);
	storage = sessionStorage;
} catch {
	// Sandboxed hosts may disallow storage.
}
let disposed = false;
let generation = 0;
let campaignId: string | undefined;
let session: PlayerInteractionSession | undefined;
let theme: "light" | "dark" = "light";
let connected = false;
let statusMessage = "Connecting to the host.";
let overview: CampaignOverviewModel | undefined;
let requestedRoll: PlayerViewRoll | undefined;
let picker: CampaignPickerState | undefined;
let listGeneration = 0;
let switchRequest: { source: string; attempt: PendingUiAttempt; destination: string } | undefined;
let bootstrap: { campaignId?: string } | undefined;
let refreshVisible: (() => Promise<void>) | undefined;
let recoveryOperation: Promise<unknown> | undefined;
let focusCheckQueued = false;
let playerReadPending = false;
let viewUnavailable = false;
const bridge = createAppBridge(
	resourceId,
	async (name, args) => {
		if (!connected || disposed || !app.getHostCapabilities()?.serverTools) throw new Error("Host tools unavailable");
		return app.callServerTool({ name, arguments: args });
	},
	storage,
);

function recoveryControls(state: InteractionState | undefined) {
	if (!overview || (state?.kind !== "unconfirmed" && state?.kind !== "unresolved")) return [];
	const { command } = state.attempt.request;
	const label =
		command.type === "campaign.roll.resolve"
			? "Retry roll"
			: command.type === "campaign.roll.decline"
				? "Retry decline"
				: command.type === "campaign.roll.acknowledge"
					? "Retry acknowledgment"
					: undefined;
	if (!label || !("requestId" in command)) return [];
	return [
		h(Status, { key: "attempt", message: `Campaign ${state.campaignId}, roll request ${command.requestId}.` }),
		...(state.kind === "unconfirmed"
			? [
					h(Status, { key: "retry-warning", message: "Retrying may perform this action for the first time." }),
					h(Button, { key: "recover", label, onPress: () => run(() => (overview && session?.state === state ? session.recover() : undefined)) }),
				]
			: []),
		h(Status, { key: "warning", message: "Stopping recovery leaves any committed change in place." }),
		h(Button, { key: "abandon", label: "Stop recovery", onPress: () => run(() => (overview && session?.state === state ? session.abandon() : undefined)) }),
	];
}

function render(message = statusMessage, state = session?.state) {
	if (disposed) return;
	statusMessage = message;
	document.documentElement.dataset.theme = theme;
	root.render(
		h(
			UiProvider,
			null,
			h(
				Card,
				{ title: "Portents" },
				h(Status, { message }),
				...(picker
					? [
							h(CampaignPicker, {
								key: "picker",
								state: picker,
								...(campaignId === undefined ? {} : { selectedId: campaignId }),
								onChoose: choose,
								onRetry: () => void refreshOnFocus(),
							}),
						]
					: []),
				...(overview ? [h(CampaignOverview, { key: "overview", model: overview })] : []),
				...requestedRollControls(),
				...(viewUnavailable && campaignId && !picker
					? [
							h(Button, {
								key: "retry-view",
								label: "Retry player view",
								onPress: () => void refreshOnFocus(),
							}),
						]
					: []),
				...switchControls(),
				...(storage && session?.checkpointSupported !== false
					? []
					: [h(Status, { key: "storage", message: "Checkpoint storage unavailable. Recovery is limited to this view." })]),
				...recoveryControls(state),
			),
		),
	);
}

function requestedRollControls() {
	const selected = session;
	if (!overview || !selected) return [];
	const roll = requestedRoll;
	return [
		h(RequestedRoll, {
			key: "requested-roll",
			...(roll ? { roll } : {}),
			disabled: selected.state.kind !== "idle",
			onAction: (action) => {
				if (!overview || !roll || requestedRoll !== roll || session !== selected || selected.state.kind !== "idle" || recoveryOperation) return;
				if (action === "acknowledge" ? roll.status !== "completed" : roll.status !== "pending") return;
				run(async () => {
					const response = await selected.submit({
						type: `campaign.roll.${action}`,
						campaignId: selected.state.campaignId,
						requestId: roll.requestId,
					});
					if (!response.error && overview && session === selected && selected.state.kind === "idle" && action === "decline") render("Roll declined.");
				});
			},
		}),
	];
}

function run(action: () => Promise<unknown> | undefined) {
	const current = generation;
	const state = session?.state;
	const operation = action();
	if (!operation) return;
	recoveryOperation = operation;
	void operation
		.catch(() => {
			if (current === generation && overview && state === session?.state) render("Recovery could not finish. Review the original attempt before continuing.");
		})
		.finally(() => {
			if (current !== generation || recoveryOperation !== operation) return;
			recoveryOperation = undefined;
			if (focusCheckQueued) {
				focusCheckQueued = false;
				void refreshOnFocus();
			}
		});
}

function showState(state: InteractionState) {
	if (!overview) {
		render();
		return;
	}
	render("message" in state && state.message ? state.message : state.kind === "idle" ? "Player view is current." : "Checking the original attempt.", state);
}

function pendingAttempt(state: InteractionState | undefined) {
	return state && "attempt" in state && state.kind !== "abandoned" ? state.attempt : undefined;
}

function switchControls() {
	const request = switchRequest;
	if (!request || !overview || picker?.kind !== "ready") return [];
	const destination = picker.choices.find(({ id }) => id === request.destination);
	if (!destination) return [];
	return [
		h(Status, { key: "switch-message", message: `Keep the saved action here and switch to ${campaignChoiceLabel(destination, picker.choices)}?` }),
		h(Button, {
			key: "keep",
			label: "Keep attempt and switch",
			onPress: () => {
				if (
					switchRequest !== request ||
					!overview ||
					campaignId !== request.source ||
					pendingAttempt(session?.state) !== request.attempt ||
					picker?.kind !== "ready" ||
					!picker.choices.some(({ id }) => id === request.destination)
				)
					return;
				void selectCampaign(request.destination);
			},
		}),
		h(Button, {
			key: "cancel",
			label: "Cancel switch",
			onPress: () => {
				if (switchRequest !== request) return;
				switchRequest = undefined;
				render();
			},
		}),
	];
}

async function loadChoices(background = false): Promise<boolean> {
	const current = ++listGeneration;
	if (!background) {
		picker = { kind: "loading" };
		render("Loading the campaign picker.");
	}
	const request = { version: PROTOCOL_VERSION, command: { type: "campaign.list" } } as const;
	try {
		const response = await app.callServerTool({ name: "portents_campaign_list", arguments: {} });
		if (disposed || current !== listGeneration) return false;
		const parsed = parseCommandResponseForRequest(request, response.structuredContent);
		if (parsed.result?.type !== "campaigns") throw new Error("Campaign list unavailable");
		const choices = parsed.result.campaigns
			.filter(({ id }) => validCampaignId(id))
			.map(({ id, name, system }) => ({ id, name, ...(system === undefined ? {} : { system }) }));
		picker = choices.length ? { kind: "ready", choices } : { kind: "empty" };
		if (campaignId && !choices.some(({ id }) => id === campaignId)) resetPlayer();
		const destination = switchRequest?.destination;
		if (destination && !choices.some(({ id }) => id === destination)) switchRequest = undefined;
		render(campaignId ? statusMessage : "Select a campaign to open its player view.");
		return true;
	} catch {
		if (disposed || current !== listGeneration) return false;
		resetPlayer(campaignId);
		viewUnavailable = campaignId !== undefined;
		picker = { kind: "error" };
		render("Unable to load campaigns.");
		return false;
	}
}

function choose(next: string) {
	if (disposed || picker?.kind !== "ready" || (next === campaignId && overview)) return;
	if (!picker.choices.some(({ id }) => id === next)) return;
	const attempt = pendingAttempt(session?.state);
	if (campaignId && overview && attempt) {
		switchRequest = { source: campaignId, attempt, destination: next };
		render();
		return;
	}
	void selectCampaign(next);
}

function resetPlayer(next?: string) {
	generation++;
	session?.setCampaign("");
	session = undefined;
	overview = undefined;
	requestedRoll = undefined;
	viewUnavailable = false;
	refreshVisible = undefined;
	recoveryOperation = undefined;
	focusCheckQueued = false;
	playerReadPending = false;
	switchRequest = undefined;
	campaignId = next;
}

function applyBootstrap() {
	if (!bootstrap || !app.getHostCapabilities()?.serverTools) return;
	listGeneration++;
	picker = undefined;
	if (bootstrap.campaignId) {
		void selectCampaign(bootstrap.campaignId);
	} else {
		resetPlayer();
		void loadChoices();
	}
}

async function selectCampaign(next: string) {
	resetPlayer(next);
	const current = generation;
	render("Refreshing the authorized player view.");
	let readGeneration = 0;
	const refresh = async (id: string) => {
		const read = ++readGeneration;
		playerReadPending = true;
		try {
			const result = await bridge.execute({ version: PROTOCOL_VERSION, projection: "player", command: { type: "campaign.playerView", campaignId: id } });
			if (current !== generation || disposed || read !== readGeneration) throw new Error("Player view read was superseded");
			if (result.result?.type !== "player-view" || result.revision === undefined || result.revision < (session?.state.revision ?? 0))
				throw new Error("Player view unavailable");
			if (!focusCheckQueued) {
				overview = campaignOverviewModel(result.result);
				requestedRoll = result.result.rolls.find(({ status }) => status === "pending") ?? result.result.rolls.find(({ status }) => status === "completed");
			}
			viewUnavailable = false;
			return result.revision;
		} catch (error) {
			if (current === generation && read === readGeneration) {
				overview = undefined;
				requestedRoll = undefined;
				viewUnavailable = true;
				switchRequest = undefined;
				if (picker) {
					listGeneration++;
					picker = { kind: "error" };
				}
				render("Player view unavailable. Retry to refresh access.");
			}
			throw error;
		} finally {
			if (current === generation && read === readGeneration) playerReadPending = false;
		}
	};
	try {
		const revision = await refresh(next);
		if (current !== generation || disposed) return;
		const selected = new PlayerInteractionSession(
			{
				bridge,
				onRefresh: refresh,
				onState: (state) => {
					if (current === generation) {
						if (switchRequest && pendingAttempt(state) !== switchRequest.attempt) switchRequest = undefined;
						showState(state);
					}
				},
			},
			next,
			revision,
		);
		session = selected;
		refreshVisible = async () => {
			try {
				selected.setRevision(await refresh(next));
				if (current === generation) showState(selected.state);
			} catch {
				// The scoped refresh already rendered the unavailable state.
			}
		};
		await selected.restore();
		if (current === generation) showState(selected.state);
	} catch {
		if (current === generation && !viewUnavailable) render("Player view unavailable. Continue in an authorized native client.");
	}
}

app.ontoolinput = ({ arguments: args }) => {
	if (!args || Object.keys(args).some((key) => key !== "campaignId" && key !== "panel")) return;
	if (Object.keys(args).length === 0) bootstrap = {};
	else if (validCampaignId(args.campaignId) && (args.panel === undefined || args.panel === "overview")) bootstrap = { campaignId: args.campaignId };
	else return;
	if (connected) applyBootstrap();
};
app.onhostcontextchanged = (context) => {
	if (context.theme === "light" || context.theme === "dark") theme = context.theme;
	render();
};
function deferFocusCheck(): boolean {
	if (focusCheckQueued) return true;
	const kind = session?.state.kind;
	if (!recoveryOperation || (kind !== "sending" && kind !== "recovering" && kind !== "abandoning")) return false;
	focusCheckQueued = true;
	overview = undefined;
	requestedRoll = undefined;
	switchRequest = undefined;
	if (picker) {
		listGeneration++;
		picker = { kind: "loading" };
	}
	render("Refreshing access after the current action.");
	return true;
}

async function refreshOnFocus() {
	if (disposed || !connected || !app.getHostCapabilities()?.serverTools) return;
	if (deferFocusCheck()) return;
	const restartRead = campaignId !== undefined && (playerReadPending || !refreshVisible);
	if (restartRead) {
		resetPlayer(campaignId);
		render("Refreshing the authorized player view.");
	}
	const current = generation;
	if (picker && !(await loadChoices(picker.kind === "ready"))) return;
	if (current !== generation || deferFocusCheck()) return;
	if (campaignId && (restartRead || playerReadPending)) await selectCampaign(campaignId);
	else await refreshVisible?.();
}
const onFocus = () => void refreshOnFocus();
window.addEventListener("focus", onFocus);

app.onteardown = async () => {
	disposed = true;
	generation++;
	listGeneration++;
	window.removeEventListener("focus", onFocus);
	session?.setCampaign("");
	session = undefined;
	app.ontoolinput = undefined;
	app.onhostcontextchanged = undefined;
	root.unmount();
	setTimeout(() => {
		void app.close().catch(() => undefined);
	}, 0);
	return {};
};
render("Connecting to the host.");
if (window.parent === window) {
	render("Open this resource in an MCP Apps host.");
} else {
	void app.connect().then(
		() => {
			if (disposed) return;
			connected = true;
			theme = app.getHostContext()?.theme === "dark" ? "dark" : "light";
			if (!app.getHostCapabilities()?.serverTools) render("This host cannot call server tools. Continue in an authorized native client.");
			else if (bootstrap) applyBootstrap();
			else render("Waiting for a campaign.");
		},
		() => render("Host connection unavailable. Continue in an authorized native client."),
	);
}
