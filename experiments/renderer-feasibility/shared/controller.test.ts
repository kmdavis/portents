import assert from "node:assert/strict";
import { test } from "node:test";
import type { UiBridge } from "../../../packages/ui/src/contracts.ts";
import type { CommandRequest, CommandResponse } from "../../../packages/client/src/protocol.ts";
import { RendererExperimentController } from "./controller.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function bridgeFor(execute: UiBridge["execute"]) {
  const sent: CommandRequest[] = [];
  const bridge: UiBridge = {
    resourceId: "synthetic://renderer-feasibility/controller-test",
    execute: async (request) => { sent.push(request); return execute(request); },
    async loadAttempt() { return undefined; }, async saveAttempt() { return true; }, async clearAttempt() {},
  };
  return { bridge, sent };
}
const roll = (): CommandResponse => ({ version: 2, revision: 8, result: { type: "roll", lines: ["12"], totals: [12], ledger: [{ id: "r-1", kind: "roll" }] } });

test("a delayed resolve blocks a conflicting decline across view close/reopen", async () => {
  const response = deferred<CommandResponse>();
  const { bridge, sent } = bridgeFor(() => response.promise);
  const controller = new RendererExperimentController({ bridge });
  const resolving = controller.resolveRoll();
  await Promise.resolve();
  const closingView = controller.subscribe(() => {});
  closingView(); // View teardown does not reset the shared controller gate.
  await controller.declineRoll();
  assert.deepEqual(sent.map(({ command }) => command.type), ["campaign.roll.resolve"]);
  response.resolve(roll());
  await resolving;
  assert.equal(controller.model.rollOutcome, "resolved");
  assert.equal(controller.model.history.length, 1);
  controller.dispose();
});

test("concurrent recover callers share one successful recovery dispatch", async () => {
  const response = deferred<CommandResponse>();
  const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
  let calls = 0;
  const { bridge, sent } = bridgeFor(async () => {
    calls++;
    if (calls === 1) throw new Error("lost");
    markStarted();
    return response.promise;
  });
  const controller = new RendererExperimentController({ bridge });
  await controller.resolveRoll();
  const first = controller.recover();
  const second = controller.recover();
  await started;
  assert.equal(sent.length, 2);
  response.resolve(roll());
  await Promise.all([first, second]);
  assert.equal(sent.length, 2);
  assert.equal(controller.model.rollOutcome, "resolved");
  assert.equal(controller.model.history.length, 1);
  controller.dispose();
});

test("concurrent recover callers share one lost recovery dispatch", async () => {
  const { bridge, sent } = bridgeFor(async () => { throw new Error("lost"); });
  const controller = new RendererExperimentController({ bridge });
  await controller.resolveRoll();
  const first = controller.recover();
  const second = controller.recover();
  await Promise.all([first, second]);
  assert.equal(sent.length, 2);
  assert.equal(controller.model.rollState.kind, "unconfirmed");
  controller.dispose();
});
