import { App } from "@modelcontextprotocol/ext-apps";
import { PROTOCOL_VERSION } from "@portents/client";
import { PlayerInteractionSession, type InteractionState } from "@portents/ui";
import { Button, Card, Status, UiProvider } from "@portents/ui/react";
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
		...(state.kind === "unconfirmed"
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

async function selectCampaign(next: string) {
	const current = ++generation;
	session?.setCampaign("");
	session = undefined;
	campaignId = next;
	render("Refreshing the authorized player view.");
	const refresh = async (id: string) => {
		const result = await bridge.execute({ version: PROTOCOL_VERSION, projection: "player", command: { type: "campaign.playerView", campaignId: id } });
		if (current !== generation || disposed || result.result?.type !== "player-view" || result.revision === undefined)
			throw new Error("Player view unavailable");
		return result.revision;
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
		await selected.restore();
		if (current === generation) showState(selected.state);
	} catch {
		if (current === generation) render("Player view unavailable. Continue in an authorized native client.");
	}
}

app.ontoolinput = ({ arguments: args }) => {
	if (!validCampaignId(args?.campaignId) || !args || Object.keys(args).some((key) => key !== "campaignId")) return;
	campaignId = args.campaignId;
	if (connected && app.getHostCapabilities()?.serverTools) void selectCampaign(campaignId);
};
app.onhostcontextchanged = (context) => {
	if (context.theme === "light" || context.theme === "dark") theme = context.theme;
	render();
};
app.onteardown = async () => {
	disposed = true;
	generation++;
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
			else if (campaignId) void selectCampaign(campaignId);
			else render("Waiting for a campaign.");
		},
		() => render("Host connection unavailable. Continue in an authorized native client."),
	);
}
