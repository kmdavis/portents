import { useEffect, useMemo, useState } from "react";
import type { RendererId, RollPanelModel, ThemePreset, ViewportPreset } from "../shared/model.ts";
import { RendererExperimentController } from "../shared/controller.ts";
import { SyntheticBridge, type DeliveryMode } from "./mock-bridge.ts";
import "./debug.ts";
import { RollPanel } from "./RollPanel.tsx";
import { getRendererPrimitives, PrimitiveProvider } from "@renderer/primitives";

const renderers: readonly { value: RendererId; label: string }[] = [
	{ value: "portents-react-dom", label: "Portents React DOM" },
	{ value: "openai-apps-sdk-ui", label: "OpenAI Apps SDK UI" },
	{ value: "neutral-react", label: "Neutral React primitives" },
];
const themes: readonly ThemePreset[] = ["system", "light", "dark", "contrast"];
const viewports: readonly ViewportPreset[] = ["fluid", "320", "768", "1280"];
function readUrl() {
	const params = new URLSearchParams(location.search);
	const selected = renderers.some((item) => item.value === params.get("renderer")) ? params.get("renderer") as RendererId : "portents-react-dom";
	const renderer = __RF_RENDERER_BUILD__ === "selector" ? selected : __RF_RENDERER_BUILD__;
	const theme = themes.includes(params.get("theme") as ThemePreset) ? params.get("theme") as ThemePreset : "system";
	const viewport = viewports.includes(params.get("viewport") as ViewportPreset) ? params.get("viewport") as ViewportPreset : "fluid";
	const scenario = params.get("scenario") === "status" ? "status" : "roll";
	const unsupported = [
		params.get("renderer") && !renderers.some((item) => item.value === params.get("renderer")) ? "renderer" : "",
		__RF_RENDERER_BUILD__ !== "selector" && params.get("renderer") && params.get("renderer") !== __RF_RENDERER_BUILD__ ? "renderer for this isolated build" : "",
		params.get("theme") && !themes.includes(params.get("theme") as ThemePreset) ? "theme" : "",
		params.get("viewport") && !viewports.includes(params.get("viewport") as ViewportPreset) ? "viewport" : "",
		params.get("scenario") && !["roll", "status"].includes(params.get("scenario")!) ? "scenario" : ""].filter(Boolean);
	return { renderer, theme, viewport, scenario, warning: unsupported.length ? `Unsupported URL preset: ${unsupported.join(", ")}; default values were selected.` : "" };
}
const initial = readUrl();
const bridge = new SyntheticBridge();
const controller = new RendererExperimentController({ bridge, campaignId: "synthetic-campaign-1", revision: 7 });
controller.setRenderer(initial.renderer);
window.__rendererExperiment = { bridge, controller };

export function App() {
	const [model, setModel] = useState<RollPanelModel>(controller.model);
	const [deliveryMode, setDeliveryMode] = useState<DeliveryMode>("normal");
	const [scenario, setScenario] = useState(initial.scenario);
	const [urlWarning, setUrlWarning] = useState(initial.warning);
	useEffect(() => controller.subscribe(setModel), []);
	useEffect(() => {
		controller.setRenderer(initial.renderer); controller.setTheme(initial.theme); controller.setViewport(initial.viewport);
	}, []);
	useEffect(() => {
		const update = () => {
			const next = readUrl();
			controller.setRenderer(next.renderer); controller.setTheme(next.theme); controller.setViewport(next.viewport);
			setScenario(next.scenario); setUrlWarning(next.warning);
		};
		addEventListener("popstate", update);
		return () => removeEventListener("popstate", update);
	}, []);
	const primitives = useMemo(() => getRendererPrimitives(model.renderer), [model.renderer]);
	function updateUrl(patch: Partial<{ renderer: RendererId; theme: ThemePreset; viewport: ViewportPreset; scenario: string }>) {
		const params = new URLSearchParams(location.search);
		params.set("renderer", patch.renderer ?? model.renderer);
		params.set("theme", patch.theme ?? model.theme);
		params.set("viewport", patch.viewport ?? model.viewport);
		params.set("scenario", patch.scenario ?? scenario);
		history.replaceState(null, "", `${location.pathname}?${params.toString()}`);
	}
	return <div className="rf-app" data-theme={model.theme} data-renderer={model.renderer}>
		<header className="rf-toolbar">
			<label>Renderer<select aria-label="Renderer" value={model.renderer} disabled={__RF_RENDERER_BUILD__ !== "selector"} onChange={(event) => { const value = event.currentTarget.value as RendererId; controller.setRenderer(value); updateUrl({ renderer: value }); }}>
				{renderers.filter((item) => __RF_RENDERER_BUILD__ === "selector" || item.value === __RF_RENDERER_BUILD__).map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
			</select></label>
			<label>Theme<select aria-label="Theme" value={model.theme} onChange={(event) => { const value = event.currentTarget.value as ThemePreset; controller.setTheme(value); updateUrl({ theme: value }); }}>
				{themes.map((value) => <option key={value}>{value}</option>)}
			</select></label>
			<label>Viewport<select aria-label="Viewport" value={model.viewport} onChange={(event) => { const value = event.currentTarget.value as ViewportPreset; controller.setViewport(value); updateUrl({ viewport: value }); }}>
				{viewports.map((value) => <option key={value}>{value}</option>)}
			</select></label>
			<label>Scenario<select aria-label="Scenario" value={scenario} onChange={(event) => { setScenario(event.currentTarget.value as "roll" | "status"); updateUrl({ scenario: event.currentTarget.value }); }}>
				<option value="roll">Requested roll</option><option value="status">Synthetic status editing</option>
			</select></label>
			<button type="button" onClick={() => { controller.resetScenario(); bridge.releaseDelayedResponse(); bridge.mode = "normal"; setDeliveryMode("normal"); }}>Reset scenario</button>
		</header>
		<p className="rf-provenance">Synthetic fixtures · simulated bridge; not real-host verification. Renderer switching preserves the shared controller and in-flight request.</p>
		<p className="rf-provenance">The published Apps SDK stylesheet references KaTeX fonts at cdn.openai.com. This CSP intentionally blocks that external dependency; this experiment does not render KaTeX, and system-font fallback is used. KaTeX font fidelity is unavailable offline.</p>
		<div className="rf-controls">
			<label>Next delivery outcome<select aria-label="Next delivery outcome" value={deliveryMode} onChange={(event) => { const next = event.currentTarget.value as DeliveryMode; setDeliveryMode(next); bridge.mode = next; }}>
				<option value="normal">Normal response</option><option value="precommit-loss">Pre-commit transport loss</option><option value="lost-reply-after-commit">Lost reply after commit</option><option value="delayed-response">Delayed response (switch while pending)</option>
			</select></label>
			<p>Choose loss, submit once, then switch renderer or recover. Recovery uses the same saved command, revision, and idempotency key.</p>
		</div>
		<div className="rf-viewport" data-viewport={model.viewport}>
			<PrimitiveProvider value={primitives} theme={model.theme}>
				<RollPanel model={model} scenario={scenario} onResolve={() => void controller.resolveRoll()} onDecline={() => void controller.declineRoll()} onAcknowledge={() => void controller.acknowledgeRoll()} onRecover={() => void controller.recover()} onStatusChange={(field, value) => controller.setStatusDraft(field, value)} onStatusSave={() => void controller.submitStatusEdit()} />
			</PrimitiveProvider>
		</div>
		{urlWarning && <p role="status">{urlWarning}</p>}
	</div>;
}
