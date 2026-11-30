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

import { parseDocument } from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inventoryPath = path.join(root, "licenses", "dependency-inventory.json");
const policyPath = path.join(root, "licenses", "dependency-policy.json");
const reviewPath = path.join(root, "licenses", "distribution-review.json");
const grandfatheredPath = path.join(root, "licenses", "grandfathered-dependency-review.json");
const noticesPath = path.join(root, "licenses", "third-party-notices.txt");
const lockfilePath = path.join(root, "pnpm-lock.yaml");
const lockfileVersion = "9.0";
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

function lockfileIdentity(key) {
	const normalized = key.startsWith("/") ? key.slice(1) : key;
	const separator = normalized.startsWith("@") ? normalized.indexOf("@", normalized.indexOf("/") + 1) : normalized.indexOf("@");
	if (separator <= 0) throw new Error(`Unsupported pnpm lockfile package key: ${key}`);
	const name = normalized.slice(0, separator);
	const version = normalized.slice(separator + 1).split("(", 1)[0];
	if (!name || !version || version.startsWith("npm:")) throw new Error(`Unsupported pnpm lockfile package key: ${key}`);
	return keyOf({ name, version });
}

export function parseLockfilePackages(source) {
	const document = parseDocument(source, { uniqueKeys: true });
	if (document.errors.length) throw new Error(`Invalid pnpm lockfile: ${document.errors[0].message}`);
	const lockfile = document.toJS();
	if (lockfile.lockfileVersion !== lockfileVersion) {
		throw new Error(`Unsupported pnpm lockfile version ${lockfile.lockfileVersion}; expected ${lockfileVersion}`);
	}
	if (!lockfile.packages || typeof lockfile.packages !== "object" || Array.isArray(lockfile.packages)) {
		throw new Error("pnpm lockfile has no packages map");
	}
	const keys = Object.keys(lockfile.packages).sort(compareText);
	for (const key of keys) lockfileIdentity(key);
	return keys;
}

function scopeKey(use) {
	return `${use.workspace}|${use.dependencyType}|${use.direct ? "direct" : "transitive"}|${use.optional ? "optional" : "required"}|${use.peer ? "peer" : "non-peer"}`;
}

const sameStrings = (left, right) => left.length === right.length && left.every((value, index) => value === right[index]);

function usesOf(record) {
	return record.uses.map(scopeKey).sort(compareText);
}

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

const reviewRequiredRiskClasses = new Set(["alternative-requires-review", "copyleft-alternative", "custom-or-uncommon", "weak-copyleft"]);
const knownRiskClasses = new Set([...reviewRequiredRiskClasses, "permissive", "permissive-dedication", "permissive-alternatives"]);
const unlicensedExpressions = new Set(["NOASSERTION", "UNLICENSED"]);
const emptyReview = { schemaVersion: 1, releaseBlockers: [], reviewedDispositions: [], temporaryExceptions: [], qualifiedExceptions: [] };

