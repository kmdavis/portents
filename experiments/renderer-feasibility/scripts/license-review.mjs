import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const store = join(root, "node_modules", ".pnpm");
const allowed = new Set(["MIT", "Apache-2.0", "ISC", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "CC0-1.0", "BlueOak-1.0.0"]);
const directExpected = new Map([
	["@earendil-works/pi-tui", ["1.8.0", "MIT"]],
	["@openai/apps-sdk-ui", ["0.2.2", "MIT"]],
	["@tailwindcss/vite", ["4.1.17", "MIT"]],
	["react", ["19.2.0", "MIT"]],
	["react-dom", ["19.2.0", "MIT"]],
	["tailwindcss", ["4.1.17", "MIT"]],
	["@playwright/test", ["1.66.0", "Apache-2.0"]],
	["vite", ["6.4.4", "MIT"]],
]);
async function packageDirectories(directory, depth = 0) {
	if (depth > 5) return [];
	const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
	const output = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const path = join(directory, entry.name);
		if (entry.name === "node_modules") {
			for (const pkg of await readdir(path, { withFileTypes: true }).catch(() => [])) {
				if (pkg.name.startsWith("@")) {
					for (const nested of await readdir(join(path, pkg.name), { withFileTypes: true }).catch(() => []))
						if (nested.isDirectory()) output.push(join(path, pkg.name, nested.name));
				} else if (pkg.isDirectory()) output.push(join(path, pkg.name));
			}
		} else if (entry.name !== ".bin") output.push(...await packageDirectories(path, depth + 1));
	}
	return output;
}
const packages = new Map();
for (const path of await packageDirectories(store)) {
	const manifest = await readFile(join(path, "package.json"), "utf8").then(JSON.parse).catch(() => undefined);
	if (manifest?.name && manifest?.version) packages.set(`${manifest.name}@${manifest.version}`, manifest);
}
if (packages.size === 0) throw new Error("Isolated dependencies are not installed; run pnpm install in this experiment first.");
for (const [name, [version, license]] of directExpected) {
	if (!packages.has(`${name}@${version}`)) throw new Error(`Expected direct package ${name}@${version} not found in the isolated lock install.`);
	const manifest = packages.get(`${name}@${version}`);
	if (manifest.license !== license) throw new Error(`${name}@${version} license drift: expected ${license}, got ${JSON.stringify(manifest.license)}.`);
}
const problems = [];
for (const manifest of packages.values()) {
	const raw = manifest.license;
	if (typeof raw !== "string") { problems.push(`${manifest.name}@${manifest.version}: missing/non-string license`); continue; }
	const identifiers = raw.split(/\s+(?:OR|AND)\s+|\s*\|\|\s*|\s*&\s*/).map((part) => part.trim().replace(/[()]/g, ""));
	if (identifiers.some((part) => !allowed.has(part))) problems.push(`${manifest.name}@${manifest.version}: ${raw}`);
}
if (problems.length) throw new Error(`Review non-approved or unclassified package licenses:\n${problems.join("\n")}`);
console.log(`License review: ${packages.size} installed package manifests checked; all declared licenses are in the reviewed permissive allowlist.`);
console.log("Direct dependencies: @earendil-works/pi-tui 1.8.0 (MIT), @openai/apps-sdk-ui 0.2.2 (MIT), @tailwindcss/vite 4.1.17 (MIT), React/React DOM 19.2.0 (MIT), Tailwind CSS 4.1.17 (MIT), Playwright 1.66.0 (Apache-2.0), Vite 6.4.4 (MIT).");
