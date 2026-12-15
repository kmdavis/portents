import type { RendererId } from "../shared/model.ts";
import { PrimitiveProvider, usePrimitives, type PrimitiveSet } from "./primitives-context.tsx";
import { getRendererPrimitives as getNeutral } from "./primitives-neutral.tsx";
import { getRendererPrimitives as getOpenAi } from "./primitives-openai.tsx";
import { getRendererPrimitives as getPortents } from "./primitives-portents.tsx";

export { PrimitiveProvider, usePrimitives };
export function getRendererPrimitives(renderer: RendererId): PrimitiveSet {
	if (renderer === "openai-apps-sdk-ui") return getOpenAi(renderer);
	if (renderer === "neutral-react") return getNeutral(renderer);
	return getPortents(renderer);
}
