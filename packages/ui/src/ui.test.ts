import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import type { CommandRequest, CommandResponse } from "@portents/client";
import { mountButton, mountField, mountStatus } from "./components.ts";
import { PlayerInteractionSession, type InteractionState } from "./interaction.ts";
import type { PendingUiAttempt, UiBridge } from "./contracts.ts";

const campaignId = "campaign-a";
function currentState(session: PlayerInteractionSession): InteractionState {
	return session.state;
}
const ack = (id = "request-1") => ({ type: "campaign.roll.acknowledge" as const, campaignId, requestId: id });
function dom(): HTMLElement {
	return new JSDOM("<!doctype html><div id='root'></div>").window.document.querySelector("#root") as HTMLElement;
}
function fakeBridge(): UiBridge & { sent: CommandRequest[]; saved?: PendingUiAttempt; response: CommandResponse } {
	const value = {
		resourceId: "https://example.test/mcp",
		sent: [] as CommandRequest[],
		saved: undefined as PendingUiAttempt | undefined,
		response: { version: 2, result: { type: "empty" }, revision: 4 } as CommandResponse,
		async execute(request: CommandRequest) {
			this.sent.push(request);
			return this.response;
		},
		async loadAttempt() {
			return this.saved;
		},
		async saveAttempt(attempt: PendingUiAttempt) {
			this.saved = attempt;
			return true;
		},
		async clearAttempt(_campaignId: string, key?: string) {
			if (key === undefined || this.saved?.request.idempotencyKey === key) this.saved = undefined;
		},
	};
	return value;
}
function validAttempt(bridge: UiBridge, recovery: "active" | "abandoned" = "active"): PendingUiAttempt {
	return {
		version: 1,
		resourceId: bridge.resourceId,
		campaignId,
		request: { version: 2, command: ack(), projection: "player", expectedRevision: 4, idempotencyKey: "stable-key" },
		recovery,
	};
}
function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

test("button exposes disabled/busy semantics and removes its listener on destroy", () => {
	const root = dom();
	let presses = 0;
	const button = mountButton(root, { label: "Save", busy: true, onPress: () => presses++ });
	const node = root.querySelector("button")!;
	assert.equal(node.disabled, true);
	assert.equal(node.getAttribute("aria-busy"), "true");
	node.click();
	assert.equal(presses, 0);
	button.update({ label: "Save", onPress: () => presses++ });
	root.querySelector("button")!.click();
	assert.equal(presses, 1);
	button.destroy();
	assert.equal(root.childElementCount, 0);
});

test("field retains its focused control and selection across controlled validation updates", () => {
	const root = dom();
	const field = mountField(root, { label: "Character name", value: "Ada Lovelace", name: "character" });
	const input = root.querySelector("input")!;
	input.focus();
	input.setSelectionRange(4, 8);
	field.update({ label: "Character name", value: "Ada Byron", name: "character", error: "Check the name" });
	assert.equal(root.querySelector("input"), input);
	assert.equal(root.ownerDocument.activeElement, input);
	assert.equal(input.selectionStart, 4);
	assert.equal(input.selectionEnd, 8);
	assert.equal(input.getAttribute("aria-invalid"), "true");
	field.destroy();
});

test("field labels its input and reports validation errors accessibly", () => {
	const root = dom();
	let value = "";
	const field = mountField(root, { label: "Character name", value, name: "character", error: "Required", onChange: (next) => (value = next) });
	const input = root.querySelector("input")!;
	assert.equal(root.querySelector("label")!.htmlFor, input.id);
	assert.equal(input.getAttribute("aria-invalid"), "true");
	input.value = "Ada";
	input.dispatchEvent(new root.ownerDocument.defaultView!.Event("input", { bubbles: true }));
	assert.equal(value, "Ada");
	field.destroy();
});

test("status uses live feedback semantics", () => {
	const root = dom();
	const status = mountStatus(root, { message: "Refreshing", kind: "loading", stale: true });
	assert.equal(root.querySelector("[role=status]")?.getAttribute("aria-live"), "polite");
	assert.match(root.textContent ?? "", /out of date/);
	status.destroy();
});

