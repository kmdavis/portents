#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const docs = path.join(root, "docs");
const html = readFileSync(path.join(docs, "demo.html"), "utf8");

for (const asset of ["style.css", "demo.css", "demo.js"]) {
	const contents = readFileSync(path.join(docs, asset));
	const version = createHash("sha256").update(contents).digest("hex").slice(0, 10);
	if (!html.includes(`\"${asset}?v=${version}\"`)) {
		throw new Error(`docs/demo.html does not reference the production hash for ${asset}`);
	}
}

const sourceMaps = readdirSync(docs).filter((name) => name.endsWith(".map"));
if (sourceMaps.length > 0) {
	throw new Error(`production docs must not contain source maps: ${sourceMaps.join(", ")}`);
}

console.log("Verified production demo asset hashes and absence of source maps.");
