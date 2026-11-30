import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const contentPackages = ["content-generic", "content-dnd", "content-pf"];
const sourceDirectories = ["packages/guidance/guidance", ...contentPackages.map((packageName) => `packages/${packageName}/guidance`)];
const generatedFiles = ["packages/guidance/src/generated.ts", ...contentPackages.map((packageName) => `packages/${packageName}/src/guidance.generated.ts`)];

function copyIntoFixture(fixtureRoot, relativePath) {
	const source = resolve(repositoryRoot, relativePath);
	const target = resolve(fixtureRoot, relativePath);
	mkdirSync(dirname(target), { recursive: true });
	cpSync(source, target, { recursive: true });
}

function markdownFiles(directory) {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) return markdownFiles(path);
		return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
	});
}

function setLineEndings(path, newline) {
	const normalized = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
	writeFileSync(path, normalized.replace(/\n/g, newline));
}

function checkGuidance(fixtureRoot) {
	const result = spawnSync(process.execPath, [join(fixtureRoot, "scripts", "build-guidance.mjs"), "--check"], {
		cwd: fixtureRoot,
		encoding: "utf8",
	});
	if (result.error) throw result.error;
	return result;
}

test("guidance freshness check accepts LF and CRLF but rejects content drift", () => {
	const fixtureRoot = mkdtempSync(join(tmpdir(), "portents-guidance-eol-"));
	try {
		for (const relativePath of ["scripts/build-guidance.mjs", ...sourceDirectories, ...generatedFiles]) {
			copyIntoFixture(fixtureRoot, relativePath);
		}
		const textFiles = [
			...sourceDirectories.flatMap((directory) => markdownFiles(join(fixtureRoot, directory))),
			...generatedFiles.map((path) => join(fixtureRoot, path)),
		];

		for (const path of textFiles) setLineEndings(path, "\n");
		const lf = checkGuidance(fixtureRoot);
		assert.equal(lf.status, 0, lf.stderr || lf.stdout);

		for (const path of textFiles) setLineEndings(path, "\r\n");
		const crlf = checkGuidance(fixtureRoot);
		assert.equal(crlf.status, 0, crlf.stderr || crlf.stdout);

		const changed = join(fixtureRoot, generatedFiles[0]);
		writeFileSync(changed, `${readFileSync(changed, "utf8")}content drift`);
		const stale = checkGuidance(fixtureRoot);
		assert.notEqual(stale.status, 0);
		assert.match(stale.stderr, /stale:/);
	} finally {
		rmSync(fixtureRoot, { recursive: true, force: true });
	}
});
