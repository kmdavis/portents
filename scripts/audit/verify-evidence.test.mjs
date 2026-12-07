import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { summarizeSamples } from "./benchmark-statistics.mjs";
import { APPROVED_CENSUS, APPROVED_METHODOLOGY, BENCHMARK_HARNESS_SOURCES, COVERAGE_HARNESS_SOURCES, REQUIRED_GROUPS } from "./evidence-contract.mjs";

const verifier = fileURLToPath(new URL("./verify-evidence.mjs", import.meta.url));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const fingerprint = (value) => hash(JSON.stringify(value));
const git = (cwd, ...args) => {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
};
const run = (dir) =>
	spawnSync(process.execPath, [verifier, dir], {
		encoding: "utf8",
		env: { ...process.env, PORTENTS_AUDIT_SOURCE_ROOT: path.join(dir, "source") },
	});
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value));
const mutateFile = (dir, file, mutate) => {
	const value = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
	mutate(value);
	writeJson(path.join(dir, file), value);
};

function fixture() {
	const dir = mkdtempSync(path.join(os.tmpdir(), "audit-evidence-"));
	const source = path.join(dir, "source");
	mkdirSync(path.join(dir, "benchmark"));
	const sourcePaths = [
		"packages/core/src/adapters/a.ts",
		"packages/core/src/adapters/a.test.ts",
		"packages/server/scripts/audit-benchmark.mjs",
		...COVERAGE_HARNESS_SOURCES,
		"scripts/audit/benchmark-process.mjs",
		"scripts/audit/benchmark-statistics.mjs",
		"scripts/audit/benchmark.mjs",
		"scripts/audit/fixed-clock.mjs",
	];
	const sourceText = new Map(sourcePaths.map((file) => [file, `export const fixture = ${JSON.stringify(file)};\n`]));
	const manifests = [
		["package.json", { name: "portents-workspace", scripts: { test: "node --test" } }],
		["packages/core/package.json", { name: "@test/core", scripts: { test: "node --test" } }],
		["packages/server/package.json", { name: "@test/server", scripts: { test: "node --test" } }],
	];
	for (const [file, value] of manifests) sourceText.set(file, `${JSON.stringify(value)}\n`);
	sourceText.set("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
	for (const [file, text] of sourceText) {
		const absolute = path.join(source, file);
		mkdirSync(path.dirname(absolute), { recursive: true });
		writeFileSync(absolute, text);
	}
	git(source, "init", "-q");
	git(source, "config", "user.email", "test@example.invalid");
	git(source, "config", "user.name", "Test");
	git(source, "add", ".");
	git(source, "commit", "-qm", "fixture");
	const sha = git(source, "rev-parse", "HEAD");
	const tree = git(source, "rev-parse", "HEAD^{tree}");
	const lock = hash(readFileSync(path.join(source, "pnpm-lock.yaml")));
	const coverageHarness = Object.fromEntries(COVERAGE_HARNESS_SOURCES.map((file) => [file, hash(sourceText.get(file))]));
	const benchmarkHarness = Object.fromEntries(BENCHMARK_HARNESS_SOURCES.map((file) => [file, hash(sourceText.get(file))]));
	const counts = { lineCovered: 1, lineTotal: 2, functionCovered: 1, functionTotal: 1, branchCovered: 0, branchTotal: 0 };
	const candidates = sourcePaths
		.filter((file) => /\.(ts|mjs)$/.test(file))
		.sort()
		.map((file) => ({
			path: file,
			eligible: !/\.test\.(ts|mjs)$/.test(file),
			reason: /\.test\.(ts|mjs)$/.test(file) ? "test file" : "maintained source",
		}));
	const perFile = candidates.filter((row) => row.eligible).map(({ path: file }) => ({ path: file, ...counts, uncoveredLines: [2] }));
	const sum = (rows) => Object.fromEntries(Object.keys(counts).map((key) => [key, rows.reduce((value, row) => value + row[key], 0)]));
	const packageFiles = [
		{ name: "portents-workspace", dir: ".", hasTestScript: true },
		{ name: "manual", dir: "manual", hasTestScript: false },
		{ name: "@test/core", dir: "packages/core", hasTestScript: true },
		{ name: "@test/server", dir: "packages/server", hasTestScript: true },
	];
	const packageFor = (file) => {
		if (file.startsWith("packages/core/")) return "packages/core";
		if (file.startsWith("packages/server/")) return "packages/server";
		return "scripts";
	};
	const packages = packageFiles.map((pkg) => {
		const rows = perFile.filter((row) => (pkg.dir === "." ? packageFor(row.path) === "scripts" : packageFor(row.path) === pkg.dir));
		return { ...pkg, counts: sum(rows) };
	});
	const criticalGroups = REQUIRED_GROUPS.map((name) => {
		const matches = (file) => (name === "Core adapters" || name === "Storage atomicity/rollback") && file === "packages/core/src/adapters/a.ts";
		return { name, overlapAllowed: true, counts: sum(perFile.filter((row) => matches(row.path))) };
	});
	const workloadInputs = { cases: APPROVED_CENSUS };
	const methodologyInputs = { coverage: "native" };
	const coverage = {
		identities: {
			productionSource: { sourceSha: sha, treeSha: tree, lockSha256: lock, dirty: false },
			workloadInputs,
			methodologyInputs,
			workloadFingerprint: fingerprint(workloadInputs),
			methodologyFingerprint: fingerprint(methodologyInputs),
			harnessSources: coverageHarness,
			harnessSourceFingerprint: fingerprint(coverageHarness),
		},
		inventory: candidates,
		perFile,
		eligibleFileCount: perFile.length,
		packages,
		criticalGroups,
		testCounts: {
			totals: { tests: 4, passed: 3, failed: 0, cancelled: 0, skipped: 1, todo: 0 },
			packages: [
				{ package: "@test/core", cwd: "packages/core", counts: { tests: 2, passed: 1, failed: 0, cancelled: 0, skipped: 1, todo: 0 } },
				{ package: "@test/server", cwd: "packages/server", counts: { tests: 1, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0 } },
				{ package: "portents-workspace", cwd: ".", counts: { tests: 1, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0 } },
			],
			skipped: [{ package: "@test/core", cwd: "packages/core", file: "a.test.ts", name: "native skip" }],
			todos: [],
			cancelled: [],
		},
	};

	const snapshot = (changed) => ({
		before: { keyCount: 0, logicalBytes: 0, fingerprint: "before" },
		afterSamples: { keyCount: changed ? 1 : 0, logicalBytes: changed ? 10 : 0, fingerprint: changed ? "after" : "before" },
		afterClose: { keyCount: changed ? 1 : 0, logicalBytes: changed ? 10 : 0, fingerprint: changed ? "after" : "before" },
		deltas: {
			afterSamples: { keyCount: changed ? 1 : 0, logicalBytes: changed ? 10 : 0, fingerprintChanged: changed },
			afterClose: { keyCount: changed ? 1 : 0, logicalBytes: changed ? 10 : 0, fingerprintChanged: changed },
		},
	});
	const sqliteSnapshots = () => ({
		before: { main: 100, wal: 0, shm: 0, totalBytes: 100 },
		afterSamples: { main: 110, wal: 0, shm: 0, totalBytes: 110 },
		afterClose: { main: 110, wal: 0, shm: 0, totalBytes: 110 },
		afterVerificationClose: { main: 110, wal: 0, shm: 0, totalBytes: 110 },
		deltas: {
			afterSamples: { main: 10, wal: 0, shm: 0, totalBytes: 10 },
			afterClose: { main: 10, wal: 0, shm: 0, totalBytes: 10 },
			afterVerificationClose: { main: 10, wal: 0, shm: 0, totalBytes: 10 },
		},
	});
	const workerFor = (entry, repetition) => {
		const samples = Array(30).fill(1);
		const changed = entry.caseId === "http.recorded-roll" || entry.caseId === "archive.import-target";
		const data = { outputBytes: 1 };
		if (!["dice.roll", "dice.odds", "map.generate-render"].includes(entry.caseId)) data.storage = snapshot(changed);
		if (entry.adapter === "sqlite") {
			data.sqlite = sqliteSnapshots();
			if (data.storage) data.storage.sqlite = data.sqlite;
		}
		if (entry.caseId === "ledger.open" || entry.caseId.startsWith("context.")) data.ledgerBytes = 1;
		if (entry.caseId.startsWith("context.")) data.responseBytes = 1;
		if (entry.caseId.startsWith("archive.")) data.archiveBytes = 1;
		if (entry.caseId.startsWith("http.")) {
			data.httpReceiptCountBefore = 0;
			data.httpReceiptCountAfter = entry.caseId === "http.recorded-roll" ? samples.length : 0;
		}
		if (entry.caseId === "archive.import")
			data.importSnapshots = Array.from({ length: samples.length }, () => ({
				storage: snapshot(true),
				...(entry.adapter === "sqlite" ? { sqlite: sqliteSnapshots() } : {}),
			}));
		return {
			repetition,
			samples,
			summary: summarizeSamples(samples),
			memory: {
				baseline: { rss: 100, heapUsed: 50, external: 10, arrayBuffers: 5 },
				afterSamples: { rss: 100, heapUsed: 50, external: 10, arrayBuffers: 5 },
				afterGc: { rss: 100, heapUsed: 50, external: 10, arrayBuffers: 5 },
				retainedDelta: { rss: 0, heapUsed: 0, external: 0, arrayBuffers: 0 },
				processLifetimePeakRssBytes: 100,
			},
			data,
		};
	};
	const workload = { seed: "audit-53-v1", clock: "2000-01-01T00:00:00.000Z", cases: APPROVED_CENSUS };
	const configurations = APPROVED_CENSUS.map((entry) => {
		const workers = [1, 2, 3].map((repetition) => workerFor(entry, repetition));
		return {
			...entry,
			batch: entry.operationsPerSample,
			repetitions: 3,
			warmups: 5,
			samples: 30,
			status: "complete",
			workers,
			pooled: summarizeSamples(workers.flatMap((worker) => worker.samples)),
		};
	});
	const methodology = APPROVED_METHODOLOGY;
	const harnessSourceFingerprint = fingerprint(benchmarkHarness);
	const selection = {
		selectedSha: sha,
		workloadFingerprint: fingerprint(workload),
		methodologyFingerprint: fingerprint(methodology),
		harnessSourceFingerprint,
		event: "pull_request",
		actor: "fixture",
		runId: "123",
		runAttempt: "1",
		selectedAt: "2000-01-01T00:00:00.000Z",
		rule: "first complete valid dataset for this selection is canonical",
	};
	const benchmark = {
		runId: "run-1",
		complete: true,
		mode: "baseline",
		canonicalEligible: true,
		startedAt: "2000-01-01T00:00:00.000Z",
		selection,
		workload,
		methodology,
		workloadFingerprint: fingerprint(workload),
		methodologyFingerprint: fingerprint(methodology),
		harnessSources: benchmarkHarness,
		harnessSourceFingerprint,
		provenance: { productionSource: { sha, tree, lockSha256: lock, status: "clean" } },
		configurations,
	};
	const selectedRecord = { ...selection, canonicalRunId: "run-1" };
	for (const [file, value] of [
		["coverage-summary.json", coverage],
		["selection.json", selectedRecord],
		["attempt-index.json", { canonicalRunId: "run-1", attempts: [{ runId: "run-1", status: "complete-valid" }] }],
		["benchmark/run-1.json", benchmark],
	])
		writeJson(path.join(dir, file), value);
	return { dir, source, sha, tree, lock, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const good = fixture();
try {
	const result = run(good.dir);
	assert.equal(result.status, 0, result.stderr);
	const report = JSON.parse(result.stdout);
	assert.equal(report.source.coverageSha, good.sha);
	assert.equal(report.source.benchmarkSha, good.sha);
	assert.equal(report.source.treeSha, good.tree);

	const historical = fixture();
	try {
		const oldRun = JSON.parse(readFileSync(path.join(historical.dir, "benchmark/run-1.json"), "utf8"));
		oldRun.runId = "prior-superseded";
		oldRun.provenance.productionSource = { sha: "9".repeat(40), tree: "8".repeat(40), lockSha256: "7".repeat(64), status: "clean" };
		delete oldRun.configurations.find((config) => config.caseId === "ledger.open").workers[0].data.storage;
		writeJson(path.join(historical.dir, "benchmark/prior-superseded.json"), oldRun);
		mutateFile(historical.dir, "attempt-index.json", (value) => value.attempts.push({ runId: "prior-superseded", status: "superseded" }));
		const historicResult = run(historical.dir);
		assert.equal(historicResult.status, 0, historicResult.stderr);
		assert.deepEqual(JSON.parse(historicResult.stdout).source.benchmarkShas.sort(), ["9".repeat(40), historical.sha].sort());
	} finally {
		historical.cleanup();
	}

	const failures = [
		["tampered package total", "coverage-summary.json", (value) => value.packages[0].counts.lineTotal++],
		["tampered critical group total", "coverage-summary.json", (value) => value.criticalGroups[0].counts.branchTotal++],
		["missing critical group", "coverage-summary.json", (value) => value.criticalGroups.pop()],
		["missing package identity", "coverage-summary.json", (value) => value.packages.pop()],
		["missing inventory row", "coverage-summary.json", (value) => value.inventory.pop()],
		["unsafe inventory path", "coverage-summary.json", (value) => (value.inventory[0].path = "../outside.ts")],
		["missing canonical configuration", "benchmark/run-1.json", (value) => value.configurations.pop()],
		[
			"missing canonical worker repetition",
			"benchmark/run-1.json",
			(value) => value.configurations.find((config) => config.caseId === "ledger.open").workers.pop(),
		],
		[
			"missing canonical worker sample",
			"benchmark/run-1.json",
			(value) => value.configurations.find((config) => config.caseId === "ledger.open").workers[0].samples.pop(),
		],
		["dirty coverage source", "coverage-summary.json", (value) => (value.identities.productionSource.dirty = true)],
		["dirty benchmark source", "benchmark/run-1.json", (value) => (value.provenance.productionSource.status = "dirty")],
		[
			"consistent source-hash tampering",
			"coverage-summary.json",
			(value) => {
				value.identities.productionSource.sourceSha = "f".repeat(40);
				value.identities.productionSource.treeSha = "e".repeat(40);
				value.identities.productionSource.lockSha256 = "d".repeat(64);
			},
		],
		["benchmark tree mismatch", "benchmark/run-1.json", (value) => (value.provenance.productionSource.tree = "e".repeat(40))],
		["benchmark lock mismatch", "benchmark/run-1.json", (value) => (value.provenance.productionSource.lockSha256 = "e".repeat(64))],
		[
			"tampered coverage harness blob hash",
			"coverage-summary.json",
			(value) => (value.identities.harnessSources["scripts/audit/coverage.mjs"] = "f".repeat(64)),
		],
		["tampered benchmark harness blob hash", "benchmark/run-1.json", (value) => (value.harnessSources["scripts/audit/benchmark.mjs"] = "f".repeat(64))],
		["worker summary mismatch", "benchmark/run-1.json", (value) => value.configurations[0].workers[0].summary.max++],
		["retained memory delta mismatch", "benchmark/run-1.json", (value) => value.configurations[0].workers[0].memory.retainedDelta.heapUsed++],
		[
			"logical storage delta mismatch",
			"benchmark/run-1.json",
			(value) => value.configurations.find((config) => config.caseId === "ledger.open").workers[0].data.storage.deltas.afterSamples.logicalBytes++,
		],
		[
			"SQLite file delta mismatch",
			"benchmark/run-1.json",
			(value) =>
				value.configurations.find((config) => config.caseId === "ledger.open" && config.adapter === "sqlite").workers[0].data.sqlite.deltas.afterClose
					.totalBytes++,
		],
		[
			"verification-close SQLite delta mismatch",
			"benchmark/run-1.json",
			(value) =>
				value.configurations.find((config) => config.caseId === "ledger.open" && config.adapter === "sqlite").workers[0].data.sqlite.deltas
					.afterVerificationClose.main++,
		],
		["missing attempt identity", "attempt-index.json", (value) => (value.attempts = [])],
		["duplicate attempt identity", "attempt-index.json", (value) => value.attempts.push({ ...value.attempts[0] })],
		["orphan attempt without run file", "attempt-index.json", (value) => value.attempts.push({ runId: "orphan", status: "superseded" })],
		[
			"canonical pointer skips first complete attempt",
			"attempt-index.json",
			(value) => {
				value.canonicalRunId = "run-2";
				value.attempts.push({ runId: "run-2", status: "complete-valid" });
			},
		],
		["tampered selection fingerprint", "selection.json", (value) => (value.workloadFingerprint = "f".repeat(64))],
		["selection after benchmark start", "selection.json", (value) => (value.selectedAt = "2000-01-01T00:00:01.000Z")],
		["duplicate skip identity", "coverage-summary.json", (value) => value.testCounts.skipped.push({ ...value.testCounts.skipped[0] })],
		["missing skip identity", "coverage-summary.json", (value) => (value.testCounts.skipped = [])],
	];
	const evidenceFiles = ["coverage-summary.json", "selection.json", "attempt-index.json", "benchmark/run-1.json"];
	const originals = new Map(evidenceFiles.map((file) => [file, readFileSync(path.join(good.dir, file))]));
	for (const [label, file, mutate] of failures) {
		try {
			mutateFile(good.dir, file, mutate);
			if (label === "consistent source-hash tampering") {
				mutateFile(good.dir, "benchmark/run-1.json", (value) => {
					value.provenance.productionSource.sha = "f".repeat(40);
					value.provenance.productionSource.tree = "e".repeat(40);
					value.provenance.productionSource.lockSha256 = "d".repeat(64);
					value.selection.selectedSha = "f".repeat(40);
				});
				mutateFile(good.dir, "selection.json", (value) => (value.selectedSha = "f".repeat(40)));
			}
			if (label === "tampered selection fingerprint")
				mutateFile(good.dir, "benchmark/run-1.json", (value) => (value.selection.workloadFingerprint = "f".repeat(64)));
			if (label === "selection after benchmark start")
				mutateFile(good.dir, "benchmark/run-1.json", (value) => (value.selection.selectedAt = "2000-01-01T00:00:01.000Z"));
			if (label === "canonical pointer skips first complete attempt") {
				const laterRun = JSON.parse(readFileSync(path.join(good.dir, "benchmark/run-1.json"), "utf8"));
				laterRun.runId = "run-2";
				laterRun.startedAt = "2000-01-01T00:00:02.000Z";
				writeJson(path.join(good.dir, "benchmark/run-2.json"), laterRun);
				mutateFile(good.dir, "selection.json", (value) => (value.canonicalRunId = "run-2"));
			}
			const result = run(good.dir);
			assert.notEqual(result.status, 0, `${label} was accepted`);
		} finally {
			rmSync(path.join(good.dir, "benchmark/run-2.json"), { force: true });
			for (const [file, contents] of originals) writeFileSync(path.join(good.dir, file), contents);
		}
	}
} finally {
	good.cleanup();
}
