import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const [nodeMajor, nodeMinor, nodePatch] = process.versions.node.split(".").map(Number);
const supported = nodeMajor > 26 || (nodeMajor === 26 && (nodeMinor > 14 || (nodeMinor === 14 && nodePatch >= 0)));
const c8 = path.join(root, "node_modules", "c8", "bin", "c8.js");
const coverageFeasibilitySkip = !supported
	? "c8 audit coverage requires Node >=26.14.0"
	: process.env.NODE_V8_COVERAGE
		? "run the c8 feasibility gate separately from aggregate coverage"
		: false;

test("c8-coverage-feasibility", { skip: coverageFeasibilitySkip }, async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "portents-audit-c8-"));
	try {
		const fixture = path.join(dir, "fixture");
		const reports = path.join(dir, "reports");
		await mkdir(fixture);
		await writeFile(path.join(fixture, "package.json"), JSON.stringify({ name: "audit-fixture", type: "module" }));
		await writeFile(path.join(fixture, "covered.ts"), "export function choose(value: boolean): number { if (value) return 1; return 2; }\n");
		await writeFile(path.join(fixture, "child-only.ts"), "export const childValue = 7;\n");
		await writeFile(path.join(fixture, "unloaded.ts"), "export const neverLoaded = 9;\n");
		await writeFile(path.join(fixture, "excluded.test.ts"), "export const testOnly = 1;\n");
		await writeFile(path.join(fixture, "excluded.generated.ts"), "export const generatedOnly = 1;\n");
		await writeFile(path.join(fixture, "excluded.d.ts"), "export declare const typeOnly: number;\n");
		await writeFile(
			path.join(fixture, "one.test.mjs"),
			`import { test } from 'node:test'; import assert from 'node:assert/strict'; import { choose } from './covered.ts'; import { spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url'; import path from 'node:path'; test('typed-source-and-child', () => { assert.equal(choose(true), 1); const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; const child = spawnSync(process.execPath, ['--input-type=module', '-e', "import('./child-only.ts').then(m => { if (m.childValue !== 7) process.exit(2) })"], { cwd: path.dirname(fileURLToPath(import.meta.url)), env, encoding: 'utf8' }); assert.equal(child.status, 0, child.stderr); });`,
		);
		await writeFile(
			path.join(fixture, "two.test.mjs"),
			`import { test } from 'node:test'; test('intentional-skip', { skip: 'native-feasibility-sentinel' }, () => {});`,
		);
		const env = { ...process.env, PORTENTS_AUDIT_RUN_DIR: dir };
		delete env.NODE_TEST_CONTEXT;
		delete env.NODE_V8_COVERAGE;
		delete env.NODE_OPTIONS;
		const specPath = path.join(dir, "spec.log");
		const reporterOutput = path.join(dir, "reporter-empty.log");
		const reporter = new URL("./test-evidence-reporter.mjs", import.meta.url).href;
		env.NODE_OPTIONS = [
			`--test-reporter=spec`,
			`--test-reporter-destination=${specPath}`,
			`--test-reporter=${reporter}`,
			`--test-reporter-destination=${reporterOutput}`,
		]
			.map((arg) => JSON.stringify(arg))
			.join(" ");
		const command = [
			c8,
			"--all",
			`--temp-directory=${path.join(dir, "v8")}`,
			"--include=**/*.ts",
			"--exclude=**/*.test.ts",
			"--exclude=**/*.generated.ts",
			"--exclude=**/*.d.ts",
			"--reporter=json",
			`--reports-dir=${reports}`,
			process.execPath,
			"--test",
			"one.test.mjs",
			"two.test.mjs",
		];
		const result = spawnSync(process.execPath, command, { cwd: fixture, env, encoding: "utf8", timeout: 30_000 });
		assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
		const spec = await readFile(specPath, "utf8");
		assert.match(spec, /tests 2/);
		assert.match(spec, /pass 1/);
		assert.match(spec, /skipped 1/);
		assert.match(spec, /native-feasibility-sentinel/);
		assert.equal((spec.match(/ℹ tests 2/g) ?? []).length, 1, "one aggregate test summary");
		const resultFiles = await import("node:fs/promises").then(({ readdir }) => readdir(path.join(dir, "test-results")));
		const records = (await Promise.all(resultFiles.map((file) => readFile(path.join(dir, "test-results", file), "utf8")))).flatMap((text) =>
			text.trim().split(/\r?\n/).filter(Boolean).map(JSON.parse),
		);
		const summaries = records.filter((record) => record.event === "test:summary" && record.file === undefined);
		assert.equal(summaries.length, 1, "one nonduplicated native result summary");
		assert.equal(summaries[0].package, "audit-fixture");
		assert.equal(summaries[0].counts.tests, 2);
		assert.equal(summaries[0].counts.passed, 1);
		assert.equal(summaries[0].counts.skipped, 1);
		assert.deepEqual(
			records.filter((record) => record.outcome === "skipped").map(({ name, reason }) => ({ name, reason })),
			[{ name: "intentional-skip", reason: "native-feasibility-sentinel" }],
		);
		const report = JSON.parse(await readFile(path.join(reports, "coverage-final.json"), "utf8"));
		const entries = Object.entries(report).filter(([file]) => file.endsWith(".ts"));
		const byName = new Map(entries.map(([file, data]) => [path.basename(file), data]));
		assert.ok(byName.has("covered.ts"), "type-stripped source is attributed");
		assert.ok(byName.has("child-only.ts"), "subprocess-only source is attributed");
		for (const file of ["excluded.test.ts", "excluded.generated.ts", "excluded.d.ts"]) assert.equal(byName.has(file), false, `${file} is excluded`);
		const covered = byName.get("covered.ts");
		assert.ok(
			Object.values(covered.b).some((counts) => counts.includes(0)),
			"untaken branch remains uncovered",
		);
		const childCounts = Object.values(byName.get("child-only.ts").s);
		assert.ok(
			childCounts.some((count) => count > 0),
			"child-only module has executed coverage",
		);
		assert.ok(
			Object.values(byName.get("unloaded.ts").s).every((count) => count === 0),
			"unloaded source has zero coverage",
		);
		assert.ok(byName.has("unloaded.ts"), "unloaded source is included");
		const failingTest = path.join(fixture, "failing.test.mjs");
		await writeFile(failingTest, "import test from 'node:test'; test('intentional-failure', () => { throw new Error('expected failure'); });\n");
		const propagated = spawnSync(
			process.execPath,
			[c8, "--all", "--include=**/*.ts", "--reporter=json", `--reports-dir=${path.join(dir, "failed-reports")}`, process.execPath, "--test", failingTest],
			{ cwd: fixture, env, encoding: "utf8", timeout: 30_000 },
		);
		assert.notEqual(propagated.status, 0, `${propagated.stdout}\n${propagated.stderr}`);
		assert.match(await readFile(specPath, "utf8"), /expected failure/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("aggregate coverage requires positive, reconciled outcomes for every invocation", async () => {
	const previous = process.env.PORTENTS_COVERAGE_HELPERS_ONLY;
	process.env.PORTENTS_COVERAGE_HELPERS_ONLY = "1";
	try {
		const { validateTestEvidence } = await import("./coverage.mjs");
		const packages = [{ name: "fixture-package", dir: "packages/fixture", hasTestScript: true }];
		const rootName = "fixture-root";
		const makeRecords = (packageName, cwd, processId, outcomes) => [
			...outcomes.map((outcome, index) => ({
				package: packageName,
				cwd,
				processId,
				outcome,
				file: "test.test.mjs",
				name: `test-${index}`,
				event: `test:${outcome}`,
			})),
			{
				package: packageName,
				cwd,
				processId,
				event: "test:summary",
				counts: {
					tests: outcomes.length,
					passed: outcomes.filter((outcome) => outcome === "passed").length,
					failed: outcomes.filter((outcome) => outcome === "failed").length,
					cancelled: outcomes.filter((outcome) => outcome === "cancelled").length,
					skipped: outcomes.filter((outcome) => outcome === "skipped").length,
					todo: outcomes.filter((outcome) => outcome === "todo").length,
				},
				success: true,
			},
		];
		const valid = [...makeRecords("fixture-package", "packages/fixture", "pkg", ["passed", "skipped"]), ...makeRecords(rootName, ".", "root", ["passed"])];
		assert.equal(validateTestEvidence(valid, packages, rootName).length, 2, "positive passes and real platform skips reconcile");
		const suiteEvents = [
			{ ...makeRecords("fixture-package", "packages/fixture", "pkg", ["passed"])[0], testType: "suite" },
			{ ...makeRecords("fixture-package", "packages/fixture", "pkg", ["skipped"])[0], testType: "suite", reason: "suite skip" },
		];
		assert.equal(
			validateTestEvidence([...valid, ...suiteEvents], packages, rootName).length,
			2,
			"suite outcomes must not be double-counted as leaf tests or skips",
		);
		const allTodo = [...makeRecords("fixture-package", "packages/fixture", "pkg-todo", ["todo"]), ...makeRecords(rootName, ".", "root-todo", ["passed"])];
		assert.throws(() => validateTestEvidence(allTodo, packages, rootName), /failed or empty test evidence/);
		const allSkipped = [
			...makeRecords("fixture-package", "packages/fixture", "pkg-skipped", ["skipped"]),
			...makeRecords(rootName, ".", "root-skipped", ["passed"]),
		];
		assert.throws(() => validateTestEvidence(allSkipped, packages, rootName), /failed or empty test evidence/);
		assert.throws(
			() =>
				validateTestEvidence(
					[...makeRecords("fixture-package", "packages/fixture", "pkg-pass", ["passed"]), ...makeRecords(rootName, ".", "root-todo-only", ["todo"])],
					packages,
					rootName,
				),
			/failed or empty test evidence/,
		);
		assert.throws(
			() =>
				validateTestEvidence(
					[...makeRecords("fixture-package", "packages/fixture", "pkg-pass-2", ["passed"]), ...makeRecords(rootName, ".", "root-skipped-only", ["skipped"])],
					packages,
					rootName,
				),
			/failed or empty test evidence/,
		);
		assert.throws(
			() => validateTestEvidence([...valid, ...makeRecords("fixture-package", "packages/fixture", "pkg-duplicate", ["passed"])], packages, rootName),
			/exactly one final native test summary/,
		);
		assert.throws(
			() => validateTestEvidence([...valid, ...makeRecords("unexpected", "elsewhere", "other", ["passed"])], packages, rootName),
			/unexpected native test summary identity/,
		);
		assert.throws(() => validateTestEvidence(makeRecords(rootName, ".", "root-only", ["passed"]), packages, rootName), /exactly one final native test summary/);
		assert.throws(
			() =>
				validateTestEvidence(
					[...makeRecords("fixture-package", "packages/fixture", "pkg-fail", ["passed", "failed"]), ...makeRecords(rootName, ".", "root-fail", ["passed"])],
					packages,
					rootName,
				),
			/failed or empty test evidence/,
		);
		assert.throws(
			() =>
				validateTestEvidence(
					[
						...makeRecords("fixture-package", "packages/fixture", "pkg-cancel", ["passed", "cancelled"]),
						...makeRecords(rootName, ".", "root-cancel", ["passed"]),
					],
					packages,
					rootName,
				),
			/failed or empty test evidence/,
		);
		const missingOutcome = valid.filter((record) => !(record.processId === "pkg" && record.outcome === "skipped"));
		assert.throws(() => validateTestEvidence(missingOutcome, packages, rootName), /outcomes do not reconcile/);
		const duplicateOutcome = [...valid, { ...valid.find((record) => record.processId === "pkg" && record.outcome === "passed") }];
		assert.throws(() => validateTestEvidence(duplicateOutcome, packages, rootName), /outcomes do not reconcile/);
	} finally {
		if (previous === undefined) delete process.env.PORTENTS_COVERAGE_HELPERS_ONLY;
		else process.env.PORTENTS_COVERAGE_HELPERS_ONLY = previous;
	}
});
test("empty package test discovery fails instead of passing", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "portents-audit-empty-"));
	try {
		await mkdir(path.join(dir, "src"));
		const env = { ...process.env };
		delete env.NODE_TEST_CONTEXT;
		delete env.NODE_V8_COVERAGE;
		delete env.NODE_OPTIONS;
		delete env.PORTENTS_AUDIT_RUN_DIR;
		const result = spawnSync(process.execPath, [path.join(root, "scripts", "run-package-tests.mjs")], { cwd: dir, env, encoding: "utf8" });
		assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
		assert.match(result.stderr, /No \.test\.ts files found/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
