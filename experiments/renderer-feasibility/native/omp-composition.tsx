import type { RendererExperimentController } from "../shared/controller.ts";
import { openNativeRollStatus } from "./composition.tsx";

/** OMP/Tern uses the installed Pi TUI JSX runtime and host custom-view lifecycle. */
export const openOmpRollStatus = openNativeRollStatus;

/** Keep this narrow wrapper so callers select the native host without forking UI or controller state. */
export function mountOmpTerminalComposition(
  controller: RendererExperimentController,
  hostUi: Parameters<typeof openNativeRollStatus>[1],
): Promise<void> {
  return openOmpRollStatus(controller, hostUi);
}
