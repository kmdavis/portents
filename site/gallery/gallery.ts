import { createElement, useState } from "react";
import type { CSSProperties, FormEvent, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { PlayerInteractionSession } from "@portents/ui";
import type { CommandRequest, CommandResponse } from "@portents/client";
import type { PlayerViewRoll } from "@portents/client/protocol";
import { PROTOCOL_VERSION } from "@portents/client";
import { Button, CampaignPicker, CampaignOverview, Card, Field, RequestedRoll, Status, Typography } from "@portents/ui/react";
import { galleryRenderers, renderWithRenderer } from "./renderer-catalog.ts";
import type { PendingUiAttempt, UiBridge } from "@portents/ui";

const root = document.querySelector<HTMLElement>("#gallery-root")!;
type ComponentId =
	| "typography"
	| "theme-tokens"
	| "spacing"
	| "cards"
	| "buttons"
	| "status"
	| "form"
	| "bridge"
	| "campaign-picker"
	| "campaign-overview"
	| "requested-roll";
type ScenarioFactory = (stage: HTMLElement, scenario: string) => Runtime;
type Runtime = { dispose(): void };
const sections = ["Design system", "Gameplay", "Integration"];
const registry = new Map<ComponentId, { section: string; label: string; scenarios: Map<string, ScenarioFactory> }>();
const emptyRuntime: Runtime = { dispose() {} };
const defaultExpanded = new Set([
	...sections,
	...["typography", "theme-tokens", "spacing", "cards", "buttons", "status", "form", "bridge", "campaign-picker", "campaign-overview", "requested-roll"],
]);
let expandedPreferences: Set<string> | undefined;
let hasStoredExpansionState = false;
function readExpandedPreferences(): Set<string> {
	if (expandedPreferences) return expandedPreferences;
	try {
		const stored = localStorage.getItem("gallery-expanded-sections");
		hasStoredExpansionState = stored !== null;
		const values: unknown = stored ? JSON.parse(stored) : [...defaultExpanded];
		expandedPreferences = new Set(Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : defaultExpanded);
	} catch {
		hasStoredExpansionState = false;
		expandedPreferences = new Set(defaultExpanded);
	}
	return expandedPreferences;
}
function setExpandedPreference(id: string, expanded: boolean): void {
	const preferences = readExpandedPreferences();
	hasStoredExpansionState = true;
	if (expanded) preferences.add(id);
	else preferences.delete(id);
	try {
		localStorage.setItem("gallery-expanded-sections", JSON.stringify([...preferences]));
	} catch {
		/* Navigation remains available for this page session. */
	}
}
const allowed = (id: ComponentId, section: string, label: string, scenarios: Record<string, ScenarioFactory>) =>
	registry.set(id, { section, label, scenarios: new Map(Object.entries(scenarios)) });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	return node;
}
let selectedRenderer = "portents";
const liveReactRenderers = new Set<() => void>();
function createReactRenderer(host: HTMLElement) {
	host.classList.add("portents-ui");
	host.dataset.theme = host.closest<HTMLElement>(".gallery-stage")?.dataset.theme ?? "light";
	const reactRoot = createRoot(host);
	let content: ReactNode;
	const refresh = () => reactRoot.render(renderWithRenderer(selectedRenderer, host.dataset.theme ?? "light", content));
	liveReactRenderers.add(refresh);
	return {
		render(node: ReactNode) {
			content = node;
			refresh();
		},
		destroy() {
			liveReactRenderers.delete(refresh);
			reactRoot.unmount();
		},
	};
}
function reactScenario(stage: HTMLElement, render: () => ReactNode): Runtime {
	const host = el("div");
	stage.append(host);
	const renderer = createReactRenderer(host);
	renderer.render(render());
	return {
		dispose: () => {
			renderer.destroy();
			host.remove();
		},
	};
}
function mountSimpleStatus(stage: HTMLElement, message: string, kind: "info" | "success" | "warning" | "error" | "loading" = "info", stale = false): Runtime {
	return reactScenario(stage, () => createElement(Status, { message, kind, stale }));
}
function mountCardScenario(stage: HTMLElement, empty = false): Runtime {
	return reactScenario(stage, () =>
		createElement(Card, {
			title: empty ? "No cards yet" : "Production card",
			body: empty ? "The empty state is ready for the next action." : "This is the shared @portents/ui card primitive.",
			state: empty ? "empty" : "normal",
		}),
	);
}
function mountButtons(stage: HTMLElement, variant: string): Runtime {
	const Controller = () => {
		const [selected, setSelected] = useState(false);
		return createElement(
			"div",
			null,
			createElement(Button, {
				label: variant === "keyboard" ? "Keyboard action" : "Continue",
				disabled: variant === "disabled",
				busy: variant === "busy",
				onPress: () => setSelected(true),
			}),
			createElement(Status, {
				message: selected ? "Action selected" : variant === "busy" ? "Working…" : variant === "disabled" ? "Unavailable" : "Ready",
				kind: selected ? "success" : variant === "disabled" ? "warning" : "info",
			}),
		);
	};
	return reactScenario(stage, () => createElement(Controller));
}
function mountForm(stage: HTMLElement, variant: string): Runtime {
	const FormScenario = () => {
		const [value, setValue] = useState(variant === "empty" || variant === "keyboard" ? "" : "Mara");
		const [submitted, setSubmitted] = useState(false);
		const [invalid, setInvalid] = useState(variant === "invalid");
		const [validationMessage, setValidationMessage] = useState("Enter a valid character name.");
		const submitting = variant === "submitting" || (submitted && !!value.trim());
		return createElement(
			"form",
			{
				noValidate: true,
				onSubmit: (event: FormEvent) => {
					event.preventDefault();
					if (!value.trim()) {
						setValidationMessage("Enter a character name before saving.");
						setInvalid(true);
					} else {
						setInvalid(false);
						setSubmitted(true);
					}
				},
			},
			createElement(Field, {
				label: "Character name",
				name: "character-name",
				value,
				error: invalid ? validationMessage : undefined,
				disabled: submitting,
				onChange: (next: string) => {
					setValue(next);
					if (next.trim()) setInvalid(false);
				},
			}),
			createElement(Button, { label: submitting ? "Saving" : "Save character", type: "submit", busy: submitting }),
			invalid
				? createElement(Status, { message: validationMessage, kind: "error" })
				: submitting
					? createElement(Status, { message: "Saving character…", kind: "loading" })
					: null,
		);
	};
	return reactScenario(stage, () => createElement(FormScenario));
}
function sampleTokens(stage: HTMLElement): Runtime {
	const rows = [
		["Foreground", "foreground"],
		["Background", "background"],
		["Border", "border"],
		["Accent", "accent"],
		["Success", "success"],
		["Warning", "warning"],
		["Error", "error"],
	] as const;
	return reactScenario(stage, () =>
		createElement(
			"div",
			null,
			...rows.map(([label, token]) =>
				createElement(
					"span",
					{ className: "gallery-swatch", key: token },
					createElement("i", { style: { "--swatch": `var(--portents-ui-${token})` } as CSSProperties }),
					`${label} · semantic token`,
				),
			),
			createElement(
				"p",
				{ className: "portents-ui__body" },
				"Token examples inherit the production UI theme; use high-contrast preset to review contrast treatment.",
			),
		),
	);
}
function sampleSpacing(stage: HTMLElement): Runtime {
	return reactScenario(stage, () =>
		createElement(
			"div",
			null,
			...[
				["Tight", ".5rem"],
				["Default", ".75rem"],
				["Comfortable", "1.5rem"],
				["Spacious", "2rem"],
			].map(([label, size]) =>
				createElement(
					"p",
					{
						key: label,
						style: { padding: size, border: "1px solid var(--portents-ui-border)" } as CSSProperties,
					},
					`${label} spacing · ${size}`,
				),
			),
		),
	);
}

