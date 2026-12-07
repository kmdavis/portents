#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createBenchmarkCensus, FIXED_CLOCK, FIXED_SEED, summarizeSamples } from "./benchmark-statistics.mjs";

const [coveragePath, benchmarkPath] = process.argv.slice(2).map((file) => path.resolve(file));
if (!coveragePath || !benchmarkPath) throw new Error("Usage: node scripts/audit/verify-evidence.mjs <coverage-summary.json> <benchmark-run.json>");
const coverage = JSON.parse(readFileSync(coveragePath, "utf8"));
const benchmark = JSON.parse(readFileSync(benchmarkPath, "utf8"));
const require = (condition, message) => {
	if (!condition) throw new Error(message);
};
const fingerprint = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

assert.equal(coverage.provenance.sourceSha, benchmark.provenance.productionSource.sha, "coverage and benchmark source SHA must match");
assert.equal(coverage.provenance.treeSha, benchmark.provenance.productionSource.tree, "coverage and benchmark source tree must match");
assert.equal(coverage.provenance.lockSha256, benchmark.provenance.productionSource.lockSha256, "coverage and benchmark lockfile must match");
assert.equal(coverage.provenance.dirty, benchmark.provenance.productionSource.status === "dirty", "coverage and benchmark cleanliness must match");
require(/^[0-9a-f]{40}$/.test(coverage.provenance.sourceSha), "invalid source SHA");
assert.equal(coverage.coverageEngine.name, "c8", "coverage engine mismatch");
assert.equal(coverage.coverageEngine.version, "11.0.0", "coverage dependency version mismatch");
require(coverage.identities.workloadFingerprint.length === 64, "missing workload fingerprint");
require(coverage.identities.methodologyFingerprint.length === 64, "missing methodology fingerprint");
const eligiblePaths = coverage.inventory.filter((entry) => entry.eligible).map((entry) => entry.path);
require(coverage.eligibleFileCount === coverage.perFile.length &&
	coverage.perFile.length === eligiblePaths.length, "eligible source inventory and coverage rows disagree");
const coveredPaths = coverage.perFile.map((entry) => entry.path);
require(new Set(coveredPaths).size === coveredPaths.length, "duplicate eligible source coverage row");
assert.deepEqual([...coveredPaths].sort(), [...eligiblePaths].sort(), "coverage rows must include every eligible maintained source exactly once");
const rawCoveragePath = path.join(path.dirname(coveragePath), "coverage", "coverage-final.json");
const rawCoverage = JSON.parse(readFileSync(rawCoveragePath, "utf8"));
function counters(data) {
	const lines = new Map();
	for (const [id, location] of Object.entries(data.statementMap ?? {}))
		lines.set(location.start.line, Math.max(lines.get(location.start.line) ?? 0, data.s[id] ?? 0));
	const lineCounts = [...lines.values()];
	const functions = Object.values(data.f ?? []);
	const branches = Object.values(data.b ?? {}).flat();
	return {
		lineCovered: lineCounts.filter((count) => count > 0).length,
		lineTotal: lineCounts.length,
		functionCovered: functions.filter((count) => count > 0).length,
		functionTotal: functions.length,
		branchCovered: branches.filter((count) => count > 0).length,
		branchTotal: branches.length,
		uncoveredLines: [...lines]
			.filter(([, count]) => count === 0)
			.map(([line]) => line)
			.sort((a, b) => a - b),
	};
}
for (const file of coverage.perFile) {
	require(Object.hasOwn(rawCoverage, file.path), `raw c8 report missing ${file.path}`);
	assert.deepEqual(
		counters(rawCoverage[file.path]),
		Object.fromEntries(Object.entries(file).filter(([key]) => key !== "path")),
		`summary counters disagree for ${file.path}`,
	);
}

