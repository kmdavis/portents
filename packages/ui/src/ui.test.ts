import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommandRequest, CommandResponse } from "@portents/client";
import { PlayerInteractionSession, type InteractionState } from "./interaction.ts";
import type { PendingUiAttempt, UiBridge } from "./contracts.ts";

const campaignId = "campaign-a";
function currentState(session: PlayerInteractionSession): InteractionState {
	return session.state;
}
const ack = (id = "request-1") => ({ type: "campaign.roll.acknowledge" as const, campaignId, requestId: id });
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

async function verifyLateReceiptCampaignIsolation(nextRevision: number | undefined, failCleanup: boolean): Promise<void> {
	const bridge = fakeBridge();
	bridge.response = { version: 2, result: { type: "empty" }, revision: 9 };
	const cleanupStarted = deferred<void>();
	const cleanup = deferred<void>();
	let blockedFirstCleanup = false;
	bridge.clearAttempt = async function (targetCampaignId, key) {
		if (targetCampaignId === campaignId && !blockedFirstCleanup) {
			blockedFirstCleanup = true;
			cleanupStarted.resolve(undefined);
			await cleanup.promise;
			if (failCleanup) throw new Error("checkpoint cleanup unavailable");
		}
		if (key === undefined || this.saved?.request.idempotencyKey === key) this.saved = undefined;
	};
	const refreshes: string[] = [];
	const session = new PlayerInteractionSession(
		{
			bridge,
			onRefresh: async (targetCampaignId) => {
				refreshes.push(targetCampaignId);
				if (targetCampaignId !== "campaign-b") return 2;
				const campaignBRefreshes = refreshes.filter((id) => id === "campaign-b").length;
				return nextRevision === undefined && campaignBRefreshes === 1 ? 6 : 9;
			},
		},
		campaignId,
		8,
	);

	const original = session.submit(ack());
	await cleanupStarted.promise;
	session.setCampaign("campaign-b", nextRevision);
	cleanup.resolve(undefined);
	await original;

	assert.deepEqual(session.state, { kind: "idle", campaignId: "campaign-b", revision: nextRevision });
	assert.deepEqual(refreshes, []);
	assert.equal(bridge.sent.length, 1);
	assert.equal(bridge.sent[0]?.expectedRevision, 8);

	await session.submit({ type: "campaign.roll.acknowledge", campaignId: "campaign-b", requestId: "request-b" });
	assert.equal(bridge.sent.length, 2);
	assert.equal(bridge.sent[1]?.expectedRevision, nextRevision ?? 6);
	assert.deepEqual(refreshes, nextRevision === undefined ? ["campaign-b", "campaign-b"] : ["campaign-b"]);
	assert.equal(session.state.kind, "idle");
	assert.equal(session.state.revision, 9);
}

test("late receipt cleanup cannot overwrite a new campaign's known revision", async () => {
	await verifyLateReceiptCampaignIsolation(1, false);
});

test("late receipt cleanup cannot supply a revision to a new campaign", async () => {
	await verifyLateReceiptCampaignIsolation(undefined, true);
});

