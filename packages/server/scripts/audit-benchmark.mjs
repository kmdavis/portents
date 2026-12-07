import assert from "node:assert/strict";
import { appendFile, mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import * as core from "@portents/core";
import { MemoryStorage } from "@portents/core/memory";
import * as engine from "@portents/engine";
import * as server from "@portents/server";
import { LocalCredentialProvider } from "@portents/identity";

const { SqliteStorage, createServerApp, exportCampaignArchive, importCampaignArchive, parseCampaignArchive } = server;

const input = JSON.parse(process.argv[2]);
const dir = input.directory;
await mkdir(dir, { recursive: true });
const { caseId, size, adapter } = input;
const samples = new Array(input.samples);
assert.equal(Date.now(), Date.parse(input.clock), "fixed benchmark Date.now must be active in every worker");
const data = { clock: new Date().toISOString() };
assert.equal(data.clock, input.clock, "fixed benchmark Date constructor must be active in every worker");
const dbPath = join(dir, "fixture.sqlite");
const clock = core.fixedClock(input.clock);
let storage;
let campaign;
let session;
let archive;
let archiveText;
let httpFixture;
let importTarget;
let importTargetDir;
const importSnapshots = [];
let currentImportSnapshot;
async function openStorage() {
	return adapter === "sqlite" ? new SqliteStorage(dbPath) : new MemoryStorage();
}
async function makeCampaign(s) {
	return core.Campaign.create(
		{ storage: s, clock, random: core.seededRandomSource(input.seed) },
		{
			name: "Audit fixture",
			system: "generic",
			premise: "Synthetic benchmark",
			tone: "Neutral",
			safety: "Synthetic only",
		},
	);
}
async function fixtureEntries(s, count) {
	const c = await makeCampaign(s);
	for (let n = 0; n < count; n++) {
		await c.ledger.append({ kind: "roll", result: "1", total: 1, reason: "fixture" });
		await c.bumpCounter("rolls", 1);
	}
	return c;
}
async function setupHttp() {
	const provider = new LocalCredentialProvider(storage);
	const owner = await provider.issue("audit-owner");
	const app = createServerApp(storage);
	const created = await app.request("/api/commands", {
		method: "POST",
		headers: { authorization: `Bearer ${owner.credential}`, "content-type": "application/json" },
		body: JSON.stringify({ version: 2, command: { type: "campaign.create", name: "HTTP fixture", system: "generic" }, idempotencyKey: "create-fixture" }),
	});
	assert.equal(created.status, 200);
	const createdBody = await created.json();
	const campaignId = createdBody.result.campaigns[0].id;
	const campaignSlug = "http-fixture";
	let expectedReplay;
	if (caseId === "http.replay") {
		const seeded = await app.request("/api/commands", {
			method: "POST",
			headers: { authorization: `Bearer ${owner.credential}`, "content-type": "application/json" },
			body: JSON.stringify({ version: 2, command: { type: "dice.roll", expression: "1d1", campaignId }, expectedRevision: 0, idempotencyKey: "replay-seed" }),
		});
		assert.equal(seeded.status, 200);
		expectedReplay = (await seeded.json()).result;
	}
	httpFixture = { app, credential: owner.credential, campaignId, campaignSlug, expectedReplay };
}
async function prepare() {
	if (caseId.startsWith("dice.")) return;
	if (caseId === "map.generate-render") {
		session = new engine.GameSession({ storage: new MemoryStorage(), seed: input.seed });
		const first = session.map({ rooms: size.rooms, seed: input.seed });
		const repeated = session.map({ rooms: size.rooms, seed: input.seed });
		assert.deepEqual(first, repeated);
		data.outputSizes = { asciiBytes: Buffer.byteLength(first.ascii, "utf8"), svgBytes: Buffer.byteLength(first.svg, "utf8") };
		return;
	}
	storage = await openStorage();
	if (caseId.startsWith("http.")) {
		await setupHttp();
		return;
	}
	if (caseId === "ledger.open") {
		campaign = await fixtureEntries(storage, size);
		data.ledgerBytes = Buffer.byteLength((await storage.read(campaign.keys.rolls)) ?? "", "utf8");
	} else if (caseId.startsWith("context.")) {
		campaign = await fixtureEntries(storage, size);
	} else if (caseId.startsWith("archive.")) {
		campaign = await makeCampaign(storage);
		for (let i = 0; i < size.files; i++) await storage.write(campaign.keys.resource(`npc/resource-${String(i).padStart(3, "0")}.md`), "x".repeat(size.bytes));
		archive = await exportCampaignArchive(storage, campaign.slug, []);
		archiveText = JSON.stringify(archive);
		data.archiveBytes = Buffer.byteLength(archiveText, "utf8");
		data.fileCount = archive.files.length;
		data.payloadBytes = size.files * size.bytes;
	} else {
		throw new Error(`Unsupported benchmark case ${caseId}`);
	}
}
async function prepareSample(measured) {
	if (caseId !== "archive.import") return;
	importTargetDir = join(dir, `import-target-${input.sampleIndex}`);
	await mkdir(importTargetDir, { recursive: true });
	importTarget = adapter === "sqlite" ? new SqliteStorage(join(importTargetDir, "target.sqlite")) : new MemoryStorage();
	const before = await logicalStorage(importTarget);
	const filesBefore =
		adapter === "sqlite"
			? {
					main: await fileBytes(join(importTargetDir, "target.sqlite")),
					wal: await fileBytes(join(importTargetDir, "target.sqlite-wal")),
					shm: await fileBytes(join(importTargetDir, "target.sqlite-shm")),
				}
			: undefined;
	currentImportSnapshot = measured ? { before, filesBefore } : undefined;
	if (currentImportSnapshot) importSnapshots.push(currentImportSnapshot);
}
async function operation(index, random) {
	if (caseId === "dice.roll") {
		const roll = core.roll(size.expression, { rng: random });
		return { roll, formatted: core.formatRoll(roll) };
	}
	if (caseId === "dice.odds") {
		const distribution = core.analyze(size.expression);
		return { distribution, formatted: core.formatDistribution(distribution, size.expression) };
	}
	if (caseId === "map.generate-render") return session.map({ rooms: size.rooms, seed: input.seed });
	if (caseId === "ledger.open") return core.Campaign.open({ storage, clock, random: core.seededRandomSource(input.seed) }, campaign.slug);
	if (caseId.startsWith("context.")) {
		const audience = caseId.endsWith("player") ? "player" : "gm";
		const freshSession = new engine.GameSession({ storage, seed: input.seed });
		return engine.executeCommand(freshSession, { version: 2, command: { type: "campaign.context", campaignId: campaign.slug, audience } });
	}
	if (caseId === "archive.export") {
		const value = await exportCampaignArchive(storage, campaign.slug, []);
		return { archive: value, serialized: JSON.stringify(value) };
	}
	if (caseId === "archive.parse") return parseCampaignArchive(JSON.parse(archiveText));
	if (caseId === "archive.import") {
		if (adapter === "sqlite") return importTarget.transaction((transaction) => importCampaignArchive(archive, transaction));
		return importCampaignArchive(archive, importTarget);
	}
	if (caseId.startsWith("http.")) {
		const { app, credential, campaignId } = httpFixture;
		const replay = caseId === "http.replay";
		const recorded = caseId !== "http.stateless-roll";
		const command = { type: "dice.roll", expression: "1d1", ...(recorded ? { campaignId } : {}) };
		const payload = {
			version: 2,
			command,
			...(recorded ? { expectedRevision: replay ? 0 : index, idempotencyKey: replay ? "replay-seed" : `sample-${index}` } : {}),
		};
		const response = await app.request("/api/commands", {
			method: "POST",
			headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
			body: JSON.stringify(payload),
		});
		return { status: response.status, body: await response.json() };
	}
	throw new Error(`Unsupported benchmark case ${caseId}`);
}
async function assertOutput(value, index) {
	if (caseId === "dice.roll") {
		assert.ok(value.formatted.length > 0 && Number.isFinite(value.roll.total) && value.roll.groups.length > 0);
	} else if (caseId === "dice.odds") {
		const expected = { "2d6": [2, 12, 7], "3d6+2": [5, 20, 12.5], "10d6": [10, 60, 35] }[size.expression];
		assert.equal(value.distribution.isSimulated, false);
		assert.deepEqual([value.distribution.min, value.distribution.max], expected.slice(0, 2));
		assert.ok(Math.abs(value.distribution.mean - expected[2]) <= 1e-9);
		assert.ok(value.formatted.length > 0);
		const sum = [...value.distribution.probabilities.values()].reduce((total, probability) => total + probability, 0);
		assert.ok(Math.abs(sum - 1) <= 1e-9);
	} else if (caseId === "map.generate-render") {
		assert.ok(value.ascii.length > 0 && value.svg.length > 0);
		assert.equal(value.seed, input.seed);
	} else if (caseId === "ledger.open") {
		assert.equal(value.ledger.entries.length, size);
	} else if (caseId.startsWith("context.")) {
		assert.equal(value.type, "context");
		if (caseId.endsWith("player")) assert.deepEqual(value.recentLedger, []);
		else assert.equal(value.recentLedger.length, Math.min(10, size));
		data.responseBytes = Buffer.byteLength(JSON.stringify(value), "utf8");
	} else if (caseId === "archive.import") {
		await finishSample();
	} else if (caseId === "archive.export") {
		assert.deepEqual(value.archive.files, archive.files);
		assert.equal(value.serialized, archiveText);
	} else if (caseId === "archive.parse") {
		assert.deepEqual(value.files, archive.files);
	} else if (caseId.startsWith("http.")) {
		assert.equal(value.status, 200);
		assert.equal(value.body.result?.totals?.[0], 1);
		if (caseId === "http.stateless-roll") assert.equal(value.body.revision, undefined);
		else if (caseId === "http.replay") {
			assert.equal(value.body.revision, 1);
			assert.deepEqual(value.body.result, httpFixture.expectedReplay);
		} else assert.equal(value.body.revision, index + 1);
	}
}
async function finishSample() {
	const paths = await importTarget.list(`campaigns/${campaign.slug}/`);
	assert.equal(paths.length, archive.files.length);
	const prefix = paths[0].split("/").slice(0, 2).join("/");
	for (const file of archive.files) assert.equal(await importTarget.read(`${prefix}/${file.path}`), file.contents);
	const snapshot = currentImportSnapshot;
	if (snapshot) {
		snapshot.after = await logicalStorage(importTarget);
		if (adapter === "sqlite")
			snapshot.filesAfter = {
				main: await fileBytes(join(importTargetDir, "target.sqlite")),
				wal: await fileBytes(join(importTargetDir, "target.sqlite-wal")),
				shm: await fileBytes(join(importTargetDir, "target.sqlite-shm")),
			};
	}
	await importTarget.close?.();
	if (snapshot && adapter === "sqlite")
		snapshot.filesAfterClose = {
			main: await fileBytes(join(importTargetDir, "target.sqlite")),
			wal: await fileBytes(join(importTargetDir, "target.sqlite-wal")),
			shm: await fileBytes(join(importTargetDir, "target.sqlite-shm")),
		};
	if (snapshot) {
		snapshot.logicalDeltaBytes = snapshot.after.logicalBytes - snapshot.before.logicalBytes;
		snapshot.logicalDeltaKeys = snapshot.after.keyCount - snapshot.before.keyCount;
		if (adapter === "sqlite")
			snapshot.fileDeltas = Object.fromEntries(
				Object.keys(snapshot.filesBefore).map((key) => [
					key,
					{ imported: snapshot.filesAfter[key] - snapshot.filesBefore[key], afterClose: snapshot.filesAfterClose[key] - snapshot.filesBefore[key] },
				]),
			);
	}
	importTarget = undefined;
	await rm(importTargetDir, { recursive: true, force: true });
	importTargetDir = undefined;
	currentImportSnapshot = undefined;
}
function outputBytes(value) {
	if (caseId === "dice.roll" || caseId === "dice.odds") return Buffer.byteLength(value.formatted, "utf8");
	if (caseId === "map.generate-render") return Buffer.byteLength(value.ascii, "utf8") + Buffer.byteLength(value.svg, "utf8");
	if (caseId === "ledger.open") return data.ledgerBytes;
	if (caseId.startsWith("context.")) return data.responseBytes;
	if (caseId.startsWith("archive.")) return data.archiveBytes;
	if (caseId.startsWith("http.")) return Buffer.byteLength(JSON.stringify(value.body), "utf8");
	return 0;
}
async function logicalStorage(s) {
	const keys = await s.list("");
	let bytes = 0;
	for (const key of keys) bytes += Buffer.byteLength(key, "utf8") + Buffer.byteLength((await s.read(key)) ?? "", "utf8");
	return { keyCount: keys.length, logicalBytes: bytes };
}
async function fileBytes(path) {
	try {
		return (await stat(path)).size;
	} catch (error) {
		if (error.code === "ENOENT") return 0;
		throw error;
	}
}
let result;
try {
	await prepare();
	let memoryBaseline;
	let sqliteBaseline;
	let rollReference;
	let rollObserved;
	if (caseId === "dice.roll") {
		rollReference = [];
		for (let sample = 0; sample < input.samples; sample++) {
			const referenceRandom = core.seededRandomSource(`${input.seed}:${sample}`);
			for (let operationIndex = 0; operationIndex < input.batch; operationIndex++)
				rollReference.push(core.formatRoll(core.roll(size.expression, { rng: referenceRandom })));
		}
		rollObserved = new Array(input.samples * input.batch).fill("");
	}
	for (let i = 0; i < input.warmups + input.samples; i++) {
		if (i === input.warmups) {
			if (input.warmups > 0 && caseId.startsWith("http.")) {
				await storage.close();
				storage = undefined;
				for (const suffix of ["", "-wal", "-shm"]) await rm(`${dbPath}${suffix}`, { force: true });
				storage = await openStorage();
				await setupHttp();
			}
			if (global.gc) global.gc();
			const probe = process.memoryUsage();
			memoryBaseline = { rss: probe.rss, heapUsed: probe.heapUsed, external: probe.external, arrayBuffers: probe.arrayBuffers };
			if (adapter === "sqlite")
				sqliteBaseline = { main: await fileBytes(dbPath), wal: await fileBytes(`${dbPath}-wal`), shm: await fileBytes(`${dbPath}-shm`) };
		}
		input.sampleIndex = i;
		await prepareSample(i >= input.warmups);
		const round = i < input.warmups ? `warmup-${i}` : String(i - input.warmups);
		const random = caseId === "dice.roll" ? core.seededRandomSource(`${input.seed}:${round}`) : undefined;
		const started = process.hrtime.bigint();
		let value;
		let operationIndex = 0;
		for (let j = 0; j < input.batch; j++) {
			operationIndex = (i < input.warmups ? i : i - input.warmups) * input.batch + j;
			value = await operation(operationIndex, random);
			if (caseId === "dice.roll" && i >= input.warmups) rollObserved[(i - input.warmups) * input.batch + j] = value.formatted;
		}
		const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
		await assertOutput(value, operationIndex);
		if (i >= input.warmups) samples[i - input.warmups] = elapsed / input.batch;
		if (i >= input.warmups)
			await appendFile(join(dir, "progress.ndjson"), `${JSON.stringify({ sample: i - input.warmups, durationMs: samples[i - input.warmups] })}\n`);
		data.outputBytes = outputBytes(value);
		value = undefined;
	}
	if (caseId === "dice.roll") {
		assert.deepEqual(rollObserved, rollReference);
	}
	if (caseId === "archive.import") data.importSnapshots = importSnapshots;
	if (caseId.startsWith("http.")) {
		const { campaignId, campaignSlug } = httpFixture;
		const revision = await core.readCampaignRevision(storage, `campaigns/${campaignId}`);
		const ledger = await storage.read(`campaigns/${campaignId}/campaigns/${campaignSlug}/rolls.jsonl`);
		const eventCount = ledger ? ledger.split("\n").filter(Boolean).length : 0;
		const expectedRevision = caseId === "http.stateless-roll" ? 0 : caseId === "http.replay" ? 1 : input.samples;
		assert.equal(revision, expectedRevision);
		assert.equal(eventCount, expectedRevision);
		data.revision = revision;
		data.ledgerEntries = eventCount;
	}
	if (adapter === "sqlite")
		data.sqliteAfterSamples = { main: await fileBytes(dbPath), wal: await fileBytes(`${dbPath}-wal`), shm: await fileBytes(`${dbPath}-shm`) };
	const afterSamples = process.memoryUsage();
	const memoryAfterSamples = {
		rss: afterSamples.rss,
		heapUsed: afterSamples.heapUsed,
		external: afterSamples.external,
		arrayBuffers: afterSamples.arrayBuffers,
	};
	if (caseId === "dice.roll") rollObserved.fill("");
	if (global.gc) global.gc();
	const afterGc = process.memoryUsage();
	const memoryAfterGc = { rss: afterGc.rss, heapUsed: afterGc.heapUsed, external: afterGc.external, arrayBuffers: afterGc.arrayBuffers };
	result = {
		samples,
		data,
		memory: {
			baseline: memoryBaseline,
			afterSamples: memoryAfterSamples,
			afterGc: memoryAfterGc,
			retainedDelta: Object.fromEntries(Object.keys(memoryAfterGc).map((key) => [key, memoryAfterGc[key] - memoryBaseline[key]])),
			processLifetimePeakRssBytes: process.resourceUsage().maxRSS * 1024,
		},
	};
	if (adapter === "sqlite")
		result.data.sqliteGrowth = Object.fromEntries(
			Object.keys(sqliteBaseline).map((key) => [
				key,
				{ before: sqliteBaseline[key], after: data.sqliteAfterSamples[key], delta: data.sqliteAfterSamples[key] - sqliteBaseline[key] },
			]),
		);
	if (storage?.close) await storage.close();
	storage = undefined;
	if (adapter === "sqlite")
		result.data.sqliteAfterClose = { main: await fileBytes(dbPath), wal: await fileBytes(`${dbPath}-wal`), shm: await fileBytes(`${dbPath}-shm`) };
	process.stdout.write(JSON.stringify(result));
} finally {
	if (storage?.close) await storage.close();
	if (importTarget) await importTarget.close?.();
	if (importTargetDir) await rm(importTargetDir, { recursive: true, force: true });
}