const totals = coverage.testCounts.totals;
require(totals.failed === 0 && totals.cancelled === 0, "native test evidence has failures or cancellations");
require(totals.tests === totals.passed + totals.failed + totals.cancelled + totals.skipped + totals.todo, "native test outcome counts do not reconcile");
require(coverage.testCounts.skipped.length === totals.skipped, "skip identities do not reconcile with native summaries");
require(coverage.testCounts.todos.length === totals.todo, "todo identities do not reconcile with native summaries");
require(coverage.testCounts.cancelled.length === totals.cancelled, "cancellation identities do not reconcile with native summaries");
const packageCounts = coverage.testCounts.packages.reduce(
	(sum, item) => {
		require(item.success && item.counts.failed === 0 && item.counts.cancelled === 0, `native tests failed in ${item.package}`);
		for (const key of Object.keys(sum)) sum[key] += item.counts[key];
		return sum;
	},
	{ tests: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 },
);
assert.deepEqual(packageCounts, totals, "package and workspace native test counts disagree");

require(benchmark.complete, "benchmark run is incomplete");
require(benchmark.workloadFingerprint === fingerprint(benchmark.workload), "benchmark workload fingerprint mismatch");
require(benchmark.methodologyFingerprint === fingerprint(benchmark.methodology), "benchmark methodology fingerprint mismatch");
assert.deepEqual(
	benchmark.workload.cases,
	benchmark.configurations.map(({ id, caseId, size, adapter, operationsPerSample }) => ({ id, caseId, size, adapter, operationsPerSample })),
	"workload fingerprint inputs and measured configurations disagree",
);
const expected =
	benchmark.mode === "baseline"
		? { configurations: 48, repetitions: 3, samples: 30, operations: 33480, warmups: 5, canonical: true }
		: benchmark.mode === "smoke"
			? { configurations: 48, repetitions: 1, samples: 1, operations: 48, warmups: 0, canonical: false }
			: undefined;
require(expected, `unsupported benchmark mode: ${benchmark.mode}`);
const approvedCensus = createBenchmarkCensus({ smoke: !expected.canonical });
const actualCensus = benchmark.configurations.map(({ caseId, size, adapter, batch, id, repetitions, warmups, samples, operationsPerSample }) => ({
	caseId,
	size,
	adapter,
	batch,
	id,
	repetitions,
	warmups,
	samples,
	operationsPerSample,
}));
assert.deepEqual(actualCensus, approvedCensus, "measured configuration set differs from the approved census");
assert.deepEqual(
	benchmark.workload,
	{
		seed: FIXED_SEED,
		clock: FIXED_CLOCK,
		cases: approvedCensus.map(({ id, caseId, size, adapter, operationsPerSample }) => ({ id, caseId, size, adapter, operationsPerSample })),
	},
	"benchmark workload inputs differ from the approved census",
);
require(benchmark.methodology.repetitions === expected.repetitions &&
	benchmark.methodology.measuredSamples === expected.samples &&
	benchmark.methodology.warmups === expected.warmups, "benchmark methodology workload counts mismatch");
require(benchmark.methodology.workerFlags.includes("--conditions=development") &&
	benchmark.methodology.workerFlags.includes("--expose-gc") &&
	benchmark.methodology.workerFlags.includes("--import scripts/audit/fixed-clock.mjs"), "benchmark worker flags are missing");
require(benchmark.methodology.statistics.includes("p25/p75") && benchmark.methodology.statistics.includes("IQR"), "benchmark dispersion semantics are missing");
require(benchmark.methodology.clock.includes("freezes Date.now()") &&
	benchmark.methodology.clock.includes("fixedClock(input.clock)"), "benchmark fixed clock semantics are missing");
