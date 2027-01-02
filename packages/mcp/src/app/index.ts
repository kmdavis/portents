import { App } from "@modelcontextprotocol/ext-apps";
import { parseCommandResponseForRequest, PROTOCOL_VERSION } from "@portents/client";
import { campaignOverviewModel, PlayerInteractionSession, type CampaignOverviewModel, type CampaignPickerState, type InteractionState } from "@portents/ui";
import { Button, CampaignOverview, CampaignPicker, Card, Status, UiProvider } from "@portents/ui/react";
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
let picker: CampaignPickerState | undefined;
let listGeneration = 0;
let switchTarget: string | undefined;
let bootstrap: { campaignId?: string } | undefined;
let refreshVisible: (() => Promise<void>) | undefined;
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
	if (state?.kind !== "unconfirmed" && state?.kind !== "unresolved") return [];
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
		...(state.kind === "unconfirmed" && overview
			? [
					h(Status, { key: "retry-warning", message: "Retrying may perform this action for the first time." }),
					h(Button, { key: "recover", label, onPress: () => run(() => session?.recover()) }),
				]
			: []),
		h(Status, { key: "warning", message: "Stopping recovery leaves any committed change in place." }),
		h(Button, { key: "abandon", label: "Stop recovery", onPress: () => run(() => session?.abandon()) }),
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
								onRetry: () => void loadChoices(),
							}),
						]
					: []),
				...(overview ? [h(CampaignOverview, { key: "overview", model: overview })] : []),
				...(viewUnavailable && campaignId
					? [
							h(Button, {
								key: "retry-view",
								label: "Retry player view",
								onPress: () => {
									if (refreshVisible) void refreshVisible();
									else if (campaignId) void selectCampaign(campaignId);
								},
							}),
						]
					: []),
				...(switchTarget
					? [
							h(Status, { key: "switch-message", message: "Keep the original attempt with this campaign and switch?" }),
							h(Button, {
								key: "keep",
								label: "Keep attempt and switch",
								onPress: () => {
									const target = switchTarget;
									switchTarget = undefined;
									if (target) void selectCampaign(target);
								},
							}),
							h(Button, {
								key: "cancel",
								label: "Cancel switch",
								onPress: () => {
									switchTarget = undefined;
									render();
								},
							}),
						]
					: []),
				...(storage && session?.checkpointSupported !== false
					? []
					: [h(Status, { key: "storage", message: "Checkpoint storage unavailable. Recovery is limited to this view." })]),
				...recoveryControls(state),
			),
		),
	);
}

function run(action: () => Promise<unknown> | undefined) {
	const current = generation;
	const state = session?.state;
	void action()?.catch(() => {
		if (current === generation && state === session?.state) render("Recovery could not finish. Review the original attempt before continuing.");
	});
}

function showState(state: InteractionState) {
	render("message" in state && state.message ? state.message : state.kind === "idle" ? "Player view is current." : "Checking the original attempt.", state);
}

async function loadChoices() {
	const current = ++listGeneration;
	picker = { kind: "loading" };
	render("Loading the campaign picker.");
	const request = { version: PROTOCOL_VERSION, command: { type: "campaign.list" } } as const;
	try {
		const response = await app.callServerTool({ name: "portents_campaign_list", arguments: {} });
		if (disposed || current !== listGeneration) return;
		const parsed = parseCommandResponseForRequest(request, response.structuredContent);
		if (parsed.result?.type !== "campaigns") throw new Error("Campaign list unavailable");
		const choices = parsed.result.campaigns
			.filter(({ id }) => validCampaignId(id))
			.map(({ id, name, system }) => ({ id, name, ...(system === undefined ? {} : { system }) }));
		picker = choices.length ? { kind: "ready", choices } : { kind: "empty" };
		render(overview ? "Player view is current." : "Select a campaign to open its player view.");
	} catch {
		if (disposed || current !== listGeneration) return;
		picker = { kind: "error" };
		render("Unable to load campaigns.");
	}
}

function choose(next: string) {
	if (disposed || (next === campaignId && overview)) return;
	if (session && "attempt" in session.state) {
		switchTarget = next;
		render();
		return;
	}
	void selectCampaign(next);
}

function applyBootstrap() {
	if (!bootstrap || !app.getHostCapabilities()?.serverTools) return;
	if (bootstrap.campaignId) {
		picker = undefined;
		listGeneration++;
		choose(bootstrap.campaignId);
	} else {
		void loadChoices();
	}
}

async function selectCampaign(next: string) {
	const current = ++generation;
	session?.setCampaign("");
	session = undefined;
	overview = undefined;
	viewUnavailable = false;
	refreshVisible = undefined;
	campaignId = next;
	render("Refreshing the authorized player view.");
	let readGeneration = 0;
	let reading = false;
	const refresh = async (id: string) => {
		const read = ++readGeneration;
		reading = true;
		try {
			const result = await bridge.execute({ version: PROTOCOL_VERSION, projection: "player", command: { type: "campaign.playerView", campaignId: id } });
			if (current !== generation || disposed || read !== readGeneration) throw new Error("Player view read was superseded");
			if (result.result?.type !== "player-view" || result.revision === undefined || result.revision < (session?.state.revision ?? 0))
				throw new Error("Player view unavailable");
			overview = campaignOverviewModel(result.result);
			viewUnavailable = false;
			return result.revision;
		} catch (error) {
			if (current === generation && read === readGeneration) {
				overview = undefined;
				viewUnavailable = true;
				render("Player view unavailable. Retry or choose another campaign.");
			}
			throw error;
		} finally {
			if (read === readGeneration) reading = false;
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
					if (current === generation) showState(state);
				},
			},
			next,
			revision,
		);
		session = selected;
		refreshVisible = async () => {
			if (reading || ["sending", "recovering", "abandoning"].includes(selected.state.kind)) return;
			try {
				selected.setRevision(await refresh(next));
				if (current === generation) showState(selected.state);
			} catch {
				if (current === generation) {
					overview = undefined;
					render("Player view unavailable. Try opening this campaign again.");
				}
			}
		};
		await selected.restore();
		if (current === generation) showState(selected.state);
	} catch {
		if (current === generation) render("Player view unavailable. Continue in an authorized native client.");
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
const refreshOnFocus = () => {
	void refreshVisible?.();
};
window.addEventListener("focus", refreshOnFocus);

app.onteardown = async () => {
	disposed = true;
	generation++;
	listGeneration++;
	window.removeEventListener("focus", refreshOnFocus);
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
