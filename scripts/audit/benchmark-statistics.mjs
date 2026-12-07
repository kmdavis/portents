export const FIXED_SEED = "audit-53-v1";
export const FIXED_CLOCK = "2000-01-01T00:00:00.000Z";

const rollCases = ["1d20+5", "2d20kh1+5", "4d6kh3"].map((expression) => ({ expression }));
const oddsCases = ["2d6", "3d6+2", "10d6"].map((expression) => ({ expression }));
const archiveSizes = [
	{ files: 4, bytes: 4096 },
	{ files: 32, bytes: 4096 },
	{ files: 64, bytes: 16384 },
];
const ledgerSizes = [0, 100, 1000];
export const BASELINE_CASES = Object.freeze(
	[
		...rollCases.map((size) => ({ caseId: "dice.roll", size, adapter: "memory", batch: 100 })),
		...oddsCases.map((size) => ({ caseId: "dice.odds", size, adapter: "memory", batch: 10 })),
		...[4, 16, 36].map((rooms) => ({ caseId: "map.generate-render", size: { rooms }, adapter: "memory", batch: 1 })),
		...ledgerSizes.flatMap((entries) => ["memory", "sqlite"].map((adapter) => ({ caseId: "ledger.open", size: entries, adapter, batch: 1 }))),
		...ledgerSizes.flatMap((entries) =>
			["gm", "player"].flatMap((audience) => ["memory", "sqlite"].map((adapter) => ({ caseId: `context.${audience}`, size: entries, adapter, batch: 1 }))),
		),
		...archiveSizes.flatMap((size) =>
			["export", "parse", "import"].flatMap((op) => ["memory", "sqlite"].map((adapter) => ({ caseId: `archive.${op}`, size, adapter, batch: 1 }))),
		),
		...["http.stateless-roll", "http.recorded-roll", "http.replay"].map((caseId) => ({ caseId, size: 1, adapter: "sqlite", batch: 1 })),
	].map((configuration) => Object.freeze(configuration)),
);
if (BASELINE_CASES.length !== 48) throw new Error(`Benchmark census error: expected 48 configurations, got ${BASELINE_CASES.length}`);

export function configurationId(configuration) {
	return `${configuration.caseId}|${JSON.stringify(configuration.size)}|${configuration.adapter}`;
}

export function createBenchmarkCensus({ smoke = false } = {}) {
	return BASELINE_CASES.map((configuration) => ({
		...configuration,
		id: configurationId(configuration),
		repetitions: smoke ? 1 : 3,
		warmups: smoke ? 0 : 5,
		samples: smoke ? 1 : 30,
		operationsPerSample: smoke ? 1 : configuration.batch,
	}));
}

export function nearestRankPercentile(values, p) {
	if (!Array.isArray(values) || values.length === 0) throw new TypeError("Percentile requires at least one sample");
	if (!Number.isFinite(p) || p <= 0 || p > 1) throw new RangeError("Percentile must be in (0, 1]");
	const sorted = [...values].sort((left, right) => left - right);
	return sorted[Math.ceil(p * sorted.length) - 1];
}

export function summarizeSamples(values) {
	if (!Array.isArray(values) || values.length === 0 || values.some((value) => !Number.isFinite(value) || value < 0)) {
		throw new TypeError("Summary requires nonempty finite nonnegative durations");
	}
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
	const p25 = nearestRankPercentile(sorted, 0.25);
	const p75 = nearestRankPercentile(sorted, 0.75);
	return {
		samples: sorted.length,
		min: sorted[0],
		max: sorted.at(-1),
		median,
		p25,
		p75,
		p95: nearestRankPercentile(sorted, 0.95),
		iqr: p75 - p25,
	};
}
