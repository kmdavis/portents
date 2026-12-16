#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { finished } from "node:stream/promises";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
if (nodeMajor < 26 || (nodeMajor === 26 && nodeMinor < 14)) throw new Error("Coverage evidence requires Node >=26.14.0");
const runId = `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
const baseDir = path.join(root, ".tmp", "audit-evidence");
const runDir = path.join(baseDir, runId);
const resultDir = path.join(runDir, "test-results");
const c8Dir = path.join(runDir, "coverage");
const c8Bin = path.join(root, "node_modules", "c8", "bin", "c8.js");
const reporterPath = pathToFileURL(path.join(root, "scripts", "audit", "test-evidence-reporter.mjs")).href;

function fail(message) {
	throw new Error(`audit coverage: ${message}`);
}
function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}
function listFiles(directory) {
	let entries;
	try {
		entries = readdirSync(directory, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries.flatMap((entry) => {
		if (entry.isDirectory() && ["node_modules", "dist", "docs", ".tmp", "coverage"].includes(entry.name)) return [];
		const file = path.join(directory, entry.name);
		return entry.isDirectory() ? listFiles(file) : entry.isFile() && /\.(tsx?|mjs)$/.test(entry.name) ? [file] : [];
	});
}
function relative(file) {
	return path.relative(root, file).replaceAll("\\", "/") || ".";
}
function isEligible(file) {
	const name = path.basename(file);
	const rel = relative(file);
	if (
		name.endsWith(".test.ts") ||
		name.endsWith(".test.tsx") ||
		name.endsWith(".test.mjs") ||
		name.endsWith(".d.ts") ||
		/\.generated\.ts$/.test(name) ||
		rel === "packages/guidance/src/generated.ts"
	)
		return false;
	if (/(^|\/)(test|tests|fixtures)\//.test(rel)) return false;
	if (rel.startsWith("packages/") && (/^packages\/[^/]+\/src\/.+\.tsx?$/.test(rel) || /^packages\/[^/]+\/scripts\/.+\.mjs$/.test(rel))) return true;
	return /^site\/src\/.+\.ts$/.test(rel) || rel === "site/build.mjs" || /^manual\/[^/]+\.(mjs|ts)$/.test(rel) || /^scripts\/.+\.mjs$/.test(rel);
}
function exclusionReason(file) {
	const name = path.basename(file);
	const rel = relative(file);
	if (name.endsWith(".test.ts") || name.endsWith(".test.tsx") || name.endsWith(".test.mjs")) return "test file";
	if (name.endsWith(".d.ts")) return "declaration file";
	if (name.endsWith(".generated.ts") || rel === "packages/guidance/src/generated.ts") return "generated source";
	if (/(^|\/)(test|tests|fixtures)\//.test(rel)) return "test fixture";
	return "outside maintained-source patterns";
}
function inventory() {
	const candidates = ["packages", "site", "manual", "scripts"].flatMap((dir) => listFiles(path.join(root, dir)));
	return candidates
		.map((file) => {
			const eligible = isEligible(file);
			return { path: relative(file), eligible, reason: eligible ? "maintained source" : exclusionReason(file) };
		})
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
function manifestDirs() {
	const dirs = [root, path.join(root, "packages"), path.join(root, "site"), path.join(root, "manual")];
	const manifests = [];
	for (const dir of dirs) {
		if (dir.endsWith("packages")) {
			for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) manifests.push(path.join(dir, entry.name, "package.json"));
		} else manifests.push(path.join(dir, "package.json"));
	}
	const packages = manifests.flatMap((manifestPath) => {
		try {
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
			return [
				{
					name: manifest.name ?? path.basename(path.dirname(manifestPath)),
					dir: relative(path.dirname(manifestPath)),
					hasTestScript: typeof manifest.scripts?.test === "string",
					testCommand: manifest.scripts?.test ?? null,
				},
			];
		} catch {
			return [];
		}
	});
	if (!packages.some((pkg) => pkg.dir === "manual")) packages.push({ name: "manual", dir: "manual", hasTestScript: false });
	return packages.sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
}
function invoke(command, args, cwd, env, stdio) {
	if (process.platform !== "win32" || /\.exe$/i.test(command)) return spawnSync(command, args, { cwd, env, stdio, encoding: "utf8", windowsHide: true });
	const executable = /\.(cmd|bat)$/i.test(command) ? command : `${command}.cmd`;
	const quote = (value) => `"${String(value).replaceAll('"', '""')}"`;
	const line = [quote(executable), ...args.map(quote)].join(" ");
	return spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], {
		cwd,
		env,
		stdio,
		encoding: "utf8",
		windowsHide: true,
		windowsVerbatimArguments: true,
	});
}
function formatCount(covered, total) {
	return total === 0 ? "N/A" : `${covered}/${total} (${((100 * covered) / total).toFixed(1)}%)`;
}
function countsFor(data) {
	const lines = new Map();
	for (const [id, loc] of Object.entries(data.statementMap ?? {})) {
		const line = loc.start.line;
		const count = data.s[id] ?? 0;
		lines.set(line, Math.max(lines.get(line) ?? count, count));
	}
	const lineTotal = lines.size;
	const lineCovered = [...lines.values()].filter((count) => count > 0).length;
	const functions = Object.values(data.f ?? []);
	const branches = Object.values(data.b ?? {}).flat();
	return {
		lineCovered,
		lineTotal,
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
function addCounts(target, counts) {
	for (const key of ["lineCovered", "lineTotal", "functionCovered", "functionTotal", "branchCovered", "branchTotal"]) target[key] += counts[key];
}
function summaryRows(records) {
	const grouped = new Map();
	for (const record of records) {
		if (record.event !== "test:summary" || record.file !== undefined) continue;
		const rows = grouped.get(record.processId) ?? [];
		rows.push(record);
		grouped.set(record.processId, rows);
	}
	for (const [processId, rows] of grouped) if (rows.length !== 1) fail(`expected one aggregate test summary for process ${processId}, found ${rows.length}`);
	return [...grouped.values()].map((rows) => rows[0]);
}
function aggregateSummaryRows(rows) {
	const grouped = new Map();
	for (const row of rows) {
		const key = `${row.package}\0${row.cwd}`;
		const aggregate = grouped.get(key) ?? {
			package: row.package,
			cwd: row.cwd,
			success: true,
			counts: { tests: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 },
		};
		aggregate.success &&= row.success;
		for (const key of Object.keys(aggregate.counts)) aggregate.counts[key] += row.counts[key];
		grouped.set(key, aggregate);
	}
	return [...grouped.values()];
}
function isTestOutcome(record) {
	return Boolean(record.outcome) && record.testType !== "suite";
}
export function validateTestEvidence(records, packages, rootName) {
	const expected = new Map([
		...packages.filter((entry) => entry.hasTestScript).map(({ name, dir }) => [`${name}\0${dir}`, name]),
		[`${rootName}\0.`, rootName],
	]);
	const summaries = summaryRows(records);
	const byIdentity = new Map();
	const byProcess = new Map();
	for (const summary of summaries) {
		const identity = `${summary.package}\0${summary.cwd}`;
		if (!expected.has(identity)) fail(`unexpected native test summary identity ${summary.package} (${summary.cwd})`);
		const rows = byIdentity.get(identity) ?? [];
		rows.push(summary);
		byIdentity.set(identity, rows);
		byProcess.set(summary.processId, summary);
	}
	for (const identity of expected.keys()) {
		const rows = byIdentity.get(identity) ?? [];
		if (rows.length !== 1) fail(`expected exactly one final native test summary for ${identity.replace("\0", " ")}; found ${rows.length}`);
	}
	const outcomes = new Map();
	for (const record of records) {
		if (!isTestOutcome(record)) continue;
		const identity = `${record.package}\0${record.cwd}`;
		if (!expected.has(identity)) fail(`unexpected native test outcome identity ${record.package} (${record.cwd})`);
		if (!byProcess.has(record.processId)) fail(`test outcome has no final summary for process ${record.processId}`);
		if (byProcess.get(record.processId).package !== record.package || byProcess.get(record.processId).cwd !== record.cwd) {
			fail(`test outcome identity does not match final summary for process ${record.processId}`);
		}
		const counts = outcomes.get(identity) ?? { passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
		if (!(record.outcome in counts)) fail(`unexpected native test outcome ${record.outcome}`);
		counts[record.outcome]++;
		outcomes.set(identity, counts);
	}
	for (const [identity, rows] of byIdentity) {
		const summary = rows[0];
		const counts = summary.counts;
		if (!counts || !summary.success || counts.failed || counts.cancelled || counts.passed <= 0) {
			fail(`failed or empty test evidence for ${summary.package}`);
		}
		const outcomeCounts = outcomes.get(identity) ?? { passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
		for (const key of Object.keys(outcomeCounts)) {
			if (counts[key] !== outcomeCounts[key])
				fail(`${key} outcomes do not reconcile for ${summary.package}: summary=${counts[key]}, records=${outcomeCounts[key]}`);
		}
		if (counts.tests !== Object.values(outcomeCounts).reduce((sum, count) => sum + count, 0)) {
			fail(`test outcomes do not reconcile with final total for ${summary.package}`);
		}
	}
	return summaries;
}

if (process.env.PORTENTS_COVERAGE_HELPERS_ONLY !== "1") {
	mkdirSync(baseDir, { recursive: true });
	try {
		mkdirSync(runDir);
	} catch (error) {
		throw new Error(`refusing to overwrite evidence directory ${runDir}`, { cause: error });
	}
	mkdirSync(resultDir);
	mkdirSync(c8Dir);
	const logPath = path.join(runDir, "test.log");
	const logFd = openSync(logPath, "w");
	const env = { ...process.env, PORTENTS_AUDIT_RUN_DIR: runDir };
	delete env.NODE_TEST_CONTEXT;
	delete env.NODE_V8_COVERAGE;
	const reporterOptions = [
		"--test-reporter=spec",
		"--test-reporter-destination=stdout",
		`--test-reporter=${reporterPath}`,
		"--test-reporter-destination=stdout",
	]
		.map((value) => `"${value}"`)
		.join(" ");
	env.NODE_OPTIONS = [env.NODE_OPTIONS, reporterOptions].filter(Boolean).join(" ");
	const include = [
		"packages/**/src/**/*.ts",
		"packages/**/src/**/*.tsx",
		"packages/ui/.react-test-*/**/*.mjs",
		"packages/**/scripts/**/*.mjs",
		"site/src/**/*.ts",
		"site/build.mjs",
		"manual/*.mjs",
		"manual/*.ts",
		"scripts/**/*.mjs",
	];
	const exclude = [
		"**/*.test.ts",
		"**/*.test.tsx",
		"**/*.test.mjs",
		"**/*.d.ts",
		"**/*.generated.ts",
		"packages/guidance/src/generated.ts",
		"**/node_modules/**",
		"**/dist/**",
		"**/docs/**",
		"**/.tmp/**",
		"**/coverage/**",
		"**/fixtures/**",
		"**/test/**",
		"**/tests/**",
	];
	const c8Args = [
		c8Bin,
		"--all",
		`--temp-directory=${path.join(runDir, "v8-coverage")}`,
		"--reporter=json",
		"--reporter=lcov",
		`--reports-dir=${c8Dir}`,
		...include.flatMap((glob) => ["--include", glob]),
		...exclude.flatMap((glob) => ["--exclude", glob]),
		process.execPath,
		path.join(root, "scripts", "audit", "run-tests.mjs"),
	];
	const result = invoke(process.execPath, c8Args, root, env, ["ignore", logFd, logFd]);
	closeSync(logFd);
	const testLogStream = createReadStream(logPath);
	const testLogDone = finished(testLogStream);
	testLogStream.pipe(process.stdout, { end: false });
	await testLogDone;
	if (result.error) throw result.error;
	if (result.signal || result.status !== 0)
		fail(`workspace tests failed (status=${result.status}, signal=${result.signal ?? "none"}); see ${relative(logPath)}`);

	const allInventory = inventory();
	const eligible = allInventory.filter((entry) => entry.eligible);
	const inventoryByPath = new Map(allInventory.map((entry) => [entry.path, entry]));
	const evidenceFiles = readdirSync(resultDir)
		.filter((file) => file.endsWith(".ndjson"))
		.sort();
	if (evidenceFiles.length === 0) fail("native test reporter produced no result files");
	const records = evidenceFiles.flatMap((file) =>
		readFileSync(path.join(resultDir, file), "utf8")
			.split(/\r?\n/)
			.filter(Boolean)
			.map((line) => ({ ...JSON.parse(line), processId: file.slice(0, -".ndjson".length) })),
	);
	const packages = manifestDirs();
	const rootName = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).name;
	const summaries = validateTestEvidence(records, packages, rootName);
	const packageSummaries = aggregateSummaryRows(summaries);

	const reportPath = path.join(c8Dir, "coverage-final.json");
	const lcovPath = path.join(c8Dir, "lcov.info");
	let report;
	try {
		report = JSON.parse(readFileSync(reportPath, "utf8"));
	} catch {
		report = undefined;
	}
	if (!report) fail("c8 did not produce coverage-final.json");
	if (!existsSync(lcovPath)) fail("c8 did not produce lcov.info");
	const reportFiles = report
		? Object.entries(report).map(([file, data]) => {
				const local = relative(path.resolve(root, file));
				if (local === ".." || local.startsWith("../") || path.isAbsolute(local)) fail(`coverage source path escapes repository root: ${file}`);
				return [local, data];
			})
		: [];
	const reportMap = new Map(reportFiles);
	for (const file of eligible) if (!reportMap.has(file.path)) fail(`eligible source missing from c8 report: ${file.path}`);
	if (report) await writeFile(reportPath, `${JSON.stringify(Object.fromEntries(reportFiles), null, 2)}\n`);
	if (existsSync(lcovPath)) {
		const normalizedLcov = readFileSync(lcovPath, "utf8").replace(/^SF:(.+)$/gm, (_line, source) => {
			const local = relative(path.resolve(root, source));
			if (local === ".." || local.startsWith("../") || path.isAbsolute(local)) fail(`LCOV source path escapes repository root: ${source}`);
			return `SF:${local}`;
		});
		await writeFile(lcovPath, normalizedLcov);
	}
	const perFile = reportFiles
		.filter(([file]) => inventoryByPath.get(file)?.eligible)
		.map(([file, data]) => ({ path: file, ...countsFor(data) }))
		.sort((a, b) => a.path.localeCompare(b.path));
	const packageRows = packages.map((pkg) => {
		const acc = { lineCovered: 0, lineTotal: 0, functionCovered: 0, functionTotal: 0, branchCovered: 0, branchTotal: 0 };
		for (const file of perFile) if (pkg.dir === "." ? file.path.startsWith("scripts/") : file.path.startsWith(`${pkg.dir}/`)) addCounts(acc, file);
		const tests = packageSummaries.find((summary) => summary.package === pkg.name && summary.cwd === pkg.dir);
		return {
			...pkg,
			tests: tests?.counts,
			counts: acc,
			lines: formatCount(acc.lineCovered, acc.lineTotal),
			functions: formatCount(acc.functionCovered, acc.functionTotal),
			branches: formatCount(acc.branchCovered, acc.branchTotal),
		};
	});
	const executedTestFiles = new Set(
		records
			.filter((record) => record.file && (record.event === "test:summary" || isTestOutcome(record)))
			.map((record) => path.posix.join(record.cwd === "." ? "" : record.cwd, record.file)),
	);
	const criticalGroups = [
		["Core dice/limits", (f) => /^packages\/core\/src\/dice\//.test(f), ["packages/core/src/dice/dice.test.ts"]],
		[
			"Campaign/ledger/transactions",
			(f) => /^packages\/core\/src\/(campaign|ledger)\//.test(f) || f === "packages/core/src/ports/transaction.ts",
			[
				"packages/core/src/campaign/campaign.test.ts",
				"packages/core/src/ledger/ledger.test.ts",
				"packages/server/src/server.test.ts",
				"packages/server/src/sqlite-storage.test.ts",
			],
		],
		[
			"Storage atomicity/rollback",
			(f) => /^packages\/core\/src\/(adapters|testing)\//.test(f) || f === "packages/server/src/sqlite-storage.ts",
			[
				"packages/core/src/testing/licence-conformance.test.ts",
				"packages/core/src/adapters/memory/memory.test.ts",
				"packages/core/src/adapters/node/node.test.ts",
				"packages/server/src/sqlite-storage.test.ts",
			],
		],
		[
			"Core adapters",
			(f) => /^packages\/core\/src\/adapters\//.test(f),
			[
				"packages/core/src/testing/licence-conformance.test.ts",
				"packages/core/src/adapters/memory/memory.test.ts",
				"packages/core/src/adapters/node/node.test.ts",
				"packages/server/src/sqlite-storage.test.ts",
			],
		],
		[
			"Maps/projections/resources",
			(f) => /^packages\/core\/src\/(map|tiles|resources)\//.test(f),
			[
				"packages/core/src/map/generate.test.ts",
				"packages/core/src/map/visibility.test.ts",
				"packages/core/src/map/view.test.ts",
				"packages/core/src/map/render.test.ts",
				"packages/core/src/resources/resource.test.ts",
				"packages/core/src/resources/image-map.test.ts",
			],
		],
		[
			"Shared execution",
			(f) => ["packages/engine/src/commands.ts", "packages/engine/src/session.ts"].includes(f),
			["packages/engine/src/commands.test.ts", "packages/engine/src/session.test.ts"],
		],
		[
			"Client validation/transport/config",
			(f) => /^packages\/client\/src\//.test(f),
			["packages/client/src/protocol.test.ts", "packages/client/src/node.test.ts", "site/src/offline.test.ts"],
		],
		[
			"Auth/ownership",
			(f) => /^packages\/identity\/src\//.test(f) || f === "packages/server/src/app.ts",
			["packages/identity/src/identity.test.ts", "packages/server/src/server.test.ts"],
		],
		[
			"Server transaction/admission/replay",
			(f) => f === "packages/server/src/app.ts" || f === "packages/server/src/sqlite-storage.ts",
			["packages/server/src/server.test.ts", "packages/server/src/sqlite-storage.test.ts", "packages/server/src/runtime.test.ts"],
		],
		[
			"Archives/runtime",
			(f) => ["packages/server/src/archive.ts", "packages/server/src/runtime.ts", "packages/server/src/cli.ts"].includes(f),
			["packages/server/src/archive.test.ts", "packages/server/src/runtime.test.ts", "packages/server/src/cli.test.ts"],
		],
		[
			"Host delivery/config/recovery",
			(f) => /^(packages\/(cli|pi)\/src\/|site\/src\/)/.test(f),
			[
				"packages/cli/src/cli.test.ts",
				"packages/pi/src/extension.test.ts",
				"packages/pi/src/guidance.test.ts",
				"packages/pi/src/parity.test.ts",
				"site/src/actions.test.ts",
				"site/src/commands.test.ts",
				"site/src/offline.test.ts",
			],
		],
	];
	const groupRows = criticalGroups.map(([name, predicate, expectedTests]) => {
		const files = perFile.filter((file) => predicate(file.path));
		const acc = { lineCovered: 0, lineTotal: 0, functionCovered: 0, functionTotal: 0, branchCovered: 0, branchTotal: 0 };
		for (const file of files) addCounts(acc, file);
		const tests = expectedTests.filter((file) => executedTestFiles.has(file));
		return {
			name,
			overlapAllowed: true,
			counts: acc,
			lines: formatCount(acc.lineCovered, acc.lineTotal),
			tests,
			uncovered: files.flatMap((file) => file.uncoveredLines.map((line) => `${file.path}:${line}`)),
		};
	});
	const skipped = records
		.filter((record) => isTestOutcome(record) && record.outcome === "skipped")
		.map(({ package: pkg, file, name, reason }) => ({ package: pkg, file, name, reason }));
	const todos = records
		.filter((record) => isTestOutcome(record) && record.outcome === "todo")
		.map(({ package: pkg, file, name, reason }) => ({ package: pkg, file, name, reason }));
	const cancelled = records
		.filter((record) => isTestOutcome(record) && record.outcome === "cancelled")
		.map(({ package: pkg, file, name, reason }) => ({ package: pkg, file, name, reason }));
	const totals = summaries.reduce(
		(acc, summary) => {
			for (const key of ["tests", "passed", "failed", "cancelled", "skipped", "todo"]) acc[key] += summary.counts[key];
			return acc;
		},
		{ tests: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 },
	);
	const c8Version = JSON.parse(readFileSync(path.join(root, "node_modules", "c8", "package.json"), "utf8")).version;
	const gitOutput = (args) => spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout.trim();
	const pnpmResult = invoke("pnpm", ["--version"], root, process.env, "pipe");
	const provenance = {
		sourceSha: gitOutput(["rev-parse", "HEAD"]),
		treeSha: gitOutput(["rev-parse", "HEAD^{tree}"]),
		dirty: Boolean(gitOutput(["status", "--porcelain"])),
		lockSha256: sha256(readFileSync(path.join(root, "pnpm-lock.yaml"))),
		node: process.version,
		v8: process.versions.v8,
		nodeFlags: ["node --test", "process isolation (default)", "--test-reporter=spec", "--test-reporter=<native event reporter>"],
		pnpm: pnpmResult.stdout.trim(),
		platform: process.platform,
		release: os.release(),
		arch: process.arch,
		cpu: os.cpus()[0]?.model,
		logicalCpus: os.availableParallelism?.() ?? os.cpus().length,
		totalMemoryBytes: os.totalmem(),
		github: {
			runId: process.env.GITHUB_RUN_ID,
			runAttempt: process.env.GITHUB_RUN_ATTEMPT,
			job: process.env.GITHUB_JOB,
			runnerImage: process.env.ImageOS,
			runnerImageVersion: process.env.ImageVersion,
		},
	};
	const workloadInputs = {
		packageTestCommands: packages.map(({ name, dir, testCommand }) => ({ name, dir, testCommand })),
		testInputs: allInventory
			.filter((entry) => entry.reason === "test file" || entry.reason === "test fixture")
			.map(({ path: file }) => ({ path: file, sha256: sha256(readFileSync(path.join(root, file))) })),
		eligible: eligible.map((entry) => entry.path),
		excluded: allInventory.filter((entry) => !entry.eligible),
	};
	const methodologyInputs = {
		engine: "c8",
		version: c8Version,
		all: true,
		tempDirectory: "run-local .tmp/audit-evidence/<run>/v8-coverage",
		include,
		exclude,
		commands: ["pnpm test", "pnpm -r test"],
		reporters: ["json", "lcov"],
		testReporter: "native node:test event reporter",
		sourceMetric: "Istanbul line=max statement counter per source line, functions=Istanbul function counters, branches=Istanbul branch-arm counters",
	};
	const harnessSources = Object.fromEntries(
		["scripts/audit/coverage.mjs", "scripts/audit/test-evidence-reporter.mjs", "scripts/audit/run-tests.mjs"].map((file) => [
			file,
			sha256(readFileSync(path.join(root, file))),
		]),
	);
	const data = {
		schemaVersion: 1,
		runId,
		generatedAt: new Date().toISOString(),
		coverageEngine: {
			name: "c8",
			version: c8Version,
			metrics:
				"c8 remaps V8 precise coverage to Istanbul source maps; line coverage groups statement counters by source line and marks a line covered when at least one mapped statement on that line was executed (the maximum statement counter is positive); function coverage uses Istanbul function counters, and branch coverage uses Istanbul branch counters. Do not compare percentages across engines or treat them as semantic path proof.",
		},
		provenance,
		identities: {
			productionSource: { sourceSha: provenance.sourceSha, treeSha: provenance.treeSha, lockSha256: provenance.lockSha256, dirty: provenance.dirty },
			workloadInputs,
			workloadFingerprint: sha256(JSON.stringify(workloadInputs)),
			methodologyInputs,
			methodologyFingerprint: sha256(JSON.stringify(methodologyInputs)),
			harnessSources,
			harnessSourceFingerprint: sha256(JSON.stringify(harnessSources)),
		},
		testCounts: {
			totals,
			packages: packageSummaries.map(({ package: pkg, cwd, counts, success }) => ({ package: pkg, cwd, counts, success })),
			skipped,
			todos,
			cancelled,
		},
		inventory: allInventory,
		eligibleFileCount: eligible.length,
		perFile,
		packages: packageRows,
		criticalGroups: groupRows,
		limitations: [
			"Coverage is instrumentation evidence, not proof of authorization, ownership, replay, rollback, delivery, or recovery semantics.",
			"Node type-stripping source maps are remapped by c8; coverage counts follow Istanbul/c8 semantics and are not interchangeable with Node native coverage percentages.",
			"Browser JavaScript, Docker smoke, installed-package smoke, and external service behavior are separate evidence.",
		],
	};
	await writeFile(path.join(runDir, "coverage-summary.json"), `${JSON.stringify(data, null, 2)}\n`);
	function sourceLink(file, line) {
		return `[${file}${line ? `:${line}` : ""}](https://github.com/kmdavis/portents/blob/${provenance.sourceSha}/${file}${line ? `#L${line}` : ""})`;
	}
	const markdown = [
		"# Workspace coverage",
		"",
		`Run: \`${runId}\``,
		"",
		"c8/Istanbul maps V8 precise ranges through source maps. Line coverage groups statements by source line and uses Istanbul's maximum statement counter for that line; a line is covered when at least one mapped statement ran. Function coverage uses Istanbul function counters; branch coverage uses Istanbul branch counters. Counts are additive within each package row; critical groups overlap. Percentages are not comparable with another coverage engine, and no coverage threshold is enforced.",
		"",
		"## Package coverage",
		"",
		"| Package | Tests | Lines | Functions | Branches |",
		"|---|---:|---:|---:|---:|",
		...packageRows.map((pkg) => {
			const t = pkg.tests;
			return `| ${pkg.name} | ${t ? `${t.passed} passed, ${t.failed} failed, ${t.cancelled} cancelled, ${t.skipped} skipped, ${t.todo} todo` : pkg.hasTestScript ? "missing" : "no test script"} | ${pkg.lines} | ${pkg.functions} | ${pkg.branches} |`;
		}),
		"",
		`Workspace totals (one final native summary per process; per-file summaries are excluded): ${totals.tests} tests, ${totals.passed} passed, ${totals.failed} failed, ${totals.cancelled} cancelled, ${totals.skipped} skipped, ${totals.todo} todo.`,
		"",
		"## Critical execution groups",
		"",
		"Groups overlap and are not additive.",
		...groupRows.map(
			(group) =>
				`- **${group.name}:** ${group.lines}; uncovered source lines: ${
					group.uncovered.length
						? group.uncovered
								.map((ref) => {
									const split = ref.lastIndexOf(":");
									return sourceLink(ref.slice(0, split), Number(ref.slice(split + 1)));
								})
								.join(", ")
						: "none"
				}; exercised test files: ${group.tests.length ? group.tests.map((file) => sourceLink(file)).join(", ") : "no mapped test file observed"}`,
		),
		"",
		"## Skips",
		"",
		...skipped.map((entry) => `- ${entry.package}: ${entry.file ?? "?"} — ${entry.name ?? "?"}: ${entry.reason ?? "no reason recorded"}`),
		"",
		"## Todos and cancellations",
		"",
		...todos.map((entry) => `- TODO ${entry.package}: ${entry.file ?? "?"} — ${entry.name ?? "?"}: ${entry.reason ?? "no reason recorded"}`),
		...cancelled.map((entry) => `- Cancelled ${entry.package}: ${entry.file ?? "?"} — ${entry.name ?? "?"}: ${entry.reason ?? "no reason recorded"}`),
		"",
		"## Coverage inventory",
		"",
		`Eligible maintained source files: ${eligible.length}. c8 --all with TypeScript inclusion reports unloaded eligible sources with zero counters.`,
		"",
	].join("\n");
	await writeFile(path.join(runDir, "coverage-summary.md"), markdown);
	if (result.status !== 0 || !report || perFile.length !== eligible.length || summaries.length === 0 || !reportFiles.length) process.exitCode = 1;
	else console.log(`Coverage evidence: ${path.relative(root, runDir)}`);
}
