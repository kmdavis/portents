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

function walk(directory) {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(directory, entry.name);
		return entry.isDirectory() ? walk(full) : [full];
	});
}
const sourceMaps = walk(docs).filter((filename) => filename.endsWith(".map"));
if (sourceMaps.length > 0) {
	throw new Error(`production docs must not contain source maps: ${sourceMaps.map((filename) => path.relative(docs, filename)).join(", ")}`);
}

const gallery = path.join(docs, "gallery");
for (const page of walk(gallery).filter((filename) => filename.endsWith(".html"))) {
	const html = readFileSync(page, "utf8");
	for (const [, reference] of html.matchAll(/(?:src|href)="([^"#]+)"/g)) {
		const [asset, version] = reference.split("?", 2);
		if (!/\.(?:css|js|mjs|png|jpe?g|webp|svg|woff2?)$/.test(asset)) continue;
		const resolved = path.resolve(path.dirname(page), asset);
		if (resolved !== gallery && !resolved.startsWith(`${gallery}${path.sep}`)) {
			throw new Error(`${path.relative(docs, page)} references an asset outside docs/gallery: ${reference}`);
		}
		const contents = readFileSync(resolved);
		const expected = createHash("sha256").update(contents).digest("hex").slice(0, 10);
		if (version !== `v=${expected}`) {
			throw new Error(`${path.relative(docs, page)} does not reference the production hash for ${reference}`);
		}
	}
}

console.log("Verified production demo and gallery asset hashes and absence of source maps.");