require(benchmark.configurations.length === expected.configurations, "benchmark configuration census mismatch");
let workers = 0;
let measuredSamples = 0;
let measuredOperations = 0;
const workerKeys = new Set();
for (const configuration of benchmark.configurations) {
	require(configuration.status === "complete", `configuration is not complete: ${configuration.id}`);
	require(configuration.repetitions === expected.repetitions &&
		configuration.samples === expected.samples &&
		configuration.warmups === expected.warmups, `workload size mismatch: ${configuration.id}`);
	require(configuration.operationsPerSample === (benchmark.mode === "smoke" ? 1 : configuration.batch), `operation batch mismatch: ${configuration.id}`);
	require(configuration.workers.length === expected.repetitions, `worker repeat count mismatch: ${configuration.id}`);
	const samples = [];
	for (let index = 0; index < configuration.workers.length; index++) {
		const worker = configuration.workers[index];
		require(worker.repetition === index + 1 &&
			worker.samples.length === expected.samples, `worker sample sequence mismatch: ${configuration.id} repetition ${index + 1}`);
		assert.deepEqual(worker.summary, summarizeSamples(worker.samples), `worker statistics mismatch: ${configuration.id} repetition ${index + 1}`);
		samples.push(...worker.samples);
		const key = `${configuration.id}\0${worker.repetition}`;
		require(!workerKeys.has(key), `duplicate worker repetition: ${configuration.id} repetition ${worker.repetition}`);
		workerKeys.add(key);
		workers++;
		measuredSamples += worker.samples.length;
		measuredOperations += worker.samples.length * configuration.operationsPerSample;
	}
	assert.deepEqual(configuration.pooled, summarizeSamples(samples), `pooled statistics mismatch: ${configuration.id}`);
}
require(measuredOperations === expected.operations, "measured operation census mismatch");
require(benchmark.attempts.length === workers, "worker attempts and completed worker summaries disagree");
const attemptKeys = new Set();
for (const attempt of benchmark.attempts) {
	const key = `${attempt.configurationId}\0${attempt.repetition}`;
	require(!attemptKeys.has(key), `duplicate attempt record: ${attempt.configurationId} repetition ${attempt.repetition}`);
	attemptKeys.add(key);
	require(attempt.status === "complete-valid" && attempt.sampleCount === expected.samples, `invalid worker attempt for ${attempt.configurationId}`);
	require(workerKeys.has(key), `attempt has no completed worker data: ${attempt.configurationId}`);
}
assert.deepEqual([...attemptKeys].sort(), [...workerKeys].sort(), "not every completed worker has exactly one attempt record");
if (expected.canonical) {
	const selection = benchmark.selection;
	require(benchmark.canonicalEligible && selection, "baseline lacks an explicit canonical selection record");
	require(!coverage.provenance.dirty && benchmark.provenance.productionSource.status === "clean", "canonical candidate source must be clean");
	assert.equal(selection.selectedSha, coverage.provenance.sourceSha, "selection SHA differs from measured source");
	assert.ok(["workflow_dispatch", "pull_request"].includes(selection.event), "unrecognized canonical selection event");
	assert.equal(selection.runId, benchmark.provenance.runner.githubRunId, "selection workflow run ID mismatch");
	assert.equal(selection.runAttempt, benchmark.provenance.runner.githubRunAttempt, "selection workflow attempt mismatch");
	require(typeof selection.actor === "string" && selection.actor.length > 0, "selection actor is missing");
	require(Number.isFinite(Date.parse(selection.selectedAt)) &&
		Date.parse(selection.selectedAt) <= Date.parse(benchmark.startedAt), "selection timestamp must precede measurement");
	require(selection.rule === "first complete valid dataset for this selection is canonical", "canonical selection rule is missing");
} else {
	require(!benchmark.canonicalEligible && benchmark.selection === null, "smoke data must not be designated canonical");
}

const report = {
	sourceSha: coverage.provenance.sourceSha,
	mode: benchmark.mode,
	canonicalCandidate: expected.canonical,
	coverage: { eligibleFiles: coverage.eligibleFileCount, tests: totals, c8Version: coverage.coverageEngine.version },
	benchmark: {
		configurations: benchmark.configurations.length,
		workers,
		measuredSamples,
		measuredOperations,
		workloadFingerprint: benchmark.workloadFingerprint,
		methodologyFingerprint: benchmark.methodologyFingerprint,
	},
};
console.log(JSON.stringify(report, null, 2));
