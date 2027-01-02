#!/usr/bin/env node
/**
 * Build the docs site and demo into `../docs`, which GitHub Pages serves.
 *
 * Pages is configured as `main` branch, `/docs` path, so the output is committed.
 * That is the older of Pages' two mechanisms; the alternative is a Pages Actions
 * workflow that deploys an artifact and commits nothing. This repo uses `/docs`
 * because that is how the site was already configured, and switching is a settings
 * change plus a workflow rather than a code change.
 *
 * **No polyfills, no shims, deliberately.** A `node:` import anywhere in the graph
 * fails the build rather than silently producing a bundle that breaks at runtime, the
 * same guarantee `pnpm check:browser` gives the library.
 */

import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";
import { buildGallery } from "./gallery/build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "docs");
const watch = process.argv.includes("--watch");
const serve = process.argv.includes("--serve");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// Static files first, so a bundle written afterwards is never clobbered.
cpSync(join(here, "public"), out, { recursive: true });
cpSync(join(here, "..", "LICENSE"), join(out, "LICENSE.txt"));
cpSync(join(here, "..", "NOTICE"), join(out, "NOTICE.txt"));
cpSync(join(here, "..", "licenses", "third-party-notices.txt"), join(out, "third-party-licenses.txt"));
cpSync(join(here, "..", "packages", "content-dnd", "NOTICE.md"), join(out, "content-attribution.md"));

/**
 * Jekyll treats a leading underscore as private and would drop such files.
 *
 * Nothing here starts with one today, but the failure mode is a silent 404 on a file
 * that exists in the repo, which is unpleasant enough to pre-empt.
 */
writeFileSync(join(out, ".nojekyll"), "");

const entryPoints = readdirSync(join(here, "src"))
	.filter((name) => name === "demo.ts")
	.map((name) => join(here, "src", name));

const options = {
	entryPoints,
	bundle: true,
	format: "esm",
	platform: "browser",
	target: ["es2023"],
	conditions: ["development"],
	outdir: out,
	// Only in dev. docs/ is committed, so a 4.5 MB sourcemap would land in the repo on
	// every build, and the diff for a one-line prose change would be measured in megabytes.
	sourcemap: watch,
	minify: !watch,
	logLevel: "info",
};

if (entryPoints.length === 0) {
	console.log("no browser entry points yet — copied static files only");
} else if (watch) {
	const context = await esbuild.context(options);
	await context.watch();
	await buildGallery({ outdir: join(out, "gallery"), watch: true });
	if (serve) {
		const { host, port } = await context.serve({ servedir: out, port: 8000 });
		console.log(`serving http://${host}:${port}`);
	}
} else {
	await esbuild.build(options);
	await buildGallery({ outdir: join(out, "gallery") });

	// GitHub Pages may cache HTML, CSS and JavaScript independently. If a deployment
	// adds markup that depends on new CSS, new HTML plus stale CSS can be worse than the
	// old page -- the composer wrapper once collapsed to 184px this way. Tie each demo
	// asset URL to its content so a new HTML response cannot reuse an older asset.
	const htmlPath = join(out, "demo.html");
	let html = readFileSync(htmlPath, "utf8");
	for (const asset of ["style.css", "gallery/ui.css", "demo.css", "demo.js"]) {
		const content = readFileSync(join(out, asset));
		const version = createHash("sha256").update(content).digest("hex").slice(0, 10);
		html = html.replaceAll(`\"${asset}\"`, `\"${asset}?v=${version}\"`);
	}
	writeFileSync(htmlPath, html);
}

const bytes = (dir) =>
	readdirSync(dir, { withFileTypes: true }).reduce((total, entry) => {
		const full = join(dir, entry.name);
		return total + (entry.isDirectory() ? bytes(full) : statSync(full).size);
	}, 0);

if (!watch) console.log(`docs/ is ${(bytes(out) / 1024).toFixed(0)} kB`);
