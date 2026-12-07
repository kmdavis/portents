import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { createBenchmarkCensus, summarizeSamples } from "./benchmark-statistics.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
test("summarizeSamples reports nearest-rank quartiles and the even-sample median", () => {
	assert.deepEqual(summarizeSamples([1, 2, 3, 4, 5, 6, 7, 8]), {
		samples: 8,
		min: 1,
		max: 8,
		median: 4.5,
		p25: 2,
		p75: 6,
		p95: 8,
		iqr: 4,
	});
});

test("benchmark describe exposes the approved fixed census without running workers", () => {
	const env = { ...process.env };
	delete env.NODE_TEST_CONTEXT;
	const result = spawnSync(process.execPath, [path.join(root, "scripts/audit/benchmark.mjs"), "--describe"], { cwd: root, env, encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	const census = JSON.parse(result.stdout);
	assert.deepEqual(
		[census.counts.configurations, census.counts.workers, census.counts.measuredSamples, census.counts.measuredOperations],
		[48, 144, 4320, 33480],
	);
	const smoke = createBenchmarkCensus({ smoke: true });
	assert.equal(smoke.length, 48);
	assert.ok(smoke.every((configuration) => configuration.operationsPerSample === 1));
	const smokeResult = spawnSync(process.execPath, [path.join(root, "scripts/audit/benchmark.mjs"), "--describe", "--smoke"], {
		cwd: root,
		env,
		encoding: "utf8",
	});
	assert.equal(smokeResult.status, 0, smokeResult.stderr);
	const smokeDescription = JSON.parse(smokeResult.stdout);
	assert.deepEqual(
		[
			smokeDescription.counts.configurations,
			smokeDescription.counts.workers,
			smokeDescription.counts.measuredSamples,
			smokeDescription.counts.measuredOperations,
		],
		[48, 48, 48, 48],
	);
});
