#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, release as osRelease, totalmem } from "node:os";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { FIXED_CLOCK, FIXED_SEED, createBenchmarkCensus, configurationId, summarizeSamples } from "./benchmark-statistics.mjs";
import { runWatchedProcess } from "./benchmark-process.mjs";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const workerPath = join(root, "packages/server/scripts/audit-benchmark.mjs");
const fixedClockPath = join(root, "scripts/audit/fixed-clock.mjs");
function hash(value) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function git(args) {
	return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}
async function provenance() {
	let source = "unknown",
		tree = "unknown",
		status = "unknown";
	try {
		source = git(["rev-parse", "HEAD"]);
		tree = git(["rev-parse", "HEAD^{tree}"]);
		status = git(["status", "--porcelain"]) ? "dirty" : "clean";
	} catch {}
	const lock = await readFile(join(root, "pnpm-lock.yaml"));
	const cpu = cpus()[0];
	return {
		productionSource: { sha: source, tree, status, lockSha256: createHash("sha256").update(lock).digest("hex") },
		runtime: {
			node: process.version,
			v8: process.versions.v8,
			pnpm:
				process.env.npm_config_user_agent
					?.split(" ")
					.find((value) => value.startsWith("pnpm/"))
					?.slice(5) ?? "unknown",
			platform: process.platform,
			osRelease: osRelease(),
			arch: process.arch,
			cpu: cpu?.model ?? "unknown",
			logicalCpus: cpus().length,
			totalMemoryBytes: totalmem(),
			flags: process.execArgv,
		},
		runner: {
			githubRunId: process.env.GITHUB_RUN_ID ?? null,
			githubRunAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
			githubJob: process.env.GITHUB_JOB ?? null,
			runnerImage: process.env.ImageOS ? `${process.env.ImageOS}/${process.env.ImageVersion ?? "unknown"}` : null,
		},
	};
}
function parseOptions() {
	let describe = false,
		smoke = false,
		selectedCase,
		output;
	for (let i = 2; i < process.argv.length; i++) {
		const a = process.argv[i];
		if (a === "--describe") describe = true;
		else if (a === "--smoke") smoke = true;
		else if (a === "--case" && process.argv[i + 1]) selectedCase = process.argv[++i];
		else if (a === "--output" && process.argv[i + 1]) output = process.argv[++i];
		else throw new Error(`Unknown or incomplete option: ${a}`);
	}
	if (selectedCase && !createBenchmarkCensus({ smoke: true }).some((c) => c.caseId === selectedCase))
		throw new Error(`Unknown benchmark case: ${selectedCase}`);
	return { describe, smoke, selectedCase, output };
}
const ownedDirectories = new Set();
let activeWorker;
async function runWorker(config, repetition, runDir, mode) {
	const name = `worker-${String(repetition).padStart(2, "0")}-${hash(config).slice(0, 10)}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	const directory = join(runDir, "fixtures", name);
	ownedDirectories.add(directory);
	await mkdir(directory, { recursive: true });
	const cleanEnv = { ...process.env };
	delete cleanEnv.NODE_V8_COVERAGE;
	delete cleanEnv.NODE_TEST_CONTEXT;
	delete cleanEnv.PORTENTS_AUDIT_RUN_DIR;
	if (!mode.smoke && (cleanEnv.NODE_OPTIONS || "").trim()) throw new Error("Canonical baseline refuses inherited NODE_OPTIONS instrumentation");
	delete cleanEnv.NODE_OPTIONS;
	const started = Date.now();
	const payload = {
		...config,
		directory,
		seed: FIXED_SEED,
		clock: FIXED_CLOCK,
		repetitions: config.repetitions,
		samples: config.samples,
		warmups: config.warmups,
		batch: config.operationsPerSample,
	};
	const { stdout, stderr } = await runWatchedProcess({
		command: process.execPath,
		args: ["--conditions=development", "--expose-gc", "--import", pathToFileURL(fixedClockPath).href, workerPath, JSON.stringify(payload)],
		cwd: root,
		env: cleanEnv,
		timeoutMs: 300_000,
		graceMs: 10_000,
		progressPath: join(directory, "progress.ndjson"),
		onChild: (child) => {
			activeWorker = child;
		},
	}).catch((error) => {
		error.message = `${error.message} for ${configurationId(config)}`;
		throw error;
	});
	activeWorker = undefined;
	await rm(directory, { recursive: true, force: true });
	ownedDirectories.delete(directory);
	try {
		return { ...JSON.parse(stdout), elapsedMs: Date.now() - started, repetition };
	} catch (error) {
		throw new Error(`Invalid worker output for ${configurationId(config)}: ${String(error)} ${stderr.slice(-1000)}`);
	}
}
async function main() {
	const options = parseOptions();
	const mode = { smoke: options.smoke };
	const allCensus = createBenchmarkCensus({ smoke: options.smoke });
	if (options.describe) {
		const selected = options.selectedCase ? allCensus.filter((c) => c.caseId === options.selectedCase) : allCensus;
		process.stdout.write(
			`${JSON.stringify({ mode: "census", configurations: selected, counts: { configurations: selected.length, workers: selected.reduce((n, c) => n + c.repetitions, 0), measuredSamples: selected.reduce((n, c) => n + c.repetitions * c.samples, 0), measuredOperations: selected.reduce((n, c) => n + c.repetitions * c.samples * c.operationsPerSample, 0), warmupSamples: selected.reduce((n, c) => n + c.repetitions * c.warmups, 0), warmupOperations: selected.reduce((n, c) => n + c.repetitions * c.warmups * c.operationsPerSample, 0) }, fixtureBounds: { maximumLedgerEntries: 1000, maximumTileGrid: "6x6", maximumResourcePayloadBytes: 1048576, maximumArchiveFiles: 65, maximumArchiveBytes: "measured from materialized output" } }, null, 2)}\n`,
		);
		return;
	}
	const selected = allCensus.filter((c) => !options.selectedCase || c.caseId === options.selectedCase);
	const runId = `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${process.pid}`;
	const runDir = resolve(options.output ?? join(root, ".tmp/audit-evidence", runId));
	await mkdir(dirname(runDir), { recursive: true });
	await mkdir(runDir);
	const modeName = options.smoke ? "smoke" : options.selectedCase || options.output ? "exploratory" : "baseline";
	const prov = await provenance();
	const workload = {
		seed: FIXED_SEED,
		clock: FIXED_CLOCK,
		cases: selected.map(({ id, caseId, size, adapter, operationsPerSample }) => ({ id, caseId, size, adapter, operationsPerSample })),
	};
	const methodology = {
		timer: "process.hrtime.bigint",
		workerFlags: ["--conditions=development", "--expose-gc", "--import scripts/audit/fixed-clock.mjs"],
		clock: "worker-only preload freezes Date.now() and zero-argument Date; core campaigns use fixedClock(input.clock)",
		warmups: options.smoke ? 0 : 5,
		measuredSamples: options.smoke ? 1 : 30,
		repetitions: options.smoke ? 1 : 3,
		sequence: "sequential workers, one fresh process per repetition",
		fixtureSetup: "outside timed boundaries; HTTP fixtures reset after warm-up",
		garbageCollection: "explicit GC before baseline memory probe and after measured samples",
		statistics: "nearest-rank ceil(p*n)-1 for p25/p75/p95; even median mean of two central samples; IQR=p75-p25",
		operationBatchLabels: "batch-average ms/op",
	};
	const harnessSources = {};
	for (const file of [
		"scripts/audit/benchmark.mjs",
		"scripts/audit/benchmark-statistics.mjs",
		"scripts/audit/benchmark-process.mjs",
		"scripts/audit/fixed-clock.mjs",
		"packages/server/scripts/audit-benchmark.mjs",
	])
		harnessSources[file] = createHash("sha256")
			.update(await readFile(join(root, file)))
			.digest("hex");
	const selectedSha = process.env.PORTENTS_AUDIT_SELECTED_SHA;
	const selectionRequested = Boolean(selectedSha);
	if (selectionRequested && (selectedSha !== prov.productionSource.sha || prov.productionSource.status !== "clean"))
		throw new Error("Selected canonical SHA must match a clean checked-out HEAD");
	const selection = selectionRequested
		? {
				selectedSha,
				workloadFingerprint: hash(workload),
				methodologyFingerprint: hash(methodology),
				harnessSourceFingerprint: hash(harnessSources),
				event: process.env.PORTENTS_AUDIT_SELECTION_EVENT ?? "unknown",
				actor: process.env.PORTENTS_AUDIT_SELECTION_ACTOR ?? "unknown",
				runId: process.env.GITHUB_RUN_ID ?? null,
				runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
				selectedAt: new Date().toISOString(),
				rule: "first complete valid dataset for this selection is canonical",
			}
		: null;
	const result = {
		schemaVersion: 1,
		runId,
		mode: modeName,
		canonical: false,
		canonicalEligible: Boolean(selection) && modeName === "baseline",
		selection,
		complete: false,
		provenance: prov,
		workloadFingerprint: hash(workload),
		workload,
		methodologyFingerprint: hash(methodology),
		methodology,
		harnessSourceFingerprint: hash(harnessSources),
		harnessSources,
		startedAt: new Date().toISOString(),
		configurations: [],
		attempts: [],
	};
	if (selection) await writeFile(join(runDir, "selection.json"), JSON.stringify(selection, null, 2));
	await writeFile(join(runDir, "run.json"), JSON.stringify(result, null, 2));
	const saveConfiguration = (config, workerResults, status) => {
		const durations = workerResults.flatMap((worker) => worker.samples);
		const entry = {
			...config,
			status,
			workers: workerResults.map((worker) => ({
				repetition: worker.repetition,
				summary: summarizeSamples(worker.samples),
				samples: worker.samples,
				memory: worker.memory,
				data: worker.data,
				elapsedMs: worker.elapsedMs,
			})),
			pooled: summarizeSamples(durations),
			label: config.operationsPerSample > 1 ? "batch-average ms/op" : "ms/op",
		};
		const index = result.configurations.findIndex((configuration) => configuration.id === config.id);
		if (index < 0) result.configurations.push(entry);
		else result.configurations[index] = entry;
	};
	let interrupted;
	const onSignal = (signal) => {
		interrupted = signal;
		activeWorker?.kill("SIGTERM");
		setTimeout(() => activeWorker?.kill("SIGKILL"), 10_000).unref();
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	const coordinatorWatchdog = setTimeout(() => {
		interrupted = "45-minute coordinator watchdog";
		activeWorker?.kill("SIGTERM");
		setTimeout(() => activeWorker?.kill("SIGKILL"), 10_000).unref();
	}, 45 * 60_000);
	coordinatorWatchdog.unref();
	try {
		for (const config of selected) {
			const workerResults = [];
			for (let rep = 0; rep < config.repetitions; rep++) {
				if (interrupted) throw new Error(`Interrupted by ${interrupted}`);
				try {
					const worker = await runWorker(config, rep + 1, runDir, mode);
					workerResults.push(worker);
					result.attempts.push({ configurationId: config.id, repetition: rep + 1, status: "complete-valid", sampleCount: worker.samples.length });
					saveConfiguration(config, workerResults, "partial");
					await writeFile(join(runDir, "run.json"), JSON.stringify(result, null, 2));
				} catch (error) {
					result.attempts.push({
						configurationId: config.id,
						repetition: rep + 1,
						status: "incomplete",
						reason: error instanceof Error ? error.message : String(error),
						partialSamples: error?.partialSamples ?? [],
						partialProgressTail: error?.partialProgressTail ?? null,
					});
					throw error;
				}
			}
			saveConfiguration(config, workerResults, "complete");
			await writeFile(join(runDir, "run.json"), JSON.stringify(result, null, 2));
		}
		result.complete = true;
	} catch (error) {
		result.failureReason = error instanceof Error ? error.message : String(error);
		throw error;
	} finally {
		process.removeListener("SIGINT", onSignal);
		process.removeListener("SIGTERM", onSignal);
		clearTimeout(coordinatorWatchdog);
		if (activeWorker) {
			activeWorker.kill("SIGTERM");
			await new Promise((resolvePromise) => activeWorker?.once("close", resolvePromise));
		}
		for (const directory of ownedDirectories) await rm(directory, { recursive: true, force: true });
		result.finishedAt = new Date().toISOString();
		await writeFile(join(runDir, "run.json"), JSON.stringify(result, null, 2));
	}
	process.stdout.write(
		`${JSON.stringify({ runDir: relative(root, runDir), mode: result.mode, configurations: result.configurations.length, complete: result.complete })}\n`,
	);
}
main().catch((error) => {
	process.stderr.write(`${error.stack ?? error}\n`);
	process.exitCode = 1;
});
