import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { summarizeSamples } from "./benchmark-statistics.mjs";

const verifier = fileURLToPath(new URL("./verify-evidence.mjs", import.meta.url));
const sha = "a".repeat(40),
	otherSha = "b".repeat(40),
	tree = "c".repeat(40),
	lock = "d".repeat(64);
function fixture() {
	const dir = mkdtempSync(path.join(os.tmpdir(), "audit-evidence-"));
	mkdirSync(path.join(dir, "benchmark"));
	const counts = { lineCovered: 1, lineTotal: 2, functionCovered: 1, functionTotal: 1, branchCovered: 0, branchTotal: 0 };
	const workloadInputs = { cases: [] },
		methodologyInputs = { coverage: "native" };
	const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
	const coverage = {
		provenance: { sourceSha: sha, treeSha: tree, lockSha256: lock },
		identities: {
			workloadInputs,
			methodologyInputs,
			workloadFingerprint: digest(workloadInputs),
			methodologyFingerprint: digest(methodologyInputs),
			harnessSources: { "scripts/audit/benchmark.mjs": "3".repeat(64) },
			harnessSourceFingerprint: digest({ "scripts/audit/benchmark.mjs": "3".repeat(64) }),
		},
		inventory: [{ path: "packages/core/src/a.ts", eligible: true }],
		perFile: [{ path: "packages/core/src/a.ts", ...counts, uncoveredLines: [2] }],
		eligibleFileCount: 1,
		packages: [{ name: "packages/core", dir: "packages/core", counts }],
		criticalGroups: [{ name: "core", overlapAllowed: true, files: ["packages/core/src/a.ts"], counts }],
		testCounts: {
			totals: { tests: 3, passed: 2, failed: 0, cancelled: 0, skipped: 1, todo: 0 },
			packages: [
				{ package: "core", cwd: "packages/core", counts: { tests: 2, passed: 1, failed: 0, cancelled: 0, skipped: 1, todo: 0 } },
				{ package: "root", cwd: ".", counts: { tests: 1, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0 } },
			],
			skipped: [{ package: "core", cwd: "packages/core", file: "a.test.ts", name: "native skip" }],
			todos: [],
			cancelled: [],
		},
	};
	const snapshot = (keyCount, logicalBytes, fingerprint) => ({ keyCount, logicalBytes, fingerprint });
	const sqliteSnap = (main, wal, shm) => ({ main, wal, shm, totalBytes: main + wal + shm });
	const storage = {
		before: snapshot(1, 10, "before"),
		afterSamples: snapshot(2, 20, "after"),
		afterClose: snapshot(2, 20, "after"),
		deltas: { afterSamples: { keyCount: 1, logicalBytes: 10, fingerprint: 1 }, afterClose: { keyCount: 1, logicalBytes: 10, fingerprint: 1 } },
		sqlite: {
			before: sqliteSnap(100, 0, 0),
			afterSamples: sqliteSnap(120, 5, 5),
			afterClose: sqliteSnap(130, 0, 0),
			afterVerificationClose: sqliteSnap(130, 0, 0),
			deltas: {
				afterSamples: { main: 20, wal: 5, shm: 5, totalBytes: 30 },
				afterClose: { main: 30, wal: 0, shm: 0, totalBytes: 30 },
				afterVerificationClose: { main: 30, wal: 0, shm: 0, totalBytes: 30 },
			},
		},
	};
	const worker = {
		repetition: 1,
		samples: [1, 2, 3, 4],
		summary: summarizeSamples([1, 2, 3, 4]),
		memory: {
			baseline: { rss: 100, heapUsed: 50, external: 2, arrayBuffers: 1 },
			afterSamples: { rss: 120, heapUsed: 60, external: 3, arrayBuffers: 2 },
			afterGc: { rss: 110, heapUsed: 55, external: 2, arrayBuffers: 1 },
			retainedDelta: { rss: 10, heapUsed: 5, external: 0, arrayBuffers: 0 },
			processLifetimePeakRssBytes: 200,
		},
		data: { storage, outputBytes: 22, httpReceiptCountBefore: 0, httpReceiptCountAfter: 4 },
	};
	const workload = { cases: [] };
	const methodology = { name: "fixture" };
	const fingerprint = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
	const harnessSources = { "scripts/audit/benchmark.mjs": "3".repeat(64) };
	const benchmark = {
		runId: "run-1",
		complete: true,
		workload,
		methodology,
		workloadFingerprint: fingerprint(workload),
		methodologyFingerprint: fingerprint(methodology),
		harnessSources,
		harnessSourceFingerprint: fingerprint(harnessSources),
		provenance: { productionSource: { sha: otherSha, tree, lockSha256: lock, status: "clean" } },
		configurations: [{ id: "case-1", caseId: "http.recorded-roll", adapter: "memory", workers: [worker], pooled: summarizeSamples(worker.samples) }],
	};
	for (const [file, value] of [
		["coverage-summary.json", coverage],
		[
			"selection.json",
			{
				selectedSha: otherSha,
				canonicalRunId: "run-1",
				rule: "first complete valid dataset for this selection is canonical",
				workloadFingerprint: benchmark.workloadFingerprint,
				methodologyFingerprint: benchmark.methodologyFingerprint,
				harnessSourceFingerprint: benchmark.harnessSourceFingerprint,
			},
		],
		["attempt-index.json", { canonicalRunId: "run-1", attempts: [{ runId: "run-1", status: "complete-valid" }] }],
		["benchmark/run-1.json", benchmark],
	])
		writeFileSync(path.join(dir, file), JSON.stringify(value));
	return { dir, coverage, benchmark, worker, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
function run(dir) {
	return spawnSync(process.execPath, [verifier, dir], { encoding: "utf8" });
}
function mutateFile(dir, file, mutate) {
	const value = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
	mutate(value);
	writeFileSync(path.join(dir, file), JSON.stringify(value));
}

const good = fixture();
try {
	const result = run(good.dir);
	assert.equal(result.status, 0, result.stderr);
	const report = JSON.parse(result.stdout);
	assert.equal(report.source.coverageSha, sha);
	assert.equal(report.source.benchmarkShas[0], otherSha);
	assert.equal(report.source.treeSha, tree);
} finally {
	good.cleanup();
}
const historic = fixture();
try {
	const oldRun = structuredClone(historic.benchmark);
	oldRun.runId = "prior-superseded";
	oldRun.provenance.productionSource = { sha: "9".repeat(40), tree: "8".repeat(40), lockSha256: "7".repeat(64), status: "clean" };
	delete oldRun.configurations[0].workers[0].data.storage;
	writeFileSync(path.join(historic.dir, "benchmark/prior-superseded.json"), JSON.stringify(oldRun));
	mutateFile(historic.dir, "attempt-index.json", (x) => x.attempts.push({ runId: "prior-superseded", status: "superseded" }));
	const result = run(historic.dir);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout).source.benchmarkShas.sort(), ["9".repeat(40), otherSha].sort());
} finally {
	historic.cleanup();
}

