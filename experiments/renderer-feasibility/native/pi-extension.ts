import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { UiBridge } from "../../../packages/ui/src/contracts.ts";
import { createNativeController } from "./controller.ts";
import { PiRollStatusComponent } from "./pi-component.ts";

/** Register the Pi command with one host-owned synthetic controller for its lifetime. */
export function registerNativeRollStatus(pi: ExtensionAPI, bridge: UiBridge) {
  const controller = createNativeController(bridge);
  pi.registerCommand("renderer-native", {
    description: "Open the shared synthetic roll/status model in the Pi TUI",
    handler: async (_args, ctx) => {
      let component: PiRollStatusComponent | undefined;
      await ctx.ui.custom<void>((tui, _theme, keybindings, done) => {
        component = new PiRollStatusComponent(controller, () => done(), () => tui.requestRender(), keybindings);
        return component;
      });
      component?.destroy();
    },
  });
  return controller;
}