test("mutation is checkpointed, deduplicated in flight, and reconciled", async () => {
	const bridge = fakeBridge();
	const { promise, resolve } = deferred<CommandResponse>();
	bridge.execute = async function (request) {
		this.sent.push(request);
		return promise;
	};
	let refreshes = 0;
	const session = new PlayerInteractionSession(
		{
			bridge,
			createKey: () => "key-one",
			onRefresh: async () => {
				refreshes++;
				return 3;
			},
		},
		campaignId,
		2,
	);
	const first = session.submit(ack());
	const second = session.submit(ack());
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(bridge.sent.length, 1);
	assert.equal(bridge.sent[0]?.idempotencyKey, "key-one");
	assert.equal(bridge.saved?.recovery, "active");
	resolve({ version: 2, result: { type: "empty" }, revision: 3 });
	await Promise.all([first, second]);
	assert.equal(refreshes, 1);
	assert.equal(bridge.saved, undefined);
	assert.equal(session.state.kind, "idle");
	assert.equal(session.state.revision, 3);
});

test("transport loss keeps exact player envelope and recovery preserves newer revision", async () => {
	const bridge = fakeBridge();
	let fail = true;
	bridge.execute = async function (request) {
		this.sent.push(request);
		if (fail) throw new Error("lost");
		return { version: 2, result: { type: "empty" }, revision: 5 };
	};
	const session = new PlayerInteractionSession({ bridge, createKey: () => "stable-key", onRefresh: async () => 10 }, campaignId, 4);
	await assert.rejects(session.submit(ack()));
	assert.equal(session.state.kind, "unconfirmed");
	const original = bridge.sent[0]!;
	assert.equal(original.projection, "player");
	assert.equal(original.expectedRevision, 4);
	fail = false;
	await session.recover();
	assert.deepEqual(bridge.sent[1], original);
	assert.equal(session.state.kind, "idle");
	assert.equal(currentState(session).revision, 10);
});

test("recovery refresh cannot dispatch an old campaign after a switch", async () => {
	const bridge = fakeBridge();
	bridge.execute = async function (request) {
		this.sent.push(request);
		throw new Error("lost");
	};
	const { promise, resolve } = deferred<number>();
	let recovering = false;
	const session = new PlayerInteractionSession({ bridge, createKey: () => "key", onRefresh: async () => (recovering ? promise : 4) }, campaignId, 4);
	await assert.rejects(session.submit(ack()));
	recovering = true;
	const recovery = session.recover();
	await Promise.resolve();
	session.setCampaign("campaign-b", 2);
	resolve(20);
	await assert.rejects(recovery, /Campaign or recovery state changed/);
	assert.equal(bridge.sent.length, 1);
	assert.equal(session.state.campaignId, "campaign-b");
	assert.equal(session.state.revision, 2);
});
test("failed recovery keeps the newer revision while preserving the old attempt", async () => {
	const bridge = fakeBridge();
	bridge.execute = async function (request) {
		this.sent.push(request);
		throw new Error("still offline");
	};
	let refreshCount = 0;
	const session = new PlayerInteractionSession(
		{
			bridge,
			createKey: () => "key",
			onRefresh: async () => {
				refreshCount++;
				return 10;
			},
		},
		campaignId,
		4,
	);
	await assert.rejects(session.submit(ack()));
	await assert.rejects(session.recover());
	assert.equal(session.state.kind, "unconfirmed");
	assert.equal(currentState(session).revision, 10);
	assert.equal(bridge.sent[1]?.expectedRevision, 4);
	assert.equal(bridge.saved?.request.expectedRevision, 4);
});
test("recovery preserves its ambiguous checkpoint on campaign switch and blocks abandonment", async () => {
	const bridge = fakeBridge();
	bridge.execute = async function (request) {
		this.sent.push(request);
		throw new Error("lost");
	};
	const session = new PlayerInteractionSession({ bridge, createKey: () => "key", onRefresh: async () => 4 }, campaignId, 4);
	await assert.rejects(session.submit(ack()));
	const { promise: savePromise, resolve: resolveSave } = deferred<boolean>();
	const { promise: started, resolve: markStarted } = deferred<void>();
	bridge.saveAttempt = async function (attempt) {
		this.saved = attempt;
		markStarted(undefined);
		return savePromise;
	};
	const recovery = session.recover();
	await started;
	assert.equal(session.state.kind, "recovering");
	await assert.rejects(session.abandon(), /unresolved action/);
	session.setCampaign("campaign-b", 1);
	resolveSave(true);
	await assert.rejects(recovery, /Campaign or recovery state changed/);
	assert.equal(bridge.sent.length, 1);
	assert.equal(bridge.saved?.recovery, "active");
	assert.equal(session.state.campaignId, "campaign-b");
});

