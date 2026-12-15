#!/usr/bin/env node
import { cpSync, mkdirSync, readFileSync, watch as watchFile, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const site = dirname(here);
const root = dirname(site);

export async function buildGallery({ outdir, watch = false, testRenderer = false }) {
	if (!outdir) throw new TypeError("buildGallery requires an output directory");
	const output = resolve(outdir);
	mkdirSync(output, { recursive: true });
	for (const file of ["index.html", "gallery.css"]) cpSync(join(here, file), join(output, file));
	cpSync(join(root, "packages/ui/src/style.css"), join(output, "ui.css"));
	const context = await esbuild.context({
		entryPoints: [join(here, "gallery.ts")],
		bundle: true,
		format: "esm",
		platform: "browser",
		target: ["es2023"],
		conditions: ["development"],
		outfile: join(output, "gallery.js"),
		sourcemap: watch,
		minify: !watch,
		logLevel: "info",
		external: [],
		plugins: testRenderer
			? [
					{
						name: "gallery-test-renderer",
						setup(build) {
							build.onResolve({ filter: /renderer-catalog\.ts$/ }, (args) => {
								if (args.importer === join(here, "gallery.ts")) {
									return { path: join(here, "renderer-catalog.test.ts") };
								}
								return undefined;
							});
						},
					},
				]
			: [],
	});
	if (watch) {
		await context.watch();
		for (const [source, destination] of [
			[join(here, "gallery.css"), join(output, "gallery.css")],
			[join(here, "index.html"), join(output, "index.html")],
			[join(root, "packages/ui/src/style.css"), join(output, "ui.css")],
		]) {
			watchFile(source, () => cpSync(source, destination));
		}
	} else {
		await context.rebuild();
		await context.dispose();
		let html = readFileSync(join(output, "index.html"), "utf8");
		for (const asset of ["gallery.css", "ui.css", "gallery.js"]) {
			const hash = createHash("sha256")
				.update(readFileSync(join(output, asset)))
				.digest("hex")
				.slice(0, 10);
			html = html.replaceAll(`"./${asset}"`, `"./${asset}?v=${hash}"`);
		}
		writeFileSync(join(output, "index.html"), html);
	}
	return output;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const outIndex = args.indexOf("--outdir");
	if (outIndex < 0 || !args[outIndex + 1]) throw new Error("Usage: node site/gallery/build.mjs --outdir <directory>");
	await buildGallery({ outdir: args[outIndex + 1] });
}