const exampleCampaigns = [
	{ id: "port-side", name: "Harbor", system: "Generic" },
	{ id: "river-side", name: "Harbor", system: "Generic" },
] as const;

function GalleryCampaignPicker({ scenario }: { readonly scenario: "ready" | "loading" | "empty" | "error" }) {
	const [selected, select] = useState<string>();
	const [state, setState] = useState(scenario);
	return createElement(CampaignPicker, {
		state: state === "ready" ? { kind: "ready", choices: exampleCampaigns } : { kind: state },
		selectedId: selected,
		onChoose: select,
		onRetry: () => setState("ready"),
	});
}

allowed("campaign-picker", "Gameplay", "Campaign picker", {
	normal: (stage) => reactScenario(stage, () => createElement(GalleryCampaignPicker, { scenario: "ready" })),
	loading: (stage) => reactScenario(stage, () => createElement(GalleryCampaignPicker, { scenario: "loading" })),
	empty: (stage) => reactScenario(stage, () => createElement(GalleryCampaignPicker, { scenario: "empty" })),
	error: (stage) => reactScenario(stage, () => createElement(GalleryCampaignPicker, { scenario: "error" })),
});
allowed("campaign-overview", "Gameplay", "Campaign overview", {
	normal: (stage) =>
		reactScenario(stage, () =>
			createElement(CampaignOverview, {
				model: {
					name: "Harbor",
					system: "Generic",
					scene: { summary: "The lighthouse bell rings as the ferry docks.", location: "East pier" },
					resources: [{ id: "public-notice", kind: "notice", name: "Ferry hours" }],
				},
			}),
		),
	empty: (stage) => reactScenario(stage, () => createElement(CampaignOverview, { model: { name: "Harbor", system: "Generic", resources: [] } })),
});
allowed("typography", "Design system", "Typography", {
	normal: (stage) =>
		reactScenario(stage, () =>
			createElement(Typography, {
				title: "Typography samples",
				body: "Body text for a tabletop game, with a readable measure and line height.",
				label: "Form label",
				code: "1d20 + 5",
			}),
		),
});
allowed("theme-tokens", "Design system", "Theme tokens", {
	normal: (stage) => {
		const card = mountCardScenario(stage);
		const tokens = sampleTokens(stage);
		return {
			dispose() {
				tokens.dispose();
				card.dispose();
			},
		};
	},
});
allowed("spacing", "Design system", "Spacing", {
	normal: (stage) => {
		const card = mountCardScenario(stage);
		const samples = sampleSpacing(stage);
		return {
			dispose() {
				samples.dispose();
				card.dispose();
			},
		};
	},
});
allowed("cards", "Design system", "Cards", { normal: (stage) => mountCardScenario(stage), empty: (stage) => mountCardScenario(stage, true) });
allowed("buttons", "Design system", "Buttons", {
	normal: (stage) => mountButtons(stage, "normal"),
	disabled: (stage) => mountButtons(stage, "disabled"),
	busy: (stage) => mountButtons(stage, "busy"),
	keyboard: (stage) => mountButtons(stage, "keyboard"),
});
allowed("status", "Design system", "Status", {
	normal: (stage) => mountSimpleStatus(stage, "Ready", "success"),
	loading: (stage) => mountSimpleStatus(stage, "Loading…", "loading"),
	error: (stage) => mountSimpleStatus(stage, "The request is unavailable.", "error"),
	stale: (stage) => mountSimpleStatus(stage, "This view is a snapshot and may be stale.", "warning", true),
	retry: (stage) => mountSimpleStatus(stage, "Read failed · retry is available.", "info"),
});
allowed("form", "Design system", "Form", {
	empty: (stage) => mountForm(stage, "empty"),
	invalid: (stage) => mountForm(stage, "invalid"),
	submitting: (stage) => mountForm(stage, "submitting"),
	keyboard: (stage) => mountForm(stage, "keyboard"),
});

