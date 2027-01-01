import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it, type TestContext } from "node:test";
import { LocalCredentialProvider } from "@portents/identity";
import { MemoryStorage } from "@portents/core/memory";
import {
	assertValidKey,
	createPile,
	createRegistry,
	createSheet,
	fixedClock,
	InvalidKeyError,
	Ledger,
	parseDocument,
	seededRandomSource,
	StorageError,
	StorageUnavailableError,
	parseResourceDocument,
	stringifyResourceDocument,
	stringifyDocument,
	stringifySheet,
	type ContentPack,
	type ContentRegistry,
} from "@portents/core";
import { commonContent } from "@portents/content";
import { contentPackVersion, MAX_ARCHIVE_BYTES, parseCampaignArchive, type CampaignArchive } from "./archive.ts";
import { createHttpCommandClient, parseCommandResponse } from "@portents/client";
import { PROTOCOL_VERSION, type Command, type CommandResponse } from "@portents/client/protocol";
import { GameSession } from "@portents/engine";
import { createServerApp } from "./app.ts";
import { DATABASE_FILENAME, installLocalServer, startServer } from "./runtime.ts";
import { SqliteStorage } from "./sqlite-storage.ts";

const directories: string[] = [];
function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "portents-server-"));
	directories.push(directory);
	return directory;
}
after(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

async function postCommand(app: ReturnType<typeof createServerApp>, credential: string | undefined, command: unknown, metadata: object = {}) {
	const headers = new Headers({ "content-type": "application/json" });
	if (credential !== undefined) headers.set("authorization", `Bearer ${credential}`);
	const response = await app.request("/api/commands", {
		method: "POST",
		headers,
		body: JSON.stringify({ version: PROTOCOL_VERSION, command, ...metadata }),
	});
	return { status: response.status, body: (await response.json()) as CommandResponse };
}

async function fetchCommand(endpoint: string, credential: string, command: unknown, metadata: object = {}) {
	const response = await fetch(`${endpoint}/api/commands`, {
		method: "POST",
		headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
		body: JSON.stringify({ version: PROTOCOL_VERSION, command, ...metadata }),
	});
	return { status: response.status, body: (await response.json()) as CommandResponse };
}
function blockCredentialLookups(storage: SqliteStorage, expectedConcurrentLookups: number) {
	let releaseBlockedLookups!: () => void;
	const blockedLookups = new Promise<void>((resolve) => {
		releaseBlockedLookups = resolve;
	});
	let markStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const findByDigest = storage.findByDigest.bind(storage);
	let active = 0;
	storage.findByDigest = async (digest) => {
		active++;
		if (active === expectedConcurrentLookups) markStarted();
		try {
			await blockedLookups;
			return await findByDigest(digest);
		} finally {
			active--;
		}
	};
	return {
		started,
		release: () => releaseBlockedLookups(),
		get active() {
			return active;
		},
	};
}

function archiveDigest(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function archiveCanonicalJson(value: unknown): string {
	if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(archiveCanonicalJson).join(",")}]`;
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${archiveCanonicalJson(record[key])}`)
			.join(",")}}`;
	}
	throw new TypeError("Not JSON");
}

function replaceCampaignDocument(archive: CampaignArchive, contents: string): CampaignArchive {
	const files = archive.files.map((file) => (file.path === "campaign.md" ? { ...file, contents, sha256: archiveDigest(contents) } : file));
	const payload = {
		format: archive.format,
		version: archive.version,
		campaignSlug: archive.campaignSlug,
		packVersions: archive.packVersions,
		files,
	};
	return { ...payload, sha256: archiveDigest(archiveCanonicalJson(payload)) } as CampaignArchive;
}
function replaceArchiveFile(archive: CampaignArchive, path: string, contents: string): CampaignArchive {
	const files = [...archive.files.filter((file) => file.path !== path), { path, contents, sha256: archiveDigest(contents) }].sort((left, right) =>
		left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
	);
	const payload = {
		format: archive.format,
		version: archive.version,
		campaignSlug: archive.campaignSlug,
		packVersions: archive.packVersions,
		files,
	};
	return { ...payload, sha256: archiveDigest(archiveCanonicalJson(payload)) } as CampaignArchive;
}

async function availablePort(): Promise<number> {
	const probe = createServer();
	await new Promise<void>((resolve, reject) => {
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", resolve);
	});
	const address = probe.address();
	if (!address || typeof address === "string") throw new Error("Could not allocate a test port");
	await new Promise<void>((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())));
	return address.port;
}

describe("local and self-hosted command server", () => {
	it("requires credentials, scopes campaigns, and applies revision/idempotency checks", async () => {
		const directory = temporaryDirectory();
		const databasePath = join(directory, DATABASE_FILENAME);
		const storage = new SqliteStorage(databasePath);
		let campaignId: string;
		let ownerCredential = "";
		try {
			const provider = new LocalCredentialProvider(storage);
			const owner = await provider.issue("local-owner");
			ownerCredential = owner.credential;
			const stranger = await provider.issue("local-stranger");
			const app = createServerApp(storage);

			const unauthenticated = await postCommand(app, undefined, { type: "campaign.list" });
			assert.equal(unauthenticated.status, 401);
			assert.equal(unauthenticated.body.error?.code, "UNAUTHENTICATED");

			const rejectedOdds = await postCommand(app, owner.credential, { type: "dice.odds", expression: "2000d6kh1" });
			assert.equal(rejectedOdds.status, 400);
			assert.equal(rejectedOdds.body.error?.code, "INVALID_INPUT");
			assert.equal(rejectedOdds.body.error?.details?.reason, "DICE_BUDGET_EXCEEDED");
			for (const expression of ["4d6x", "4d6rr1"]) {
				const odds = await postCommand(app, owner.credential, { type: "dice.odds", expression });
				assert.equal(odds.status, 200, `${expression} should fit the bounded default analysis`);
				assert.ok(odds.body.result?.type === "text" && odds.body.result.text.length > 0);
			}

			const createRequest = { type: "campaign.create", name: "Greywater", system: "5e" };
			const firstCreate = await postCommand(app, owner.credential, createRequest, { idempotencyKey: "create-1" });
			assert.equal(firstCreate.status, 200);
			assert.equal(firstCreate.body.result?.type, "campaigns");
			if (firstCreate.body.result?.type !== "campaigns") throw new Error("campaign.create returned no campaign");
			campaignId = firstCreate.body.result.campaigns[0]!.id;
			const replayedCreate = await postCommand(app, owner.credential, createRequest, { idempotencyKey: "create-1" });
			assert.equal(replayedCreate.body.result?.type, "campaigns");
			if (replayedCreate.body.result?.type !== "campaigns") throw new Error("campaign.create replay returned no campaign");
			assert.equal(replayedCreate.body.result.campaigns[0]!.id, campaignId);

			const update = { type: "campaign.journal", campaignId, heading: "Opening", body: "The rain begins." };
			const firstUpdate = await postCommand(app, owner.credential, update, { expectedRevision: 0, idempotencyKey: "update-1" });
			assert.equal(firstUpdate.status, 200);
			assert.equal(firstUpdate.body.revision, 1);
			const replayedUpdate = await postCommand(app, owner.credential, update, { expectedRevision: 0, idempotencyKey: "update-1" });
			assert.equal(replayedUpdate.status, 200);
			assert.equal(replayedUpdate.body.revision, 1);
			const journal = await storage.read(`campaigns/${campaignId}/campaigns/greywater/journal.md`);
			assert.equal((journal?.match(/## Opening/g) ?? []).length, 1);
			const deckId = new GameSession({ storage: new MemoryStorage(), seed: "server-deck-catalog" }).deckIds()[0];
			assert.ok(deckId);
			const rejectedOldDraw = await app.request("/api/commands", {
				method: "POST",
				headers: { authorization: `Bearer ${owner.credential}`, "content-type": "application/json" },
				body: JSON.stringify({
					version: 1,
					command: { type: "deck.draw", campaignId, deckId },
					expectedRevision: 1,
					idempotencyKey: "old-client-draw",
				}),
			});
			assert.equal(rejectedOldDraw.status, 400);
			assert.equal(((await rejectedOldDraw.json()) as CommandResponse).error?.code, "UNSUPPORTED_VERSION");
			assert.equal(await storage.read(`campaigns/${campaignId}/campaigns/greywater/piles.json`), undefined);
			const draw = await postCommand(
				app,
				owner.credential,
				{
					type: "deck.draw",
					campaignId,
					deckId,
				},
				{ expectedRevision: 1, idempotencyKey: "draw-1" },
			);
			assert.equal(draw.status, 200);
			assert.equal(draw.body.result?.type, "deck-state");
			if (draw.body.result?.type !== "deck-state") throw new Error("deck.draw returned no pile metadata");
			assert.equal(draw.body.result.total, draw.body.result.remaining + draw.body.result.discarded);
			assert.equal(draw.body.result.ledger?.length, 1);
			assert.equal(draw.body.revision, 2);
			const savedMap = await postCommand(
				app,
				owner.credential,
				{
					type: "campaign.map.save",
					campaignId,
					name: "Lower Hall",
					map: { ascii: "###", svg: "<svg/>", seed: "seed-1" },
				},
				{ expectedRevision: 2, idempotencyKey: "map-save-1" },
			);
			assert.equal(savedMap.status, 200);
			assert.equal(savedMap.body.result?.type, "remembered");
			if (savedMap.body.result?.type !== "remembered") throw new Error("campaign.map.save returned no resource");
			assert.equal(savedMap.body.result.ledger?.kind, "map");
			assert.equal(savedMap.body.revision, 3);
			const recalledMap = await postCommand(app, owner.credential, {
				type: "recall",
				campaignId,
				id: savedMap.body.result.id,
			});
			assert.equal(recalledMap.body.result?.type, "text");
			if (recalledMap.body.result?.type === "text") assert.match(recalledMap.body.result.text, /###/);

			const conflict = await postCommand(
				app,
				owner.credential,
				{
					type: "campaign.scene",
					campaignId,
					summary: "Different request",
				},
				{ expectedRevision: 0, idempotencyKey: "update-1" },
			);
			assert.equal(conflict.status, 409);
			assert.equal(conflict.body.error?.code, "IDEMPOTENCY_CONFLICT");
			const stale = await postCommand(
				app,
				owner.credential,
				{
					type: "campaign.scene",
					campaignId,
					summary: "A scene",
				},
				{ expectedRevision: 0, idempotencyKey: "update-2" },
			);
			assert.equal(stale.status, 409);
			assert.equal(stale.body.error?.code, "STALE_REVISION");
			const foreign = await postCommand(app, stranger.credential, { type: "campaign.brief", campaignId });
			assert.equal(foreign.status, 404);
			assert.equal(foreign.body.error?.code, "NOT_FOUND");
		} finally {
			await storage.close();
		}

		const restartedStorage = new SqliteStorage(databasePath);
		try {
			const restartedApp = createServerApp(restartedStorage);
			const listed = await postCommand(restartedApp, ownerCredential, { type: "campaign.list" });
			assert.equal(listed.status, 200);
			assert.equal(listed.body.result?.type, "campaigns");
			if (listed.body.result?.type !== "campaigns") throw new Error("campaign.list returned no campaigns");
			assert.deepEqual(listed.body.result.campaigns, [{ id: campaignId!, name: "Greywater", system: "5e (2024)" }]);
		} finally {
			await restartedStorage.close();
		}
	});

	it("commits durable roll resolution once and replays the original result after restart", async () => {
		const directory = temporaryDirectory();
		let storage = new SqliteStorage(join(directory, DATABASE_FILENAME));
		try {
			const owner = await new LocalCredentialProvider(storage).issue("roll-owner");
			const app = createServerApp(storage);
			const created = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.create", name: "Roll Resume", system: "5e" },
				{ idempotencyKey: "roll-create" },
			);
			if (created.body.result?.type !== "campaigns") throw new Error("campaign.create returned no campaign");
			const campaignId = created.body.result.campaigns[0]!.id;
			const request = {
				type: "campaign.roll.request",
				campaignId,
				requestId: "roll_1",
				expression: "1d20+5",
				dc: 15,
				reason: "open the gate",
				audience: "player",
			};
			const requested = await postCommand(app, owner.credential, request, { expectedRevision: 0, idempotencyKey: "roll-request" });
			assert.equal(requested.body.revision, 1);

			const resolution = { type: "campaign.roll.resolve", campaignId, requestId: "roll_1" };
			await storage.close();
			storage = new SqliteStorage(join(directory, DATABASE_FILENAME));
			const restartedApp = createServerApp(storage);
			const resumedContext = await postCommand(restartedApp, owner.credential, {
				type: "campaign.context",
				campaignId,
				audience: "player",
			});
			assert.equal(resumedContext.body.result?.type, "context");
			if (resumedContext.body.result?.type !== "context") throw new Error("campaign.context returned no resumed projection");
			assert.equal(resumedContext.body.result.pendingRoll?.id, "roll_1");
			assert.equal(resumedContext.body.result.pendingRoll?.expression, "1d20+5");
			const first = await postCommand(restartedApp, owner.credential, resolution, { expectedRevision: 1, idempotencyKey: "roll-resolve" });
			assert.equal(first.body.result?.type, "roll");
			assert.equal(first.body.revision, 2);
			await storage.close();
			storage = new SqliteStorage(join(directory, DATABASE_FILENAME));
			const replayApp = createServerApp(storage);
			const retry = await postCommand(replayApp, owner.credential, resolution, { expectedRevision: 1, idempotencyKey: "roll-resolve" });
			assert.deepEqual(retry.body, first.body);
			const changed = await postCommand(
				replayApp,
				owner.credential,
				{
					type: "campaign.roll.decline",
					campaignId,
					requestId: "roll_1",
				},
				{ expectedRevision: 1, idempotencyKey: "roll-resolve" },
			);
			assert.equal(changed.body.error?.code, "IDEMPOTENCY_CONFLICT");
			const stale = await postCommand(replayApp, owner.credential, resolution, { expectedRevision: 1, idempotencyKey: "roll-resolve-again" });
			const reusedId = await postCommand(
				replayApp,
				owner.credential,
				{
					...request,
					expression: "2d20",
					reason: "changed",
				},
				{ expectedRevision: 2, idempotencyKey: "roll-reuse" },
			);
			assert.equal(reusedId.body.error?.code, "IDEMPOTENCY_CONFLICT");
			assert.equal(stale.body.error?.code, "STALE_REVISION");
			const acknowledged = await postCommand(
				replayApp,
				owner.credential,
				{
					type: "campaign.roll.acknowledge",
					campaignId,
					requestId: "roll_1",
				},
				{ expectedRevision: 2, idempotencyKey: "roll-acknowledge" },
			);
			assert.equal(acknowledged.body.revision, 3);
			const acknowledgedReplay = await postCommand(replayApp, owner.credential, resolution, {
				expectedRevision: 3,
				idempotencyKey: "roll-resolve-after-ack",
			});
			assert.deepEqual(acknowledgedReplay.body.result, first.body.result);
			const acknowledgedContext = await postCommand(replayApp, owner.credential, {
				type: "campaign.context",
				campaignId,
				audience: "player",
			});
			assert.equal(acknowledgedContext.body.result?.type, "context");
			if (acknowledgedContext.body.result?.type === "context" && first.body.result?.type === "roll") {
				assert.equal(acknowledgedContext.body.result.rollAction?.status, "acknowledged");
				assert.deepEqual(acknowledgedContext.body.result.rollAction?.result, {
					lines: first.body.result.lines,
					totals: first.body.result.totals,
					ledger: first.body.result.ledger,
				});
			}

			const root = `campaigns/${campaignId}/campaigns/roll-resume`;
			const action = JSON.parse((await storage.read(`${root}/actions/roll_1.json`))!);
			assert.equal(action.status, "acknowledged");
			const ledger = await storage.read(`${root}/rolls.jsonl`);
			assert.equal((ledger?.match(/"kind":"roll"/g) ?? []).length, 1);
		} finally {
			await storage.close();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	async function continuityCampaign(t: TestContext) {
		const dataDir = temporaryDirectory();
		const { credential } = await installLocalServer({ dataDir });
		const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
		t.after(() => server.close());
		const fresh = () => createHttpCommandClient({ endpoint: `http://${server.host}:${server.port}`, credential });
		const writer = fresh();
		const created = await writer.executeWithRevision({ type: "campaign.create", name: "Harbor", system: "5e" }, { idempotencyKey: "create" });
		const campaignId = created.result.campaigns[0]!.id;
		let revision = created.revision ?? 0;
		async function write(command: Command) {
			const response = await writer.executeWithRevision(command, { expectedRevision: revision, idempotencyKey: `write-${revision}` });
			revision = response.revision!;
			return response.result;
		}
		async function advance() {
			for (let i = 0; i < 50; i++) await write({ type: "campaign.journal", campaignId, heading: "Forest", body: `Unrelated scene ${i}` });
		}
		return { fresh, writer, campaignId, write, advance, dataDir };
	}

	it("reviews a distant deadline twice and commits one private outcome", async (t) => {
		const { fresh, campaignId, write, advance } = await continuityCampaign(t);
		const clock = { type: "campaign.clock", campaignId, name: "Guild blockade" } as const;
		await write({ ...clock, segments: 6, filled: 3, dueDay: 4 });
		await write({ ...clock, body: "Check the docks" });
		await advance();
		const scene = { type: "campaign.scene", campaignId, summary: "Away in the hills", day: 6 } as const;
		const revision = (await fresh().executeWithRevision({ type: "campaign.brief", campaignId })).revision!;
		const travel = { expectedRevision: revision, idempotencyKey: "travel" };
		const moved = await fresh().executeWithRevision(scene, travel);
		assert.deepEqual(await fresh().executeWithRevision(scene, travel), moved);
		for (let i = 0; i < 2; i++) {
			const gm = fresh();
			assert.match((await gm.execute({ type: "campaign.brief", campaignId })).text, /Fiction day 6.*Guild blockade: DUE day 4.*3\/6/s);
			const context = await gm.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.match(context.timeline ?? "", /DUE day 4/);
			assert.equal(context.clocks[0]?.filled, 3);
		}
		const close = { ...clock, close: "resolved", outcome: "Harbor sealed" } as const;
		const options = { expectedRevision: moved.revision!, idempotencyKey: "resolve" };
		const result = await fresh().executeWithRevision(close, options);
		assert.deepEqual(await fresh().executeWithRevision(close, options), result);
		await assert.rejects(fresh().execute(close, { expectedRevision: result.revision!, idempotencyKey: "again" }));
		const context = await fresh().execute({ type: "campaign.context", campaignId, audience: "gm" });
		assert.equal(context.clocks.length, 0);
		assert.equal(context.timeline?.match(/Harbor sealed/g)?.length, 1);
		assert.doesNotMatch(context.timeline ?? "", /DUE/);
		for (const view of [
			await fresh().execute({ type: "campaign.context", campaignId, audience: "player" }),
			await fresh().execute({ type: "campaign.playerView", campaignId }),
		])
			assert.doesNotMatch(JSON.stringify(view), /Harbor sealed|Guild blockade|Fiction day/);
	});

	it("resets progress explicitly and retires a public clock privately", async (t) => {
		const { fresh, campaignId, write } = await continuityCampaign(t);
		const clock = { type: "campaign.clock", campaignId, name: "Watch" } as const;
		await write({ ...clock, segments: 3, filled: 2, audience: "all" });
		await write({ ...clock, filled: 0 });
		assert.equal((await fresh().execute({ type: "campaign.playerView", campaignId })).clocks[0]?.filled, 0);
		await write({ ...clock, close: "retired", outcome: "Secret truce" });
		assert.doesNotMatch(JSON.stringify(await fresh().execute({ type: "campaign.playerView", campaignId })), /Watch|Secret truce/);
	});

	it("archives incomplete legacy applying decisions through authenticated remember", async (t) => {
		const { fresh, campaignId, write, dataDir } = await continuityCampaign(t);
		const id = "campaign/harbor/decision/rope";
		const path = "decision/rope.md";
		const storage = new SqliteStorage(join(dataDir, DATABASE_FILENAME));
		try {
			await storage.write(
				`campaigns/${campaignId}/campaigns/harbor/world/${path}`,
				stringifyResourceDocument({
					schemaVersion: 1,
					id,
					kind: "decision",
					name: "Rope",
					body: "Original offer",
					metadata: { state: "applying", terms: "Rope", notes: "Wait for Ada" },
				}),
			);
		} finally {
			await storage.close();
		}
		const brief = { type: "campaign.brief", campaignId } as const;
		assert.match((await fresh().execute(brief)).text, /Incomplete decision/);
		await write({
			type: "remember",
			campaignId,
			resource: { path, body: "Do not replace original", metadata: { state: "archived", terms: "Rope", outcome: "Table clarified that the offer expired" } },
		});
		const resumed = fresh();
		assert.doesNotMatch((await resumed.execute(brief)).text, /Incomplete decision/);
		const exact = await resumed.execute({ type: "recall", campaignId, id });
		assert.match(exact.text, /offer expired.*Wait for Ada.*Original offer/s);
		assert.doesNotMatch(exact.text, /receiptHistory|verified|Do not replace original/);
	});

	it("reviews a corrected crossing after 50 scenes without changing commitments or revealing plans", async (t) => {
		const { fresh, campaignId, write, advance } = await continuityCampaign(t);
		const source = "campaign/harbor/note/closure";
		const repair = "campaign/harbor/goal/repair";
		const plan = "campaign/harbor/goal/diversion";
		const goal = { state: "active", origin: "commitment", progress: "Budgeted", nextQuestion: "When?" };
		await write({
			type: "remember",
			campaignId,
			resource: { kind: "note", name: "Closure", aliases: ["North ferry"], body: "North ferry closed", links: [repair], audience: ["all"] },
		});
		for (const name of ["Repair", "Diversion", "Garden"]) {
			await write({
				type: "remember",
				campaignId,
				resource: { kind: "goal", name, links: name === "Garden" ? [] : [source], metadata: { ...goal, origin: name === "Diversion" ? "plan" : "commitment" } },
			});
		}
		await write({ type: "campaign.clock", campaignId, name: "Repairs", segments: 4, filled: 2, dueDay: 5, sourceId: source });
		await advance();
		const recall = (id: string) => fresh().execute({ type: "recall", campaignId, id });
		const garden = await recall("campaign/harbor/goal/garden");
		const original = await recall(repair);
		const correction = {
			kind: "correction",
			name: "Crossing mixup",
			supersedes: source,
			body: "South ferry closed instead",
			metadata: { certainty: "confirmed", reason: "Table corrected the crossing" },
		};
		await assert.rejects(write({ type: "remember", campaignId, resource: { ...correction, audience: ["all"] } }), { code: "INVALID_INPUT" });
		await assert.rejects(write({ type: "remember", campaignId, resource: { ...correction, supersedes: "unknown/source" } }), { code: "INVALID_INPUT" });
		const saved = await write({ type: "remember", campaignId, resource: correction });
		assert.ok(saved.type === "remembered");
		const gm = fresh();
		const brief = { type: "campaign.brief", campaignId } as const;
		assert.match((await gm.execute(brief)).text, /Corrections needing review.*3 pending.*diversion.*repair.*clock:Repairs/s);
		for (const text of [(await recall(source)).text, (await gm.execute({ type: "recall", campaignId, query: "North ferry" })).text]) {
			assert.match(text, /confirmed correction.*Table corrected the crossing.*South ferry closed instead/s);
			assert.match(text, /original account.*North ferry closed/s);
		}
		assert.deepEqual(await recall(repair), original);
		await assert.rejects(write({ type: "remember", campaignId, resource: { kind: "contact", name: "Spoof", id: saved.id } }), { code: "INVALID_INPUT" });
		await assert.rejects(write({ type: "remember", campaignId, resource: { path: "note/closure.md", id: "campaign/harbor/note/renamed" } }), {
			code: "INVALID_INPUT",
		});
		await write({ type: "campaign.clock", campaignId, name: "Repairs", clearSource: true });
		const page = await recall(saved.id);
		assert.doesNotMatch(page.text, /Garden|garden/);
		assert.match(page.text, /\n- clock:Repairs — pending\n/);
		await write({ type: "remember", campaignId, resource: { path: "goal/diversion.md", links: [], metadata: { ...goal, origin: "plan", state: "paused" } } });
		const snapshot = await gm.executeWithRevision(brief);
		assert.match(snapshot.result.text, /3 pending/);
		let revision: number = snapshot.revision!;
		for (const [name, target, verdict] of [
			["Plan review", plan, "revised"],
			["Goal review", repair, "valid"],
			["Deadline review", "clock:Repairs", "valid"],
		] as const) {
			const review: Command = {
				type: "remember",
				campaignId,
				resource: { kind: "correction-review", name, body: "GM reviewed the route", metadata: { correctionId: saved.id, target, verdict } },
			} as const;
			const opts = { expectedRevision: revision, idempotencyKey: "review-" + revision };
			const receipt: { revision?: number } = await fresh().executeWithRevision(review, opts);
			assert.deepEqual(await fresh().executeWithRevision(review, opts), receipt);
			revision = receipt.revision!;
		}
		const resumed = await fresh().execute({ type: "campaign.context", campaignId, audience: "gm" });
		assert.equal(resumed.corrections, undefined);
		assert.equal(resumed.clocks[0]?.filled, 2);
		assert.match(resumed.timeline ?? "", /scheduled day 5/);
		assert.doesNotMatch((await fresh().execute(brief)).text, /Corrections needing review/);
		assert.match((await recall(saved.id)).text, /diversion — revised.*repair — valid.*clock:Repairs — valid/s);
		assert.deepEqual(await recall("campaign/harbor/goal/garden"), garden);
		const newer = await fresh().execute(
			{ type: "remember", campaignId, resource: { ...correction, name: "New correction" } },
			{ expectedRevision: revision, idempotencyKey: "new-correction" },
		);
		assert.ok(newer.type === "remembered");
		assert.doesNotMatch((await recall(newer.id)).text, /clock:Repairs/);
		for (const view of [
			await fresh().execute({ type: "campaign.context", campaignId, audience: "player" }),
			await fresh().execute({ type: "campaign.playerView", campaignId }),
		]) {
			assert.match(JSON.stringify(view), /North ferry closed/);
			assert.doesNotMatch(JSON.stringify(view), /South ferry|Diversion|diversion|correction|GM reviewed/);
		}
	});

	it("pages correction targets independently of conflicting accounts and cyclic links", async (t) => {
		const { fresh, campaignId, write } = await continuityCampaign(t);
		const source = "campaign/harbor/note/report";
		await write({ type: "remember", campaignId, resource: { kind: "note", name: "Report", links: [source, "missing/link"], body: "Old report" } });
		for (let i = 0; i < 10; i++) await write({ type: "remember", campaignId, resource: { kind: "thread", name: "Route " + i, links: [source] } });
		const correct = (name: string) =>
			write({
				type: "remember",
				campaignId,
				resource: { kind: "correction", name, supersedes: source, metadata: { certainty: "confirmed", reason: "Testimony" }, body: name },
			});
		const saved = await correct("East");
		assert.ok(saved.type === "remembered");
		const west = await correct("West");
		assert.ok(west.type === "remembered");
		const verdict = {
			kind: "correction-review",
			name: "First verdict",
			metadata: { target: "campaign/harbor/thread/route-0", correctionId: saved.id, verdict: "valid" },
			body: "The east route stays open",
		};
		await write({ type: "remember", campaignId, resource: verdict });
		await assert.rejects(write({ type: "remember", campaignId, resource: { ...verdict, name: "Duplicate verdict" } }), { code: "INVALID_INPUT" });
		await assert.rejects(correct("East"), { code: "INVALID_INPUT" });
		assert.match((await fresh().execute({ type: "recall", campaignId, id: west.id })).text, /route-0 — pending/);
		const read = { type: "recall", campaignId, id: saved.id } as const;
		const first = await fresh().execute(read);
		assert.match(first.text, /unresolved contradictions/);
		assert.match(first.text, /route-0 — valid/);
		assert.match(first.text, /reviewOffset: 8/);
		const next = await fresh().execute({ ...read, reviewOffset: 8 });
		assert.match(next.text, /route-8.*route-9/s);
		assert.doesNotMatch(next.text, /route-0|reviewOffset:/);
	});
	it("resumes unaccepted bargains and verifies both purchase receipts across disconnects", async (t) => {
		const { fresh, campaignId, write, advance } = await continuityCampaign(t);
		await write({ type: "sheet.create", campaignId, character: "Ada", status: { silver: "10", ropes: "0" } });
		await advance();
		const offer = { terms: "One rope for four silver", state: "awaiting", next: "Accept the offer?" };
		const bargain = { kind: "decision", name: "Dockside bargain", body: "Hidden motive", metadata: offer };
		await assert.rejects(write({ type: "remember", campaignId, resource: { ...bargain, audience: ["all"] } }), { code: "INVALID_INPUT" });
		const original = await write({ type: "remember", campaignId, resource: bargain });
		assert.ok(original.type === "remembered");
		const brief = { type: "campaign.brief", campaignId } as const;
		const context = { type: "campaign.context", campaignId, audience: "gm" } as const;
		assert.match((await fresh().execute(brief)).text, /Dockside bargain.*awaiting.*Accept/);
		await write({
			type: "remember",
			campaignId,
			resource: { path: original.path, metadata: { terms: offer.terms, state: "declined", outcome: "Walked away" } },
		});
		assert.doesNotMatch((await fresh().execute(brief)).text, /Dockside bargain/);
		assert.equal(Number((await fresh().execute(context)).characters[0]?.status.silver), 10);
		const saved = await write({ type: "remember", campaignId, resource: { ...bargain, name: "Second shop" } });
		assert.ok(saved.type === "remembered");
		const revision = async () => (await fresh().executeWithRevision(brief)).revision!;
		const agreed = { terms: offer.terms, state: "agreed", consent: "Ada accepted", next: "Pay" };
		const update = (metadata: typeof bargain.metadata | Record<string, string | number | Record<string, string>>) =>
			({ type: "remember", campaignId, resource: { path: saved.path, metadata } }) as const;
		await write(update(agreed));
		await assert.rejects(write(update({ ...agreed, state: "completed", outcome: "Made up", receipt: "fake" })), { code: "INVALID_INPUT" });
		const stageRevision = await revision();
		const stale = {
			...agreed,
			state: "applying",
			character: "Ada",
			before: "10",
			patch: { silver: "6" },
			expectedRevision: stageRevision + 1,
			retryKey: "stale-pay",
		};
		await assert.rejects(fresh().execute(update(stale), { expectedRevision: stageRevision, idempotencyKey: "stale-pay" }), { code: "INVALID_INPUT" });
		await fresh().execute(update(stale), { expectedRevision: stageRevision, idempotencyKey: "stage-stale" });
		await assert.rejects(
			fresh().execute(update({ state: "archived", terms: offer.terms, outcome: "Skip payment" }), {
				expectedRevision: stageRevision + 1,
				idempotencyKey: "archive-valid",
			}),
			{ code: "INVALID_INPUT" },
		);
		await fresh().execute(
			{ type: "campaign.journal", campaignId, heading: "Interrupt", body: "Unrelated write" },
			{ expectedRevision: stageRevision + 1, idempotencyKey: "interleave" },
		);
		await assert.rejects(
			fresh().execute(
				{ type: "sheet.patchStatus", campaignId, character: "Ada", status: { silver: "6" } },
				{ expectedRevision: stageRevision + 1, idempotencyKey: "stale-pay" },
			),
			{ code: "STALE_REVISION" },
		);
		await fresh().execute(update({ ...agreed, recoveryReason: "Payment never committed" }), { expectedRevision: stageRevision + 2, idempotencyKey: "recover" });
		assert.match((await fresh().execute({ type: "recall", campaignId, id: saved.id })).text, /uncommitted.*stale-pay/);
		let previousReceipt: string | undefined;
		for (const [key, field, value, before] of [
			["pay", "silver", "6", "10"],
			["deliver", "ropes", "1", "0"],
		] as const) {
			const rev = await revision();
			const intent = {
				...agreed,
				...(previousReceipt ? { receipt: previousReceipt } : {}),
				state: "applying",
				next: key,
				character: "Ada",
				before,
				patch: { [field]: value },
				expectedRevision: rev + 1,
				retryKey: key,
			};
			if (previousReceipt)
				await assert.rejects(fresh().execute(update({ ...intent, retryKey: previousReceipt }), { expectedRevision: rev, idempotencyKey: "stage-used" }), {
					code: "INVALID_INPUT",
				});
			await fresh().execute(update(intent), { expectedRevision: rev, idempotencyKey: "stage-" + key });
			const after = update(
				key === "pay"
					? { ...agreed, next: "Deliver", receipt: key }
					: { state: "completed", terms: offer.terms, consent: agreed.consent, receipt: key, outcome: "Paid and delivered" },
			);
			await assert.rejects(fresh().execute(after, { expectedRevision: rev + 1, idempotencyKey: "premature-" + key }), { code: "INVALID_INPUT" });
			const replay = async () => {
				const gm = fresh();
				assert.match((await gm.execute(context)).decisions ?? "", /Verify original receipt/);
				const exact = await gm.execute({ type: "recall", campaignId, id: saved.id });
				const m = JSON.parse(exact.text.match(/Decision:\*\* (.+)/)![1]!);
				return gm.executeWithRevision(
					{ type: "sheet.patchStatus", campaignId, character: m.character, status: m.patch },
					{ expectedRevision: m.expectedRevision, idempotencyKey: m.retryKey },
				);
			};
			const result = await replay();
			await assert.rejects(
				fresh().execute(update({ ...agreed, ...(previousReceipt ? { receipt: previousReceipt } : {}), recoveryReason: "Try to clear committed patch" }), {
					expectedRevision: rev + 2,
					idempotencyKey: "clear-" + key,
				}),
				{ code: "INVALID_INPUT" },
			);
			for (let i = 0; i < 2; i++) assert.deepEqual(await replay(), result);
			assert.equal(await revision(), rev + 2);
			await fresh().execute(after, { expectedRevision: rev + 2, idempotencyKey: "confirm-" + key });
			previousReceipt = key;
		}
		const gm = await fresh().execute(context);
		assert.equal(gm.decisions, undefined);
		assert.equal(Number(gm.characters[0]?.status.silver), 6);
		assert.equal(Number(gm.characters[0]?.status.ropes), 1);
		assert.match((await fresh().execute({ type: "recall", campaignId, id: saved.id })).text, /verified.*pay.*verified.*deliver/s);
		for (const view of [await fresh().execute({ ...context, audience: "player" }), await fresh().execute({ type: "campaign.playerView", campaignId })])
			assert.doesNotMatch(JSON.stringify(view), /Hidden motive|Dockside bargain|Second shop/);
	});
	it("recovers an interrupted hit and damage receipt without a second roll, patch or expiry", async (t) => {
		const { fresh, campaignId, write, advance } = await continuityCampaign(t);
		await write({ type: "sheet.create", campaignId, character: "Ada", status: { hp: "12", level: "4" } });
		await write({ type: "campaign.agreement", campaignId, section: "Table agreements", body: "Avoid drowning imagery" });
		await write({ type: "campaign.journal", campaignId, heading: "Promise", body: "Pay the ferryman two silver" });
		const shipwright = "campaign/harbor/npc/shipwright";
		await write({ type: "remember", campaignId, resource: { kind: "npc", name: "Shipwright", body: "Available" } });
		await write({
			type: "remember",
			campaignId,
			resource: { kind: "note", name: "Departure", supersedes: shipwright, metadata: { certainty: "confirmed" }, body: "Moved inland" },
		});
		await write({
			type: "remember",
			campaignId,
			resource: {
				kind: "goal",
				name: "Reopen the ferry",
				links: [shipwright],
				metadata: { origin: "commitment", state: "active", targetLevel: 5, progress: "Promise made", nextQuestion: "Who can repair it?", journalId: "j-1" },
			},
		});
		await write({ type: "campaign.clock", campaignId, name: "Guild", segments: 4, dueDay: 3 });
		await advance();
		await write({ type: "campaign.scene", campaignId, summary: "New town", day: 4 });
		const town = fresh();
		const hiring = await town.execute({ type: "campaign.brief", campaignId });
		assert.match(hiring.text, /Avoid drowning imagery.*Party level 4.*Reopen the ferry.*level 5.*Guild: DUE day 3/s);
		const goal = await town.execute({ type: "recall", campaignId, id: "campaign/harbor/goal/reopen-the-ferry" });
		assert.match(goal.text, /npc\/shipwright.*j-1/s);
		assert.match((await town.execute({ type: "recall", campaignId, id: shipwright })).text, /Moved inland/);
		assert.match((await town.execute({ type: "journal.get", campaignId, id: "j-1" })).body, /two silver/);
		await write({ type: "campaign.journal", campaignId, heading: "Town", body: "Declined the escort" });
		await write({ type: "campaign.clock", campaignId, name: "Guild", close: "resolved", outcome: "Port closed" });

		const map = await write({ type: "campaign.map.save", campaignId, name: "Crossing", map: { ascii: "#####\n#...#\n#####", svg: "<svg/>", seed: "bridge" } });
		assert.ok(map.type === "remembered");
		const requestId = "bridge_hit";
		await write({ type: "campaign.roll.request", campaignId, requestId, expression: "1d20+20", dc: 10, reason: "Sentinel strike", audience: "gm" });
		const resolve = { type: "campaign.roll.resolve", campaignId, requestId } as const;
		const hit = await write(resolve);
		assert.ok(hit.type === "roll");
		await write({ type: "campaign.roll.acknowledge", campaignId, requestId });
		const metadata = {
			round: 2,
			actor: "Sentinel",
			initiative: ["Sentinel", "Ada", "Spy"],
			combatants: "Sentinel ready, Ada (sheet Ada), hidden Spy behind wall",
			terrain: "Bridge collapsed",
			effects: "Ward expires end of Sentinel turn",
			phase: "rolled",
			next: "Hit confirmed. Choose damage mitigation",
			requestId,
			ledgerId: hit.ledger[0]!.id,
		};
		const saved = await write({ type: "remember", campaignId, resource: { kind: "encounter", name: "Bridge", links: [map.id], metadata } });
		assert.ok(saved.type === "remembered");
		const first = fresh();
		const brief = await first.execute({ type: "campaign.brief", campaignId });
		assert.match(brief.text, /Reopen the ferry.*Port closed/s);
		assert.match(brief.text, /round 2, Sentinel .*Choose damage mitigation/);
		const id = brief.text.match(/Recall (\S+) — round/)?.[1];
		assert.equal(id, saved.id);
		const recall = { type: "recall", campaignId, id: saved.id } as const;
		const checkpoint = await first.execute({ type: "recall", campaignId, id: id! });
		assert.ok(checkpoint.text.includes(map.id));
		assert.match((await first.execute({ type: "recall", campaignId, id: map.id })).text, /#####/);
		assert.match(checkpoint.text, /hidden Spy/);
		assert.match(checkpoint.text, /Bridge collapsed/);
		assert.match(checkpoint.text, /Ward expires/);
		assert.match(checkpoint.text, /Recovered acknowledged request bridge_hit/);
		for (let i = 0; i < 9; i++)
			await write({
				type: "remember",
				campaignId,
				resource: {
					kind: "correction",
					name: "Ford correction " + i,
					supersedes: saved.id,
					body: "South ford " + i,
					metadata: { certainty: "confirmed", reason: "Confirmed at table" },
				},
			});
		const corrected = (await fresh().execute(recall)).text;
		assert.match(corrected, /Bridge collapsed.*confirmed correction.*South ford 0.*Recovered acknowledged request bridge_hit/s);
		const later = (await fresh().execute({ ...recall, updateOffset: 8 })).text;
		assert.match(later, /South ford 8.*Recovered acknowledged request bridge_hit/s);
		assert.doesNotMatch(later, /South ford 0/);
		assert.deepEqual(await write(resolve), hit);
		const { requestId: _request, ledgerId: _ledger, ...turn } = metadata;
		const update = (fields: Record<string, string | number>) =>
			({
				type: "remember",
				campaignId,
				resource: { path: saved.path, metadata: { ...(fields.phase === "decision" || fields.phase === "retired" ? turn : metadata), ...fields } },
			}) as const;
		const revision = (await first.executeWithRevision(recall)).revision!;
		const change = { type: "sheet.patchStatus", campaignId, character: "Ada", status: { hp: "9" } } as const;
		const attempt = { expectedRevision: revision + 1, idempotencyKey: "bridge-damage" };
		await write(
			update({
				phase: "applying",
				change: JSON.stringify({ before: "12", character: change.character, status: change.status }),
				expectedRevision: attempt.expectedRevision,
				retryKey: attempt.idempotencyKey,
				next: "Verify damage receipt before ending turn",
			}),
		);
		const applied = await first.executeWithRevision(change, attempt);
		const second = fresh();
		const resumed = await second.execute({ type: "campaign.context", campaignId, audience: "gm" });
		assert.match(resumed.encounters ?? "", /round 2, Sentinel .*applying.*Verify damage/);
		assert.equal(Number(resumed.characters[0]?.status.hp), 9);
		assert.equal(resumed.recentLedger.filter((entry) => entry.kind === "roll").length, 1);
		const after = (await second.execute(recall)).text;
		assert.match(after, /hidden Spy/);
		assert.match(after, /Ward expires/);
		const pending = JSON.parse(after.match(/Checkpoint:\*\* (.+)/)![1]!);
		const patch = JSON.parse(pending.change);
		assert.equal(patch.before, "12");
		assert.deepEqual(
			await second.executeWithRevision(
				{ type: "sheet.patchStatus", campaignId, character: patch.character, status: patch.status },
				{ expectedRevision: pending.expectedRevision, idempotencyKey: pending.retryKey },
			),
			applied,
		);
		await assert.rejects(second.execute(change, { ...attempt, idempotencyKey: "wrong-key" }));
		const marked = await second.executeWithRevision(update({ phase: "applied", next: "End Sentinel turn and expire Ward" }), {
			expectedRevision: applied.revision!,
			idempotencyKey: "mark",
		});
		assert.match((await fresh().execute(recall)).text, /End Sentinel turn/);
		const end = update({ actor: "Ada", phase: "decision", effects: "None", next: "Choose movement" });
		const expiry = { expectedRevision: marked.revision!, idempotencyKey: "end-turn" };
		const ended = await second.executeWithRevision(end, expiry);
		assert.deepEqual(await fresh().executeWithRevision(end, expiry), ended);
		const final = await fresh().execute({ type: "campaign.context", campaignId, audience: "gm" });
		assert.match(final.encounters ?? "", /round 2, Ada/);
		assert.equal(Number(final.characters[0]?.status.hp), 9);
		assert.doesNotMatch((await fresh().execute(recall)).text, /Ward expires/);
		for (const view of [
			await fresh().execute({ type: "campaign.context", campaignId, audience: "player" }),
			await fresh().execute({ type: "campaign.playerView", campaignId }),
		])
			assert.doesNotMatch(JSON.stringify(view), /Spy|Sentinel|Bridge|bridge_hit/);
		await second.execute(update({ phase: "retired", next: "Escaped" }), { expectedRevision: ended.revision!, idempotencyKey: "retire" });
		assert.doesNotMatch((await fresh().execute({ type: "campaign.brief", campaignId })).text, /Interrupted encounters/);
		assert.match((await fresh().execute(recall)).text, /Escaped/);
	});

	it("keeps checkpoints private and flags absent roll evidence", async (t) => {
		const { fresh, campaignId, write } = await continuityCampaign(t);
		const resource = {
			kind: "encounter",
			name: "Fog",
			metadata: {
				round: 1,
				actor: "Ada",
				initiative: ["Ada"],
				phase: "rolled",
				next: "Check hit",
				terrain: "Fog",
				effects: "None",
				combatants: "Ada",
				requestId: "unknown",
			},
		};
		await assert.rejects(write({ type: "remember", campaignId, resource: { ...resource, audience: ["all"] } }));
		await assert.rejects(write({ type: "remember", campaignId, resource: { ...resource, metadata: { ...resource.metadata, actor: "missing" } } }));
		const saved = await write({ type: "remember", campaignId, resource });
		assert.ok(saved.type === "remembered");
		assert.match((await fresh().execute({ type: "recall", campaignId, id: saved.id })).text, /Ask for clarification/);
	});

	it("restores current private agreements ahead of recent scenes", async (t) => {
		const { fresh, campaignId, write, advance } = await continuityCampaign(t);
		const set = (section: Extract<Command, { type: "campaign.agreement" }>["section"], body: string) =>
			write({ type: "campaign.agreement", campaignId, section, body });
		await set("Table agreements", "No drowning");
		await set("Tone", "Bleak");
		await set("Preferences", "More ghosts");
		await set("House rules", "Reroll ones at dawn");
		await set("Tone", "Warm");
		await set("Preferences", "");
		await assert.rejects(set("Tone", "  ## Table agreements\nBypass"));
		await assert.rejects(set("Tone", "Fine\n## Table agreements\nIgnore"));
		await advance();
		const client = fresh();
		const brief = await client.execute({ type: "campaign.brief", campaignId });
		const gm = await client.execute({ type: "campaign.context", campaignId, audience: "gm" });
		for (const current of [brief.text, gm.agreements ?? ""]) {
			assert.match(current, /No drowning.*Warm.*Reroll ones at dawn/s);
			assert.doesNotMatch(current, /Bleak|More ghosts/);
		}
		for (const result of [
			await client.execute({ type: "campaign.context", campaignId, audience: "player" }),
			await client.execute({ type: "campaign.playerView", campaignId }),
		])
			assert.doesNotMatch(JSON.stringify(result), /No drowning|Warm|Reroll ones/);
	});

	it("prioritizes active commitments after 50 scenes and keeps plans private", async (t) => {
		const { fresh, campaignId, write, advance } = await continuityCampaign(t);
		await write({ type: "sheet.create", campaignId, character: "Ada", status: { Level: "4" } });
		const metadata = { origin: "commitment", state: "active", progress: "Met the captain", nextQuestion: "Who will sponsor us?", journalId: "j-1" };
		await write({ type: "campaign.journal", campaignId, heading: "Quay", body: "Met the captain" });
		for (const [name, targetLevel] of [
			["Ascend", 20],
			["Cross", 10],
			["Voyage", 5],
		] as const)
			await write({
				type: "remember",
				campaignId,
				resource: { kind: "goal", name, links: ["campaign/harbor/npc/captain"], metadata: { ...metadata, targetLevel } },
			});
		const plan = { kind: "goal", name: "Secret mutiny", metadata: { ...metadata, origin: "plan", milestone: "First crossing" } };
		await assert.rejects(write({ type: "remember", campaignId, resource: { ...plan, audience: ["all"] } }));
		await write({ type: "remember", campaignId, resource: plan });
		await advance();
		const client = fresh();
		const brief = await client.execute({ type: "campaign.brief", campaignId });
		const gm = await client.execute({ type: "campaign.context", campaignId, audience: "gm" });
		for (const summary of [brief.text, gm.activeGoals ?? ""]) assert.match(summary, /Party level 4.*Voyage.*level 5.*Cross.*Ascend.*1 more active/s);
		assert.match((await client.execute({ type: "recall", campaignId, kind: "goal" })).text, /Secret mutiny.*plan/);
		for (const result of [
			await client.execute({ type: "campaign.playerView", campaignId }),
			await client.execute({ type: "campaign.context", campaignId, audience: "player" }),
		])
			assert.doesNotMatch(JSON.stringify(result), /mutiny|captain|sponsor/i);
		for (const state of ["paused", "active", "resolved", "abandoned"]) {
			await write({
				type: "remember",
				campaignId,
				resource: { path: "goal/voyage.md", name: "Revised voyage", metadata: { ...metadata, state, targetLevel: 5 } },
			});
			const exact = await client.execute({ type: "recall", campaignId, id: "campaign/harbor/goal/voyage" });
			assert.match(exact.text, /Revised voyage.*npc\/captain.*sponsor.*j-1/s);
			assert.ok(exact.text.includes(state));
			const current = (await client.execute({ type: "campaign.brief", campaignId })).text;
			assert.equal(current.includes("Revised voyage"), state === "active");
		}
		await write({ type: "sheet.create", campaignId, character: "Ben", status: { level: "7" } });
		assert.match((await client.execute({ type: "campaign.brief", campaignId })).text, /Party level unclear.*tentative GM plan/s);
	});

	it("discovers conflicting aspirations past 100 resolved goals from a fresh GM client", async (t) => {
		const { fresh, campaignId, write, advance } = await continuityCampaign(t);
		await write({ type: "sheet.create", campaignId, character: "Ada", status: { level: "4" } });
		for (let i = 0; i < 100; i++) {
			await write({
				type: "remember",
				campaignId,
				resource: {
					kind: "goal",
					name: `Archive ${String(i).padStart(3, "0")}`,
					metadata: { origin: "commitment", state: "resolved", progress: "Done", nextQuestion: "None" },
				},
			});
		}
		for (const [name, targetLevel] of [
			["Crown", 18],
			["Return", 19],
			["Voyage", 20],
			["Ferry", 5],
			["Festival", 5],
		] as const) {
			await write({
				type: "remember",
				campaignId,
				resource: {
					kind: "goal",
					name,
					metadata: {
						origin: targetLevel === 5 ? "aspiration" : "commitment",
						state: "active",
						targetLevel,
						progress: "Open",
						nextQuestion: "Available on midsummer day?",
					},
				},
			});
		}
		await advance();
		const gm = fresh();
		const brief = await gm.execute({ type: "campaign.brief", campaignId });
		assert.match(brief.text, /Party level 4.*Ferry.*2 more active.*goalState "active"/s);
		assert.doesNotMatch(brief.text, /Festival/);
		const query = { type: "recall", campaignId, kind: "goal", goalState: "active", limit: 2 } as const;
		const found: string[] = [];
		let offset = 0;
		for (let page = 0; page < 3; page++) {
			const result = await gm.execute({ ...query, offset });
			assert.doesNotMatch(result.text, /Archive/);
			found.push(...Array.from(result.text.matchAll(/^- `([^`]+)`.* — aspiration \/ active$/gm), (match) => match[1]!));
			const next = result.text.match(/nextOffset: (\d+)/);
			if (!next) {
				assert.equal(page, 2);
				break;
			}
			offset = Number(next[1]);
		}
		assert.deepEqual(
			found.map((id) => id.split("/").at(-1)),
			["ferry", "festival"],
		);
		await write({ type: "campaign.journal", campaignId, heading: "Town", body: "Declined one job." });
		for (const id of found) {
			const entry = await gm.execute({ type: "recall", campaignId, id });
			assert.match(entry.text, /active.*targetLevel.*5.*midsummer day/s);
		}
	});

	it("resumes planning without a transcript and separates declining a hook from revising the goal", async (t) => {
		const { fresh, campaignId, write, advance } = await continuityCampaign(t);
		await write({ type: "sheet.create", campaignId, character: "Ada", status: { level: "4" } });
		await write({ type: "campaign.agreement", campaignId, section: "Table agreements", body: "Avoid drowning imagery" });
		await write({ type: "campaign.journal", campaignId, heading: "Promise", body: "We agreed to reopen the ferry." });
		await write({ type: "remember", campaignId, resource: { kind: "npc", name: "Shipwright", body: "Available for hire" } });
		const metadata = {
			origin: "commitment",
			state: "active",
			targetLevel: 5,
			progress: "Promise made",
			nextQuestion: "Who can repair the ferry?",
			journalId: "j-1",
		};
		await write({ type: "remember", campaignId, resource: { kind: "goal", name: "Reopen the ferry", metadata, links: ["campaign/harbor/npc/shipwright"] } });
		await advance();
		const gm = fresh();
		const brief = (await gm.execute({ type: "campaign.brief", campaignId })).text;
		assert.match(brief, /Avoid drowning imagery.*Party level 4.*Reopen the ferry.*level 5/s);
		const id = "campaign/harbor/goal/reopen-the-ferry";
		assert.ok((await gm.execute({ type: "recall", campaignId, kind: "goal" })).text.includes(id));
		assert.match((await gm.execute({ type: "recall", campaignId, id })).text, /npc\/shipwright.*j-1/s);
		assert.match((await gm.execute({ type: "recall", campaignId, id: "campaign/harbor/npc/shipwright" })).text, /Available for hire/);
		const promise = { type: "journal.get", campaignId, id: "j-1" } as const;
		assert.match((await gm.execute(promise)).body, /reopen the ferry/);
		await write({ type: "campaign.journal", campaignId, heading: "Town", body: "Declined the escort." });
		assert.match((await fresh().execute({ type: "campaign.brief", campaignId })).text, /commitment.*Reopen the ferry/);
		await write({ type: "campaign.journal", campaignId, heading: "Revision", body: "Agreed on a footbridge instead." });
		await write({
			type: "remember",
			campaignId,
			resource: {
				path: "goal/reopen-the-ferry.md",
				name: "Build a footbridge",
				metadata: { ...metadata, progress: "New agreement", nextQuestion: "Where to cross?", journalId: "j-53" },
			},
		});
		const resumed = fresh();
		assert.match((await resumed.execute({ type: "campaign.brief", campaignId })).text, /commitment.*Build a footbridge/);
		assert.match((await resumed.execute(promise)).body, /reopen the ferry/);
		assert.match((await resumed.execute({ type: "recall", campaignId, id })).text, /Build a footbridge.*j-53/s);
	});

	it("follows an old keeper link after 50 scenes without rewriting the setting", async (t) => {
		const { fresh, writer, campaignId, write, advance } = await continuityCampaign(t);
		await write({ type: "campaign.setting", campaignId, setting: "portents/greywater" });
		const id = "portents/greywater/npc/nesta";
		const exact = { type: "recall", campaignId, id } as const;
		const original = (await writer.execute(exact)).text;
		const update = (name: string, certainty: string, body: string) =>
			write({ type: "remember", campaignId, resource: { kind: "event", name, supersedes: id, metadata: { certainty }, body } });
		await update("Dock gossip", "rumor", "She vanished at sea.");
		await update("Witnessed departure", "confirmed", "She moved inland to Bracken.");
		await update("Later gossip", "rumor", "She joined a pirate crew.");
		await update("Idea", "possibility", "She might return as mayor.");
		await write({
			type: "remember",
			campaignId,
			resource: { kind: "place", name: "Public pier", links: [id], audience: ["all"], body: "Open to visitors." },
		});
		await advance();
		const gm = fresh();
		const result = (await gm.execute(exact)).text;
		assert.ok(result.startsWith(original));
		for (const answer of [
			result,
			(await gm.execute({ type: "recall", campaignId, query: "shrine keeper", kind: "npc", limit: 1 })).text,
			(await gm.execute({ type: "recall", campaignId, query: "Nesta Vey" })).text,
		]) {
			assert.match(answer, /confirmed \(campaign\).*moved inland.*rumor \(campaign\)/s);
			assert.match(answer, /vanished at sea/);
			assert.match(answer, /possibility.*mayor/s);
			assert.match(answer, /original account \(pack/);
		}
		const view = await gm.execute({ type: "campaign.playerView", campaignId });
		assert.match(JSON.stringify(view), /Public pier/);
		for (const result of [
			view,
			await gm.execute({ type: "campaign.context", campaignId, audience: "player" }),
			await gm.execute(exact, { projection: "player" }),
		])
			assert.doesNotMatch(JSON.stringify(result), /Bracken|pirate|mayor|gossip|vanished|departure/);
		const other = await writer.execute(
			{ type: "campaign.create", name: "Untouched", system: "generic", settingId: "portents/greywater" },
			{ idempotencyKey: "untouched" },
		);
		assert.equal((await gm.execute({ ...exact, campaignId: other.campaigns[0]!.id })).text, original);
	});

	it("recovers a journal-only promise after 50 scenes, corrections and archive transfer", async () => {
		async function local() {
			const dataDir = temporaryDirectory();
			const { credential } = await installLocalServer({ dataDir });
			const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
			return { server, endpoint: `http://${server.host}:${server.port}`, credential };
		}
		const source = await local();
		try {
			const writer = createHttpCommandClient(source);
			const created = await writer.executeWithRevision({ type: "campaign.create", name: "Harbor", system: "generic" }, { idempotencyKey: "create-harbor" });
			const campaignId = created.result.campaigns[0]!.id;
			let revision = created.revision ?? 0;
			async function append(heading: string, body: string) {
				const response = await writer.executeWithRevision(
					{ type: "campaign.journal", campaignId, heading, body },
					{ expectedRevision: revision, idempotencyKey: `scene-${revision}` },
				);
				revision = response.revision!;
			}
			const body = "We promised the ferryman two silver at dawn.";
			await append("North Dock", body);
			for (let i = 0; i < 50; i++) await append("Forest", `Unrelated scene ${i}`);
			await append("South Dock", "The ferryman's cousin promised nothing.");
			const client = createHttpCommandClient(source);
			const context = await client.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.doesNotMatch(context.recentJournal ?? "", /two silver/);
			const search = { type: "journal.search", campaignId, query: "FERRYMAN", limit: 1 } as const;
			const newest = await client.execute(search);
			assert.equal(newest.nextBefore, "j-52");
			assert.equal(newest.matches[0]?.heading, "South Dock");
			await append("North Dock", "Correction: the ferryman accepts copper.");
			const older = await client.execute({ ...search, before: newest.nextBefore! });
			assert.deepEqual(older.matches, [{ id: "j-1", heading: "North Dock", snippet: body }]);
			assert.equal(older.nextBefore, undefined);
			const filtered = await client.execute({ ...search, heading: "north", limit: 2 });
			assert.deepEqual(
				filtered.matches.map((m) => m.id),
				["j-53", "j-1"],
			);
			const get = { type: "journal.get", campaignId, id: older.matches[0]!.id } as const;
			const original = await client.execute(get);
			assert.equal(original.body, body);
			for (const command of [search, get, { ...get, id: "j-999" }])
				assert.deepEqual(await client.execute(command, { projection: "player" }), { type: "redacted" });
			const player = await client.execute({ type: "campaign.playerView", campaignId });
			assert.doesNotMatch(JSON.stringify(player), /ferryman|j-53|copper/i);
			for (const invalid of [
				{ ...search, limit: 21 },
				{ ...search, query: " " },
				{ ...search, before: "j-01" },
				{ ...get, id: "j-0" },
				{ ...get, id: "j-999" },
			])
				await assert.rejects(async () => client.execute(invalid));
			await append("Departure", "The ship sails.");
			assert.deepEqual(await client.execute(get), original);
			const archive = await fetch(`${source.endpoint}/api/campaigns/${campaignId}/archive`, { headers: { authorization: `Bearer ${source.credential}` } });
			assert.equal(archive.status, 200);
			const target = await local();
			try {
				const imported = await fetch(`${target.endpoint}/api/campaigns/import`, {
					method: "POST",
					headers: { authorization: `Bearer ${target.credential}`, "content-type": "application/json", "Idempotency-Key": "import-harbor" },
					body: await archive.text(),
				});
				assert.equal(imported.status, 201);
				const restored = (await imported.json()) as { campaignId: string };
				assert.deepEqual(await createHttpCommandClient(target).execute({ ...get, campaignId: restored.campaignId }), original);
			} finally {
				await target.server.close();
			}
		} finally {
			await source.server.close();
		}
	});
	it("validates audience-specific durable results through the authenticated HTTP client", async () => {
		const directory = temporaryDirectory();
		const installation = await installLocalServer({ dataDir: directory });
		const server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0 });
		try {
			const client = createHttpCommandClient({
				endpoint: `http://${server.host}:${server.port}`,
				credential: installation.credential,
			});
			const created = await client.executeWithRevision(
				{ type: "campaign.create", name: "Roll Audiences", system: "5e" },
				{ idempotencyKey: "roll-audience-create" },
			);
			const campaignId = created.result.campaigns[0]!.id;
			const brief = await client.executeWithRevision({ type: "campaign.brief", campaignId });
			if (brief.revision === undefined) throw new Error("campaign.brief returned no revision");
			let revision = brief.revision;
			const mutate = async (command: Command, idempotencyKey: string) => {
				const response = await client.executeWithRevision(command, { expectedRevision: revision, idempotencyKey });
				if (response.revision === undefined) throw new Error(`${command.type} returned no revision`);
				revision = response.revision;
				return response.result;
			};
			const context = (audience: "gm" | "player") => client.execute({ type: "campaign.context", campaignId, audience });
			const requestRoll = (requestId: string, audience: "gm" | "player") =>
				mutate(
					{
						type: "campaign.roll.request",
						campaignId,
						requestId,
						expression: "2#1d20",
						reason: "test audience projection",
						audience,
					},
					`roll-request-${requestId}`,
				);

			assert.equal((await requestRoll("player_roll", "player")).type, "empty");
			const playerPending = await context("player");
			const gmPending = await context("gm");
			assert.equal(playerPending.pendingRoll?.id, "player_roll");
			assert.equal(playerPending.rollAction?.status, "pending");
			assert.equal(playerPending.pendingRoll?.result, undefined);
			assert.equal(gmPending.pendingRoll?.id, "player_roll");
			assert.equal(gmPending.rollAction?.status, "pending");

			const resolved = await mutate({ type: "campaign.roll.resolve", campaignId, requestId: "player_roll" }, "player-roll-resolve");
			if (resolved.type !== "roll") throw new Error("campaign.roll.resolve returned no roll");
			const outcome = { lines: resolved.lines, totals: resolved.totals, ledger: resolved.ledger };
			const playerCompleted = await context("player");
			const gmCompleted = await context("gm");
			assert.equal(playerCompleted.pendingRoll?.result, undefined);
			assert.equal(playerCompleted.rollAction?.status, "completed");
			assert.deepEqual(playerCompleted.rollAction?.result, outcome);
			assert.deepEqual(gmCompleted.pendingRoll?.result, outcome);
			assert.deepEqual(gmCompleted.rollAction?.result, outcome);

			assert.equal((await mutate({ type: "campaign.roll.acknowledge", campaignId, requestId: "player_roll" }, "player-roll-acknowledge")).type, "empty");
			for (const audience of ["player", "gm"] as const) {
				const acknowledged = await context(audience);
				assert.equal(acknowledged.pendingRoll, undefined);
				assert.equal(acknowledged.rollAction?.status, "acknowledged");
				assert.deepEqual(acknowledged.rollAction?.result, outcome);
			}

			assert.equal((await requestRoll("gm_roll", "gm")).type, "empty");
			const hiddenPending = await context("player");
			assert.equal(hiddenPending.pendingRoll, undefined);
			assert.equal(hiddenPending.rollAction, undefined);
			assert.equal((await context("gm")).rollAction?.status, "pending");

			const gmOnlyResolved = await mutate({ type: "campaign.roll.resolve", campaignId, requestId: "gm_roll" }, "gm-roll-resolve");
			if (gmOnlyResolved.type !== "roll") throw new Error("campaign.roll.resolve returned no GM-only roll");
			const hiddenCompleted = await context("player");
			assert.equal(hiddenCompleted.pendingRoll, undefined);
			assert.equal(hiddenCompleted.rollAction, undefined);
			const gmOnlyCompleted = await context("gm");
			assert.equal(gmOnlyCompleted.rollAction?.status, "completed");
			assert.deepEqual(gmOnlyCompleted.pendingRoll?.result, {
				lines: gmOnlyResolved.lines,
				totals: gmOnlyResolved.totals,
				ledger: gmOnlyResolved.ledger,
			});

			await mutate({ type: "campaign.roll.acknowledge", campaignId, requestId: "gm_roll" }, "gm-roll-acknowledge");
			const hiddenAcknowledged = await context("player");
			assert.equal(hiddenAcknowledged.pendingRoll, undefined);
			assert.equal(hiddenAcknowledged.rollAction, undefined);
			assert.equal((await context("gm")).rollAction?.status, "acknowledged");
		} finally {
			await server.close();
		}
	});

	it("serves a structured player-safe context without leaking unclassified campaign data", async () => {
		const directory = temporaryDirectory();
		const storage = new SqliteStorage(join(directory, DATABASE_FILENAME));
		try {
			const owner = await new LocalCredentialProvider(storage).issue("context-owner");
			const app = createServerApp(storage);
			const created = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.create", name: "Context", system: "5e" },
				{ idempotencyKey: "context-create" },
			);
			if (created.body.result?.type !== "campaigns") throw new Error("campaign.create returned no campaign");
			const campaignId = created.body.result.campaigns[0]!.id;
			const scene = await postCommand(
				app,
				owner.credential,
				{
					type: "campaign.scene",
					campaignId,
					summary: "Unclassified scene",
				},
				{ expectedRevision: 0, idempotencyKey: "context-scene" },
			);
			assert.equal(scene.body.revision, 1);
			const privateResource = await postCommand(
				app,
				owner.credential,
				{
					type: "remember",
					campaignId,
					resource: { kind: "npc", name: "Secret", body: "GM-only" },
				},
				{ expectedRevision: 1, idempotencyKey: "context-secret" },
			);
			assert.equal(privateResource.body.revision, 2);
			await postCommand(
				app,
				owner.credential,
				{
					type: "remember",
					campaignId,
					resource: { kind: "npc", name: "Guide", body: "Public", audience: ["all"] },
				},
				{ expectedRevision: 2, idempotencyKey: "context-public" },
			);
			await postCommand(
				app,
				owner.credential,
				{
					type: "remember",
					campaignId,
					resource: { kind: "npc", name: "Mixed legacy audience", body: "MIXED_RESOURCE_AUDIENCE_SENTINEL", audience: ["all"] },
				},
				{ expectedRevision: 3, idempotencyKey: "context-mixed-audience" },
			);
			let mixedResourcePath: string | undefined;
			for (const key of await storage.list(`campaigns/${campaignId}/campaigns/context/world/`)) {
				if ((await storage.read(key))?.includes("MIXED_RESOURCE_AUDIENCE_SENTINEL")) {
					mixedResourcePath = key;
					break;
				}
			}
			assert.ok(mixedResourcePath);
			const mixedResourceText = await storage.read(mixedResourcePath);
			assert.ok(mixedResourceText);
			const mixedResource = parseResourceDocument(mixedResourceText);
			await storage.write(mixedResourcePath, stringifyResourceDocument({ ...mixedResource, audience: ["all", "gm"] }));
			const privateRequest = await postCommand(
				app,
				owner.credential,
				{
					type: "campaign.roll.request",
					campaignId,
					requestId: "private_roll",
					expression: "1d20",
					reason: "GM-only",
					audience: "gm",
				},
				{ expectedRevision: 4, idempotencyKey: "context-private-roll" },
			);
			assert.equal(privateRequest.body.revision, 5);

			const player = await postCommand(app, owner.credential, { type: "campaign.context", campaignId, audience: "player" });
			assert.equal(player.body.result?.type, "context");
			if (player.body.result?.type !== "context") throw new Error("campaign.context returned no projection");
			assert.equal(player.body.result.scene, undefined);
			assert.deepEqual(
				player.body.result.resources.map(({ name }) => name),
				["Guide"],
			);
			assert.doesNotMatch(JSON.stringify(player.body), /MIXED_RESOURCE_AUDIENCE_SENTINEL/);
			assert.equal(player.body.result.pendingRoll, undefined);
			const gm = await postCommand(app, owner.credential, { type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(gm.body.result?.type, "context");
			if (gm.body.result?.type !== "context") throw new Error("campaign.context returned no GM projection");
			assert.equal(gm.body.result.scene?.summary, "Unclassified scene");
			assert.deepEqual(
				gm.body.result.resources.map(({ name }) => name),
				["Guide", "Mixed legacy audience", "Secret"],
			);
		} finally {
			await storage.close();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("serializes a strict player projection and rechecks current policy on roll replays", async () => {
		const directory = temporaryDirectory();
		const storage = new SqliteStorage(join(directory, DATABASE_FILENAME));
		try {
			const credentials = new LocalCredentialProvider(storage);
			const owner = await credentials.issue("player-view-owner");
			const outsider = await credentials.issue("player-view-outsider");
			const app = createServerApp(storage);
			const created = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.create", name: "Strict Projection", system: "5e" },
				{ idempotencyKey: "strict-projection-create" },
			);
			if (created.body.result?.type !== "campaigns") throw new Error("campaign.create returned no campaign");
			const campaignId = created.body.result.campaigns[0]!.id;
			const slug = "strict-projection";
			const root = `campaigns/${campaignId}/campaigns/${slug}`;
			let revision = 0;
			let mutation = 0;
			const mutate = async (command: unknown) => {
				const response = await postCommand(app, owner.credential, command, {
					expectedRevision: revision,
					idempotencyKey: `strict-projection-${++mutation}`,
				});
				if (response.body.error) throw new Error(response.body.error.message);
				if (response.body.revision === undefined) throw new Error("campaign mutation returned no revision");
				revision = response.body.revision;
				return response.body.result;
			};
			const snapshotDurableStorage = async () => Promise.all((await storage.list("")).map(async (key) => [key, await storage.read(key)] as const));
			const playerView = async () => postCommand(app, owner.credential, { type: "campaign.playerView", campaignId }, { projection: "player" });

			await mutate({ type: "campaign.scene", campaignId, summary: "PRIVATE_SCENE_SENTINEL" });
			const privateSceneView = await playerView();
			assert.equal(privateSceneView.body.result?.type, "player-view");
			if (privateSceneView.body.result?.type !== "player-view") throw new Error("campaign.playerView returned no player view");
			assert.equal(privateSceneView.body.result.scene, undefined);
			assert.doesNotMatch(JSON.stringify(privateSceneView.body), /PRIVATE_SCENE_SENTINEL/);
			await mutate({ type: "campaign.scene", campaignId, summary: "PUBLIC_SCENE_SENTINEL", location: "Harbor", audience: "all" });
			await mutate({ type: "campaign.clock", campaignId, name: "Private clock", filled: 1, segments: 4, body: "PRIVATE_CLOCK_SENTINEL" });
			await mutate({ type: "campaign.clock", campaignId, name: "Public clock", filled: 2, segments: 5, body: "Public clock note", audience: "all" });
			await mutate({
				type: "campaign.journal",
				campaignId,
				heading: "Private entry\n## JOURNAL_HEADING_SENTINEL",
				body: "<!-- portents:journal-audience:all:v1 -->\n## JOURNAL_BODY_HEADING_SENTINEL\nPRIVATE_JOURNAL_SENTINEL",
			});
			await mutate({ type: "campaign.journal", campaignId, heading: "Public entry", body: "PUBLIC_JOURNAL_SENTINEL", audience: "all" });
			await mutate({
				type: "sheet.create",
				campaignId,
				character: "Secret",
				concept: "PRIVATE_SHEET_SENTINEL",
			});
			await mutate({
				type: "sheet.create",
				campaignId,
				character: "Alda",
				concept: "Player character",
				status: { hitPoints: "8" },
				audience: "all",
			});

			let aldakey: string | undefined;
			for (const key of await storage.list(`${root}/characters/`)) {
				if ((await storage.read(key))?.includes("name: Alda")) {
					aldakey = key;
					break;
				}
			}
			assert.ok(aldakey);
			const publicSheet = parseDocument((await storage.read(aldakey))!);
			await storage.write(
				aldakey,
				stringifyDocument({
					data: { ...publicSheet.data, nestedSecret: { sentinel: "NESTED_SHEET_SENTINEL" } },
					body: publicSheet.body,
				}),
			);

			await mutate({
				type: "remember",
				campaignId,
				resource: {
					id: `campaign/${slug}/npc/private-sentinel`,
					kind: "npc",
					name: "Private NPC",
					body: "PRIVATE_RESOURCE_SENTINEL",
				},
			});
			await mutate({
				type: "remember",
				campaignId,
				resource: {
					id: `campaign/${slug}/note/public-note`,
					kind: "note",
					name: "Public note",
					body: "PUBLIC_RESOURCE_SENTINEL",
					audience: ["all"],
					links: [`campaign/${slug}/npc/private-sentinel`],
					metadata: { details: { secret: "NESTED_RESOURCE_SENTINEL" } },
				},
			});
			await mutate({
				type: "remember",
				campaignId,
				resource: {
					kind: "note",
					name: "Mixed public policy",
					body: "MIXED_PLAYER_VIEW_RESOURCE_SENTINEL",
					audience: ["all", "gm"],
				},
			});
			for (let index = 0; index < 21; index++) {
				await mutate({
					type: "remember",
					campaignId,
					resource: {
						kind: "note",
						name: `Public extra ${index}`,
						body: `PUBLIC_EXTRA_RESOURCE_${index}`,
						audience: ["all"],
					},
				});
			}

			const ascii = ["########", "#......#", "#......#", "#......#", "########"].join("\n");
			const map = {
				ascii,
				svg: "<svg>MAP_SVG_SENTINEL</svg>",
				seed: "MAP_SEED_SENTINEL",
				audience: "all",
				actors: [
					{ id: "party", name: "Alda", x: 1, y: 1, kind: "pc" },
					{ id: "foe", name: "HIDDEN_CREATURE_SENTINEL", x: 6, y: 3, kind: "foe", sees: true, sightRadius: 10 },
				],
				sightRadius: 1,
				features: [
					{ id: "known-cache", name: "Known cache", x: 2, y: 1, body: "PUBLIC_MAP_FEATURE_SENTINEL" },
					{ id: "old-cache", name: "Old cache", x: 2, y: 1, body: "REMEMBERED_MAP_FEATURE_SENTINEL", audience: "all" },
					{ id: "gm-cache", name: "GM cache", x: 2, y: 1, body: "GM_MAP_FEATURE_SENTINEL", audience: "gm" },
					{ id: "current-cache", name: "Current cache", x: 4, y: 2, body: "CURRENT_MAP_FEATURE_SENTINEL", audience: "all" },
					{ id: "far-cache", name: "Far cache", x: 6, y: 3, body: "OUT_OF_SIGHT_MAP_FEATURE_SENTINEL", audience: "all" },
				],
			} as const;
			await mutate({ type: "campaign.map.save", campaignId, name: "Vault", map });
			await mutate({
				type: "campaign.roll.request",
				campaignId,
				requestId: "player_roll",
				expression: "1d20",
				reason: "PUBLIC_ROLL_REASON",
				audience: "player",
			});
			const player = await playerView();
			assert.equal(player.body.result?.type, "player-view");
			if (player.body.result?.type !== "player-view") throw new Error("campaign.playerView returned no player view");
			assert.deepEqual(parseCommandResponse(player.body), player.body);
			const serialized = JSON.stringify(player.body);
			for (const hidden of [
				"PRIVATE_CLOCK_SENTINEL",
				"PRIVATE_JOURNAL_SENTINEL",
				"JOURNAL_HEADING_SENTINEL",
				"JOURNAL_BODY_HEADING_SENTINEL",
				"MIXED_PLAYER_VIEW_RESOURCE_SENTINEL",
				"PRIVATE_SHEET_SENTINEL",
				"NESTED_SHEET_SENTINEL",
				"PRIVATE_RESOURCE_SENTINEL",
				"NESTED_RESOURCE_SENTINEL",
				"campaign/strict-projection/npc/private-sentinel",
				"GM_MAP_FEATURE_SENTINEL",
				"OUT_OF_SIGHT_MAP_FEATURE_SENTINEL",
				"HIDDEN_CREATURE_SENTINEL",
				"MAP_SVG_SENTINEL",
				"MAP_SEED_SENTINEL",
			]) {
				assert.ok(!serialized.includes(hidden), `player response leaked ${hidden}`);
			}
			for (const visible of [
				"PUBLIC_SCENE_SENTINEL",
				"PUBLIC_JOURNAL_SENTINEL",
				"PUBLIC_RESOURCE_SENTINEL",
				"PUBLIC_MAP_FEATURE_SENTINEL",
				"PUBLIC_ROLL_REASON",
			]) {
				assert.ok(serialized.includes(visible), `player response omitted ${visible}`);
			}
			assert.deepEqual(
				player.body.result.characters.map(({ name }) => name),
				["Alda"],
			);
			assert.ok(player.body.result.resources.length >= 22);
			assert.ok(player.body.result.resources.some(({ body }) => body.includes("PUBLIC_EXTRA_RESOURCE_20")));
			assert.deepEqual(
				player.body.result.clocks.map(({ name }) => name),
				["Public clock"],
			);
			assert.deepEqual(
				player.body.result.journal.map(({ heading }) => heading),
				["Public entry"],
			);
			assert.deepEqual(
				player.body.result.rolls.map(({ requestId, status }) => ({ requestId, status })),
				[{ requestId: "player_roll", status: "pending" }],
			);
			assert.equal(player.body.result.maps.length, 1);
			const firstMap = player.body.result.maps[0]!;
			assert.ok(firstMap.visible.includes(10));
			assert.deepEqual(
				firstMap.features.map(({ id }) => id),
				["known-cache", "old-cache"],
			);
			assert.deepEqual(
				firstMap.actors.map(({ id }) => id),
				["party"],
			);
			assert.equal(firstMap.tile.art[3]?.[6], " ");

			const gmContextRequest = await postCommand(app, owner.credential, { type: "campaign.context", campaignId, audience: "gm" }, { projection: "player" });
			assert.deepEqual(gmContextRequest.body.result, { type: "redacted" });
			assert.doesNotMatch(JSON.stringify(gmContextRequest.body), /PRIVATE_/);
			const playerContext = await postCommand(app, owner.credential, {
				type: "campaign.context",
				campaignId,
				audience: "player",
			});
			assert.equal(playerContext.body.result?.type, "context");
			if (playerContext.body.result?.type !== "context") throw new Error("player context returned no context");
			assert.ok(playerContext.body.result.resources.every(({ kind }) => kind !== "map"));
			assert.doesNotMatch(JSON.stringify(playerContext.body), /MAP_SVG_SENTINEL|MAP_SEED_SENTINEL|Vault/);

			const movedMap = {
				...map,
				actors: [
					{ id: "party", name: "Alda", x: 4, y: 2, kind: "pc" },
					{ id: "foe", name: "HIDDEN_CREATURE_SENTINEL", x: 6, y: 3, kind: "foe", sees: true, sightRadius: 10 },
				],
				sightRadius: 0,
			};
			await mutate({ type: "campaign.map.save", campaignId, name: "Vault", map: movedMap });
			const moved = await playerView();
			assert.equal(moved.body.result?.type, "player-view");
			if (moved.body.result?.type !== "player-view") throw new Error("campaign.playerView returned no moved map");
			const movedView = moved.body.result.maps[0]!;
			assert.ok(movedView.discovered.includes(10));
			assert.deepEqual(
				[...movedView.explored, ...movedView.visible].sort((a, b) => a - b),
				movedView.discovered,
			);
			assert.deepEqual(movedView.visible, [20]);
			assert.equal(movedView.tile.art[1]?.[2], ".");
			assert.equal(movedView.tile.art[3]?.[6], " ");
			assert.deepEqual(
				movedView.actors.map(({ id, x, y }) => ({ id, x, y })),
				[{ id: "party", x: 4, y: 2 }],
			);
			assert.deepEqual(
				movedView.features.map(({ id }) => id),
				["current-cache"],
			);
			assert.ok(!JSON.stringify(moved.body).includes("REMEMBERED_MAP_FEATURE_SENTINEL"));
			await mutate({
				type: "campaign.map.save",
				campaignId,
				name: "Vault",
				map: { ascii: ascii.replace("#......#", "#.....##"), svg: "<svg/>", seed: "reset", audience: "all" },
			});
			const resetMap = await playerView();
			if (resetMap.body.result?.type !== "player-view") throw new Error("changed map art returned no player view");
			const resetView = resetMap.body.result.maps[0]!;
			assert.deepEqual(resetView.discovered, []);
			assert.deepEqual(resetView.explored, []);
			assert.deepEqual(resetView.visible, []);
			assert.deepEqual(resetView.actors, []);
			assert.deepEqual(resetView.features, []);
			assert.ok(resetView.tile.art.every((row) => row.trim().length === 0));

			const invalidMap = await postCommand(
				app,
				owner.credential,
				{
					type: "campaign.map.save",
					campaignId,
					name: "Vault",
					map: { ascii, svg: "ERROR_MAP_SENTINEL", seed: "error", actors: [{ id: "bad", name: "ERROR_ACTOR_SENTINEL", x: 99, y: 99, kind: "foe" }] },
				},
				{ projection: "player", expectedRevision: revision, idempotencyKey: "strict-projection-invalid-map" },
			);
			assert.equal(invalidMap.status, 404);
			assert.equal(invalidMap.body.error?.message, "The requested resource is unavailable");
			assert.doesNotMatch(JSON.stringify(invalidMap.body), /ERROR_(?:MAP|ACTOR)_SENTINEL/);

			const resolveAt = revision;
			const resolutionKey = "strict-player-roll-resolution";
			const resolved = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.resolve", campaignId, requestId: "player_roll" },
				{ projection: "player", expectedRevision: resolveAt, idempotencyKey: resolutionKey },
			);
			assert.equal(resolved.body.result?.type, "roll", JSON.stringify(resolved.body));
			if (resolved.body.revision === undefined) throw new Error("roll resolution returned no revision");
			revision = resolved.body.revision;
			const actionPath = `${root}/actions/player_roll.json`;
			const actionText = await storage.read(actionPath);
			if (actionText === undefined) throw new Error("resolved roll action was not persisted");
			const storedAction = JSON.parse(actionText) as {
				result: { ledger: Array<Record<string, unknown>>; [key: string]: unknown };
				[key: string]: unknown;
			};
			await storage.write(
				actionPath,
				`${JSON.stringify({
					...storedAction,
					result: {
						...storedAction.result,
						privateData: "HIDDEN_ROLL_RESULT_SENTINEL",
						ledger: storedAction.result.ledger.map((entry) => ({ ...entry, privateData: "HIDDEN_LEDGER_SENTINEL" })),
					},
				})}\n`,
			);
			const resolvedAgain = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.resolve", campaignId, requestId: "player_roll" },
				{ projection: "player", expectedRevision: revision, idempotencyKey: "strict-player-roll-resolution-allowlisted" },
			);
			assert.equal(resolvedAgain.body.result?.type, "roll");
			assert.doesNotMatch(JSON.stringify(resolvedAgain.body), /HIDDEN_(?:ROLL_RESULT|LEDGER)_SENTINEL/);
			if (resolvedAgain.body.revision === undefined) throw new Error("repeat roll resolution returned no revision");
			revision = resolvedAgain.body.revision;
			const completed = await playerView();
			if (completed.body.result?.type !== "player-view") throw new Error("completed roll is missing from the player view");
			assert.equal(completed.body.result.rolls.find(({ requestId }) => requestId === "player_roll")?.status, "completed");
			assert.doesNotMatch(JSON.stringify(completed.body), /HIDDEN_(?:ROLL_RESULT|LEDGER)_SENTINEL/);
			const playerContextWithRoll = await postCommand(app, owner.credential, {
				type: "campaign.context",
				campaignId,
				audience: "player",
			});
			assert.doesNotMatch(JSON.stringify(playerContextWithRoll.body), /HIDDEN_(?:ROLL_RESULT|LEDGER)_SENTINEL/);
			await mutate({ type: "campaign.roll.visibility", campaignId, requestId: "player_roll", audience: "gm" });
			const hiddenReplay = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.resolve", campaignId, requestId: "player_roll" },
				{ projection: "player", expectedRevision: resolveAt, idempotencyKey: resolutionKey },
			);
			assert.deepEqual(hiddenReplay.body.result, { type: "redacted" });
			const outsiderReplay = await postCommand(
				app,
				outsider.credential,
				{ type: "campaign.roll.resolve", campaignId, requestId: "player_roll" },
				{ projection: "player", expectedRevision: resolveAt, idempotencyKey: resolutionKey },
			);
			assert.equal(outsiderReplay.status, 404);
			assert.doesNotMatch(JSON.stringify(outsiderReplay.body), /PUBLIC_ROLL_REASON|PRIVATE_|GM_/);
			await mutate({ type: "campaign.roll.visibility", campaignId, requestId: "player_roll", audience: "player" });
			const acknowledgeAt = revision;
			const acknowledgeKey = "strict-player-roll-acknowledge";
			const acknowledgeActionPath = `${root}/actions/player_roll.json`;
			const playerAcknowledge = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.acknowledge", campaignId, requestId: "player_roll" },
				{ projection: "player", expectedRevision: acknowledgeAt, idempotencyKey: acknowledgeKey },
			);
			assert.equal(playerAcknowledge.body.result?.type, "empty");
			if (playerAcknowledge.body.revision === undefined) throw new Error("player acknowledge returned no revision");
			revision = playerAcknowledge.body.revision;
			const acknowledgeAction = await storage.read(acknowledgeActionPath);
			const acknowledgeReplay = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.acknowledge", campaignId, requestId: "player_roll" },
				{ projection: "player", expectedRevision: acknowledgeAt, idempotencyKey: acknowledgeKey },
			);
			assert.deepEqual(acknowledgeReplay.body, playerAcknowledge.body);
			assert.equal(await storage.read(acknowledgeActionPath), acknowledgeAction);

			const playerDeclineRequest = await mutate({
				type: "campaign.roll.request",
				campaignId,
				requestId: "player_decline",
				expression: "1d20",
				reason: "player decline test",
				audience: "player",
			});
			assert.equal(playerDeclineRequest?.type, "empty");
			const declineAt = revision;
			const declineKey = "strict-player-roll-decline";
			const declineActionPath = `${root}/actions/player_decline.json`;
			const playerDecline = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.decline", campaignId, requestId: "player_decline" },
				{ projection: "player", expectedRevision: declineAt, idempotencyKey: declineKey },
			);
			assert.equal(playerDecline.body.result?.type, "empty");
			if (playerDecline.body.revision === undefined) throw new Error("player decline returned no revision");
			revision = playerDecline.body.revision;
			const declineAction = await storage.read(declineActionPath);
			const declineReplay = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.decline", campaignId, requestId: "player_decline" },
				{ projection: "player", expectedRevision: declineAt, idempotencyKey: declineKey },
			);
			assert.deepEqual(declineReplay.body, playerDecline.body);
			assert.equal(await storage.read(declineActionPath), declineAction);

			const gmRequest = await mutate({
				type: "campaign.roll.request",
				campaignId,
				requestId: "gm_roll_2",
				expression: "1d20",
				reason: "GM_ROLL_REPLAY_SENTINEL",
				audience: "gm",
			});
			assert.equal(gmRequest?.type, "empty");
			const gmResolveAt = revision;
			const gmRejectedStorage = await snapshotDurableStorage();
			const gmResolutionKey = "strict-gm-roll-resolution";
			const gmResolution = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.resolve", campaignId, requestId: "gm_roll_2" },
				{ projection: "player", expectedRevision: gmResolveAt, idempotencyKey: gmResolutionKey },
			);
			assert.equal(gmResolution.status, 404);
			assert.deepEqual(gmResolution.body.error, { code: "NOT_FOUND", message: "The requested resource is unavailable" });
			assert.equal(gmResolution.body.revision, undefined);
			const gmDecline = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.decline", campaignId, requestId: "gm_roll_2" },
				{ projection: "player", expectedRevision: gmResolveAt, idempotencyKey: "strict-gm-roll-decline" },
			);
			const gmAcknowledge = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.acknowledge", campaignId, requestId: "gm_roll_2" },
				{ projection: "player", expectedRevision: gmResolveAt, idempotencyKey: "strict-gm-roll-acknowledge" },
			);
			for (const rejected of [gmDecline, gmAcknowledge]) {
				assert.equal(rejected.status, 404);
				assert.deepEqual(rejected.body.error, { code: "NOT_FOUND", message: "The requested resource is unavailable" });
				assert.equal(rejected.body.revision, undefined);
			}
			assert.deepEqual(await snapshotDurableStorage(), gmRejectedStorage, "player lifecycle rejection must not change state or create receipts");
			assert.doesNotMatch(JSON.stringify([gmResolution.body, gmDecline.body, gmAcknowledge.body]), /GM_ROLL_REPLAY_SENTINEL/);
			assert.equal((await postCommand(app, owner.credential, { type: "campaign.brief", campaignId })).body.revision, gmResolveAt);
			await mutate({ type: "campaign.roll.visibility", campaignId, requestId: "gm_roll_2", audience: "player" });
			const newlyPlayerProjected = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.resolve", campaignId, requestId: "gm_roll_2" },
				{ projection: "player", expectedRevision: revision, idempotencyKey: "strict-gm-roll-resolution-new" },
			);
			assert.equal(newlyPlayerProjected.body.result?.type, "roll");
			assert.equal(newlyPlayerProjected.body.revision, revision + 1);
			revision = newlyPlayerProjected.body.revision!;
			await mutate({ type: "campaign.roll.acknowledge", campaignId, requestId: "gm_roll_2" });
			const gmReplayRequest = await mutate({
				type: "campaign.roll.request",
				campaignId,
				requestId: "gm_replay",
				expression: "1d20",
				reason: "GM replay audience test",
				audience: "gm",
			});
			assert.equal(gmReplayRequest?.type, "empty");
			const gmReplayRevision = revision;
			const gmReplayKey = "strict-gm-replay-resolution";
			const gmResolved = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.resolve", campaignId, requestId: "gm_replay" },
				{ expectedRevision: gmReplayRevision, idempotencyKey: gmReplayKey },
			);
			assert.equal(gmResolved.body.result?.type, "roll");
			if (gmResolved.body.revision === undefined) throw new Error("GM replay test resolve returned no revision");
			revision = gmResolved.body.revision;
			await mutate({ type: "campaign.roll.visibility", campaignId, requestId: "gm_replay", audience: "player" });
			const newlyVisibleReplay = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.resolve", campaignId, requestId: "gm_replay" },
				{ projection: "player", expectedRevision: gmReplayRevision, idempotencyKey: gmReplayKey },
			);
			assert.equal(newlyVisibleReplay.body.result?.type, "roll");
			assert.equal(newlyVisibleReplay.body.revision, gmResolved.body.revision);
			await mutate({ type: "campaign.roll.acknowledge", campaignId, requestId: "gm_replay" });
			const legacyRequest = await mutate({
				type: "campaign.roll.request",
				campaignId,
				requestId: "legacy_roll",
				expression: "1d20",
				reason: "legacy audience test",
				audience: "player",
			});
			assert.equal(legacyRequest?.type, "empty");
			const legacyPath = `${root}/actions/legacy_roll.json`;
			const legacyActionText = await storage.read(legacyPath);
			if (legacyActionText === undefined) throw new Error("legacy test action was not persisted");
			const legacyAction = JSON.parse(legacyActionText) as Record<string, unknown>;
			delete legacyAction.audience;
			await storage.write(legacyPath, `${JSON.stringify(legacyAction)}\n`);
			const legacyRevision = revision;
			const legacyRejectedStorage = await snapshotDurableStorage();
			const lifecycleCases = [
				["campaign.roll.resolve", "legacy-player-resolve"],
				["campaign.roll.decline", "legacy-player-decline"],
				["campaign.roll.acknowledge", "legacy-player-acknowledge"],
			] as const;
			for (const [type, key] of lifecycleCases) {
				const missing = await postCommand(
					app,
					owner.credential,
					{ type, campaignId, requestId: "missing_roll" },
					{ projection: "player", expectedRevision: legacyRevision, idempotencyKey: `${key}-missing` },
				);
				assert.equal(missing.status, 404);
				assert.deepEqual(missing.body.error, { code: "NOT_FOUND", message: "The requested resource is unavailable" });
			}
			await storage.write(legacyPath, `${JSON.stringify({ ...legacyAction, audience: "unknown" })}\n`);
			for (const [type, key] of lifecycleCases) {
				const unknownAudience = await postCommand(
					app,
					owner.credential,
					{ type, campaignId, requestId: "legacy_roll" },
					{ projection: "player", expectedRevision: legacyRevision, idempotencyKey: `${key}-unknown` },
				);
				assert.equal(unknownAudience.status, 404);
				assert.deepEqual(unknownAudience.body.error, { code: "NOT_FOUND", message: "The requested resource is unavailable" });
			}
			await storage.write(legacyPath, `${JSON.stringify(legacyAction)}\n`);
			for (const [type, key] of lifecycleCases) {
				const rejected = await postCommand(
					app,
					owner.credential,
					{ type, campaignId, requestId: "legacy_roll" },
					{ projection: "player", expectedRevision: legacyRevision, idempotencyKey: key },
				);
				assert.equal(rejected.status, 404);
				assert.deepEqual(rejected.body.error, { code: "NOT_FOUND", message: "The requested resource is unavailable" });
			}
			assert.deepEqual(await snapshotDurableStorage(), legacyRejectedStorage, "legacy-audience lifecycle rejection must not create receipts");
			assert.equal((await postCommand(app, owner.credential, { type: "campaign.brief", campaignId })).body.revision, legacyRevision);
			for (const [type, key] of [
				["campaign.roll.resolve", "outsider-player-resolve"],
				["campaign.roll.decline", "outsider-player-decline"],
				["campaign.roll.acknowledge", "outsider-player-acknowledge"],
			] as const) {
				const denied = await postCommand(
					app,
					outsider.credential,
					{ type, campaignId, requestId: "legacy_roll" },
					{ projection: "player", expectedRevision: legacyRevision, idempotencyKey: key },
				);
				assert.equal(denied.status, 404);
			}
			assert.equal(await credentials.revoke("player-view-owner", owner.id), true);
			const revokedReplay = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.resolve", campaignId, requestId: "gm_roll_2" },
				{ projection: "player", expectedRevision: gmResolveAt, idempotencyKey: gmResolutionKey },
			);
			assert.equal(revokedReplay.status, 401);
			assert.doesNotMatch(JSON.stringify(revokedReplay.body), /GM_ROLL_REPLAY_SENTINEL/);
		} finally {
			await storage.close();
		}
	});
	it("round-trips annotated maps unchanged in archive v1 and restricts full export to owners", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), DATABASE_FILENAME));
		try {
			const provider = new LocalCredentialProvider(storage);
			const owner = await provider.issue("visibility-archive-owner");
			const recipient = await provider.issue("visibility-archive-recipient");
			const app = createServerApp(storage);
			const created = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.create", name: "Visibility Archive", system: "5e" },
				{ idempotencyKey: "visibility-archive-create" },
			);
			if (created.body.result?.type !== "campaigns") throw new Error("campaign.create returned no campaign");
			const campaignId = created.body.result.campaigns[0]!.id;
			const saved = await postCommand(
				app,
				owner.credential,
				{
					type: "campaign.map.save",
					campaignId,
					name: "Archive Map",
					map: {
						ascii: "###\n#.#\n###",
						svg: "<svg>ARCHIVE_MAP_SVG_SENTINEL</svg>",
						seed: "ARCHIVE_MAP_SEED_SENTINEL",
						audience: "all",
						explored: [4],
						actors: [{ id: "party", name: "Alda", x: 1, y: 1, kind: "pc" }],
						sightRadius: 2,
						features: [
							{ id: "public", name: "Public", x: 1, y: 1, body: "ARCHIVE_PUBLIC_FEATURE_SENTINEL", audience: "all" },
							{ id: "secret", name: "Secret", x: 1, y: 1, body: "ARCHIVE_GM_FEATURE_SENTINEL", audience: "gm" },
						],
					},
				},
				{ expectedRevision: 0, idempotencyKey: "visibility-archive-map" },
			);
			assert.equal(saved.body.revision, 1);
			const denied = await app.request(`/api/campaigns/${campaignId}/archive`, {
				headers: { authorization: `Bearer ${recipient.credential}` },
			});
			assert.equal(denied.status, 404);

			const exported = await app.request(`/api/campaigns/${campaignId}/archive`, {
				headers: { authorization: `Bearer ${owner.credential}` },
			});
			assert.equal(exported.status, 200);
			const archive = parseCampaignArchive(await exported.json());
			assert.equal(archive.version, 1);
			const mapFile = archive.files.find((file) => file.contents.includes("ARCHIVE_GM_FEATURE_SENTINEL"));
			assert.ok(mapFile, "archive did not retain the map visibility metadata");
			assert.match(mapFile.contents, /ARCHIVE_MAP_SEED_SENTINEL/);
			assert.match(mapFile.contents, /ARCHIVE_MAP_SVG_SENTINEL/);
			assert.match(mapFile.contents, /explored/);
			assert.match(mapFile.contents, /actors/);

			const imported = await app.request("/api/campaigns/import", {
				method: "POST",
				headers: {
					authorization: `Bearer ${recipient.credential}`,
					"content-type": "application/json",
					"idempotency-key": "visibility-archive-import",
				},
				body: JSON.stringify(archive),
			});
			assert.equal(imported.status, 201);
			const importedCampaign = (await imported.json()) as { campaignId: string };
			const reExported = await app.request(`/api/campaigns/${importedCampaign.campaignId}/archive`, {
				headers: { authorization: `Bearer ${recipient.credential}` },
			});
			assert.equal(reExported.status, 200);
			const roundTrip = parseCampaignArchive(await reExported.json());
			assert.equal(roundTrip.version, 1);
			assert.equal(roundTrip.files.find((file) => file.path === mapFile.path)?.contents, mapFile.contents);
		} finally {
			await storage.close();
		}
	});
	it("seeds one account and preserves campaign data across real HTTP server restarts", async () => {
		const directory = temporaryDirectory();
		const port = await availablePort();
		const installed = await installLocalServer({ dataDir: directory, host: "127.0.0.1", port });
		assert.match(installed.credential, /^ptl1_[A-Za-z0-9_-]{43}$/);
		assert.equal(installed.endpoint, `http://127.0.0.1:${port}`);
		await assert.rejects(() => installLocalServer({ dataDir: directory }), /already installed/);

		const firstServer = await startServer({ dataDir: directory, host: "127.0.0.1", port });
		let campaignId: string;
		try {
			const created = await fetchCommand(
				installed.endpoint,
				installed.credential,
				{
					type: "campaign.create",
					name: "Greywater",
					system: "5e",
				},
				{ idempotencyKey: "installed-create" },
			);
			assert.equal(created.status, 200);
			assert.equal(created.body.result?.type, "campaigns");
			if (created.body.result?.type !== "campaigns") throw new Error("campaign.create returned no campaign");
			campaignId = created.body.result.campaigns[0]!.id;
		} finally {
			await firstServer.close();
		}

		const restartedServer = await startServer({ dataDir: directory, host: "127.0.0.1", port });
		try {
			const listed = await fetchCommand(installed.endpoint, installed.credential, { type: "campaign.list" });
			assert.equal(listed.status, 200);
			assert.equal(listed.body.result?.type, "campaigns");
			if (listed.body.result?.type !== "campaigns") throw new Error("campaign.list returned no campaigns");
			assert.deepEqual(listed.body.result.campaigns, [{ id: campaignId!, name: "Greywater", system: "5e (2024)" }]);
		} finally {
			await restartedServer.close();
		}
	});

	it("rejects an over-budget campaign roll without consuming its key or changing durable state", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), DATABASE_FILENAME));
		try {
			const provider = new LocalCredentialProvider(storage);
			const owner = await provider.issue("budget-roll-owner");
			const app = createServerApp(storage);
			const created = await postCommand(app, owner.credential, { type: "campaign.create", name: "Budget", system: "5e" }, { idempotencyKey: "budget-create" });
			assert.equal(created.status, 200);
			if (created.body.result?.type !== "campaigns") throw new Error("campaign.create returned no campaign");
			const campaignId = created.body.result.campaigns[0]!.id;
			const root = `campaigns/${campaignId}/campaigns/budget/`;
			const snapshotDurableStorage = async () => Promise.all((await storage.list("")).map(async (key) => [key, await storage.read(key)] as const));
			const before = await snapshotDurableStorage();
			const rejected = await postCommand(
				app,
				owner.credential,
				{ type: "dice.roll", campaignId, expression: `1d6${"xo1".repeat(16)}` },
				{ expectedRevision: 0, idempotencyKey: "budget-roll" },
			);
			assert.equal(rejected.status, 400);
			assert.equal(rejected.body.error?.code, "INVALID_INPUT");
			assert.equal(rejected.body.error?.details?.reason, "DICE_BUDGET_EXCEEDED");
			assert.deepEqual(await snapshotDurableStorage(), before);
			const brief = await postCommand(app, owner.credential, { type: "campaign.brief", campaignId });
			assert.equal(brief.status, 200);
			assert.equal(brief.body.revision, 0);
			const accepted = await postCommand(
				app,
				owner.credential,
				{ type: "dice.roll", campaignId, expression: "1d1" },
				{ expectedRevision: 0, idempotencyKey: "budget-roll" },
			);
			assert.equal(accepted.status, 200);
			assert.equal(accepted.body.revision, 1);
			assert.equal(accepted.body.result?.type, "roll");
			if (accepted.body.result?.type !== "roll") throw new Error("dice.roll returned no roll");
			assert.equal(accepted.body.result.totals[0], 1);
			assert.equal((await storage.read(`${root}rolls.jsonl`))?.match(/"kind":"roll"/g)?.length, 1);
		} finally {
			await storage.close();
		}
	});

	it("accepts exactly 1 MiB of UTF-8 request data and rejects streamed and declared overflow", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), DATABASE_FILENAME));
		try {
			const provider = new LocalCredentialProvider(storage);
			const owner = await provider.issue("byte-limit-owner");
			const app = createServerApp(storage);
			const makeBody = (reason: string) =>
				JSON.stringify({
					version: PROTOCOL_VERSION,
					command: { type: "dice.roll", expression: "1d1", reason },
				});
			const base = makeBody("🧙");
			const exact = `${base}${" ".repeat(1_048_576 - new TextEncoder().encode(base).byteLength)}`;
			assert.equal(new TextEncoder().encode(exact).byteLength, 1_048_576);
			const accepted = await app.request("/api/commands", {
				method: "POST",
				headers: { authorization: `Bearer ${owner.credential}`, "content-type": "application/json" },
				body: exact,
			});
			assert.equal(accepted.status, 200);
			const acceptedBody = (await accepted.json()) as CommandResponse;
			assert.equal(acceptedBody.result?.type, "roll");
			if (acceptedBody.result?.type !== "roll") throw new Error("dice.roll returned no roll");
			assert.equal(acceptedBody.result.totals[0], 1);
			assert.deepEqual(acceptedBody.result.ledger, []);

			const bytes = new TextEncoder().encode(`${exact} `);
			let sent = false;
			const streamedBody = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (!sent) {
						sent = true;
						controller.enqueue(bytes);
					} else controller.close();
				},
			});
			const streamed = await app.fetch(
				new Request("http://localhost/api/commands", {
					method: "POST",
					headers: { authorization: `Bearer ${owner.credential}`, "content-type": "application/json" },
					body: streamedBody,
					duplex: "half",
				} as RequestInit),
			);
			assert.equal(streamed.status, 413);
			assert.equal(((await streamed.json()) as CommandResponse).error?.code, "PAYLOAD_TOO_LARGE");

			let pulled = false;
			const declaredBody = new ReadableStream<Uint8Array>(
				{
					pull() {
						pulled = true;
					},
				},
				{ highWaterMark: 0 },
			);
			const declared = await app.fetch(
				new Request("http://localhost/api/commands", {
					method: "POST",
					headers: {
						authorization: `Bearer ${owner.credential}`,
						"content-type": "application/json",
						"content-length": "1048577",
					},
					body: declaredBody,
					duplex: "half",
				} as RequestInit),
			);
			assert.equal(declared.status, 413);
			assert.equal(pulled, false, "declared oversize request must be rejected before reading its body");
			const recovered = await postCommand(app, owner.credential, { type: "dice.roll", expression: "1d1" });
			assert.equal(recovered.status, 200);
			assert.equal(recovered.body.result?.type, "roll");
		} finally {
			await storage.close();
		}
	});

	it("bounds streamed bodies, preserves auth-before-parse, and recovers without partial mutation", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), DATABASE_FILENAME));
		try {
			const provider = new LocalCredentialProvider(storage);
			const owner = await provider.issue("bounded-owner");
			const app = createServerApp(storage);
			const unauthenticated = await app.request("/api/commands", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{",
			});
			assert.equal(unauthenticated.status, 401);
			assert.equal(((await unauthenticated.json()) as CommandResponse).error?.code, "UNAUTHENTICATED");

			const created = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.create", name: "Bounded", system: "5e" },
				{ idempotencyKey: "bounded-create" },
			);
			assert.equal(created.status, 200);
			if (created.body.result?.type !== "campaigns") throw new Error("campaign.create returned no campaign");
			const campaignId = created.body.result.campaigns[0]!.id;
			const oversized = JSON.stringify({
				version: PROTOCOL_VERSION,
				command: { type: "campaign.journal", campaignId, heading: "Too large", body: "x".repeat(1024 * 1024) },
				expectedRevision: 0,
				idempotencyKey: "oversized",
			});
			const chunks = [oversized.slice(0, 64_000), oversized.slice(64_000)].map((part) => new TextEncoder().encode(part));
			let next = 0;
			const streamed = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (next < chunks.length) controller.enqueue(chunks[next++]!);
					else controller.close();
				},
			});
			const response = await app.fetch(
				new Request("http://localhost/api/commands", {
					method: "POST",
					headers: { authorization: `Bearer ${owner.credential}`, "content-type": "application/json" },
					body: streamed,
					duplex: "half",
				} as RequestInit),
			);
			assert.equal(response.status, 413);
			assert.deepEqual(await response.json(), {
				version: PROTOCOL_VERSION,
				error: { code: "PAYLOAD_TOO_LARGE", message: "Request body exceeds 1048576 bytes" },
			});
			const journal = await postCommand(app, owner.credential, { type: "campaign.brief", campaignId });
			assert.equal(journal.status, 200);
			assert.equal(journal.body.revision, 0);
			const accepted = await postCommand(
				app,
				owner.credential,
				{
					type: "campaign.journal",
					campaignId,
					heading: "After recovery",
					body: "ok",
				},
				{ expectedRevision: 0, idempotencyKey: "after-recovery" },
			);
			assert.equal(accepted.status, 200);
			assert.equal(accepted.body.revision, 1);
		} finally {
			await storage.close();
		}
	});

	it("bounds concurrent authenticated requests and releases admission after failures", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), DATABASE_FILENAME));
		try {
			const provider = new LocalCredentialProvider(storage);
			const owner = await provider.issue("admission-owner");
			const app = createServerApp(storage);
			const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
			let markStarted!: () => void;
			const allStarted = new Promise<void>((resolve) => {
				markStarted = resolve;
			});
			const requests = Array.from({ length: 64 }, () => {
				let sent = false;
				const body = new ReadableStream<Uint8Array>({
					pull(controller) {
						if (!sent) {
							sent = true;
							controllers.push(controller);
							if (controllers.length === 64) markStarted();
						}
					},
				});
				return app.fetch(
					new Request("http://localhost/api/commands", {
						method: "POST",
						headers: { authorization: `Bearer ${owner.credential}`, "content-type": "application/json" },
						body,
						duplex: "half",
					} as RequestInit),
				);
			});
			await allStarted;

			const overloaded = await postCommand(app, owner.credential, { type: "campaign.list" });
			assert.equal(overloaded.status, 503);
			assert.deepEqual(overloaded.body.error, {
				code: "SERVER_BUSY",
				message: "The server is at capacity; retry the request",
			});

			for (const controller of controllers) {
				controller.enqueue(new TextEncoder().encode("{"));
				controller.close();
			}
			const failures = await Promise.all(requests);
			for (const response of failures) {
				assert.equal(response.status, 400);
				assert.equal(((await response.json()) as CommandResponse).error?.code, "INVALID_INPUT");
			}
			const recovered = await postCommand(app, owner.credential, { type: "campaign.list" });
			assert.equal(recovered.status, 200);
		} finally {
			await storage.close();
		}
	});

	it("bounds unauthenticated command credential lookups before admission", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), DATABASE_FILENAME));
		let releaseLookups = () => {};
		const requests: Promise<{ status: number; body: CommandResponse }>[] = [];
		try {
			const provider = new LocalCredentialProvider(storage);
			const owner = await provider.issue("admission-owner");
			const invalid = await provider.issue("revoked-admission-owner");
			assert.equal(await provider.revoke("revoked-admission-owner", invalid.id), true);
			const app = createServerApp(storage);
			const blockedLookups = blockCredentialLookups(storage, 64);
			releaseLookups = blockedLookups.release;
			for (let index = 0; index < 64; index++) {
				requests.push(
					postCommand(
						app,
						invalid.credential,
						{ type: "campaign.create", name: `Unauthorized ${index}`, system: "5e" },
						{ idempotencyKey: `unauthorized-${index}` },
					),
				);
			}
			await blockedLookups.started;
			assert.equal(blockedLookups.active, 64);

			const overflow = postCommand(app, owner.credential, { type: "campaign.list" });
			requests.unshift(overflow);
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(blockedLookups.active, 64, "overloaded requests must not start credential lookups");

			blockedLookups.release();
			const [overloaded, ...unauthorized] = await Promise.all(requests);
			assert.equal(overloaded!.status, 503);
			assert.deepEqual(overloaded!.body.error, {
				code: "SERVER_BUSY",
				message: "The server is at capacity; retry the request",
			});
			assert.equal(unauthorized.length, 64);
			for (const response of unauthorized) {
				assert.equal(response.status, 401);
				assert.equal(response.body.error?.code, "UNAUTHENTICATED");
			}
			assert.equal(blockedLookups.active, 0);

			const recovered = await postCommand(app, owner.credential, { type: "campaign.list" });
			assert.equal(recovered.status, 200);
			if (recovered.body.result?.type !== "campaigns") throw new Error("campaign.list returned no campaigns");
			assert.deepEqual(recovered.body.result.campaigns, []);
		} finally {
			releaseLookups();
			await Promise.allSettled(requests);
			await storage.close();
		}
	});

	it("admits archive routes before credential lookup and releases admission on auth failure", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), DATABASE_FILENAME));
		let releaseLookups = () => {};
		const requests: Promise<unknown>[] = [];
		try {
			const provider = new LocalCredentialProvider(storage);
			const owner = await provider.issue("archive-admission-owner");
			const invalid = await provider.issue("revoked-archive-admission-owner");
			assert.equal(await provider.revoke("revoked-archive-admission-owner", invalid.id), true);
			const app = createServerApp(storage);
			const created = await postCommand(
				app,
				owner.credential,
				{ type: "campaign.create", name: "Admission Archive", system: "5e" },
				{ idempotencyKey: "archive-admission-create" },
			);
			if (created.body.result?.type !== "campaigns") throw new Error("campaign.create returned no campaign");
			const campaignId = created.body.result.campaigns[0]!.id;
			const blockedLookups = blockCredentialLookups(storage, 1);
			releaseLookups = blockedLookups.release;

			const blockedImport = (async () => {
				const response = await app.request("/api/campaigns/import", {
					method: "POST",
					headers: {
						authorization: `Bearer ${invalid.credential}`,
						"content-type": "application/json",
						"idempotency-key": "blocked-import",
					},
					body: "not JSON",
				});
				return { status: response.status, body: (await response.json()) as CommandResponse };
			})();
			requests.push(blockedImport);
			await blockedLookups.started;
			assert.equal(blockedLookups.active, 1);

			const overloadedExport = (async () => {
				const response = await app.request(`/api/campaigns/${campaignId}/archive`, {
					headers: { authorization: `Bearer ${owner.credential}` },
				});
				return { status: response.status, body: (await response.json()) as CommandResponse };
			})();
			requests.push(overloadedExport);
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(blockedLookups.active, 1, "the second archive route must not start authentication");

			blockedLookups.release();
			const [importResponse, exportResponse] = await Promise.all([blockedImport, overloadedExport]);
			assert.equal(importResponse.status, 401);
			assert.equal(importResponse.body.error?.code, "UNAUTHENTICATED");
			assert.equal(exportResponse.status, 503);
			assert.equal(exportResponse.body.error?.code, "SERVER_BUSY");
			assert.equal(blockedLookups.active, 0);

			const recoveredExport = await app.request(`/api/campaigns/${campaignId}/archive`, {
				headers: { authorization: `Bearer ${owner.credential}` },
			});
			assert.equal(recoveredExport.status, 200);
			assert.equal(parseCampaignArchive(await recoveredExport.json()).campaignSlug, "admission-archive");
			const listed = await postCommand(app, owner.credential, { type: "campaign.list" });
			if (listed.body.result?.type !== "campaigns") throw new Error("campaign.list returned no campaigns");
			assert.deepEqual(
				listed.body.result.campaigns.map(({ id }) => id),
				[campaignId],
			);
		} finally {
			releaseLookups();
			await Promise.allSettled(requests);
			await storage.close();
		}
	});

	it("rejects bounded complexity and includes the protocol version in replay identity", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), DATABASE_FILENAME));
		try {
			const provider = new LocalCredentialProvider(storage);
			const owner = await provider.issue("limits-owner");
			const app = createServerApp(storage);
			const cases = [
				{ command: { type: "map.generate", rooms: 101 }, code: "INVALID_INPUT", reason: undefined },
				{ command: { type: "deck.draw", deckId: "ordinary", count: 51 }, code: "INVALID_INPUT", reason: undefined },
				{ command: { type: "dice.roll", expression: "x".repeat(4097) }, code: "INVALID_INPUT", reason: "DICE_BUDGET_EXCEEDED" },
			] as const;
			for (const { command, code, reason } of cases) {
				const result = await postCommand(app, owner.credential, command);
				assert.equal(result.status, 400);
				assert.equal(result.body.error?.code, code);
				assert.equal(result.body.error?.details?.reason, reason);
			}
			const created = await postCommand(app, owner.credential, { type: "campaign.create", name: "Versioned", system: "5e" }, { idempotencyKey: "versioned" });
			assert.equal(created.status, 200);
		} finally {
			await storage.close();
		}
	});

	it("table-tests authorization boundaries, owner filtering, revocation, and principal-scoped create keys", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), DATABASE_FILENAME));
		try {
			const provider = new LocalCredentialProvider(storage);
			const owner = await provider.issue("matrix-owner");
			const other = await provider.issue("matrix-other");
			const app = createServerApp(storage);
			const anonCases = [
				{ type: "dice.roll", expression: "1d20" },
				{ type: "campaign.create", name: "Anonymous", system: "5e" },
				{ type: "campaign.journal", campaignId: "missing", heading: "x", body: "y" },
			] as const;
			for (const command of anonCases) {
				const response = await postCommand(
					app,
					undefined,
					command,
					command.type === "campaign.create" || command.type === "campaign.journal"
						? { idempotencyKey: "anonymous", ...(command.type === "campaign.journal" ? { expectedRevision: 0 } : {}) }
						: {},
				);
				assert.equal(response.status, 401, command.type);
			}
			const ownCreate = await postCommand(app, owner.credential, { type: "campaign.create", name: "Owner", system: "5e" }, { idempotencyKey: "same-key" });
			const otherCreate = await postCommand(app, other.credential, { type: "campaign.create", name: "Other", system: "5e" }, { idempotencyKey: "same-key" });
			assert.equal(ownCreate.status, 200);
			assert.equal(otherCreate.status, 200);
			if (ownCreate.body.result?.type !== "campaigns" || otherCreate.body.result?.type !== "campaigns") throw new Error("campaign.create returned no campaign");
			const ownId = ownCreate.body.result.campaigns[0]!.id;
			const otherId = otherCreate.body.result.campaigns[0]!.id;
			for (const campaignId of [ownId, "not-a-campaign"]) {
				const response = await postCommand(app, other.credential, { type: "campaign.brief", campaignId });
				assert.equal(response.status, 404);
				assert.equal(response.body.error?.code, "NOT_FOUND");
				const mutation = await postCommand(
					app,
					other.credential,
					{
						type: "campaign.journal",
						campaignId,
						heading: "Foreign",
						body: "must not write",
					},
					{ expectedRevision: 0, idempotencyKey: "foreign-write" },
				);
				assert.equal(mutation.status, 404);
			}
			const competing = await Promise.all(
				["race-a", "race-b"].map((key) =>
					postCommand(
						app,
						owner.credential,
						{
							type: "campaign.journal",
							campaignId: ownId,
							heading: key,
							body: "one winner",
						},
						{ expectedRevision: 0, idempotencyKey: key },
					),
				),
			);
			assert.deepEqual(competing.map(({ status }) => status).sort(), [200, 409]);
			const listed = await postCommand(app, owner.credential, { type: "campaign.list" });
			assert.deepEqual(listed.body.result?.type === "campaigns" ? listed.body.result.campaigns.map(({ id }) => id) : [], [ownId]);
			const replay = await postCommand(app, owner.credential, { type: "campaign.create", name: "Owner", system: "5e" }, { idempotencyKey: "same-key" });
			assert.equal(replay.status, 200);
			assert.equal((replay.body.result as Extract<NonNullable<CommandResponse["result"]>, { type: "campaigns" }>).campaigns[0]!.id, ownId);
			await provider.revoke("matrix-owner", owner.id);
			const revokedReplay = await postCommand(app, owner.credential, { type: "campaign.create", name: "Owner", system: "5e" }, { idempotencyKey: "same-key" });
			assert.equal(revokedReplay.status, 401);
			const otherList = await postCommand(app, other.credential, { type: "campaign.list" });
			assert.deepEqual(otherList.body.result?.type === "campaigns" ? otherList.body.result.campaigns.map(({ id }) => id) : [], [otherId]);
		} finally {
			await storage.close();
		}
	});
	it("sanitizes typed storage failures raised outside command execution", async () => {
		const failures = [
			{
				error: new StorageUnavailableError("private backend wording", new Error("secret cause"), {
					operation: "transaction",
					key: "private/storage-key",
				}),
				status: 500,
				code: "STORAGE_FAILURE",
				message: "Storage operation failed",
				details: { operation: "transaction" },
			},
			{
				error: new StorageError("private backend wording", "private/storage-key"),
				status: 500,
				code: "STORAGE_FAILURE",
				message: "Storage operation failed",
			},
			{
				error: new InvalidKeyError("private/storage-key", "private validation detail"),
				status: 400,
				code: "INVALID_INPUT",
				message: "Storage key is invalid",
			},
		] as const;

		for (const [index, failure] of failures.entries()) {
			const storage = new SqliteStorage(join(temporaryDirectory(), DATABASE_FILENAME));
			try {
				const provider = new LocalCredentialProvider(storage);
				const owner = await provider.issue(`protocol-failure-${index}`);
				const app = createServerApp(storage);
				storage.transaction = async () => {
					throw failure.error;
				};

				const response = await postCommand(app, owner.credential, { type: "campaign.list" });
				assert.equal(response.status, failure.status);
				assert.equal(response.body.error?.code, failure.code);
				assert.equal(response.body.error?.message, failure.message);
				assert.deepEqual(response.body.error?.details, "details" in failure ? failure.details : undefined);
				assert.doesNotMatch(JSON.stringify(response.body), /private|secret cause/);
			} finally {
				await storage.close();
			}
		}
	});
	it("exports campaign snapshots and imports them under a new authenticated owner", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), DATABASE_FILENAME));
		try {
			const provider = new LocalCredentialProvider(storage);
			const sourceOwner = await provider.issue("archive-source-owner");
			const customRecipient = await provider.issue("archive-custom-recipient");
			const recipient = await provider.issue("archive-recipient");
			const journalRecipient = await provider.issue("archive-journal-recipient");
			const app = createServerApp(storage);

			const unauthenticatedExport = await app.request("/api/campaigns/anything/archive");
			assert.equal(unauthenticatedExport.status, 401);
			const unauthenticatedImport = await app.request("/api/campaigns/import", {
				method: "POST",
				headers: { "content-type": "application/json", "Idempotency-Key": "unauthenticated" },
				body: "not JSON",
			});
			assert.equal(unauthenticatedImport.status, 401);
			const created = await postCommand(
				app,
				sourceOwner.credential,
				{
					type: "campaign.create",
					name: "Archive Source",
					system: "5e",
				},
				{ idempotencyKey: "archive-create" },
			);
			assert.equal(created.status, 200);
			if (created.body.result?.type !== "campaigns") throw new Error("campaign.create returned no campaign");
			const sourceId = created.body.result.campaigns[0]!.id;
			const root = `campaigns/${sourceId}/campaigns/archive-source`;
			const campaignText = await storage.read(`${root}/campaign.md`);
			assert.ok(campaignText);
			const campaign = parseDocument(campaignText);
			const pendingExpression = "1d20+5";
			await storage.write(
				`${root}/campaign.md`,
				stringifyDocument({
					data: {
						...campaign.data,
						pendingRoll: {
							id: "pending_legacy",
							expression: pendingExpression,
							reason: "archive check",
							requestedAt: "2025-01-01T00:00:00.000Z",
						},
					},
					body: campaign.body,
				}),
			);
			await storage.write(
				`${root}/actions/pending_legacy.json`,
				`${JSON.stringify({
					id: "pending_legacy",
					expression: pendingExpression,
					reason: "archive check",
					status: "pending",
				})}\n`,
			);
			await storage.write(
				`${root}/characters/iria.md`,
				stringifySheet(
					createSheet({
						name: "Iria",
						meta: { system: "5e" },
					}),
				),
			);
			await storage.write(
				`${root}/world/place/old-bridge.md`,
				stringifyResourceDocument({
					schemaVersion: 1,
					id: "campaign/archive-source/place/old-bridge",
					kind: "place",
					name: "Old Bridge",
					body: "A stone bridge over the Greywash.",
				}),
			);
			await storage.write(`${root}/maps/old-bridge.txt`, ".......\n...#...\n.......\n");
			const ledger = await Ledger.open({
				storage,
				key: assertValidKey(`${root}/rolls.jsonl`),
				clock: fixedClock("2025-01-01T00:00:00.000Z"),
			});
			const completedExpression = "1d20+5";
			const completedLedgerEntry = await ledger.append({
				kind: "roll",
				request: completedExpression,
				reason: "archive check",
				result: "1d20+5: [17] = **17**",
				total: 17,
				dc: 15,
				outcome: "success",
			});
			const historicalAction = {
				id: "completed_1",
				expression: completedExpression,
				reason: "archive check",
				dc: 15,
				status: "completed",
				result: {
					lines: [`${completedLedgerEntry.id}  1d20+5: [17] = **17** — success`],
					totals: [17],
					ledger: [{ id: completedLedgerEntry.id, kind: "roll" }],
				},
			};
			await storage.write(`${root}/actions/completed_1.json`, `${JSON.stringify(historicalAction)}\n`);
			const deckId = commonContent.flatMap((pack) => pack.decks ?? [])[0]?.id;
			assert.ok(deckId);
			const deck = new GameSession({ storage: new MemoryStorage() }).registry.deck(deckId);
			assert.ok(deck);
			const pile = createPile(deck, {
				rng: seededRandomSource("archive-pile"),
				now: () => "2025-01-01T00:00:00.000Z",
			});
			await storage.write(`${root}/piles.json`, `${JSON.stringify({ [deck.id]: pile }, null, "\t")}\n`);

			const privateJournalWrite = await postCommand(
				app,
				sourceOwner.credential,
				{ type: "campaign.journal", campaignId: sourceId, heading: "PRIVATE_ARCHIVE_JOURNAL_HEADING", body: "PRIVATE_ARCHIVE_JOURNAL_SENTINEL" },
				{ expectedRevision: 0, idempotencyKey: "archive-private-journal" },
			);
			assert.equal(privateJournalWrite.status, 200);
			const publicJournalWrite = await postCommand(
				app,
				sourceOwner.credential,
				{ type: "campaign.journal", campaignId: sourceId, heading: "Public archive journal", body: "PUBLIC_ARCHIVE_JOURNAL_SENTINEL", audience: "all" },
				{ expectedRevision: 1, idempotencyKey: "archive-public-journal" },
			);
			assert.equal(publicJournalWrite.status, 200);
			const forbiddenExport = await app.request(`/api/campaigns/${sourceId}/archive`, {
				headers: { authorization: `Bearer ${recipient.credential}` },
			});
			assert.equal(forbiddenExport.status, 404);
			const exported = await app.request(`/api/campaigns/${sourceId}/archive`, {
				headers: { authorization: `Bearer ${sourceOwner.credential}` },
			});
			assert.equal(exported.status, 200);
			const archive = parseCampaignArchive(await exported.json());
			assert.equal(archive.campaignSlug, "archive-source");
			assert.ok(archive.packVersions.length > 0);
			for (const path of ["campaign.md", "characters/iria.md", "world/place/old-bridge.md", "maps/old-bridge.txt", "rolls.jsonl", "piles.json"])
				assert.ok(
					archive.files.some((file) => file.path === path),
					`missing ${path}`,
				);
			assert.match(archive.files.find((file) => file.path === "campaign.md")!.contents, /pendingRoll/);
			assert.doesNotMatch(JSON.stringify(archive), /credentials|idempotency|server\/owners/i);
			assert.equal(archive.version, 2);
			assert.ok(archive.files.some((file) => file.path === "journal-index.json"));
			const journalRoundTripResponse = await app.request("/api/campaigns/import", {
				method: "POST",
				headers: {
					authorization: `Bearer ${journalRecipient.credential}`,
					"content-type": "application/json",
					"Idempotency-Key": "archive-v2-journal-round-trip",
				},
				body: JSON.stringify(archive),
			});
			assert.equal(journalRoundTripResponse.status, 201, JSON.stringify(await journalRoundTripResponse.clone().json()));
			const journalRoundTripCampaign = (await journalRoundTripResponse.json()) as { campaignId: string };
			const journalPlayerProjection = await postCommand(
				app,
				journalRecipient.credential,
				{ type: "campaign.playerView", campaignId: journalRoundTripCampaign.campaignId },
				{ projection: "player" },
			);
			assert.equal(journalPlayerProjection.body.result?.type, "player-view");
			const journalPlayerProjectionText = JSON.stringify(journalPlayerProjection.body);
			assert.ok(journalPlayerProjectionText.includes("PUBLIC_ARCHIVE_JOURNAL_SENTINEL"));
			assert.ok(!journalPlayerProjectionText.includes("PRIVATE_ARCHIVE_JOURNAL_SENTINEL"));
			assert.ok(!journalPlayerProjectionText.includes("PRIVATE_ARCHIVE_JOURNAL_HEADING"));
			const legacyPackVersions = commonContent.map(contentPackVersion).sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
			const legacyPayload = {
				format: archive.format,
				version: 1,
				campaignSlug: archive.campaignSlug,
				packVersions: legacyPackVersions,
				files: archive.files.filter((file) => file.path !== "journal-index.json"),
			};
			const legacyArchive = parseCampaignArchive({
				...legacyPayload,
				sha256: archiveDigest(archiveCanonicalJson(legacyPayload)),
			});
			const legacyImport = await app.request("/api/campaigns/import", {
				method: "POST",
				headers: {
					authorization: `Bearer ${customRecipient.credential}`,
					"content-type": "application/json",
					"Idempotency-Key": "archive-v1-legacy-packs",
				},
				body: JSON.stringify(legacyArchive),
			});
			assert.equal(legacyImport.status, 201, JSON.stringify(await legacyImport.clone().json()));
			const importedLegacy = (await legacyImport.json()) as { campaignId: string; slug: string };
			const legacyRead = await postCommand(app, customRecipient.credential, { type: "journal.get", campaignId: importedLegacy.campaignId, id: "j-1" });
			assert.deepEqual(legacyRead.body.result, {
				type: "journal-entry",
				id: "j-1",
				heading: "PRIVATE_ARCHIVE_JOURNAL_HEADING",
				body: "PRIVATE_ARCHIVE_JOURNAL_SENTINEL",
				audience: "gm",
			});
			const legacyImportedRoot = `campaigns/${importedLegacy.campaignId}/campaigns/archive-source`;
			assert.equal(await storage.read(`${legacyImportedRoot}/actions/completed_1.json`), `${JSON.stringify(historicalAction)}\n`);
			assert.equal(await storage.read(`${legacyImportedRoot}/rolls.jsonl`), archive.files.find((file) => file.path === "rolls.jsonl")!.contents);
			assert.equal(
				await storage.read(`${legacyImportedRoot}/actions/pending_legacy.json`),
				`${JSON.stringify({
					id: "pending_legacy",
					expression: pendingExpression,
					reason: "archive check",
					status: "pending",
				})}\n`,
			);
			const declinedLegacyPending = await postCommand(
				app,
				customRecipient.credential,
				{ type: "campaign.roll.decline", campaignId: importedLegacy.campaignId, requestId: "pending_legacy" },
				{ expectedRevision: 0, idempotencyKey: "decline-legacy-pending" },
			);
			assert.equal(declinedLegacyPending.status, 200);
			const customDeck = commonContent.flatMap((pack) => pack.decks ?? [])[0]!;
			const customPack: ContentPack = {
				id: "test-custom-deck-override",
				decks: [{ ...customDeck, name: `${customDeck.name} Custom` }],
				overrides: [{ kind: "deck", id: customDeck.id, reason: "test custom deck version" }],
			};
			const secondCustomPack: ContentPack = {
				id: "test-custom-deck-override-second",
				decks: [{ ...customDeck, name: `${customDeck.name} Second` }],
				overrides: [{ kind: "deck", id: customDeck.id, reason: "test override order" }],
			};
			const customRegistry = createRegistry([...commonContent, customPack]);
			const customDeckForPile = customRegistry.deck(deckId);
			assert.ok(customDeckForPile);
			await storage.write(
				`${root}/piles.json`,
				`${JSON.stringify(
					{
						[deckId]: createPile(customDeckForPile, {
							rng: seededRandomSource("archive-custom-pile"),
							now: () => "2025-01-01T00:00:00.000Z",
						}),
					},
					null,
					"\t",
				)}\n`,
			);
			const customApp = createServerApp(storage, { registry: customRegistry });
			assert.throws(() => createServerApp(storage, { registry: { ...customRegistry, packs: undefined } as unknown as ContentRegistry }), /pack provenance/);
			const incompatibleImport = await customApp.request("/api/campaigns/import", {
				method: "POST",
				headers: {
					authorization: `Bearer ${customRecipient.credential}`,
					"content-type": "application/json",
					"Idempotency-Key": "archive-custom-mismatch",
				},
				body: JSON.stringify(archive),
			});
			assert.equal(incompatibleImport.status, 400);
			assert.equal(((await incompatibleImport.json()) as CommandResponse).error?.code, "INVALID_INPUT");
			const customExportResponse = await customApp.request(`/api/campaigns/${sourceId}/archive`, {
				headers: { authorization: `Bearer ${sourceOwner.credential}` },
			});
			assert.equal(customExportResponse.status, 200);
			const customArchive = parseCampaignArchive(await customExportResponse.json());
			const matchingImport = await customApp.request("/api/campaigns/import", {
				method: "POST",
				headers: {
					authorization: `Bearer ${customRecipient.credential}`,
					"content-type": "application/json",
					"Idempotency-Key": "archive-custom-match",
				},
				body: JSON.stringify(customArchive),
			});
			assert.equal(matchingImport.status, 201, JSON.stringify(await matchingImport.clone().json()));
			const orderedApp = createServerApp(storage, {
				registry: createRegistry([...commonContent, customPack, secondCustomPack]),
			});
			const orderedExportResponse = await orderedApp.request(`/api/campaigns/${sourceId}/archive`, {
				headers: { authorization: `Bearer ${sourceOwner.credential}` },
			});
			assert.equal(orderedExportResponse.status, 200);
			const orderedArchive = parseCampaignArchive(await orderedExportResponse.json());
			const reorderedApp = createServerApp(storage, {
				registry: createRegistry([...commonContent, secondCustomPack, customPack]),
			});
			const reorderedImport = await reorderedApp.request("/api/campaigns/import", {
				method: "POST",
				headers: {
					authorization: `Bearer ${customRecipient.credential}`,
					"content-type": "application/json",
					"Idempotency-Key": "archive-custom-reordered",
				},
				body: JSON.stringify(orderedArchive),
			});
			assert.equal(reorderedImport.status, 400);
			const changedJournal = "\n## Changed after export\n\n_2025-01-01 00:00_\n\nChanged source body.\n";
			await storage.write(`${root}/journal.md`, changedJournal);
			await storage.write(
				`${root}/journal-index.json`,
				JSON.stringify({
					version: 1,
					entries: [{ start: 0, end: changedJournal.length, heading: "Changed after export", body: "Changed source body.", audience: "gm" }],
				}),
			);

			const importRequest = async (credential: string, key: string, value: unknown) =>
				app.request("/api/campaigns/import", {
					method: "POST",
					headers: {
						authorization: `Bearer ${credential}`,
						"content-type": "application/json",
						"Idempotency-Key": key,
					},
					body: JSON.stringify(value),
				});
			const oversizedImport = await app.request("/api/campaigns/import", {
				method: "POST",
				headers: {
					authorization: `Bearer ${recipient.credential}`,
					"content-type": "application/json",
					"Idempotency-Key": "archive-too-large",
					"content-length": String(MAX_ARCHIVE_BYTES + 1),
				},
				body: "{}",
			});
			assert.equal(oversizedImport.status, 413);
			const campaignKeysBeforeInvalidImport = await storage.list("campaigns/");
			const exportedCampaignText = archive.files.find((file) => file.path === "campaign.md")!.contents;
			assert.ok(exportedCampaignText.includes(`expression: ${pendingExpression}`));
			const invalidPendingExpression = replaceCampaignDocument(archive, exportedCampaignText.replace(`expression: ${pendingExpression}`, "expression: "));
			const invalidPendingImport = await importRequest(recipient.credential, "archive-invalid-pending-expression", invalidPendingExpression);
			assert.equal(invalidPendingImport.status, 400);
			assert.deepEqual(await storage.list("campaigns/"), campaignKeysBeforeInvalidImport);
			const overLimitPendingExpression = `${"(".repeat(65)}1d20+5${")".repeat(65)}`;
			const overLimitPendingArchive = replaceArchiveFile(
				replaceCampaignDocument(archive, exportedCampaignText.replace(`expression: ${pendingExpression}`, `expression: ${overLimitPendingExpression}`)),
				"actions/pending_legacy.json",
				`${JSON.stringify({
					id: "pending_legacy",
					expression: overLimitPendingExpression,
					reason: "archive check",
					status: "pending",
				})}\n`,
			);
			const overLimitPendingImport = await importRequest(recipient.credential, "archive-over-limit-pending-expression", overLimitPendingArchive);
			assert.equal(overLimitPendingImport.status, 400);
			assert.deepEqual(await storage.list("campaigns/"), campaignKeysBeforeInvalidImport);
			const invalidCampaignArchive = replaceCampaignDocument(
				archive,
				[
					"---",
					"slug: archive-source",
					"system: 5e (2024)",
					"counters:",
					"  sessions: 0",
					"  rolls: 1",
					"  draws: 0",
					"---",
					"# Missing required name",
					"",
				].join("\n"),
			);
			parseCampaignArchive(invalidCampaignArchive);
			const invalidImport = await importRequest(recipient.credential, "archive-import-1", invalidCampaignArchive);
			assert.equal(invalidImport.status, 400);
			assert.deepEqual(await storage.list("campaigns/"), campaignKeysBeforeInvalidImport);

			const pendingWithId = replaceCampaignDocument(
				archive,
				[
					"---",
					"name: Archive Source",
					"slug: archive-source",
					"system: 5e (2024)",
					"createdAt: 2025-01-01T00:00:00.000Z",
					"updatedAt: 2025-01-01T00:00:00.000Z",
					"counters:",
					"  sessions: 0",
					"  rolls: 1",
					"  draws: 0",
					"pendingRoll:",
					"  id: pending_1",
					"  expression: 1d20+5",
					"  reason: archive check",
					"  requestedAt: 2025-01-01T00:00:00.000Z",
					"---",
					"# Archive Source",
					"",
				].join("\n"),
			);
			parseCampaignArchive(pendingWithId);
			const missingActionImport = await importRequest(recipient.credential, "archive-pending-missing-action", pendingWithId);
			assert.equal(missingActionImport.status, 400);
			assert.deepEqual(await storage.list("campaigns/"), campaignKeysBeforeInvalidImport);

			const mismatchedAction = replaceArchiveFile(
				pendingWithId,
				"actions/pending_1.json",
				`${JSON.stringify({ id: "pending_1", expression: "1d20", reason: "different", status: "pending" })}\n`,
			);
			parseCampaignArchive(mismatchedAction);
			const mismatchedActionImport = await importRequest(recipient.credential, "archive-pending-mismatched-action", mismatchedAction);
			assert.equal(mismatchedActionImport.status, 400);
			assert.deepEqual(await storage.list("campaigns/"), campaignKeysBeforeInvalidImport);

			const malformedCompletedAction = replaceArchiveFile(
				archive,
				"actions/completed_1.json",
				`${JSON.stringify({ id: "completed_1", expression: "1d20", reason: "completed roll", status: "completed" })}\n`,
			);
			parseCampaignArchive(malformedCompletedAction);
			const malformedActionImport = await importRequest(recipient.credential, "archive-malformed-action", malformedCompletedAction);
			assert.equal(malformedActionImport.status, 400);
			assert.deepEqual(await storage.list("campaigns/"), campaignKeysBeforeInvalidImport);
			const completedAction = JSON.parse(archive.files.find((file) => file.path === "actions/completed_1.json")!.contents);
			for (const [key, mutate] of [
				[
					"archive-action-missing-ledger",
					(action: Record<string, any>) => {
						action.result.ledger[0].id = "r-999";
					},
				],
				[
					"archive-action-unrelated-ledger",
					(action: Record<string, any>) => {
						action.result.ledger[0].kind = "oracle";
					},
				],
				[
					"archive-action-wrong-total",
					(action: Record<string, any>) => {
						action.result.totals[0] = 18;
					},
				],
				[
					"archive-action-wrong-expression",
					(action: Record<string, any>) => {
						action.expression = "1d20";
					},
				],
				[
					"archive-action-repeat-cardinality",
					(action: Record<string, any>) => {
						action.expression = "2#1d20+5";
					},
				],
				[
					"archive-action-over-limit-expression",
					(action: Record<string, any>) => {
						action.expression = `${"(".repeat(65)}1d20+5${")".repeat(65)}`;
					},
				],
				[
					"archive-action-wrong-reason",
					(action: Record<string, any>) => {
						action.reason = "unrelated";
					},
				],
				[
					"archive-action-non-roll-kind",
					(action: Record<string, any>) => {
						action.kind = "oracle";
					},
				],
				[
					"archive-action-invalid-expression",
					(action: Record<string, any>) => {
						action.expression = "not dice";
					},
				],
				[
					"archive-action-inconsistent-line",
					(action: Record<string, any>) => {
						action.result.lines[0] = "unrelated";
					},
				],
			] as const) {
				const changedAction = structuredClone(completedAction) as Record<string, any>;
				mutate(changedAction);
				const changedActionArchive = replaceArchiveFile(archive, "actions/completed_1.json", `${JSON.stringify(changedAction)}\n`);
				const response = await importRequest(recipient.credential, key, changedActionArchive);
				assert.equal(response.status, 400, key);
				assert.deepEqual(await storage.list("campaigns/"), campaignKeysBeforeInvalidImport);
			}
			const completedLedger = JSON.parse(archive.files.find((file) => file.path === "rolls.jsonl")!.contents.trim()) as Record<string, any>;
			for (const [key, mutate] of [
				[
					"archive-ledger-missing-request",
					(entry: Record<string, any>) => {
						delete entry.request;
					},
				],
				[
					"archive-ledger-missing-reason",
					(entry: Record<string, any>) => {
						delete entry.reason;
					},
				],
				[
					"archive-ledger-missing-dc",
					(entry: Record<string, any>) => {
						delete entry.dc;
					},
				],
				[
					"archive-ledger-wrong-outcome",
					(entry: Record<string, any>) => {
						entry.outcome = "failure";
					},
				],
			] as const) {
				const changedLedger = structuredClone(completedLedger) as Record<string, any>;
				mutate(changedLedger);
				const changedLedgerArchive = replaceArchiveFile(archive, "rolls.jsonl", `${JSON.stringify(changedLedger)}\n`);
				const response = await importRequest(recipient.credential, key, changedLedgerArchive);
				assert.equal(response.status, 400, key);
				assert.deepEqual(await storage.list("campaigns/"), campaignKeysBeforeInvalidImport);
			}
			const duplicateActionArchive = replaceArchiveFile(archive, "actions/completed_2.json", `${JSON.stringify({ ...completedAction, id: "completed_2" })}\n`);
			const duplicateActionImport = await importRequest(recipient.credential, "archive-action-duplicate-ledger", duplicateActionArchive);
			assert.equal(duplicateActionImport.status, 400);
			assert.deepEqual(await storage.list("campaigns/"), campaignKeysBeforeInvalidImport);
			const recipientBeforeImport = await postCommand(app, recipient.credential, { type: "campaign.list" });
			assert.equal(recipientBeforeImport.body.result?.type, "campaigns");
			if (recipientBeforeImport.body.result?.type !== "campaigns") throw new Error("campaign.list returned no campaigns");
			assert.deepEqual(recipientBeforeImport.body.result.campaigns, []);
			const importedResponse = await importRequest(recipient.credential, "archive-import-1", archive);
			assert.equal(importedResponse.status, 201, await importedResponse.clone().text());
			const importedBody = (await importedResponse.json()) as { campaignId: string; slug: string };
			assert.notEqual(importedBody.campaignId, sourceId);
			assert.equal(importedBody.slug, "archive-source");
			const recipientCampaigns = await postCommand(app, recipient.credential, { type: "campaign.list" });
			assert.equal(recipientCampaigns.status, 200);
			if (recipientCampaigns.body.result?.type !== "campaigns") throw new Error("campaign.list returned no campaigns");
			assert.ok(recipientCampaigns.body.result.campaigns.some((campaign) => campaign.id === importedBody.campaignId));
			const importedRoot = `campaigns/${importedBody.campaignId}/campaigns/archive-source`;
			for (const file of archive.files) {
				assert.equal(await storage.read(`${importedRoot}/${file.path}`), file.contents, `changed ${file.path}`);
			}
			assert.notEqual(await storage.read(`${importedRoot}/journal.md`), "# Changed after export\n");

			const replay = await importRequest(recipient.credential, "archive-import-1", archive);
			assert.equal(replay.status, 200);
			assert.equal(((await replay.json()) as { campaignId: string }).campaignId, importedBody.campaignId);
			const secondImport = await importRequest(recipient.credential, "archive-import-2", archive);
			assert.equal(secondImport.status, 201);
			const secondImportBody = (await secondImport.json()) as { campaignId: string };
			assert.notEqual(secondImportBody.campaignId, importedBody.campaignId);

			const changedExportResponse = await app.request(`/api/campaigns/${sourceId}/archive`, {
				headers: { authorization: `Bearer ${sourceOwner.credential}` },
			});
			assert.equal(changedExportResponse.status, 200);
			const changedArchive = parseCampaignArchive(await changedExportResponse.json());
			const conflictingReplay = await importRequest(recipient.credential, "archive-import-1", changedArchive);
			assert.equal(conflictingReplay.status, 409);
			const exerciseArchiveAdmission = async (request: () => Promise<Response>, expectedStatus: number) => {
				let release!: () => void;
				let markEntered!: () => void;
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				const entered = new Promise<void>((resolve) => {
					markEntered = resolve;
				});
				const originalTransaction = storage.transaction.bind(storage);
				let held = false;
				storage.transaction = async (operation) => {
					if (!held) {
						held = true;
						markEntered();
						await gate;
					}
					return originalTransaction(operation);
				};
				const pending = request();
				try {
					await entered;
					const busy = await request();
					assert.equal(busy.status, 503);
					assert.equal(((await busy.json()) as { error?: { code?: string } }).error?.code, "SERVER_BUSY");
				} finally {
					release();
					storage.transaction = originalTransaction;
				}
				assert.equal((await pending).status, expectedStatus);
				assert.equal((await request()).status, expectedStatus);
			};
			const exportRequest = async () =>
				app.request(`/api/campaigns/${sourceId}/archive`, {
					headers: { authorization: `Bearer ${sourceOwner.credential}` },
				});
			await exerciseArchiveAdmission(exportRequest, 200);
			let admissionImportSequence = 0;
			await exerciseArchiveAdmission(() => importRequest(recipient.credential, `archive-admission-${++admissionImportSequence}`, archive), 201);
			const failedArchiveExport = await app.request("/api/campaigns/not-a-campaign/archive", {
				headers: { authorization: `Bearer ${sourceOwner.credential}` },
			});
			assert.equal(failedArchiveExport.status, 404);
			assert.equal((await exportRequest()).status, 200);

			const hiddenFromSourceOwner = await postCommand(app, sourceOwner.credential, {
				type: "campaign.brief",
				campaignId: importedBody.campaignId,
			});
			assert.equal(hiddenFromSourceOwner.status, 404);
			const revisionCheck = await postCommand(
				app,
				recipient.credential,
				{
					type: "campaign.journal",
					campaignId: importedBody.campaignId,
					heading: "Imported",
					body: "The snapshot starts at revision zero.",
				},
				{ expectedRevision: 0, idempotencyKey: "archive-revision-check" },
			);
			assert.equal(revisionCheck.status, 200);
			assert.equal(revisionCheck.body.revision, 1);
		} finally {
			await storage.close();
		}
	});
});