const failures = [
	[
		"tampered package total",
		"coverage-summary.json",
		(x) => {
			x.packages[0].counts.lineTotal++;
		},
	],
	[
		"tampered critical group total",
		"coverage-summary.json",
		(x) => {
			x.criticalGroups[0].counts.branchTotal++;
		},
	],
	[
		"missing eligible inventory row",
		"coverage-summary.json",
		(x) => {
			x.inventory[0].path = "../outside.ts";
		},
	],
	[
		"tree mismatch",
		"benchmark/run-1.json",
		(x) => {
			x.provenance.productionSource.tree = "e".repeat(40);
		},
	],
	[
		"lock mismatch",
		"benchmark/run-1.json",
		(x) => {
			x.provenance.productionSource.lockSha256 = "e".repeat(64);
		},
	],
	[
		"raw worker summary mismatch",
		"benchmark/run-1.json",
		(x) => {
			x.configurations[0].workers[0].summary.max++;
		},
	],
	[
		"retained memory delta mismatch",
		"benchmark/run-1.json",
		(x) => {
			x.configurations[0].workers[0].memory.retainedDelta.heapUsed++;
		},
	],
	[
		"logical storage delta mismatch",
		"benchmark/run-1.json",
		(x) => {
			x.configurations[0].workers[0].data.storage.deltas.afterSamples.logicalBytes++;
		},
	],
	[
		"sqlite file delta mismatch",
		"benchmark/run-1.json",
		(x) => {
			x.configurations[0].workers[0].data.storage.sqlite.deltas.afterClose.totalBytes++;
		},
	],
	[
		"verification-close SQLite delta mismatch",
		"benchmark/run-1.json",
		(x) => {
			x.configurations[0].workers[0].data.storage.sqlite.deltas.afterVerificationClose.main++;
		},
	],
	[
		"missing attempt identity",
		"attempt-index.json",
		(x) => {
			x.attempts = [];
		},
	],
	[
		"duplicate attempt identity",
		"attempt-index.json",
		(x) => {
			x.attempts.push({ ...x.attempts[0] });
		},
	],
	[
		"tampered selected workload fingerprint",
		"selection.json",
		(x) => {
			x.workloadFingerprint = "f".repeat(64);
		},
	],
	[
		"duplicate skip identity",
		"coverage-summary.json",
		(x) => {
			x.testCounts.skipped.push({ ...x.testCounts.skipped[0] });
		},
	],
	[
		"missing skip identity",
		"coverage-summary.json",
		(x) => {
			x.testCounts.skipped = [];
		},
	],
];
for (const [label, file, mutate] of failures) {
	const data = fixture();
	try {
		mutateFile(data.dir, file, mutate);
		const result = run(data.dir);
		assert.notEqual(result.status, 0, `${label} was accepted`);
	} finally {
		data.cleanup();
	}
}
