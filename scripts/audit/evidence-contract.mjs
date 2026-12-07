import assert from "node:assert/strict";

const configuration = (caseId, size, adapter, operationsPerSample = 1) => ({
	id: `${caseId}|${JSON.stringify(size)}|${adapter}`,
	caseId,
	size,
	adapter,
	operationsPerSample,
});
const rollSizes = ["1d20+5", "2d20kh1+5", "4d6kh3"].map((expression) => ({ expression }));
const oddsSizes = ["2d6", "3d6+2", "10d6"].map((expression) => ({ expression }));
const archiveSizes = [
	{ files: 4, bytes: 4096 },
	{ files: 32, bytes: 4096 },
	{ files: 64, bytes: 16384 },
];
const ledgerSizes = [0, 100, 1000];

// Independent approved #53 baseline census; intentionally not imported from the benchmark runner.
export const APPROVED_CENSUS = [
	...rollSizes.map((size) => configuration("dice.roll", size, "memory", 100)),
	...oddsSizes.map((size) => configuration("dice.odds", size, "memory", 10)),
	...[4, 16, 36].map((rooms) => configuration("map.generate-render", { rooms }, "memory")),
	...ledgerSizes.flatMap((size) => ["memory", "sqlite"].map((adapter) => configuration("ledger.open", size, adapter))),
	...ledgerSizes.flatMap((size) =>
		["gm", "player"].flatMap((audience) => ["memory", "sqlite"].map((adapter) => configuration(`context.${audience}`, size, adapter))),
	),
	...archiveSizes.flatMap((size) =>
		["export", "parse", "import"].flatMap((operation) => ["memory", "sqlite"].map((adapter) => configuration(`archive.${operation}`, size, adapter))),
	),
	...["http.stateless-roll", "http.recorded-roll", "http.replay"].map((caseId) => configuration(caseId, 1, "sqlite")),
];

export const REQUIRED_GROUPS = [
	"Core dice/limits",
	"Campaign/ledger/transactions",
	"Storage atomicity/rollback",
	"Core adapters",
	"Maps/projections/resources",
	"Shared execution",
	"Client validation/transport/config",
	"Auth/ownership",
	"Server transaction/admission/replay",
	"Archives/runtime",
	"Host delivery/config/recovery",
];

export const COVERAGE_HARNESS_SOURCES = ["scripts/audit/coverage.mjs", "scripts/audit/test-evidence-reporter.mjs", "scripts/audit/run-tests.mjs"];
export const BENCHMARK_HARNESS_SOURCES = [
	"packages/server/scripts/audit-benchmark.mjs",
	"scripts/audit/benchmark-process.mjs",
	"scripts/audit/benchmark-statistics.mjs",
	"scripts/audit/benchmark.mjs",
	"scripts/audit/fixed-clock.mjs",
];

export const APPROVED_METHODOLOGY = {
	timer: "process.hrtime.bigint",
	workerFlags: ["--conditions=development", "--expose-gc", "--import scripts/audit/fixed-clock.mjs"],
	clock: "worker-only preload freezes Date.now() and zero-argument Date; core campaigns use fixedClock(input.clock)",
	warmups: 5,
	measuredSamples: 30,
	repetitions: 3,
	sequence: "sequential workers, one fresh process per repetition",
	fixtureSetup: "outside timed boundaries; HTTP fixtures reset after warm-up",
	garbageCollection: "explicit GC before baseline memory probe and after measured samples",
	statistics: "nearest-rank ceil(p*n)-1 for p25/p75/p95; even median mean of two central samples; IQR=p75-p25",
	operationBatchLabels: "batch-average ms/op",
};

export function assertApprovedCensus(run, label = "canonical benchmark") {
	assert.equal(run.workload?.seed, "audit-53-v1", `${label}: workload seed differs from approved baseline`);
	assert.equal(run.workload?.clock, "2000-01-01T00:00:00.000Z", `${label}: workload clock differs from approved baseline`);
	assert.deepEqual(run.workload?.cases, APPROVED_CENSUS, `${label}: workload census differs from approved baseline`);
	assert.deepEqual(run.methodology, APPROVED_METHODOLOGY, `${label}: methodology differs from approved baseline`);
	assert.equal(run.configurations?.length, APPROVED_CENSUS.length, `${label}: configuration count differs from approved census`);

	let workers = 0;
	let samples = 0;
	let operations = 0;
	let warmups = 0;
	let warmupOperations = 0;
	for (const [index, expected] of APPROVED_CENSUS.entries()) {
		const actual = run.configurations[index];
		assert.deepEqual(
			{
				id: actual.id,
				caseId: actual.caseId,
				size: actual.size,
				adapter: actual.adapter,
				batch: actual.batch,
				repetitions: actual.repetitions,
				warmups: actual.warmups,
				samples: actual.samples,
				operationsPerSample: actual.operationsPerSample,
			},
			{ ...expected, batch: expected.operationsPerSample, repetitions: 3, warmups: 5, samples: 30 },
			`${label}: configuration ${index + 1} differs from approved census`,
		);
		assert.equal(actual.workers?.length, 3, `${label}: ${actual.id} must contain exactly three workers`);
		assert.deepEqual(
			actual.workers.map((worker) => worker.repetition),
			[1, 2, 3],
			`${label}: ${actual.id} worker repetitions differ`,
		);
		for (const worker of actual.workers) {
			assert.equal(worker.samples?.length, 30, `${label}: ${actual.id} repetition ${worker.repetition} must contain 30 samples`);
			workers++;
			samples += worker.samples.length;
			operations += worker.samples.length * expected.operationsPerSample;
			warmups += 5;
			warmupOperations += 5 * expected.operationsPerSample;
		}
	}
	assert.deepEqual(
		{ configurations: run.configurations.length, workers, samples, operations, warmups, warmupOperations },
		{ configurations: 48, workers: 144, samples: 4320, operations: 33480, warmups: 720, warmupOperations: 5580 },
		`${label}: aggregate baseline census differs from approved totals`,
	);
}

export function assertRequiredGroups(groups) {
	assert.deepEqual([...new Set((groups ?? []).map((group) => group.name))].sort(), [...REQUIRED_GROUPS].sort(), "coverage critical groups are incomplete");
	assert.equal(groups.length, REQUIRED_GROUPS.length, "coverage critical groups contain duplicates");
}

export function assertAttemptFiles(attempts, runIds) {
	const attemptIds = attempts.map((attempt) => attempt.runId ?? attempt.id);
	assert.equal(new Set(attemptIds).size, attemptIds.length, "missing or duplicate attempt identity");
	assert.deepEqual([...attemptIds].sort(), [...runIds].sort(), "attempt index and retained benchmark run files disagree");
}
