import { lstat, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const dist = resolve(packageRoot, "dist");
const distEntry = await lstat(dist);
if (!distEntry.isDirectory() || distEntry.isSymbolicLink() || relative(packageRoot, await realpath(dist)) !== "dist")
	throw new Error("Build output must be a real directory contained in the experiment package.");
const rendererNames = ["portents-react-dom", "openai-apps-sdk-ui", "neutral-react"];
async function collect(directory) {
	const result = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isSymbolicLink()) throw new Error(`Unexpected symlink in build output: ${path}`);
		if (entry.isDirectory()) result.push(...await collect(path));
		else if (entry.isFile()) result.push(path);
	}
	return result;
}
const files = (await collect(dist)).filter((path) => /\.(?:js|css)$/.test(path)).sort();
if (files.length === 0) throw new Error("No built JavaScript or CSS files; run pnpm build first.");
const groups = new Map(["combined selector", ...rendererNames].map((name) => [name, { js: 0, jsGzip: 0, css: 0, cssGzip: 0, assets: 0, files: [] }]));
for (const path of files) {
	const outputRelative = relative(dist, path);
	const resolvedOutput = relative(packageRoot, await realpath(path));
	const fileEntry = await lstat(path);
	if (!fileEntry.isFile() || fileEntry.isSymbolicLink() || resolvedOutput !== join("dist", outputRelative))
		throw new Error(`Unexpected linked or non-file build asset: ${path}`);
	const parts = outputRelative.split(sep);
	const groupName = parts[0] === "assets" && parts.length === 2 ? "combined selector"
		: rendererNames.includes(parts[0]) && parts[1] === "assets" && parts.length === 3 ? parts[0]
		: undefined;
	if (!groupName) throw new Error(`Unexpected bundle output location: ${path}`);
	const group = groups.get(groupName);
	if (!group) throw new Error(`Unexpected bundle output location: ${path}`);
	const content = await readFile(path);
	const gzipBytes = gzipSync(content).byteLength;
	const kind = path.endsWith(".js") ? "js" : "css";
	group[kind] += content.byteLength;
	group[`${kind}Gzip`] += gzipBytes;
	group.assets++;
	group.files.push({ file: parts.slice(groupName === "combined selector" ? 0 : 1).join(sep), type: kind, rawBytes: content.byteLength, gzipBytes });
	console.log(`${groupName} / ${parts.slice(groupName === "combined selector" ? 0 : 1).join(sep)}: ${content.byteLength} bytes raw, ${gzipBytes} gzip`);
}
for (const [name, size] of groups) {
	if (size.js === 0 || size.css === 0) throw new Error(`${name} lacks an independently built JS or CSS bundle.`);
	console.log(`${name}: JS ${size.js} raw / ${size.jsGzip} gzip; CSS ${size.css} raw / ${size.cssGzip} gzip; ${size.assets} emitted code assets.`);
}
const reportPath = join(dist, "size-report.json");
try {
	const reportEntry = await lstat(reportPath);
	if (!reportEntry.isFile() || reportEntry.isSymbolicLink() || relative(dist, await realpath(reportPath)) !== "size-report.json")
		throw new Error("Refusing to overwrite a linked size-report output.");
} catch (error) {
	if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
}
await writeFile(reportPath, `${JSON.stringify({
	entry: "web/index.html",
	comparison: "Each renderer-only output is a separate build of the same entry, RollPanel, interaction controller, fixtures, and scenario set. The combined selector output is listed separately.",
	environment: "Raw emitted JS/CSS byte totals and Node gzipSync byte totals; excludes HTML, source maps, and browser/runtime dependencies.",
	builds: Object.fromEntries(groups),
}, null, 2)}\n`, { flag: "w" });