function createMockBridge(getMode: () => string, onRequest: (request: CommandRequest) => void, isAlive: () => boolean, delay: () => Promise<void>) {
	let attempt: PendingUiAttempt | undefined;
	let calls = 0;
	let commits = 0;
	const appliedKeys = new Set<string>();

	const bridge: UiBridge = {
		resourceId: "gallery:synthetic-portents",
		async loadAttempt(campaignId) {
			return attempt?.campaignId === campaignId ? attempt : undefined;
		},
		async saveAttempt(next) {
			if (getMode() === "no-storage") return false;
			attempt = next;
			return true;
		},
		async clearAttempt(campaignId, key) {
			if (attempt?.campaignId === campaignId && (key === undefined || attempt.request.idempotencyKey === key)) attempt = undefined;
		},
		async execute(request: CommandRequest): Promise<CommandResponse> {
			calls++;
			const mode = getMode();
			onRequest(request);
			if (mode === "delay") await delay();
			if (!isAlive()) return { version: PROTOCOL_VERSION, result: { type: "empty" }, revision: 2 };
			if (mode === "precommit-loss" && calls === 1) throw new Error("Synthetic connection lost before commit.");
			if (mode === "unavailable") return { version: PROTOCOL_VERSION, error: { code: "UNAUTHORIZED", message: "Unavailable in this synthetic fixture." } };
			const key = request.idempotencyKey ?? "";
			if (!appliedKeys.has(key)) {
				appliedKeys.add(key);
				commits++;
			}
			if (mode === "postcommit-loss" && calls === 1) throw new Error("Synthetic reply lost after commit.");
			return { version: PROTOCOL_VERSION, result: { type: "empty" }, revision: 2 };
		},
		get calls() {
			return calls;
		},
		get commits() {
			return commits;
		},
	};
	return {
		bridge,
		get calls() {
			return calls;
		},
		get commits() {
			return commits;
		},
	};
}
const exampleRequest = { status: "pending", requestId: "bridge-check", expression: "1d20+5", reason: "Cross the slippery bridge", dc: 14 } as const;
const exampleResult = {
	...exampleRequest,
	status: "completed",
	result: { lines: ["1d20+5 = 17"], totals: [17], ledger: [{ id: "r-1", kind: "roll" }] },
} as const;

