#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const packageRoot = process.cwd();
const testFiles = [];

function collectTests(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) collectTests(path);
		else if (entry.isFile() && entry.name.endsWith(".test.ts")) testFiles.push(path);
	}
}

collectTests(join(packageRoot, "src"));
testFiles.sort();

if (testFiles.length === 0) {
	console.error("No .test.ts files found under src/; refusing to report an empty test run.");
	process.exitCode = 1;
} else {
	const result = spawnSync(process.execPath, [...process.argv.slice(2), "--test", ...testFiles], {
		cwd: packageRoot,
		stdio: "inherit",
	});
	if (result.error) throw result.error;
	if (result.signal) {
		console.error(`Test process terminated by ${result.signal}.`);
		process.exitCode = 1;
	} else {
		process.exitCode = result.status ?? 1;
	}
}
