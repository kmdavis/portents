import { Key, matchesKey, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import type { RendererExperimentController } from "../shared/controller.ts";
import type { RollPanelModel } from "../shared/model.ts";

/** Actual Pi TUI Component contract: render(width), handleInput(raw), invalidate(). */
export class PiRollStatusComponent implements Component {
  #model: RollPanelModel;
  #unsubscribe: () => void;
  #selected = 0;
  readonly controller: RendererExperimentController;
  readonly close: () => void;
  readonly requestRender: () => void;
  readonly keybindings: { matches(data: string, action: string): boolean };
  #busy = false;
  #destroyed = false;

  constructor(
    controller: RendererExperimentController,
    close: () => void,
    requestRender: () => void,
    keybindings: { matches(data: string, action: string): boolean },
  ) {
    this.controller = controller;
    this.close = close;
    this.requestRender = requestRender;
    this.keybindings = keybindings;
    this.#model = controller.model;
    this.#unsubscribe = controller.subscribe((model) => {
      this.#model = model;
      this.invalidate();
    });
  }

  render(width: number): readonly string[] {
    const model = this.#model;
    const status = Object.entries(model.status);
    const lines = [
      "PORTENTS · synthetic roll/status",
      `Campaign: ${model.campaignId} · revision ${model.revision}`,
      `Roll: ${model.roll.expression}${model.roll.dc === undefined ? "" : ` vs DC ${model.roll.dc}`}`,
      `Reason: ${model.roll.reason}`,
      `Roll outcome: ${model.rollOutcome}`,
      `Lifecycle: ${model.rollState.kind}${this.#busy ? " · working" : ""}`,
      "",
      "Status (↑/↓ select, +/- edit, s save):",
      ...status.map(([key, value], index) => `${index === this.#selected ? ">" : " "} ${key}: ${model.statusDraft[key] ?? value}${model.statusErrors[key] ? ` [${model.statusErrors[key]}]` : ""}`),
      "",
      "r resolve · d decline · a acknowledge · c recover exact attempt · q close",
      ...(model.notice ? [`Notice: ${model.notice}`] : []),
      ...model.history.map((roll) => `Recorded ${roll.expression}: ${roll.total}`),
    ];
    return lines.map((line) => truncateToWidth(line, Math.max(1, width)));
  }

  handleInput(data: string): void {
    const fields = Object.entries(this.#model.status);
    if (this.keybindings.matches(data, "tui.select.cancel") || matchesKey(data, "q")) { this.close(); return; }
    if (this.keybindings.matches(data, "tui.select.up") || matchesKey(data, "k")) {
      this.#selected = Math.max(0, this.#selected - 1);
      this.invalidate();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.down") || matchesKey(data, "j")) {
      this.#selected = Math.min(Math.max(0, fields.length - 1), this.#selected + 1);
      this.invalidate();
      return;
    }
    const selected = fields[this.#selected];
    if (selected && (matchesKey(data, Key.plus) || matchesKey(data, Key.equals) || matchesKey(data, Key.hyphen))) {
      const [key, value] = selected;
      const current = Number(this.#model.statusDraft[key] ?? value);
      if (Number.isFinite(current)) this.controller.setStatusDraft(key, String(current + (matchesKey(data, Key.hyphen) ? -1 : 1)));
      return;
    }
    if (matchesKey(data, "s")) void this.#run(() => this.controller.submitStatusEdit());
    else if (matchesKey(data, "r") && this.#model.rollOutcome === "pending") void this.#run(() => this.controller.resolveRoll());
    else if (matchesKey(data, "d") && this.#model.rollOutcome === "pending") void this.#run(() => this.controller.declineRoll());
    else if (matchesKey(data, "a") && this.#model.rollOutcome === "resolved") void this.#run(() => this.controller.acknowledgeRoll());
    else if (matchesKey(data, "c")) void this.#run(() => this.controller.recover());
  }

  invalidate(): void { if (!this.#destroyed) this.requestRender(); }

  /** View teardown only: never cancels an already-dispatched mutation or disposes the controller. */
  destroy(): void {
    this.#destroyed = true;
    this.#unsubscribe();
  }

  async #run(action: () => Promise<unknown>): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    this.invalidate();
    try { await action(); }
    finally {
      this.#busy = false;
      this.invalidate();
    }
  }
}
