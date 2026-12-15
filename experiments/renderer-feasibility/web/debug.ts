import type { RendererExperimentController } from "../shared/controller.ts";
import type { RendererId } from "../shared/model.ts";
import type { SyntheticBridge } from "./mock-bridge.ts";

declare const __RF_RENDERER_BUILD__: "selector" | RendererId;

declare global {
	interface Window {
		__rendererExperiment?: { readonly bridge: SyntheticBridge; readonly controller: RendererExperimentController };
		__cspViolations?: Array<{ readonly directive: string; readonly blocked: string }>;
	}
}