function isIsoDate(value) {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

export function validatePolicy(policy) {
	if (!policy || policy.schemaVersion !== 1 || !Array.isArray(policy.expressions)) throw new Error("Invalid dependency policy schema");
	const expressions = new Set();
	for (const entry of policy.expressions) {
		if (
			!entry ||
			typeof entry.expression !== "string" ||
			!entry.expression ||
			typeof entry.riskClass !== "string" ||
			typeof entry.humanReviewRequired !== "boolean" ||
			typeof entry.notes !== "string" ||
			expressions.has(entry.expression)
		) {
			throw new Error("Invalid dependency policy expression record");
		}
		if (!knownRiskClasses.has(entry.riskClass) || entry.humanReviewRequired !== reviewRequiredRiskClasses.has(entry.riskClass)) {
			throw new Error(`Invalid review classification for license expression ${entry.expression}`);
		}
		if (unlicensedExpressions.has(entry.expression)) {
			throw new Error(`${entry.expression} requires an exact qualified exception, not an expression allowlist entry`);
		}
		expressions.add(entry.expression);
	}
}

function reviewEntries(review, grandfathered = []) {
	return [
		...grandfathered.map((entry) => ({ ...entry, recordType: "release-blocker" })),
		...review.reviewedDispositions.map((entry) => ({ ...entry, recordType: "reviewed-disposition" })),
		...review.temporaryExceptions.map((entry) => ({ ...entry, recordType: "temporary-exception" })),
		...review.qualifiedExceptions.map((entry) => ({ ...entry, recordType: "qualified-exception" })),
	];
}

export function validateReview(review, grandfathered = []) {
	if (
		!review ||
		review.schemaVersion !== 1 ||
		!Array.isArray(review.releaseBlockers) ||
		!Array.isArray(review.reviewedDispositions) ||
		!Array.isArray(review.temporaryExceptions) ||
		!Array.isArray(review.qualifiedExceptions)
	) {
		throw new Error("Invalid distribution review schema");
	}
	if (review.releaseBlockers.length) throw new Error("Release blockers must be tracked in grandfathered-dependency-review.json");
	const seen = new Set();
	for (const entry of reviewEntries(review, grandfathered)) {
		const id = entry.name && entry.version ? `${entry.name}@${entry.version}` : "";
		if (
			!id ||
			typeof entry.license !== "string" ||
			!Array.isArray(entry.scopes) ||
			entry.scopes.length === 0 ||
			entry.scopes.some((scope) => typeof scope !== "string" || !scope) ||
			new Set(entry.scopes).size !== entry.scopes.length ||
			seen.has(id)
		) {
			throw new Error("Invalid or duplicate distribution review identity/scope");
		}
		seen.add(id);
		if (entry.recordType === "release-blocker") {
			if (entry.status !== "release-blocked-unresolved" || typeof entry.requiredAction !== "string" || !entry.requiredAction.trim()) {
				throw new Error(`Invalid release blocker for ${id}`);
			}
		} else if (entry.recordType === "reviewed-disposition") {
			if (
				entry.status !== "reviewed" ||
				!["allow-with-notices", "exclude-from-distribution"].includes(entry.decision) ||
				typeof entry.reviewer !== "string" ||
				!entry.reviewer.trim() ||
				typeof entry.reviewerQualification !== "string" ||
				!entry.reviewerQualification.trim() ||
				!isIsoDate(entry.reviewedAt) ||
				typeof entry.rationale !== "string" ||
				!entry.rationale.trim()
			) {
				throw new Error(`Invalid reviewed disposition for ${id}`);
			}
		} else if (entry.recordType === "temporary-exception") {
			if (
				entry.status !== "temporary-exception" ||
				typeof entry.reviewer !== "string" ||
				!entry.reviewer.trim() ||
				typeof entry.reviewerQualification !== "string" ||
				!entry.reviewerQualification.trim() ||
				!isIsoDate(entry.expiresAt) ||
				Date.parse(entry.expiresAt) <= Date.now() ||
				typeof entry.rationale !== "string" ||
				!entry.rationale.trim()
			) {
				throw new Error(`Invalid temporary exception for ${id}`);
			}
		} else if (
			entry.status !== "release-blocked-unresolved" ||
			typeof entry.reviewer !== "string" ||
			!entry.reviewer.trim() ||
			typeof entry.reviewerQualification !== "string" ||
			!entry.reviewerQualification.trim() ||
			!isIsoDate(entry.reviewedAt) ||
			typeof entry.rationale !== "string" ||
			!entry.rationale.trim()
		) {
			throw new Error(`Invalid qualified exception for ${id}`);
		}
	}
}

export function validateGrandfathered(grandfathered) {
	if (!grandfathered || grandfathered.schemaVersion !== 1 || !Array.isArray(grandfathered.entries)) {
		throw new Error("Invalid grandfathered dependency review schema");
	}
	validateReview(emptyReview, grandfathered.entries);
}

export function validateExpressions(packages, policy, review = emptyReview) {
	const allowed = policyMap(policy);
	const exceptions = new Map(review.qualifiedExceptions.map((entry) => [keyOf(entry), entry]));
	const unreviewed = packages.filter((record) => {
		if (allowed.has(record.license) && !unlicensedExpressions.has(record.license)) return false;
		const exception = exceptions.get(keyOf(record));
		return !exception || exception.license !== record.license || !sameStrings([...exception.scopes].sort(compareText), usesOf(record));
	});
	if (unreviewed.length) {
		throw new Error(
			`License expressions missing from policy or exact qualified exception: ${unreviewed.map((record) => `${keyOf(record)} (${record.license})`).join(", ")}`,
		);
	}
}

export function validateDispositions(packages, policy, review, grandfathered = []) {
	const allowed = policyMap(policy);
	const entries = reviewEntries(review, grandfathered);
	const dispositions = new Map(entries.map((entry) => [keyOf(entry), entry]));
	const grandfatheredIds = new Set(grandfathered.map(keyOf));
	const packageRecords = new Map(packages.map((record) => [keyOf(record), record]));

	for (const record of packages) {
		const classification = allowed.get(record.license);
		const requiresReview = !classification || classification.humanReviewRequired || unlicensedExpressions.has(record.license);
		if (!requiresReview) continue;

		const identity = keyOf(record);
		const disposition = dispositions.get(identity);
		if (!disposition) throw new Error(`No version- and scope-specific distribution disposition for ${identity} (${record.license})`);
		if (classification?.humanReviewRequired && disposition.recordType === "qualified-exception") {
			throw new Error(`Qualified exceptions cannot replace a reviewed disposition or temporary exception for ${identity}`);
		}
		if (disposition.license !== record.license || !sameStrings([...disposition.scopes].sort(compareText), usesOf(record))) {
			throw new Error(`Distribution disposition does not match current license/scope for ${identity}`);
		}
		if (disposition.recordType === "release-blocker" && !grandfatheredIds.has(identity)) {
			throw new Error(`New unresolved review-required dependency ${identity} needs a reviewed disposition or temporary exception`);
		}
	}

	for (const disposition of entries) {
		const identity = keyOf(disposition);
		const record = packageRecords.get(identity);
		if (!record) throw new Error(`Stale distribution review record for ${identity}; remove or update it after reviewing the dependency graph`);
		if (record.license !== disposition.license || !sameStrings([...disposition.scopes].sort(compareText), usesOf(record))) {
			throw new Error(`Distribution review record does not match inventory version/license/scope for ${identity}`);
		}
	}
}

export function compareLockfileInventory(lockfilePackages, baseline) {
	const errors = [];
	if (!Array.isArray(baseline.lockfilePackages)) {
		errors.push("Inventory has no complete lockfile package-key snapshot; refresh it with all locked packages installed");
		return errors;
	}
	const locked = new Set(lockfilePackages);
	const approved = new Set(baseline.lockfilePackages);
	for (const key of locked) {
		if (!approved.has(key)) errors.push(`Uninventoried lockfile package ${key}`);
	}
	for (const key of approved) {
		if (!locked.has(key)) errors.push(`Stale lockfile inventory entry ${key}`);
	}
	const lockedIdentities = new Set([...locked].map(lockfileIdentity));
	const inventoryIdentities = new Set(baseline.packages.map(keyOf));
	for (const identity of lockedIdentities) {
		if (!inventoryIdentities.has(identity)) errors.push(`Lockfile identity missing from package inventory: ${identity}`);
	}
	for (const identity of inventoryIdentities) {
		if (!lockedIdentities.has(identity)) errors.push(`Package inventory identity absent from lockfile: ${identity}`);
	}
	return errors;
}

export function compareInstalledToLockfile(packages, lockfilePackages, requireComplete = false) {
	const locked = new Set(lockfilePackages.map(lockfileIdentity));
	const installed = new Set(packages.map(keyOf));
	const errors = [];
	for (const identity of installed) {
		if (!locked.has(identity)) errors.push(`Installed dependency absent from pnpm lockfile: ${identity}`);
	}
	if (requireComplete) {
		for (const identity of locked) {
			if (!installed.has(identity)) errors.push(`Locked dependency is not installed for inventory refresh: ${identity}`);
		}
	}
	return errors;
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
	const baseline = readJson(inventoryPath);
	const policy = readJson(policyPath);
	const review = readJson(reviewPath);
	const grandfathered = readJson(grandfatheredPath);
	const lockfilePackages = parseLockfilePackages(readFileSync(lockfilePath, "utf8"));
	const packageManager = readJson(path.join(root, "package.json")).packageManager;

	validatePolicy(policy);
	validateGrandfathered(grandfathered);
	validateReview(review, grandfathered.entries);
	validateExpressions(packages, policy, review);
	const dispositionPackages =
		mode === "--update" ? [...new Map([...baseline.packages, ...packages].map((record) => [keyOf(record), record])).values()] : baseline.packages;
	validateDispositions(dispositionPackages, policy, review, grandfathered.entries);

	const actual = { schemaVersion: 1, packageManager, lockfilePackages, packages };
	const notices = buildSiteNotices(packages, packagePaths);

	if (mode === "--update") {
		if (missingOptional.size) {
			throw new Error(
				`Cannot refresh the complete inventory with ${missingOptional.size} optional package variants absent. Use the all-architecture install instructions in licenses/README.md first.`,
			);
		}
		const lockfileErrors = compareInstalledToLockfile(packages, lockfilePackages, true);
		if (lockfileErrors.length) {
			throw new Error(`Cannot refresh an incomplete lockfile inventory:\n${lockfileErrors.map((error) => `- ${error}`).join("\n")}`);
		}
		writeFileSync(inventoryPath, `${JSON.stringify(actual, null, 2)}\n`);
		writeFileSync(noticesPath, notices);
		console.log(`Updated ${relativePath(inventoryPath)} (${packages.length} package identities) and ${relativePath(noticesPath)}.`);
		return;
	}

	const errors = [
		...compareLockfileInventory(lockfilePackages, baseline),
		...compareInstalledToLockfile(packages, lockfilePackages),
		...compareInventory(actual, baseline, packageManager),
	];
	const currentNotices = readFileSync(noticesPath, "utf8");
	if (currentNotices !== notices) errors.push(`${relativePath(noticesPath)} is stale; review and regenerate it`);
	if (errors.length) {
		console.error(errors.map((error) => `- ${error}`).join("\n"));
		process.exitCode = 1;
		return;
	}

	const blocked = grandfathered.entries.length + review.qualifiedExceptions.length;
	const withoutFiles = baseline.packages.filter((record) => record.licenseFiles.length === 0);
	console.log(
		`Verified ${packages.length} installed dependency identities and ${lockfilePackages.length} lockfile package keys against the ${baseline.packages.length}-entry inventory.`,
	);
	if (blocked)
		console.warn(
			`${blocked} dependency identities remain explicit release blockers or qualified exceptions; see licenses/grandfathered-dependency-review.json and licenses/distribution-review.json. This is not distribution clearance.`,
		);
	if (withoutFiles.length)
		console.warn(
			`${withoutFiles.length} inventoried dependency identities have no root license/notice file; inspect inventory and resolve applicable distribution obligations.`,
		);
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entryPath === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	});
}
