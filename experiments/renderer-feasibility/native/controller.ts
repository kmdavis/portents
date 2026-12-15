import type { UiBridge } from "../../../packages/ui/src/contracts.ts";
import { RendererExperimentController } from "../shared/controller.ts";

const NATIVE_RESOURCE_PREFIX = "synthetic://renderer-feasibility/";

/** Build a native experiment controller only over its explicitly synthetic bridge. */
export function createNativeController(bridge: UiBridge): RendererExperimentController {
  if (!bridge.resourceId.startsWith(NATIVE_RESOURCE_PREFIX)) {
    throw new Error(`Native feasibility requires a resourceId under ${NATIVE_RESOURCE_PREFIX}`);
  }
  return new RendererExperimentController({ bridge });
}