test("a command draft is snapshotted and frozen before asynchronous checkpointing", async () => {
	const bridge = fakeBridge();
	const { promise, resolve } = deferred<boolean>();
	bridge.saveAttempt = async function (attempt) {
		this.saved = attempt;
		return promise;
	};
	const command = { ...ack() };
	const session = new PlayerInteractionSession({ bridge, createKey: () => "frozen-key" }, campaignId, 4);
	const submission = session.submit(command);
	await Promise.resolve();
	command.requestId = "changed";
	assert.equal(bridge.saved?.request.command.type, "campaign.roll.acknowledge");
	assert.equal((bridge.saved?.request.command as typeof command).requestId, "request-1");
	assert.equal(Object.isFrozen(bridge.saved), true);
	resolve(true);
	await submission;
	assert.equal((bridge.sent[0]?.command as typeof command).requestId, "request-1");
});

test("submission rejects operations outside explicit player mutation allowlist", async () => {
	const bridge = fakeBridge();
	const session = new PlayerInteractionSession({ bridge }, campaignId, 4);
	await assert.rejects(session.submit({ type: "campaign.journal", campaignId, heading: "x", body: "y" }), /not available/);
	assert.equal(bridge.sent.length, 0);
});

test("stored attempts without player projection or with wrong scope are invalid and safely discardable", async () => {
	const bridge = fakeBridge();
	const attempt = validAttempt(bridge);
	const { projection: _projection, ...request } = attempt.request;
	bridge.saved = { ...attempt, request };
	const session = new PlayerInteractionSession({ bridge, onRefresh: async () => 4 }, campaignId);
	await session.restore();
	assert.equal(bridge.sent.length, 0);
	assert.equal(session.state.kind, "invalid-attempt");
	await session.discard();
	assert.equal(bridge.saved, undefined);
	assert.equal(session.state.kind, "idle");
	bridge.saved = { ...validAttempt(bridge), resourceId: "https://other.test/mcp" };
	await session.restore();
	assert.equal(currentState(session).kind, "invalid-attempt");
	await session.discard();
	assert.equal(bridge.saved, undefined);
});
test("malformed restored envelopes never enter valid-attempt operations", async () => {
	const bridge = fakeBridge();
	bridge.saved = { ...validAttempt(bridge), request: null } as unknown as PendingUiAttempt;
	const session = new PlayerInteractionSession({ bridge, onRefresh: async () => 2 }, campaignId);
	await session.restore();
	assert.equal(session.state.kind, "invalid-attempt");
	await session.discard();
	assert.equal(bridge.saved, undefined);
	assert.equal(session.state.kind, "idle");
});

