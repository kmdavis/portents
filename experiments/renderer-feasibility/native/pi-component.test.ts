import assert from "node:assert/strict";
import { test } from "node:test";
import { Key, matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import type { UiBridge } from "../../../packages/ui/src/contracts.ts";
import type { CommandRequest, CommandResponse } from "../../../packages/client/src/protocol.ts";
import { RendererExperimentController } from "../shared/controller.ts";
import { PiRollStatusComponent } from "./pi-component.ts";

function createBridge() {
  const requests: CommandRequest[] = [];
  const bridge: UiBridge = {
    resourceId: "synthetic://renderer-feasibility/native-test",
    async execute(request) {
      requests.push(request);
      const response: CommandResponse = request.command.type === "campaign.roll.resolve"
        ? { version: request.version, revision: 8, result: { type: "roll", lines: ["12"], totals: [12], ledger: [{ id: "r-1", kind: "roll" }] } }
        : { version: request.version, revision: 8, result: { type: "empty" } };
      return response;
    },
    async loadAttempt() { return undefined; },
    async saveAttempt() { return true; },
    async clearAttempt() {},
  };
  return { bridge, requests };
}

function nextTurn(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

function createComponent() {
  const { bridge, requests } = createBridge();
  const controller = new RendererExperimentController({ bridge });
  let paints = 0;
  let closes = 0;
  const component = new PiRollStatusComponent(
    controller,
    () => { closes++; },
    () => { paints++; },
    { matches: (data, action) => matchesKey(data, action === "tui.select.up" ? Key.up : action === "tui.select.down" ? Key.down : Key.escape) },
  );
  return { controller, component, requests, paints: () => paints, closes: () => closes };
}

test("Pi TUI component renders within width and handles Pi key encodings via injected bindings", () => {
  const { controller, component, paints, closes } = createComponent();
  const lines = component.render(24);
  assert.ok(component.render(80).some((line) => line.includes("synthetic roll/status")));
  assert.ok(lines.every((line) => visibleWidth(line) <= 24));

  component.handleInput("\u001b[B");
  component.handleInput("+");
  assert.equal(controller.model.statusDraft.Stress, "3");
  assert.ok(paints() >= 2);

  component.handleInput("\u001b[27u");
  assert.equal(closes(), 1);
  component.destroy();
  const previousPaintCount = paints();
  controller.setStatusDraft("HP", "13");
  assert.equal(paints(), previousPaintCount);
  controller.dispose();
});

test("Pi keyboard actions use the shared controller for roll lifecycle and status edits", async () => {
  const { controller, component, requests } = createComponent();
  component.handleInput("+");
  component.handleInput("s");
  assert.equal(controller.model.status.HP, "13");
  await nextTurn();
  component.handleInput("r");
  await nextTurn();
  assert.equal(controller.model.rollOutcome, "resolved");
  assert.equal(controller.model.history[0]?.total, 12);
  component.handleInput("a");
  await nextTurn();
  assert.equal(controller.model.rollOutcome, "acknowledged");
  assert.deepEqual(requests.map(({ command }) => command.type), ["campaign.roll.resolve", "campaign.roll.acknowledge"]);
  component.destroy();
  controller.dispose();
});

test("Pi decline control is explicit and leaves no recorded result", async () => {
  const { controller, component, requests } = createComponent();
  component.handleInput("d");
  await nextTurn();
  assert.equal(controller.model.rollOutcome, "declined");
  assert.equal(controller.model.history.length, 0);
  assert.deepEqual(requests.map(({ command }) => command.type), ["campaign.roll.decline"]);
  component.destroy();
  controller.dispose();
});