function mountRequestedRoll(stage: HTMLElement, scenario: string): Runtime {
	const host = el("div");
	stage.append(host);
	const renderer = createReactRenderer(host);
	let alive = true;
	let roll: PlayerViewRoll | undefined = scenario === "pending" ? exampleRequest : scenario === "completed" ? exampleResult : undefined;
	let feedback = "";
	const mock = createMockBridge(
		() => "connected",
		() => {},
		() => alive,
		async () => {},
	);
	const bridge: UiBridge = {
		...mock.bridge,
		async execute(request) {
			const response = await mock.bridge.execute(request);
			if (!alive || response.error) return response;
			switch (request.command.type) {
				case "campaign.roll.resolve":
					roll = exampleResult;
					return { ...response, result: { type: "redacted" } };
				case "campaign.roll.decline":
					feedback = "Roll declined.";
					break;
				case "campaign.roll.acknowledge":
					feedback = "Result acknowledged.";
					break;
			}
			roll = undefined;
			return response;
		},
	};
	const interaction = new PlayerInteractionSession(
		{ bridge, createKey: () => `gallery-roll-${mock.calls + 1}`, onRefresh: async () => 2, onState: render },
		"synthetic-campaign",
		1,
	);
	function render() {
		if (!alive) return;
		renderer.render(
			createElement(
				"div",
				null,
				createElement(RequestedRoll, {
					...(roll ? { roll } : {}),
					disabled: interaction.state.kind !== "idle",
					onAction: (action) => {
						if (!roll || !alive || interaction.state.kind !== "idle") return;
						void interaction.submit({ type: `campaign.roll.${action}`, campaignId: "synthetic-campaign", requestId: roll.requestId }).catch(() => render());
					},
				}),
				feedback ? createElement(Status, { message: feedback }) : null,
			),
		);
	}
	render();
	return {
		dispose() {
			alive = false;
			interaction.setCampaign("");
			renderer.destroy();
		},
	};
}

allowed("requested-roll", "Gameplay", "Requested roll", {
	pending: (stage) => mountRequestedRoll(stage, "pending"),
	completed: (stage) => mountRequestedRoll(stage, "completed"),
	empty: (stage) => mountRequestedRoll(stage, "empty"),
});

