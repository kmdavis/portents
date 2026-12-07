#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { summarizeSamples } from "./benchmark-statistics.mjs";
import { assertApprovedCensus, assertAttemptFiles, assertRequiredGroups, BENCHMARK_HARNESS_SOURCES, COVERAGE_HARNESS_SOURCES } from "./evidence-contract.mjs";

const root = path.resolve(process.env.PORTENTS_AUDIT_SOURCE_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."));
const fail = (message) => {
	throw new Error(message);
};
const require = (value, message) => {
	if (!value) fail(message);
};
const hash = (value) =>
	createHash("sha256")
		.update(typeof value === "string" ? value : JSON.stringify(value))
		.digest("hex");
const equal = (actual, expected, message) => assert.deepEqual(actual, expected, message);
const countsKeys = ["lineCovered", "lineTotal", "functionCovered", "functionTotal", "branchCovered", "branchTotal"];
const metricKeys = ["rss", "heapUsed", "external", "arrayBuffers"];
const outcomes = ["tests", "passed", "failed", "cancelled", "skipped", "todo"];
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const gitObject = (sha, type) => {
	try {
		require(git("cat-file", "-t", sha) === type, `Git object ${sha} is not a ${type}`);
	} catch (error) {
		if (error.status === 128 || error.code === "ENOENT") fail(`Required Git object ${sha} is missing; fetch it with: git -C "${root}" fetch origin ${sha}`);
		throw error;
	}
};
const sourceTreeFor = (sha) => {
	gitObject(sha, "commit");
	const tree = git("rev-parse", `${sha}^{tree}`);
	gitObject(tree, "tree");
	return tree;
};
const lockAt = (sha) =>
	createHash("sha256")
		.update(execFileSync("git", ["show", `${sha}:pnpm-lock.yaml`], { cwd: root }))
		.digest("hex");
const gitFiles = (sha) =>
	execFileSync("git", ["ls-tree", "-r", "-z", sha], { cwd: root })
		.toString("utf8")
		.split("\0")
		.filter(Boolean)
		.flatMap((entry) => {
			const tab = entry.indexOf("\t");
			const [mode, type] = entry.slice(0, tab).split(" ");
			return type === "blob" && (mode === "100644" || mode === "100755") ? [entry.slice(tab + 1)] : [];
		});
const manifestRows = (sha) => {
	const rows = gitFiles(sha)
		.filter((file) => file === "package.json" || /^(packages\/[^/]+|site|manual)\/package\.json$/.test(file))
		.map((file) => {
			const manifest = JSON.parse(git("show", `${sha}:${file}`));
			const dir = path.posix.dirname(file);
			return {
				name: manifest.name ?? path.posix.basename(dir),
				dir,
				hasTestScript: typeof manifest.scripts?.test === "string",
			};
		});
	if (!rows.some((pkg) => pkg.dir === "manual")) rows.push({ name: "manual", dir: "manual", hasTestScript: false });
	return rows;
};
const eligibleGitPath = (file) => {
	const base = path.posix.basename(file);
	if (
		base.endsWith(".test.ts") ||
		base.endsWith(".test.mjs") ||
		base.endsWith(".d.ts") ||
		/\.generated\.ts$/.test(base) ||
		file === "packages/guidance/src/generated.ts" ||
		/(^|\/)(test|tests|fixtures)\//.test(file)
	)
		return false;
	return (
		/^packages\/[^/]+\/src\/.+\.ts$/.test(file) ||
		/^packages\/[^/]+\/scripts\/.+\.mjs$/.test(file) ||
		/^site\/src\/.+\.ts$/.test(file) ||
		file === "site/build.mjs" ||
		/^manual\/[^/]+\.(mjs|ts)$/.test(file) ||
		/^scripts\/.+\.mjs$/.test(file)
	);
};
const evidenceDir = process.argv[2];
if (!evidenceDir) fail("Usage: node scripts/audit/verify-evidence.mjs audit/53/<measured-sha>");
const dir = path.resolve(evidenceDir);
const readJson = (file) => JSON.parse(readFileSync(path.join(dir, file), "utf8"));
const coverage = readJson("coverage-summary.json");
const selection = readJson("selection.json");
const index = readJson("attempt-index.json");
const canonicalHint =
	index.canonicalRunId ?? index.canonical?.runId ?? (typeof index.canonical === "string" ? index.canonical : undefined) ?? selection.canonicalRunId;
const safeRel = (value, label) => {
	require(typeof value === "string" && value.length > 0 && !value.includes("\\") && !path.posix.isAbsolute(value), `${label}: invalid relative path`);
	const parts = value.split("/");
	require(!parts.includes("..") && !parts.includes("."), `${label}: path traversal`);
	return value;
};
const sourceId = coverage.identities?.productionSource ?? coverage.provenance ?? coverage.source ?? {};
const coverageSha = sourceId.sourceSha ?? sourceId.sha;
const treeSha = sourceId.treeSha ?? sourceId.tree;
const lockSha = sourceId.lockSha256 ?? sourceId.lockSha;
require(/^[0-9a-f]{40}$/.test(coverageSha ?? ""), "invalid coverage provenance source SHA");
require(/^[0-9a-f]{40}$/.test(treeSha ?? ""), "invalid coverage provenance tree SHA");
require(/^[0-9a-f]{64}$/.test(lockSha ?? ""), "invalid coverage provenance lock SHA");
require(Array.isArray(coverage.inventory) && Array.isArray(coverage.perFile), "coverage inventory and per-file rows are required");
assert.equal(sourceTreeFor(coverageSha), treeSha, "coverage Git tree differs from claimed measured tree");
assert.equal(lockAt(coverageSha), lockSha, "coverage lockfile hash differs from measured Git lockfile");
const expectedInventory = gitFiles(coverageSha)
	.filter(
		(file) =>
			/^(packages\/|site\/|manual\/|scripts\/)/.test(file) &&
			/\.(ts|mjs)$/.test(file) &&
			!file.split("/").some((part) => ["node_modules", "dist", "docs", ".tmp", "coverage"].includes(part)),
	)
	.map((file) => ({
		path: file,
		eligible: eligibleGitPath(file),
		reason: eligibleGitPath(file)
			? "maintained source"
			: /\.test\.(ts|mjs)$/.test(file)
				? "test file"
				: /\.d\.ts$/.test(file)
					? "declaration file"
					: /\.generated\.ts$/.test(file) || file === "packages/guidance/src/generated.ts"
						? "generated source"
						: /(^|\/)(test|tests|fixtures)\//.test(file)
							? "test fixture"
							: "outside maintained-source patterns",
	}));
equal(coverage.inventory, expectedInventory, "coverage inventory differs from measured Git tree");
const assertHarnessBlobs = (commit, sources, requiredSources, label) => {
	equal(Object.keys(sources).sort(), [...requiredSources].sort(), `${label}: harness source set is incomplete`);
	for (const [file, digest] of Object.entries(sources)) {
		const content = execFileSync("git", ["show", `${commit}:${file}`], { cwd: root });
		assert.equal(createHash("sha256").update(content).digest("hex"), digest, `${label}: harness blob hash mismatch for ${file}`);
	}
};
assertHarnessBlobs(coverageSha, coverage.identities?.harnessSources ?? {}, COVERAGE_HARNESS_SOURCES, "coverage");
require(sourceId.dirty === false, "coverage source tree must be clean");
const allInventoryPaths = coverage.inventory.map((row) => {
	require(typeof row.eligible === "boolean", "inventory entry must state eligibility");
	const file = safeRel(row.path, "inventory");
	require(/^(packages\/[^/]+\/|site\/|manual\/|scripts\/)/.test(file), `inventory path outside maintained roots: ${file}`);
	return file;
});
const inventoryPaths = coverage.inventory.filter((row) => row.eligible).map((row) => row.path);
const filePaths = coverage.perFile.map((row) => safeRel(row.path, "coverage file"));
require(new Set(allInventoryPaths).size === allInventoryPaths.length, "duplicate inventory path");
require(new Set(filePaths).size === filePaths.length, "duplicate per-file coverage path");
equal([...filePaths].sort(), [...inventoryPaths].sort(), "eligible inventory and coverage file rows disagree");
for (const row of coverage.perFile) {
	for (const key of countsKeys) require(Number.isSafeInteger(row[key]) && row[key] >= 0, `invalid per-file count ${row.path}.${key}`);
	require(row.lineCovered <= row.lineTotal &&
		row.functionCovered <= row.functionTotal &&
		row.branchCovered <= row.branchTotal, `covered count exceeds denominator for ${row.path}`);
	require(Array.isArray(row.uncoveredLines) &&
		row.uncoveredLines.every((line) => Number.isSafeInteger(line) && line > 0), `invalid uncovered-line list for ${row.path}`);
}
const packageFor = (file) => {
	const match = /^packages\/([^/]+)\//.exec(file);
	if (match) return `packages/${match[1]}`;
	if (file.startsWith("site/")) return "site";
	if (file.startsWith("manual/")) return "manual";
	return "scripts";
};
const sumRows = (rows) => Object.fromEntries(countsKeys.map((key) => [key, rows.reduce((sum, row) => sum + (row[key] ?? row.counts?.[key] ?? 0), 0)]));
const packageRows = coverage.packages ?? [];
for (const pkg of packageRows) {
	const actual = sumRows(
		coverage.perFile.filter(
			(row) => packageFor(row.path) === pkg.name || packageFor(row.path) === pkg.dir || (pkg.dir === "." && packageFor(row.path) === "scripts"),
		),
	);
	const declared = pkg.counts ?? pkg.coverage;
	require(declared && countsKeys.every((key) => Number.isFinite(declared[key])), `package counts missing for ${pkg.name}`);
	for (const key of countsKeys) assert.equal(declared[key], actual[key], `package coverage mismatch: ${pkg.name}.${key}`);
}
equal(sumRows(packageRows.map((row) => row.counts ?? row.coverage)), sumRows(coverage.perFile), "package coverage totals omit or double-count eligible files");
const groupMatches = {
	"Core dice/limits": (file) => /^packages\/core\/src\/dice\//.test(file),
	"Campaign/ledger/transactions": (file) => /^packages\/core\/src\/(campaign|ledger)\//.test(file) || file === "packages/core/src/ports/transaction.ts",
	"Storage atomicity/rollback": (file) => /^packages\/core\/src\/(adapters|testing)\//.test(file) || file === "packages/server/src/sqlite-storage.ts",
	"Core adapters": (file) => /^packages\/core\/src\/adapters\//.test(file),
	"Maps/projections/resources": (file) => /^packages\/core\/src\/(map|tiles|resources)\//.test(file),
	"Shared execution": (file) => ["packages/engine/src/commands.ts", "packages/engine/src/session.ts"].includes(file),
	"Client validation/transport/config": (file) => /^packages\/client\/src\//.test(file),
	"Auth/ownership": (file) => /^packages\/identity\/src\//.test(file) || file === "packages/server/src/app.ts",
	"Server transaction/admission/replay": (file) => file === "packages/server/src/app.ts" || file === "packages/server/src/sqlite-storage.ts",
	"Archives/runtime": (file) => ["packages/server/src/archive.ts", "packages/server/src/runtime.ts", "packages/server/src/cli.ts"].includes(file),
	"Host delivery/config/recovery": (file) => /^(packages\/(cli|pi)\/src\/|site\/src\/)/.test(file),
};
assertRequiredGroups(coverage.criticalGroups);
const expectedPackages = manifestRows(coverageSha);
const packageIdentity = ({ name, dir, hasTestScript }) => ({ name, dir, hasTestScript });
equal(
	packageRows.map(packageIdentity).sort((a, b) => a.dir.localeCompare(b.dir)),
	expectedPackages.map(packageIdentity).sort((a, b) => a.dir.localeCompare(b.dir)),
	"coverage package identities differ from measured Git manifests",
);
for (const group of coverage.criticalGroups ?? []) {
	const predicate = groupMatches[group.name];
	require(group.overlapAllowed === true, `critical group must explicitly allow overlap: ${group.name}`);
	const members = coverage.perFile.filter((row) => (predicate ? predicate(row.path) : (group.files ?? group.paths).includes(row.path)));
	const actual = sumRows(members);
	const declared = group.counts ?? group;
	require(countsKeys.every((key) => Number.isFinite(declared[key])), `critical group counts missing: ${group.name}`);
	for (const key of countsKeys) assert.equal(declared[key], actual[key], `critical group coverage mismatch: ${group.name}.${key}`);
}
const testCounts = coverage.testCounts;
require(testCounts?.totals && Array.isArray(testCounts.packages), "native test outcome evidence is missing");
equal(
	testCounts.packages.map(({ package: name, cwd }) => ({ name, dir: cwd })).sort((a, b) => a.dir.localeCompare(b.dir)),
	expectedPackages
		.filter((pkg) => pkg.hasTestScript)
		.map(({ name, dir }) => ({ name, dir }))
		.sort((a, b) => a.dir.localeCompare(b.dir)),
	"native test package identities differ from measured Git manifests",
);
const total = Object.fromEntries(outcomes.map((key) => [key, 0]));
const packageTestKeys = new Set();
let hasRootSummary = false;
for (const pkg of testCounts.packages) {
	const c = pkg.counts;
	require(typeof pkg.package === "string" && typeof pkg.cwd === "string", "native package test identity is incomplete");
	const pkgKey = `${pkg.package}\0${pkg.cwd}`;
	require(!packageTestKeys.has(pkgKey), `duplicate native package summary: ${pkg.package}`);
	packageTestKeys.add(pkgKey);
	if (pkg.cwd === ".") hasRootSummary = true;
	require(c && outcomes.every((key) => Number.isSafeInteger(c[key]) && c[key] >= 0), `invalid test counts for ${pkg.package}`);
	require(pkg.success === undefined || pkg.success === true, `native tests did not succeed for ${pkg.package}`);
	for (const key of outcomes) total[key] += c[key];
}
require(hasRootSummary, "root-script native test summary is missing");
equal(total, testCounts.totals, "package and root native outcome totals disagree");
require(total.tests === total.passed + total.failed + total.cancelled + total.skipped + total.todo, "native outcomes do not reconcile");
require(total.failed === 0 && total.cancelled === 0, "native test evidence contains failed or cancelled tests");
for (const [field, outcome] of [
	["skipped", "skipped"],
	["todos", "todo"],
	["cancelled", "cancelled"],
]) {
	const list = testCounts[field] ?? [];
	require(list.length === total[outcome], `${field} identity count does not match native summaries`);
	const ids = list.map((x) => `${x.package}\0${x.cwd ?? ""}\0${x.file ?? ""}\0${x.name ?? ""}`);
	require(new Set(ids).size === ids.length, `duplicate ${field} identity`);
	for (const identity of list) {
		require(typeof identity.package === "string" && typeof identity.file === "string" && typeof identity.name === "string", `${field} identity is incomplete`);
		safeRel(identity.file, `${field} test file`);
		if (identity.reason !== undefined) require(typeof identity.reason === "string", `${field} reason must be text`);
	}
}

const fingerprintInputs = coverage.identities ?? {};
for (const key of ["workload", "methodology"]) {
	const inputName = `${key}Inputs`;
	const fingerprintName = `${key}Fingerprint`;
	require(fingerprintInputs[inputName] && /^[a-f0-9]{64}$/.test(fingerprintInputs[fingerprintName] ?? ""), `missing ${inputName} or ${fingerprintName}`);
	assert.equal(fingerprintInputs[fingerprintName], hash(fingerprintInputs[inputName]), `${inputName} fingerprint mismatch`);
}
const harness = fingerprintInputs.harnessSources;
require(harness && typeof harness === "object", "missing harness source fingerprints");
for (const [file, digest] of Object.entries(harness)) {
	safeRel(file, "harness source");
	require(file.startsWith("scripts/") && /^[a-f0-9]{64}$/.test(digest), `invalid harness fingerprint: ${file}`);
	const absolute = path.resolve(root, file);
	require(absolute.startsWith(`${root}${path.sep}`), `harness path escapes source root: ${file}`);
}
assert.equal(fingerprintInputs.harnessSourceFingerprint, hash(harness), "harness source map aggregate fingerprint mismatch");
const rawCoveragePath = path.join(dir, "coverage", "coverage-final.json");
if (existsSync(rawCoveragePath)) {
	const rawCoverage = JSON.parse(readFileSync(rawCoveragePath, "utf8"));
	for (const row of coverage.perFile) {
		const data = rawCoverage[row.path];
		require(data, `optional raw coverage missing ${row.path}`);
		const lines = new Map();
		for (const [id, location] of Object.entries(data.statementMap ?? {}))
			lines.set(location.start.line, Math.max(lines.get(location.start.line) ?? 0, data.s?.[id] ?? 0));
		const lineCounts = [...lines.values()];
		const functions = Object.values(data.f ?? {});
		const branches = Object.values(data.b ?? {}).flat();
		for (const [key, actual] of [
			["lineCovered", lineCounts.filter((n) => n > 0).length],
			["lineTotal", lineCounts.length],
			["functionCovered", functions.filter((n) => n > 0).length],
			["functionTotal", functions.length],
			["branchCovered", branches.filter((n) => n > 0).length],
			["branchTotal", branches.length],
		])
			assert.equal(row[key], actual, `raw coverage count mismatch for ${row.path}.${key}`);
	}
}
const runs = readdirSync(path.join(dir, "benchmark"))
	.filter((name) => name.endsWith(".json"))
	.sort();
require(runs.length > 0, "no benchmark run JSON found");
const benchmarks = runs.map((name) => ({ name, value: JSON.parse(readFileSync(path.join(dir, "benchmark", name), "utf8")) }));
const benchmarkReports = [];
for (const { name, value: b } of benchmarks) {
	const production = b.provenance?.productionSource ?? b.productionSource;
	const benchmarkSha = production?.sha ?? production?.sourceSha;
	const benchmarkTree = production?.tree ?? production?.treeSha;
	const benchmarkLock = production?.lockSha256 ?? production?.lockSha;
	require(/^[0-9a-f]{40}$/.test(benchmarkSha ?? ""), `${name}: invalid benchmark source SHA`);
	require(/^[0-9a-f]{40}$/.test(benchmarkTree ?? ""), `${name}: invalid benchmark tree SHA`);
	require(/^[0-9a-f]{64}$/.test(benchmarkLock ?? ""), `${name}: invalid benchmark lock SHA`);
	const runId = b.runId ?? name.replace(/\.json$/, "");
	const indexedAttempt = (index.attempts ?? []).find((attempt) => (attempt.runId ?? attempt.id) === runId);
	const superseded = indexedAttempt?.status === "superseded";
	if (!superseded || runId === canonicalHint) {
		assert.equal(treeSha, benchmarkTree, `${name}: coverage and benchmark source tree differ`);
		assert.equal(lockSha, benchmarkLock, `${name}: coverage and benchmark lock SHA differ`);
	}
	if (runId === canonicalHint) {
		gitObject(benchmarkSha, "commit");
		assert.equal(sourceTreeFor(benchmarkSha), benchmarkTree, `${name}: benchmark Git tree mismatch`);
		assert.equal(lockAt(benchmarkSha), benchmarkLock, `${name}: benchmark lockfile mismatch`);
		assertHarnessBlobs(benchmarkSha, b.harnessSources ?? {}, BENCHMARK_HARNESS_SOURCES, name);
		require(production.status === "clean", `${name}: canonical source must be clean`);
		assertApprovedCensus(b, name);
		require(b.mode === "baseline" && b.canonicalEligible === true, `${name}: canonical selection must be baseline-eligible`);
		require(b.selection?.selectedSha === benchmarkSha, `${name}: selection does not bind measured source`);
		const selectedAt = Date.parse(b.selection?.selectedAt);
		const startedAt = Date.parse(b.startedAt ?? b.started);
		require(Number.isFinite(selectedAt) &&
			Number.isFinite(startedAt) &&
			selectedAt <= startedAt, `${name}: selection timestamp must not follow benchmark start`);
	}
	require(b.complete === true && Array.isArray(b.configurations), `${name}: incomplete benchmark`);
	for (const [field, inputField] of [
		["workloadFingerprint", "workload"],
		["methodologyFingerprint", "methodology"],
	]) {
		require(b[inputField] !== undefined && /^[a-f0-9]{64}$/.test(b[field] ?? ""), `${name}: ${field} inputs missing`);
		assert.equal(b[field], hash(b[inputField]), `${name}: ${field} does not match recorded inputs`);
	}
	require(b.harnessSources && typeof b.harnessSources === "object", `${name}: harness source inputs missing`);
	for (const [file, digest] of Object.entries(b.harnessSources)) {
		safeRel(file, `${name} harness source`);
		require(/^(scripts\/|packages\/[^/]+\/scripts\/)/.test(file) && /^[a-f0-9]{64}$/.test(digest), `${name}: invalid harness source ${file}`);
	}
	assert.equal(b.harnessSourceFingerprint, hash(b.harnessSources), `${name}: harness source aggregate fingerprint mismatch`);
	const workerIds = new Set();
	const configurationSummaries = [];
	let workerCount = 0,
		sampleCount = 0;
	for (const config of b.configurations) {
		const pooled = [];
		for (const worker of config.workers ?? []) {
			const id = `${config.id}\0${worker.repetition}`;
			require(!workerIds.has(id), `${name}: duplicate worker`);
			workerIds.add(id);
			workerCount++;
			require(Array.isArray(worker.samples) && worker.samples.length > 0, `${name}: empty raw samples`);
			equal(worker.summary, summarizeSamples(worker.samples), `${name}: worker raw-sample summary mismatch`);
			pooled.push(...worker.samples);
			sampleCount += worker.samples.length;
			const m = worker.memory;
			require(m?.baseline && m.afterSamples && m.afterGc && m.retainedDelta, `${name}: worker memory snapshots missing`);
			for (const snapshot of [m.baseline, m.afterSamples, m.afterGc])
				for (const field of metricKeys) require(Number.isFinite(snapshot[field]) && snapshot[field] >= 0, `${name}: invalid memory ${field} snapshot`);
			for (const field of metricKeys) assert.equal(m.retainedDelta[field], m.afterGc[field] - m.baseline[field], `${name}: retained memory delta mismatch`);
			require(Number.isFinite(m.processLifetimePeakRssBytes) && m.processLifetimePeakRssBytes >= 0, `${name}: invalid peak RSS`);
			validateWorkerData(worker, name, config.caseId, config.adapter, !superseded);
		}
		require((config.workers ?? []).length > 0, `${name}: configuration has no workers`);
		equal(config.pooled, summarizeSamples(pooled), `${name}: pooled raw-sample summary mismatch`);
		configurationSummaries.push({
			id: config.id,
			workers: config.workers.map((worker) => ({ repetition: worker.repetition, summary: summarizeSamples(worker.samples) })),
			pooled: summarizeSamples(pooled),
		});
	}
	benchmarkReports.push({
		runId: b.runId ?? name.replace(/\.json$/, ""),
		sourceSha: benchmarkSha,
		treeSha: benchmarkTree,
		lockSha256: benchmarkLock,
		configurations: configurationSummaries,
		workers: workerCount,
		samples: sampleCount,
		workloadFingerprint: b.workloadFingerprint,
		methodologyFingerprint: b.methodologyFingerprint,
		harnessSourceFingerprint: b.harnessSourceFingerprint,
	});
}
function validateWorkerData(worker, run, caseId, adapter, strict) {
	if (!strict) return;
	const data = worker.data ?? {};
	const storage = data.storage;
	const expectsStorage = !["dice.roll", "dice.odds", "map.generate-render"].includes(caseId);
	if (expectsStorage) require(storage, `${run}: logical storage snapshots missing for ${caseId}`);
	const validateSnapshot = (snapshot, label) => {
		require(snapshot &&
			Number.isFinite(snapshot.keyCount) &&
			Number.isFinite(snapshot.logicalBytes) &&
			typeof snapshot.fingerprint === "string", `${run}: ${label} logical snapshot missing`);
	};
	if (storage) {
		for (const label of ["before", "afterSamples", "afterClose"]) validateSnapshot(storage[label], `${label} storage`);
		for (const stage of ["afterSamples", "afterClose"]) {
			const delta = storage.deltas?.[stage] ?? storage[`${stage}Delta`];
			require(delta && Number.isFinite(delta.keyCount) && Number.isFinite(delta.logicalBytes), `${run}: ${stage} logical storage deltas missing`);
			assert.equal(delta.keyCount, storage[stage].keyCount - storage.before.keyCount, `${run}: storage key delta mismatch`);
			assert.equal(delta.logicalBytes, storage[stage].logicalBytes - storage.before.logicalBytes, `${run}: storage byte delta mismatch`);
			if (delta.fingerprintChanged !== undefined)
				assert.equal(delta.fingerprintChanged, storage[stage].fingerprint !== storage.before.fingerprint, `${run}: storage fingerprint delta mismatch`);
			else if (delta.fingerprint !== undefined)
				assert.equal(delta.fingerprint, storage[stage].fingerprint === storage.before.fingerprint ? 0 : 1, `${run}: storage fingerprint delta mismatch`);
			else fail(`${run}: storage fingerprint delta missing`);
		}
		const changed = storage.afterSamples.fingerprint !== storage.before.fingerprint;
		assert.equal(changed, caseId === "http.recorded-roll" || caseId === "archive.import-target", `${run}: logical contents changed unexpectedly for ${caseId}`);
		assert.equal(storage.afterClose.fingerprint, storage.afterSamples.fingerprint, `${run}: logical storage changed during close`);
	}
	const sqlite = data.sqlite ?? storage?.sqlite;
	if (adapter === "sqlite") require(sqlite, `${run}: SQLite physical snapshots missing`);
	if (sqlite) {
		for (const stage of ["before", "afterSamples", "afterClose"]) {
			const snap = sqlite[stage];
			require(snap, `${run}: SQLite ${stage} snapshot missing`);
			for (const key of ["main", "wal", "shm", "totalBytes"]) require(Number.isFinite(snap[key]) && snap[key] >= 0, `${run}: SQLite ${stage}.${key} missing`);
			assert.equal(snap.totalBytes, snap.main + snap.wal + snap.shm, `${run}: SQLite ${stage} total mismatch`);
		}
		for (const stage of ["afterSamples", "afterClose"]) {
			const delta = sqlite.deltas?.[stage];
			require(delta, `${run}: SQLite ${stage} deltas missing`);
			for (const key of ["main", "wal", "shm", "totalBytes"])
				assert.equal(delta[key], sqlite[stage][key] - sqlite.before[key], `${run}: SQLite ${stage} ${key} delta mismatch`);
		}
		if (sqlite.afterVerificationClose) {
			const snap = sqlite.afterVerificationClose;
			for (const key of ["main", "wal", "shm", "totalBytes"])
				require(Number.isFinite(snap[key]) && snap[key] >= 0, `${run}: SQLite verification-close ${key} missing`);
			assert.equal(snap.totalBytes, snap.main + snap.wal + snap.shm, `${run}: SQLite verification-close total mismatch`);
			const delta = sqlite.deltas?.afterVerificationClose;
			require(delta, `${run}: SQLite verification-close deltas missing`);
			for (const key of ["main", "wal", "shm", "totalBytes"])
				assert.equal(delta[key], snap[key] - sqlite.before[key], `${run}: SQLite verification-close ${key} delta mismatch`);
		}
	}
	if (caseId !== "archive.import-target") {
		require(Number.isFinite(data.outputBytes) && data.outputBytes >= 0, `${run}: case output byte count missing`);
		if (caseId === "ledger.open" || caseId.startsWith("context."))
			require(Number.isFinite(data.ledgerBytes) && data.ledgerBytes >= 0, `${run}: ledger byte count missing`);
		if (caseId.startsWith("context.")) require(Number.isFinite(data.responseBytes) && data.responseBytes >= 0, `${run}: response byte count missing`);
		if (caseId.startsWith("archive.")) require(Number.isFinite(data.archiveBytes) && data.archiveBytes >= 0, `${run}: archive byte count missing`);
		if (caseId.startsWith("http.")) {
			require(Number.isSafeInteger(data.httpReceiptCountBefore) && Number.isSafeInteger(data.httpReceiptCountAfter), `${run}: HTTP receipt counts missing`);
			const expectedReceiptDelta = caseId === "http.recorded-roll" ? worker.samples.length : 0;
			assert.equal(data.httpReceiptCountAfter - data.httpReceiptCountBefore, expectedReceiptDelta, `${run}: unexpected HTTP receipt delta`);
		}
	}
	if (caseId === "archive.import") {
		require(Array.isArray(data.importSnapshots) &&
			data.importSnapshots.length === worker.samples.length, `${run}: archive import must retain snapshots for every independent target`);
		for (const [index, item] of data.importSnapshots.entries()) {
			const imported = item.storage ?? item;
			validateWorkerData(
				{ samples: [0], data: { storage: imported, sqlite: item.sqlite ?? imported.sqlite } },
				`${run} import sample ${index + 1}`,
				"archive.import-target",
				adapter,
				true,
			);
		}
	}
}
require(selection && index, "selection or attempt index missing");
const indexedAttempts = index.attempts ?? index;
require(Array.isArray(indexedAttempts), "attempt index must contain attempts");
const seen = new Set();
for (const attempt of indexedAttempts) {
	const key = attempt.runId ?? attempt.id;
	require(typeof key === "string" && !seen.has(key), "missing or duplicate attempt identity");
	require(typeof attempt.status === "string", `attempt status missing for ${key}`);
	seen.add(key);
}
assertAttemptFiles(
	indexedAttempts,
	benchmarkReports.map((report) => report.runId),
);
const canonical =
	index.canonicalRunId ?? index.canonical?.runId ?? (typeof index.canonical === "string" ? index.canonical : undefined) ?? selection.canonicalRunId;
require(typeof canonical === "string" && canonical.length > 0, "canonical run pointer is missing");
const canonicalReport = benchmarkReports.find((report) => report.runId === canonical);
require(canonicalReport, "canonical pointer does not name a retained benchmark run");
const canonicalAttempt = indexedAttempts.find((attempt) => (attempt.runId ?? attempt.id) === canonical);
require(canonicalAttempt?.status === "complete-valid", "canonical pointer does not name a complete valid attempt");
const canonicalBenchmark =
	benchmarks.find(({ value }) => value.runId === canonical)?.value ?? benchmarks.find(({ name }) => name.replace(/\.json$/, "") === canonical)?.value;
require(canonicalBenchmark, "canonical benchmark run file is missing");
const selectedSha = selection.selectedSha ?? selection.measuredSha ?? selection.requestedSha;
require(selectedSha === canonicalReport.sourceSha, "selection SHA differs from canonical benchmark production SHA");
const { canonicalRunId: selectionCanonical, ...selectionRecord } = selection;
assert.deepEqual(canonicalBenchmark.selection, selectionRecord, "selection record differs from the canonical run");
assert.equal(selectionCanonical, canonical, "selection canonical run pointer differs from the attempt index");
const firstValid = benchmarks
	.filter(({ value }) => {
		const runId = value.runId ?? value.run_id;
		const attempt = indexedAttempts.find((item) => (item.runId ?? item.id) === runId);
		const production = value.provenance?.productionSource ?? value.productionSource;
		return (
			attempt?.status === "complete-valid" &&
			value.complete === true &&
			value.canonicalEligible === true &&
			value.mode === "baseline" &&
			(production?.sha ?? production?.sourceSha) === selectedSha
		);
	})
	.sort((left, right) => Date.parse(left.value.startedAt ?? left.value.started) - Date.parse(right.value.startedAt ?? right.value.started));
require(firstValid[0]?.value.runId === canonical, "canonical pointer is not the first complete valid dataset for this selection");
for (const key of ["workloadFingerprint", "methodologyFingerprint", "harnessSourceFingerprint"]) {
	require(/^[a-f0-9]{64}$/.test(selection[key] ?? ""), `selection ${key} is missing`);
	assert.equal(selection[key], canonicalBenchmark[key], `selection ${key} differs from canonical benchmark`);
}
assert.equal(selection.rule, "first complete valid dataset for this selection is canonical", "selection canonical rule mismatch");
const report = {
	source: {
		coverageSha,
		benchmarkSha: canonicalReport.sourceSha,
		benchmarkShas: [...new Set(benchmarkReports.map((x) => x.sourceSha))],
		treeSha,
		lockSha256: lockSha,
	},
	benchmarkRuns: benchmarkReports,
	coverage: {
		eligibleFiles: coverage.perFile.length,
		packages: packageRows.map((row) => ({ name: row.name, counts: row.counts ?? row.coverage, tests: row.tests })),
		criticalGroups: (coverage.criticalGroups ?? []).map((row) => ({ name: row.name, overlapAllowed: row.overlapAllowed, counts: row.counts })),
		tests: testCounts.totals,
		skipped: testCounts.skipped,
		todos: testCounts.todos,
		cancelled: testCounts.cancelled,
		workloadFingerprint: fingerprintInputs.workloadFingerprint,
		methodologyFingerprint: fingerprintInputs.methodologyFingerprint,
		harnessSourceFingerprint: fingerprintInputs.harnessSourceFingerprint,
	},
	selection: { selectedSha, canonicalRunId: canonical, attempts: seen.size },
};
console.log(JSON.stringify(report, null, 2));
