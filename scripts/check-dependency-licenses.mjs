#!/usr/bin/env node
/**
 * Snapshot and check the external dependency/license graph reported by pnpm.
 * Package metadata supplies SPDX expressions; root LICENSE/NOTICE/COPYING files
 * are hashed so changes require an intentional inventory review.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inventoryPath = path.join(root, "licenses", "dependency-inventory.json");
const policyPath = path.join(root, "licenses", "dependency-policy.json");
const noticesPath = path.join(root, "licenses", "third-party-notices.txt");
const licenseFileName = /^(?:LICENSE|LICENCE|COPYING|NOTICE)(?:$|[._ -])/i;
const rootDependencyTypes = {
	dependencies: "runtime",
	devDependencies: "dev",
	optionalDependencies: "optional",
	peerDependencies: "peer",
};
const nestedDependencyFields = ["dependencies", "optionalDependencies", "peerDependencies"];

const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const readJson = (filename) => JSON.parse(readFileSync(filename, "utf8"));
const keyOf = ({ name, version }) => `${name}@${version}`;
const relativePath = (filename) => path.relative(root, filename).split(path.sep).join("/");

function isWorkspacePath(packagePath) {
	const relative = relativePath(packagePath);
	return relative === "." || relative.startsWith("packages/") || relative.startsWith("site/") || relative.startsWith("manual/");
}

function licenseExpression(manifest) {
	if (typeof manifest.license === "string" && manifest.license.trim()) return manifest.license.trim();
	if (typeof manifest.license?.type === "string" && manifest.license.type.trim()) return manifest.license.type.trim();
	if (Array.isArray(manifest.licenses) && manifest.licenses.every((item) => typeof item?.type === "string")) {
		return manifest.licenses
			.map((item) => item.type.trim())
			.filter(Boolean)
			.join(" OR ");
	}
	return "NOASSERTION";
}

function readLicenseFiles(packagePath) {
	return readdirSync(packagePath, { withFileTypes: true })
		.filter((entry) => entry.isFile() && licenseFileName.test(entry.name))
		.map((entry) => {
			const bytes = readFileSync(path.join(packagePath, entry.name));
			return {
				name: entry.name,
				sha256: createHash("sha256").update(bytes).digest("hex"),
				text: new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n?/g, "\n"),
			};
		})
		.sort((left, right) => compareText(left.name, right.name));
}

function collectDependencies(tree) {
	const records = new Map();
	const packagePaths = new Map();
	const missingOptional = new Set();

	function visit(dependencies, context, ancestors) {
		for (const [declaredName, node] of Object.entries(dependencies ?? {})) {
			const packagePath = typeof node.path === "string" ? node.path : "";
			const packageJsonPath = packagePath ? path.join(packagePath, "package.json") : "";
			const optional =
				context.optional || context.field === "optionalDependencies" || context.parentManifest?.optionalDependencies?.[declaredName] !== undefined;
			const peer = context.field === "peerDependencies" || context.parentManifest?.peerDependencies?.[declaredName] !== undefined;

			if (!packageJsonPath || !existsSync(packageJsonPath)) {
				if (optional || peer) {
					missingOptional.add(`${declaredName}@${node.version ?? "unknown"}`);
					continue;
				}
				throw new Error(`pnpm listed a required dependency without an installed package manifest: ${declaredName} (${context.workspace})`);
			}

			const manifest = readJson(packageJsonPath);
			const name = manifest.name ?? declaredName;
			const version = manifest.version ?? node.version;
			if (!name || !version || (node.version && !node.version.startsWith("link:") && node.version !== version)) {
				throw new Error(`pnpm tree and installed package metadata disagree for ${declaredName} at ${packagePath}`);
			}

			const identity = { name, version };
			const identityKey = keyOf(identity);
			const branch = {
				workspace: context.workspace,
				dependencyType: context.dependencyType,
				direct: context.direct,
				optional,
				peer,
			};

			if (!isWorkspacePath(packagePath)) {
				const files = readLicenseFiles(packagePath).map(({ name: fileName, sha256 }) => ({ name: fileName, sha256 }));
				const license = licenseExpression(manifest);
				const existing = records.get(identityKey);
				if (existing && (existing.license !== license || JSON.stringify(existing.licenseFiles) !== JSON.stringify(files))) {
					throw new Error(`Conflicting license metadata or notice files found for ${identityKey}`);
				}
				const record = existing ?? { ...identity, license, licenseFiles: files, uses: new Map() };
				record.uses.set(JSON.stringify(branch), branch);
				records.set(identityKey, record);
				packagePaths.set(identityKey, packagePath);
			}

			if (ancestors.has(identityKey)) continue;
			const nextAncestors = new Set(ancestors);
			nextAncestors.add(identityKey);
			for (const field of nestedDependencyFields) {
				visit(
					node[field],
					{
						workspace: context.workspace,
						dependencyType: context.dependencyType,
						direct: false,
						optional,
						field,
						parentManifest: manifest,
					},
					nextAncestors,
				);
			}
		}
	}

	for (const importer of tree) {
		if (!importer.path || !existsSync(path.join(importer.path, "package.json"))) continue;
		const workspace = importer.name ?? relativePath(importer.path);
		const manifest = readJson(path.join(importer.path, "package.json"));
		for (const [field, dependencyType] of Object.entries(rootDependencyTypes)) {
			visit(
				importer[field],
				{
					workspace,
					dependencyType,
					direct: true,
					optional: field === "optionalDependencies",
					peer: field === "peerDependencies",
					field,
					parentManifest: manifest,
				},
				new Set(),
			);
		}
	}

	const packages = [...records.values()]
		.map((record) => ({
			...record,
			uses: [...record.uses.values()].sort((left, right) => compareText(JSON.stringify(left), JSON.stringify(right))),
		}))
		.sort((left, right) => compareText(left.name, right.name) || compareText(left.version, right.version));

	return { packages, packagePaths, missingOptional };
}

function buildSiteNotices(packages, packagePaths) {
	const sitePackages = packages.filter((record) => record.uses.some((use) => use.workspace === "@portents/site" && use.dependencyType === "runtime"));
	const sections = [
		"PORTENTS WEBSITE — THIRD-PARTY DEPENDENCY NOTICES",
		"",
		"Generated from the pinned pnpm dependency graph. SPDX expressions and file hashes record package metadata; they are not legal approval or a compliance guarantee.",
		"The inventory is intentionally conservative: it lists the site's declared runtime dependency closure, which may include packages tree-shaken from the browser bundle.",
		"",
	];

	for (const record of sitePackages) {
		const packagePath = packagePaths.get(keyOf(record));
		const files = packagePath ? readLicenseFiles(packagePath) : [];
		sections.push("=".repeat(78));
		sections.push(`${record.name}@${record.version}`);
		sections.push(`Declared SPDX expression: ${record.license}`);
		sections.push(
			`Used by: ${record.uses
				.filter((use) => use.workspace === "@portents/site" && use.dependencyType === "runtime")
				.map((use) => `${use.direct ? "direct" : "transitive"}${use.optional ? ", optional" : ""}`)
				.join("; ")}`,
		);
		if (files.length === 0) {
			sections.push(
				"No root LICENSE/LICENCE/COPYING/NOTICE file was present in the installed package; review upstream notice obligations before distribution.",
			);
			sections.push(`SPDX reference: https://spdx.org/licenses/${encodeURIComponent(record.license)}.html`);
		} else {
			for (const file of files) {
				sections.push(`--- ${file.name} (SHA-256 ${file.sha256}) ---`);
				sections.push(file.text.replace(/\n+$/, ""));
			}
		}
		sections.push("");
	}
	return `${sections.join("\n").replace(/\n+$/, "")}\n`;
}

function policyMap(policy) {
	return new Map(policy.expressions.map((entry) => [entry.expression, entry]));
}

export function validateExpressions(packages, policy) {
	const allowed = policyMap(policy);
	const unknown = [...new Set(packages.map((record) => record.license).filter((expression) => !allowed.has(expression)))].sort(compareText);
	if (unknown.length) throw new Error(`License expressions missing from licenses/dependency-policy.json: ${unknown.join(", ")}`);
}

export function compareInventory(actual, baseline, packageManager) {
	const errors = [];
	if (baseline.schemaVersion !== 1) errors.push(`Unsupported inventory schema version: ${baseline.schemaVersion}`);
	if (baseline.packageManager !== packageManager)
		errors.push(`Inventory package manager ${baseline.packageManager} does not match workspace ${packageManager}; refresh the inventory`);
	const approved = new Map(baseline.packages.map((record) => [keyOf(record), record]));

	for (const current of actual.packages) {
		const identity = keyOf(current);
		const known = approved.get(identity);
		if (!known) {
			errors.push(`Uninventoried dependency ${identity} (${current.license}); review it and update the inventory`);
			continue;
		}
		if (known.license !== current.license) errors.push(`License expression changed for ${identity}: ${known.license} → ${current.license}`);
		if (JSON.stringify(known.licenseFiles) !== JSON.stringify(current.licenseFiles)) errors.push(`License/notice file hash changed for ${identity}`);
		const knownUses = new Set(known.uses.map((use) => JSON.stringify(use)));
		for (const use of current.uses) {
			if (!knownUses.has(JSON.stringify(use))) errors.push(`New dependency scope for ${identity}: ${JSON.stringify(use)}`);
		}
	}
	return errors;
}

function readStdin() {
	return new Promise((resolve, reject) => {
		let input = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => (input += chunk));
		process.stdin.on("end", () => resolve(input));
		process.stdin.on("error", reject);
	});
}

async function main() {
	const mode = process.argv[2];
	if (mode !== "--check" && mode !== "--update")
		throw new Error("Usage: pnpm list -r --depth Infinity --json | node scripts/check-dependency-licenses.mjs --check|--update");

	const tree = JSON.parse(await readStdin());
	const { packages, packagePaths, missingOptional } = collectDependencies(tree);
	const policy = readJson(policyPath);
	validateExpressions(packages, policy);
	const packageManager = readJson(path.join(root, "package.json")).packageManager;
	const actual = { schemaVersion: 1, packageManager, packages };
	const notices = buildSiteNotices(packages, packagePaths);

	if (mode === "--update") {
		if (missingOptional.size) {
			throw new Error(
				`Cannot refresh the complete inventory with ${missingOptional.size} optional package variants absent. Use the all-architecture install instructions in licenses/README.md first.`,
			);
		}
		writeFileSync(inventoryPath, `${JSON.stringify(actual, null, 2)}\n`);
		writeFileSync(noticesPath, notices);
		console.log(`Updated ${relativePath(inventoryPath)} (${packages.length} package identities) and ${relativePath(noticesPath)}.`);
		return;
	}

	const baseline = readJson(inventoryPath);
	const errors = compareInventory(actual, baseline, packageManager);
	const currentNotices = readFileSync(noticesPath, "utf8");
	if (currentNotices !== notices) errors.push(`${relativePath(noticesPath)} is stale; review and regenerate it`);
	if (errors.length) {
		console.error(errors.map((error) => `- ${error}`).join("\n"));
		process.exitCode = 1;
		return;
	}

	const review = packages.filter((record) => policyMap(policy).get(record.license).humanReviewRequired);
	const withoutFiles = packages.filter((record) => record.licenseFiles.length === 0);
	console.log(`Verified ${packages.length} installed dependency identities against the ${baseline.packages.length}-entry inventory.`);
	if (review.length) console.warn(`Human license review remains required for ${review.map(keyOf).join(", ")} (see licenses/README.md).`);
	if (withoutFiles.length)
		console.warn(
			`${withoutFiles.length} installed dependency identities have no root license/notice file; inspect inventory and review distribution obligations.`,
		);
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entryPath === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	});
}