function mountBridge(stage: HTMLElement, scenario: string): Runtime {
	let alive = true;
	const delayed: { handle: ReturnType<typeof setTimeout>; resolve: () => void }[] = [];
	const delay = (): Promise<void> => {
		const deferred = Promise.withResolvers<void>();
		const pending = {
			handle: setTimeout(() => {
				delayed.splice(delayed.indexOf(pending), 1);
				deferred.resolve();
			}, 800),
			resolve: deferred.resolve,
		};
		delayed.push(pending);
		return deferred.promise;
	};
	let mode =
		scenario === "disconnected"
			? "precommit-loss"
			: scenario === "unavailable"
				? "unavailable"
				: scenario === "recoverable"
					? "postcommit-loss"
					: scenario === "initializing"
						? "delay"
						: scenario === "no-storage"
							? "no-storage"
							: "success";
	let mounted: { destroy(): void }[] = [];
	const statusRoot = el("div");
	stage.append(statusRoot);
	const statusRenderer = createReactRenderer(statusRoot);
	const actions = el("div");
	actions.className = "gallery-controls";
	stage.append(actions);
	const details = el("p");
	details.setAttribute("aria-live", "polite");
	stage.append(details);
	const requestLog = el("pre", "[]");
	requestLog.dataset.testid = "mock-request-envelopes";
	requestLog.setAttribute("aria-label", "Canonical synthetic request envelopes");
	stage.append(requestLog);
	const requests: CommandRequest[] = [];
	const metrics = el("p", "Attempts: 0 · committed effects: 0");
	metrics.dataset.testid = "mock-metrics";
	stage.append(metrics);
	const statuses: Record<string, string> = {
		connected: "Connected · synthetic bridge",
		disconnected: "Disconnected · action delivery can be recovered",
		initializing: "Initializing · response is delayed",
		unavailable: "Bridge unavailable · no command sent",
		stale: "Stale view · refresh before another action",
		recoverable: "Action delivery is unconfirmed",
		"no-storage": "Checkpoint storage unavailable",
		"no-fullscreen": "Inline display · fullscreen capability unavailable",
	};
	let statusModel = {
		message: statuses[scenario] ?? "Connected · synthetic bridge",
		kind: scenario === "unavailable" ? ("warning" as const) : ("info" as const),
	};
	const renderStatus = () => statusRenderer.render(createElement(Status, statusModel));
	renderStatus();
	mounted.push({ destroy: () => statusRenderer.destroy() });
	const stateControlDisposers = new Map<string, () => void>();
	const bridgeHolder = createMockBridge(
		() => mode,
		(request) => {
			if (!alive) return;
			requests.push(structuredClone(request));
			requestLog.textContent = JSON.stringify(requests, null, 2);
			details.textContent = `Dispatch ${requests.length} · ${request.command.type}`;
		},
		() => alive,
		delay,
	);
	let keyCounter = 0;
	let session!: PlayerInteractionSession;
	session = new PlayerInteractionSession(
		{
			bridge: bridgeHolder.bridge,
			onRefresh: async () => 2,
			createKey: () => `gallery-attempt-${++keyCounter}`,
			onState: (state) => {
				if (!alive) return;
				const text =
					state.kind === "unconfirmed"
						? "Delivery is unconfirmed · recover exact saved action."
						: state.kind === "sending"
							? "Sending synthetic action…"
							: state.kind === "idle"
								? "Reconciled · ready for a new explicit action."
								: state.message;
				const checkpointNotice = session.checkpointSupported === false ? " · Attempt storage unavailable; recovery lasts only for this mount." : "";
				statusModel = {
					message: `${text ?? "Bridge unavailable"}${checkpointNotice}`,
					kind: state.kind === "unconfirmed" || state.kind === "unresolved" ? "warning" : state.kind === "idle" ? "success" : "info",
				};
				renderStatus();
				metrics.textContent = `Attempts: ${bridgeHolder.calls} · committed effects: ${bridgeHolder.commits}`;
				clearStateActions();
				if (state.kind === "unconfirmed") {
					showRecovery();
					showAbandon();
				}
				if (state.kind === "unresolved") showAbandon();
				if (state.kind === "abandoned" && !state.reconciled) showReconcile();
				if (state.kind === "abandoned" && state.reconciled) showDiscard();
				if (state.kind === "invalid-attempt") showDiscard();
				if (state.kind === "reconciliation-required") showReconcile();
			},
		},
		"synthetic-campaign",
		1,
	);
	const addAction = (label: string, handler: () => void | Promise<void>) => {
		const holder = el("div");
		actions.append(holder);
		const renderer = createReactRenderer(holder);
		renderer.render(
			createElement(Button, {
				label,
				onPress: () => {
					void handler();
				},
			}),
		);
		mounted.push({ destroy: () => renderer.destroy() });
	};
	const addStateAction = (key: string, label: string, handler: () => void | Promise<void>) => {
		const holder = el("div");
		holder.dataset.stateAction = key;
		actions.append(holder);
		const renderer = createReactRenderer(holder);
		renderer.render(
			createElement(Button, {
				label,
				onPress: () => {
					void handler();
				},
			}),
		);
		stateControlDisposers.set(key, () => {
			renderer.destroy();
			holder.remove();
		});
	};
	const clearStateActions = () => {
		for (const dispose of stateControlDisposers.values()) dispose();
		stateControlDisposers.clear();
	};
	const showRecovery = () =>
		addStateAction("recover", "Recover exact action", async () => {
			try {
				await session.recover();
			} catch {
				/* Session publishes the safe unconfirmed state. */
			}
		});
	const showAbandon = () =>
		addStateAction("abandon", "Abandon recovery", async () => {
			await session.abandon();
		});
	const showReconcile = () =>
		addStateAction("reconcile", "Refresh and reconcile", async () => {
			await session.reconcile();
		});
	const showDiscard = () =>
		addStateAction("discard", "Discard checkpoint", async () => {
			await session.discard();
		});
	const selectLabel = el("label", "Simulated delivery mode ");
	const select = el("select");
	select.setAttribute("aria-label", "Simulated delivery mode");
	for (const [value, label] of [
		["success", "Success"],
		["precommit-loss", "Loss before commit"],
		["postcommit-loss", "Reply lost after commit"],
		["unavailable", "Unavailable"],
		["delay", "Delayed response"],
		["no-storage", "No checkpoint storage"],
	]) {
		const option = el("option", label);
		option.value = value;
		option.selected = mode === value;
		select.append(option);
	}
	select.addEventListener("change", () => {
		mode = select.value;
	});
	selectLabel.append(select);
	actions.append(selectLabel);
	addAction("Reconnect and reconcile", async () => {
		await session.restore();
	});
	addAction("Acknowledge synthetic roll", async () => {
		try {
			await session.submit({ type: "campaign.roll.acknowledge", campaignId: "synthetic-campaign", requestId: "synthetic-roll-1" });
		} catch {
			/* Expected for simulated transport loss. */
		}
	});
	return {
		dispose() {
			alive = false;
			for (const pending of delayed) {
				clearTimeout(pending.handle);
				pending.resolve();
			}
			delayed.length = 0;
			for (const item of mounted) item.destroy();
			clearStateActions();
			session.setCampaign("disposed-campaign");
			statusRoot.remove();
			actions.remove();
			details.remove();
			requestLog.remove();
			metrics.remove();
		},
	};
}
allowed(
	"bridge",
	"Integration",
	"Mock bridge",
	Object.fromEntries(
		["connected", "disconnected", "initializing", "unavailable", "stale", "recoverable", "no-storage", "no-fullscreen"].map((scenario) => [
			scenario,
			(stage: HTMLElement) => mountBridge(stage, scenario),
		]),
	),
);