test("restoration is serialized against sends and blocks new sends until it settles", async () => {
	const bridge = fakeBridge();
	const { promise: loadPromise, resolve: resolveLoad } = deferred<PendingUiAttempt | undefined>();
	bridge.loadAttempt = async () => loadPromise;
	const session = new PlayerInteractionSession({ bridge }, campaignId, 4);
	const restore = session.restore();
	await assert.rejects(session.submit(ack()), /restoration/);
	resolveLoad(undefined);
	await restore;

	const { promise: executePromise, resolve: resolveExecute } = deferred<CommandResponse>();
	const { promise: started, resolve: markStarted } = deferred<void>();
	bridge.execute = async function (request) {
		this.sent.push(request);
		markStarted(undefined);
		return executePromise;
	};
	const submission = session.submit(ack());
	await started;
	await assert.rejects(session.restore(), /another session operation/);
	assert.equal(session.state.kind, "sending");
	resolveExecute({ version: 2, result: { type: "empty" }, revision: 5 });
	await submission;
	assert.equal(session.state.kind, "idle");
});

test("checkpoint-load failure can be retried and empty restoration requires view reconciliation", async () => {
	const bridge = fakeBridge();
	let loads = 0;
	let refreshes = 0;
	bridge.loadAttempt = async () => {
		loads++;
		if (loads === 1) throw new Error("temporary storage failure");
		return undefined;
	};
	const session = new PlayerInteractionSession(
		{
			bridge,
			onRefresh: async () => {
				refreshes++;
				return 8;
			},
		},
		campaignId,
		4,
	);
	await session.restore();
	assert.equal(session.state.kind, "unavailable");
	await session.restore();
	assert.equal(loads, 2);
	assert.equal(refreshes, 1);
	assert.equal(session.state.kind, "idle");
	assert.equal(currentState(session).revision, 8);
});
test("successful receipt with failed refresh blocks writes until explicit reconciliation", async () => {
	const bridge = fakeBridge();
	let failRefresh = true;
	const session = new PlayerInteractionSession(
		{
			bridge,
			onRefresh: async () => {
				if (failRefresh) throw new Error("offline");
				return 9;
			},
		},
		campaignId,
		4,
	);
	await session.submit(ack());
	assert.equal(session.state.kind, "reconciliation-required");
	await assert.rejects(session.submit(ack("next")), /Refresh and reconcile/);
	failRefresh = false;
	await session.reconcile();
	assert.equal(session.state.kind, "idle");
	assert.equal(currentState(session).revision, 9);
	await session.submit(ack("next"));
});

test("abandonment refresh failure stays blocked and stale async abandon cannot change campaign", async () => {
	const bridge = fakeBridge();
	bridge.execute = async () => {
		throw new Error("uncertain");
	};
	const session = new PlayerInteractionSession({ bridge, createKey: () => "abandon-key", onRefresh: async () => 4 }, campaignId, 4);
	await assert.rejects(session.submit(ack()));
	const { promise, resolve } = deferred<boolean>();
	bridge.saveAttempt = async function (attempt) {
		this.saved = attempt;
		return promise;
	};
	const abandonment = session.abandon();
	await Promise.resolve();
	session.setCampaign("campaign-b", 1);
	resolve(true);
	await abandonment;
	assert.equal(session.state.campaignId, "campaign-b");
	assert.equal(session.state.kind, "idle");
});

test("abandon and discard retain explicit refresh gate", async () => {
	const bridge = fakeBridge();
	bridge.execute = async () => {
		throw new Error("uncertain");
	};
	let failRefresh = true;
	const session = new PlayerInteractionSession(
		{
			bridge,
			createKey: () => "abandon-key",
			onRefresh: async () => {
				if (failRefresh) throw new Error("offline");
				return 7;
			},
		},
		campaignId,
		4,
	);
	await assert.rejects(session.submit(ack()));
	await session.abandon();
	const abandoned = session.state;
	assert.equal(abandoned.kind, "abandoned");
	assert.equal("reconciled" in abandoned && abandoned.reconciled, false);
	await assert.rejects(session.submit(ack("new")), /Refresh and reconcile/);
	failRefresh = false;
	await session.reconcile();
	const reconciled = session.state;
	assert.equal(reconciled.kind, "abandoned");
	assert.equal("reconciled" in reconciled && reconciled.reconciled, true);
	await session.discard();
	assert.equal(session.state.kind, "idle");
});
