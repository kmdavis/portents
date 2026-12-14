#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Public packages only; the root workspace and private packages/pi are not packed.
const packageDirectories = [
	"packages/cli",
	"packages/client",
	"packages/core",
	"packages/engine",
	"packages/identity",
	"packages/mcp",
	"packages/room",
	"packages/server",
	"packages/ui",
];
const artifacts = ["LICENSE", "NOTICE"];
const mode = process.argv[2];
if (mode !== "--write" && mode !== "--check") {
	throw new Error("Usage: node scripts/build-package-license-artifacts.mjs --write|--check");
}

const rootArtifacts = new Map(artifacts.map((name) => [name, readFileSync(path.join(root, name))]));
if (mode === "--check") {
	for (const [relativePath, name] of [
		["docs/LICENSE.txt", "LICENSE"],
		["docs/NOTICE.txt", "NOTICE"],
	]) {
		const actual = readFileSync(path.join(root, relativePath));
		if (!actual.equals(rootArtifacts.get(name))) {
			throw new Error(`${relativePath} differs from the root ${name}; run node site/build.mjs`);
		}
	}
}

for (const relativeDirectory of packageDirectories) {
	const directory = path.join(root, relativeDirectory);
	const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
	if (manifest.private) {
		throw new Error(`${relativeDirectory}/package.json must remain publishable`);
	}
	if (manifest.license !== "Apache-2.0") {
		throw new Error(`${relativeDirectory}/package.json must declare Apache-2.0`);
	}
	for (const name of artifacts) {
		if (!manifest.files?.includes(name)) {
			throw new Error(`${relativeDirectory}/package.json files must include ${name}`);
		}
		const destination = path.join(directory, name);
		if (mode === "--write") {
			writeFileSync(destination, rootArtifacts.get(name));
			continue;
		}
		const actual = readFileSync(destination);
		if (!actual.equals(rootArtifacts.get(name))) {
			throw new Error(`${relativeDirectory}/${name} differs from the root ${name}; run this script with --write`);
		}
	}
}

if (mode === "--check") {
	const distributions = [
		...packageDirectories.map((relativeDirectory) => ({ relativeDirectory, files: artifacts })),
		{ relativeDirectory: "packages/content-dnd", files: ["NOTICE.md"] },
	];
	for (const { relativeDirectory, files } of distributions) {
		const directory = path.join(root, relativeDirectory);
		const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
		for (const name of files) {
			if (!manifest.files?.includes(name)) {
				throw new Error(`${relativeDirectory}/package.json files must include ${name}`);
			}
		}
		let output;
		try {
			output = execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", "--dry-run", "--json"], {
				cwd: directory,
				encoding: "utf8",
				maxBuffer: 10 * 1024 * 1024,
				shell: process.platform === "win32",
			});
		} catch (error) {
			const detail = error.stderr?.toString().trim() || error.message;
			throw new Error(`npm pack --dry-run failed for ${relativeDirectory}: ${detail}`, { cause: error });
		}
		const packed = JSON.parse(output);
		const packedFiles = new Set(packed[0]?.files?.map(({ path: filePath }) => filePath));
		for (const name of files) {
			if (!packedFiles.has(name)) {
				throw new Error(`${relativeDirectory} npm pack archive does not contain ${name}`);
			}
		}
	}
	console.log(`Verified Apache-2.0 package notices in ${packageDirectories.length} software archives and D&D attribution in its content archive.`);
} else {
	console.log(`Synchronized root LICENSE and NOTICE into ${packageDirectories.length} software packages.`);
}