test("receipt revision state notifications cannot refresh a different campaign", async () => {
	const bridge = fakeBridge();
	bridge.response = { version: 2, result: { type: "empty" }, revision: 9 };
	const refreshes: string[] = [];
	let session!: PlayerInteractionSession;
	session = new PlayerInteractionSession(
		{
			bridge,
			onRefresh: async (targetCampaignId) => {
				refreshes.push(targetCampaignId);
				return 9;
			},
			onState: (state) => {
				if (state.kind === "sending" && state.revision === 9) session.setCampaign("campaign-b", 1);
			},
		},
		campaignId,
		8,
	);

	await session.submit(ack());
	assert.deepEqual(refreshes, []);
	assert.equal(session.state.kind, "idle");
	assert.equal(session.state.campaignId, "campaign-b");
	assert.equal(session.state.revision, 1);

	await session.submit({ type: "campaign.roll.acknowledge", campaignId: "campaign-b", requestId: "request-b" });
	assert.equal(bridge.sent[1]?.expectedRevision, 1);
	assert.deepEqual(refreshes, ["campaign-b"]);
	assert.equal(session.state.revision, 9);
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

test("restored attempts cannot recover without a valid current player-view revision", async () => {
	const bridge = fakeBridge();
	bridge.saved = validAttempt(bridge);
	const session = new PlayerInteractionSession({ bridge }, campaignId, 4);
	await session.restore();
	assert.equal(session.state.kind, "unconfirmed");
	await assert.rejects(session.recover(), /refresh is required/);
	assert.equal(bridge.sent.length, 0);
	assert.equal(bridge.saved?.request.idempotencyKey, "stable-key");

	const invalidBridge = fakeBridge();
	invalidBridge.saved = validAttempt(invalidBridge);
	const invalidSession = new PlayerInteractionSession({ bridge: invalidBridge, onRefresh: async () => -1 }, campaignId, 4);
	await invalidSession.restore();
	await assert.rejects(invalidSession.recover(), /valid current revision/);
	assert.equal(invalidBridge.sent.length, 0);
	assert.equal(invalidSession.state.kind, "unconfirmed");
});

test("successful action without a current-view refresh remains gated", async () => {
	const bridge = fakeBridge();
	const session = new PlayerInteractionSession({ bridge }, campaignId, 4);
	await session.submit(ack());
	assert.equal(session.state.kind, "reconciliation-required");
	await assert.rejects(session.submit(ack("next")), /Refresh and reconcile/);
	assert.equal(bridge.sent.length, 1);
});

test("receipt revision is a floor for successful refresh and reconciliation", async () => {
	const bridge = fakeBridge();
	bridge.response = { version: 2, result: { type: "empty" }, revision: 5 };
	let viewRevision = 4;
	const session = new PlayerInteractionSession({ bridge, onRefresh: async () => viewRevision }, campaignId, 4);

	await session.submit(ack());
	assert.equal(currentState(session).kind, "reconciliation-required");
	assert.equal(currentState(session).revision, 5);
	await assert.rejects(session.submit(ack("next")), /Refresh and reconcile/);
	await session.reconcile();
	assert.equal(currentState(session).kind, "reconciliation-required");
	assert.equal(currentState(session).revision, 5);
	assert.equal(bridge.sent.length, 1);

	viewRevision = 5;
	await session.reconcile();
	assert.equal(currentState(session).kind, "idle");
	assert.equal(currentState(session).revision, 5);
	await session.submit(ack("next"));
	assert.equal(bridge.sent[1]?.expectedRevision, 5);
});

test("receipt revision remains a floor when its first refresh fails", async () => {
	const bridge = fakeBridge();
	bridge.response = { version: 2, result: { type: "empty" }, revision: 5 };
	let refreshCount = 0;
	const session = new PlayerInteractionSession(
		{
			bridge,
			onRefresh: async () => {
				refreshCount++;
				if (refreshCount === 1) throw new Error("refresh unavailable");
				return refreshCount === 2 ? 4 : 5;
			},
		},
		campaignId,
		4,
	);

	await session.submit(ack());
	assert.equal(currentState(session).kind, "reconciliation-required");
	assert.equal(currentState(session).revision, 5);
	await session.reconcile();
	assert.equal(currentState(session).kind, "reconciliation-required");
	assert.equal(currentState(session).revision, 5);
	assert.equal(bridge.sent.length, 1);

	await session.reconcile();
	assert.equal(currentState(session).kind, "idle");
	assert.equal(currentState(session).revision, 5);
});

test("abandoned reconciliation preserves the refreshed monotonic revision", async () => {
	const bridge = fakeBridge();
	bridge.execute = async () => {
		throw new Error("uncertain");
	};
	let revision = 5;
	const session = new PlayerInteractionSession({ bridge, onRefresh: async () => revision }, campaignId, 4);
	await assert.rejects(session.submit(ack()));
	await session.abandon();
	assert.equal(session.state.kind, "abandoned");
	assert.equal(session.state.revision, 5);
	revision = 9;
	await session.reconcile();
	assert.equal(session.state.kind, "abandoned");
	assert.equal(session.state.revision, 9);
	assert.equal("reconciled" in session.state && session.state.reconciled, true);
});

test("abandonment preserves revision updates while checkpoint persistence is pending", async () => {
	const bridge = fakeBridge();
	bridge.execute = async function (request) {
		this.sent.push(request);
		if (this.sent.length === 1) throw new Error("delivery unconfirmed");
		return { version: 2, result: { type: "empty" }, revision: 9 };
	};
	const saveStarted = deferred<void>();
	const saveResult = deferred<boolean>();
	bridge.saveAttempt = async function (attempt) {
		this.saved = attempt;
		if (attempt.recovery === "abandoned") {
			saveStarted.resolve();
			return saveResult.promise;
		}
		return true;
	};
	let viewRevision = 4;
	const session = new PlayerInteractionSession({ bridge, onRefresh: async () => viewRevision }, campaignId, 4);
	await assert.rejects(session.submit(ack()));

	const abandonment = session.abandon();
	await saveStarted.promise;
	assert.equal(currentState(session).kind, "abandoning");
	session.setRevision(9);
	assert.equal(currentState(session).kind, "abandoning");
	assert.equal(currentState(session).revision, 9);
	saveResult.resolve(true);
	await abandonment;
	const abandonedState = currentState(session);
	assert.equal(abandonedState.kind, "abandoned");
	assert.equal(abandonedState.revision, 9);
	assert.equal(abandonedState.kind === "abandoned" && abandonedState.reconciled, false);
	await assert.rejects(session.submit(ack("next")), /Refresh and reconcile/);

	await session.reconcile();
	assert.equal(currentState(session).kind, "reconciliation-required");
	assert.equal(currentState(session).revision, 9);
	assert.equal(bridge.sent.length, 1);

	viewRevision = 9;
	await session.reconcile();
	assert.equal(currentState(session).kind, "idle");
	assert.equal(currentState(session).revision, 9);
	await session.submit(ack("next"));
	assert.equal(bridge.sent[1]?.expectedRevision, 9);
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
	const session = new PlayerInteractionSession({ bridge, onRefresh: async () => 5 }, campaignId, 4);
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
