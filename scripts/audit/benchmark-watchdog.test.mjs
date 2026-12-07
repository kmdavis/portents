import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWatchedProcess } from "./benchmark-process.mjs";

test("watchdog terminates a stuck child and preserves complete partial progress", async () => {
	const directory = await mkdtemp(join(tmpdir(), "benchmark-watchdog-"));
	const progressPath = join(directory, "progress.ndjson");
	await writeFile(progressPath, '{"sample":0,"durationMs":1}\n{"sample":1,"durationMs":2}\n{"sample":2');
	let child;
	try {
		await assert.rejects(
			runWatchedProcess({
				command: process.execPath,
				args: ["-e", "setInterval(() => {}, 1000)"],
				cwd: directory,
				env: process.env,
				timeoutMs: 50,
				graceMs: 50,
				progressPath,
				onChild: (value) => {
					if (value) child = value;
				},
			}),
			(error) => {
				assert.match(error.message, /watchdog expired/);
				assert.deepEqual(error.partialSamples, [
					{ sample: 0, durationMs: 1 },
					{ sample: 1, durationMs: 2 },
				]);
				assert.equal(error.partialProgressTail.line, 3);
				assert.ok(child?.exitCode !== null || child?.signalCode !== null);
				return true;
			},
		);
		assert.equal((await readFile(progressPath, "utf8")).split("\n").length, 3);
	} finally {
		if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await rm(directory, { recursive: true, force: true });
	}
});
