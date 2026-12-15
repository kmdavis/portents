import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const dist = resolve(packageRoot, "dist");
const variants = [
	{ name: "combined selector", relative: "dist", expectsOpenAiCss: true },
	{ name: "portents-react-dom", relative: join("dist", "portents-react-dom"), expectsOpenAiCss: false },
	{ name: "openai-apps-sdk-ui", relative: join("dist", "openai-apps-sdk-ui"), expectsOpenAiCss: true },
	{ name: "neutral-react", relative: join("dist", "neutral-react"), expectsOpenAiCss: false },
];

function assertContained(root, path, expectedRelative) {
	const absolute = resolve(path);
	const part = relative(root, absolute);
	if (part !== expectedRelative || isAbsolute(part) || part === ".." || part.startsWith(`..${sep}`))
		throw new Error(`Refusing to read a path outside the renderer experiment: ${path}`);
	return absolute;
}
async function requireDirectory(root, path, expectedRelative) {
	const absolute = assertContained(root, path, expectedRelative);
	const entry = await lstat(absolute);
	if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`Expected a real output directory: ${absolute}`);
	const actualRelative = relative(root, await realpath(absolute));
	if (actualRelative !== expectedRelative) throw new Error(`Resolved output directory escapes the experiment: ${absolute}`);
	return absolute;
}
async function requireFile(root, path, expectedRelative) {
	const absolute = assertContained(root, path, expectedRelative);
	const entry = await lstat(absolute);
	if (!entry.isFile() || entry.isSymbolicLink()) throw new Error(`Expected a regular output file: ${absolute}`);
	if (relative(root, await realpath(absolute)) !== expectedRelative) throw new Error(`Resolved output file escapes the experiment: ${absolute}`);
	return absolute;
}
async function auditBuild({ name, relative: outputRelative, expectsOpenAiCss }) {
	const output = await requireDirectory(packageRoot, resolve(packageRoot, outputRelative), outputRelative);
	const indexPath = await requireFile(output, join(output, "index.html"), "index.html");
	const html = await readFile(indexPath, "utf8");
	const csp = html.split('http-equiv="Content-Security-Policy"')[1]?.split('content="')[1]?.split('"')[0];
	const directives = new Map((csp ?? "").split(";").map((part) => {
		const [name, ...sources] = part.trim().split(" ");
		return [name, sources.join(" ")];
	}));
	const requiredCsp = {
		"default-src": "'self'", "script-src": "'self'", "style-src": "'self'",
		"img-src": "'self' data:", "font-src": "'self' data:", "connect-src": "'none'",
		"object-src": "'none'", "frame-src": "'none'", "base-uri": "'none'", "form-action": "'self'",
	};
	if (Object.entries(requiredCsp).some(([directive, sources]) => directives.get(directive) !== sources))
		throw new Error(`${name} has missing or broadened offline CSP directives.`);
	const assetsDir = await requireDirectory(output, join(output, "assets"), "assets");
	const files = await readdir(assetsDir);
	const cssFiles = files.filter((file) => file.endsWith(".css"));
	if (cssFiles.length === 0) throw new Error(`${name} has no compiled CSS; its renderer styles are missing.`);
	const css = (await Promise.all(cssFiles.map(async (file) => {
		const path = join(assetsDir, file);
		return readFile(await requireFile(output, path, join("assets", file)), "utf8");
	}))).join("\n");
	const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
	const resourceReferences = [];
	for (const match of cssWithoutComments.matchAll(/url\(\s*([^)]*?)\s*\)/gi))
		resourceReferences.push(match[1].trim().replace(/^["']|["']$/g, ""));
	for (const match of cssWithoutComments.matchAll(/@import\s+(?:"([^"]+)"|'([^']+)')/gi))
		resourceReferences.push((match[1] ?? match[2] ?? "").trim());
	const remoteRefs = resourceReferences.filter((url) => /^https?:\/\//i.test(url));
	const disallowed = remoteRefs.filter((url) => !url.startsWith("https://cdn.openai.com/common/fonts/katex/"));
	if (disallowed.length) throw new Error(`${name} has unreviewed external CSS resources: ${disallowed.join(", ")}`);
	if (expectsOpenAiCss && remoteRefs.length === 0)
		throw new Error(`${name} lacks the pinned OpenAI CSS references; update this review before assuming offline behavior.`);
	if (!expectsOpenAiCss && remoteRefs.length > 0)
		throw new Error(`${name} unexpectedly bundles OpenAI stylesheet dependencies.`);
	console.log(`${name}: ${cssFiles.length} CSS asset(s), ${remoteRefs.length} remote KaTeX font references; CSP permits no external font origin.`);
}
const distEntry = await lstat(dist);
if (!distEntry.isDirectory() || distEntry.isSymbolicLink() || relative(packageRoot, await realpath(dist)) !== "dist")
	throw new Error("Build output must be a real directory contained in the experiment package.");
for (const variant of variants) await auditBuild(variant);
console.log("Offline limitation: the combined and OpenAI-only bundles block KaTeX's CDN fonts; math glyph fidelity is unavailable, and this surface does not render KaTeX content.");