function parseLocation() {
	const hash = location.hash.slice(1);
	const [route, query = ""] = hash.split("?");
	const [componentId, scenarioId] = route.split("/");
	const params = new URLSearchParams(query);
	const themes = ["system", "light", "dark", "contrast"];
	const viewports = ["fluid", "320", "768", "1280"];
	const directions = ["ltr", "rtl"];
	const motions = ["system", "reduce"];
	const rawTheme = params.get("theme") ?? "system";
	const rawViewport = params.get("viewport") ?? "fluid";
	const rawDirection = params.get("direction") ?? "ltr";
	const rawMotion = params.get("motion") ?? "system";
	const preview = params.get("preview") === "1";
	return {
		componentId,
		scenarioId,
		theme: themes.includes(rawTheme) ? rawTheme : "system",
		viewport: viewports.includes(rawViewport) ? rawViewport : "fluid",
		direction: directions.includes(rawDirection) ? rawDirection : "ltr",
		motion: motions.includes(rawMotion) ? rawMotion : "system",
		preview,
		invalid: !themes.includes(rawTheme) || !viewports.includes(rawViewport) || !directions.includes(rawDirection) || !motions.includes(rawMotion),
	};
}
function writeUrl(componentId: string, scenarioId: string, next: Partial<ReturnType<typeof parseLocation>>) {
	const current = parseLocation();
	const value = { ...current, ...next };
	const params = new URLSearchParams({ theme: value.theme, viewport: value.viewport, direction: value.direction, motion: value.motion });
	if (value.preview) params.set("preview", "1");
	location.hash = `#${componentId}/${scenarioId}?${params}`;
}
let active: Runtime | undefined;
let mediaListener: (() => void) | undefined;
function render() {
	active?.dispose();
	active = undefined;
	if (mediaListener) window.matchMedia("(prefers-color-scheme: dark)").removeEventListener("change", mediaListener);
	const state = parseLocation();
	const systemDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
	const actualTheme = state.theme === "system" ? (systemDark ? "dark" : "light") : state.theme;
	document.body.dataset.theme = actualTheme;
	document.body.dataset.motion = state.motion;
	document.body.classList.toggle("gallery-preview-only", state.preview);
	root.replaceChildren();
	const componentId = state.componentId as ComponentId | undefined;
	if (!componentId) {
		root.append(el("h1", "Component gallery"));
		const layout = el("div");
		layout.className = "gallery-layout";
		const nav = el("nav");
		nav.className = "gallery-nav";
		nav.setAttribute("aria-label", "Gallery sections");
		const expanded = readExpandedPreferences();
		for (const section of sections) {
			const group = el("details");
			group.open = expanded.has(section);
			group.addEventListener("toggle", () => {
				setExpandedPreference(section, group.open);
			});
			const summary = el("summary", section);
			group.append(summary);
			for (const [id, item] of registry) {
				if (item.section !== section) continue;
				const componentLink = el("a", item.label);
				componentLink.href = `#${id}/${item.scenarios.keys().next().value}?theme=${state.theme}&viewport=${state.viewport}&direction=${state.direction}&motion=${state.motion}`;
				group.append(componentLink);
				const nested = el("details");
				nested.className = "gallery-nav__component";
				nested.open = expanded.has(id);
				nested.addEventListener("toggle", () => {
					setExpandedPreference(id, nested.open);
				});
				const nestedSummary = el("summary", `${item.label} scenarios`);
				nested.append(nestedSummary);
				for (const scenario of item.scenarios.keys()) {
					const link = el("a", scenario);
					link.setAttribute("aria-label", `${id}/${scenario}`);
					link.href = `#${id}/${scenario}?theme=${state.theme}&viewport=${state.viewport}&direction=${state.direction}&motion=${state.motion}`;
					nested.append(link);
				}
				group.append(nested);
			}
			nav.append(group);
		}
		const panel = el("section");
		panel.className = "gallery-panel";
		panel.append(
			el("h2", "Design system"),
			el("p", "Production @portents/ui typography, semantic tokens, spacing, cards, labeled forms, buttons and feedback."),
		);
		layout.append(nav, panel);
		root.append(layout);
		if (state.invalid) root.prepend(el("p", "Unsupported preset; using a supported default."));
		return;
	}
	const item = registry.get(componentId);
	const scenarioId = state.scenarioId;
	const factory = scenarioId ? item?.scenarios.get(scenarioId) : undefined;
	if (!item || !factory) {
		const back = el("a", "← Gallery index");
		back.href = `#?theme=${state.theme}&viewport=${state.viewport}&direction=${state.direction}&motion=${state.motion}`;
		root.append(el("h1", "Scenario not found"), back);
		return;
	}
	const params = new URLSearchParams({ theme: state.theme, viewport: state.viewport, direction: state.direction, motion: state.motion });
	const back = el("a", state.preview ? "← Return to gallery" : "← Gallery index");
	back.href = `#?${params}`;
	const heading = el("h1", `${item.label} · ${scenarioId}`);
	const controls = el("div");
	controls.className = "gallery-controls";
	const addSelect = (name: string, values: string[], selected: string, key: "theme" | "viewport" | "direction" | "motion") => {
		const label = el("label", `${name} `);
		const select = el("select");
		select.setAttribute("aria-label", name);
		for (const value of values) {
			const option = el("option", value);
			option.value = value;
			option.selected = value === selected;
			select.append(option);
		}
		select.addEventListener("change", () => writeUrl(componentId, scenarioId, { [key]: select.value }));
		label.append(select);
		controls.append(label);
	};
	const rendererLabel = el("label", "Renderer ");
	const rendererSelect = el("select");
	rendererSelect.setAttribute("aria-label", "Renderer");
	for (const { id, label } of galleryRenderers) {
		const option = el("option", label);
		option.value = id;
		option.selected = id === selectedRenderer;
		rendererSelect.append(option);
	}
	rendererSelect.addEventListener("change", () => {
		selectedRenderer = galleryRenderers.some(({ id }) => id === rendererSelect.value) ? rendererSelect.value : "portents";
		for (const refresh of liveReactRenderers) refresh();
	});
	rendererLabel.append(rendererSelect);
	controls.append(rendererLabel);
	addSelect("Theme", ["system", "light", "dark", "contrast"], state.theme, "theme");
	addSelect("Viewport", ["fluid", "320", "768", "1280"], state.viewport, "viewport");
	addSelect("Direction", ["ltr", "rtl"], state.direction, "direction");
	addSelect("Motion", ["system", "reduce"], state.motion, "motion");
	const reset = el("button", "Reset scenario");
	reset.type = "button";
	reset.addEventListener("click", () => {
		active?.dispose();
		active = factory(stage, scenarioId);
	});
	const notice = el(
		"p",
		state.invalid ? "Unsupported preset; using a supported default." : "Synthetic fixtures · simulated bridge; not real-host verification",
	);
	notice.className = "gallery-notice";
	const scenarioNav = el("nav");
	scenarioNav.setAttribute("aria-label", "Available scenarios");
	for (const name of item.scenarios.keys()) {
		const link = el("a", name);
		link.href = `#${componentId}/${name}?theme=${state.theme}&viewport=${state.viewport}&direction=${state.direction}&motion=${state.motion}`;
		scenarioNav.append(link);
	}
	const stage = el("section");
	stage.className = "gallery-stage portents-ui";
	stage.dir = state.direction;
	stage.dataset.theme = actualTheme;
	if (state.viewport !== "fluid") stage.style.setProperty("--preview-width", `${state.viewport}px`);
	if (state.preview) {
		document.body.classList.add("gallery-preview-only");
		root.append(back, heading, stage);
	} else {
		document.body.classList.remove("gallery-preview-only");
		const preview = el("a", "Open preview-only mode");
		preview.href = `#${componentId}/${scenarioId}?${new URLSearchParams({ theme: state.theme, viewport: state.viewport, direction: state.direction, motion: state.motion, preview: "1" })}`;
		preview.setAttribute("aria-label", "Open isolated preview-only mode");
		const nav = el("nav");
		nav.className = "gallery-nav";
		nav.setAttribute("aria-label", "Gallery sections");
		for (const section of sections) {
			const group = el("details");
			const expanded = readExpandedPreferences();
			group.open = hasStoredExpansionState ? expanded.has(section) || section === item.section : section === item.section;
			group.addEventListener("toggle", () => setExpandedPreference(section, group.open));
			group.append(el("summary", section));
			for (const [id, entry] of registry) {
				if (entry.section !== section) continue;
				const link = el("a", entry.label);
				link.href = `#${id}/${entry.scenarios.keys().next().value}?theme=${state.theme}&viewport=${state.viewport}&direction=${state.direction}&motion=${state.motion}`;
				group.append(link);
				const nested = el("details");
				nested.className = "gallery-nav__component";
				const expanded = readExpandedPreferences();
				nested.open = hasStoredExpansionState ? expanded.has(id) || id === componentId : id === componentId;
				nested.addEventListener("toggle", () => setExpandedPreference(id, nested.open));
				nested.append(el("summary", `${entry.label} scenarios`));
				for (const name of entry.scenarios.keys()) {
					const scenarioLink = el("a", name);
					scenarioLink.href = `#${id}/${name}?theme=${state.theme}&viewport=${state.viewport}&direction=${state.direction}&motion=${state.motion}`;
					if (id === componentId && name === scenarioId) {
						scenarioLink.setAttribute("aria-current", "page");
						scenarioLink.setAttribute("aria-label", `${id}/${name}`);
					}
					nested.append(scenarioLink);
				}
				group.append(nested);
			}
			nav.append(group);
		}
		const content = el("section");
		content.className = "gallery-panel";
		content.append(back, preview, heading, controls, reset, notice, scenarioNav, stage);
		const layout = el("div");
		layout.className = "gallery-layout";
		layout.append(nav, content);
		root.append(layout);
	}
	active = factory(stage, scenarioId);
	document.body.classList.toggle("gallery-preview-only", state.preview);
	if (state.theme === "system") {
		mediaListener = () => {
			const theme = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
			document.body.dataset.theme = theme;
			stage.dataset.theme = theme;
			for (const scope of stage.querySelectorAll<HTMLElement>(".portents-ui")) scope.dataset.theme = theme;
			for (const refresh of liveReactRenderers) refresh();
		};
		window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", mediaListener);
	}
}
window.addEventListener("hashchange", render);
render();
