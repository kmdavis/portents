import assert from "node:assert/strict";
import test from "node:test";

import {
	compareInstalledToLockfile,
	compareInventory,
	compareLockfileInventory,
	parseLockfilePackages,
	validateDispositions,
	validateExpressions,
	validatePolicy,
	validateReview,
	validateGrandfathered,
} from "./check-dependency-licenses.mjs";

const packageManager = "pnpm@10.28.0";
const use = { workspace: "@portents/site", dependencyType: "runtime", direct: true, optional: false, peer: false };
const scope = "@portents/site|runtime|direct|required|non-peer";
const licenseFile = { name: "LICENSE", sha256: "a".repeat(64) };
const known = { name: "example", version: "1.0.0", license: "MIT", licenseFiles: [licenseFile], uses: [use] };
const baseline = (packages, lockfilePackages = ["example@1.0.0"]) => ({
	schemaVersion: 1,
	packageManager,
	packages,
	lockfilePackages,
});
const actual = (packages) => ({ schemaVersion: 1, packageManager, packages });
const review = (overrides = {}) => ({
	schemaVersion: 1,
	releaseBlockers: [],
	reviewedDispositions: [],
	temporaryExceptions: [],
	qualifiedExceptions: [],
	...overrides,
});
const mplPolicy = {
	schemaVersion: 1,
	expressions: [{ expression: "MPL-2.0", riskClass: "weak-copyleft", humanReviewRequired: true, notes: "review" }],
};
const releaseBlocker = (record) => ({
	name: record.name,
	version: record.version,
	license: record.license,
	scopes: [scope],
	status: "release-blocked-unresolved",
	requiredAction: "Review this exact dependency before distribution.",
});
const lockfileFixture = `lockfileVersion: '9.0'
importers:
  packages/cli:
    optionalDependencies:
      example-linux-x64:
        specifier: 1.0.0
        version: 1.0.0
packages:
  example@1.0.0: {}
  example-linux-x64@1.0.0: {}
snapshots: {}
`;

test("accepts an installed platform subset while inventory retains every lockfile identity", () => {
	const platformVariant = { name: "example-linux-x64", version: "1.0.0", license: "MIT", licenseFiles: [], uses: [] };
	assert.deepEqual(compareInventory(actual([known]), baseline([known, platformVariant]), packageManager), []);
	assert.deepEqual(
		compareLockfileInventory(["example@1.0.0", "example-linux-x64@1.0.0"], baseline([known, platformVariant], ["example@1.0.0", "example-linux-x64@1.0.0"])),
		[],
	);
});

test("rejects a lockfile-only optional identity even when that platform package is not installed", () => {
	const keys = parseLockfilePackages(lockfileFixture);
	const errors = compareLockfileInventory(keys, baseline([known]));
	assert.ok(errors.some((error) => error.includes("Uninventoried lockfile package example-linux-x64@1.0.0")));
	assert.deepEqual(compareInstalledToLockfile([known], keys), []);
	assert.ok(compareInstalledToLockfile([known], keys, true).some((error) => error.includes("not installed for inventory refresh")));
});

test("retains peer-qualified lockfile keys while comparing normalized package identities", () => {
	const keys = parseLockfilePackages(`lockfileVersion: '9.0'\npackages:\n  'example@1.0.0(peer@2.0.0)': {}\nsnapshots: {}\n`);
	assert.deepEqual(keys, ["example@1.0.0(peer@2.0.0)"]);
	assert.deepEqual(compareInstalledToLockfile([known], keys), []);
	assert.deepEqual(compareLockfileInventory(keys, baseline([known], keys)), []);
});

test("fails closed on unsupported pnpm lockfile versions and package keys", () => {
	assert.throws(() => parseLockfilePackages("lockfileVersion: '8.0'\npackages: {}\n"), /Unsupported pnpm lockfile version/);
	assert.throws(() => parseLockfilePackages("lockfileVersion: '9.0'\npackages:\n  unsupported: {}\n"), /Unsupported pnpm lockfile package key/);
});

test("rejects a dependency not present in the reviewed inventory", () => {
	const errors = compareInventory(actual([known, { ...known, name: "new-package" }]), baseline([known]), packageManager);
	assert.ok(errors.some((error) => error.includes("Uninventoried dependency new-package@1.0.0")));
});

test("rejects license expression and license-file changes for a known version", () => {
	const changed = { ...known, license: "Apache-2.0", licenseFiles: [{ name: "LICENSE", sha256: "b".repeat(64) }] };
	const errors = compareInventory(actual([changed]), baseline([known]), packageManager);
	assert.ok(errors.some((error) => error.includes("License expression changed for example@1.0.0")));
	assert.ok(errors.some((error) => error.includes("License/notice file hash changed for example@1.0.0")));
});

test("rejects a newly introduced runtime or optional dependency scope", () => {
	const changed = { ...known, uses: [use, { ...use, direct: false, optional: true }] };
	const errors = compareInventory(actual([changed]), baseline([known]), packageManager);
	assert.ok(errors.some((error) => error.includes("New dependency scope for example@1.0.0")));
});

test("rejects newly inventoried review-required dependencies without a disposition", () => {
	const restricted = { ...known, name: "new-restricted", license: "MPL-2.0" };
	validatePolicy(mplPolicy);
	assert.throws(() => validateDispositions([restricted], mplPolicy, review()), /No version- and scope-specific distribution disposition/);
});

test("allows only exact fixed grandfathered blockers for existing unresolved identities", () => {
	const restricted = { ...known, license: "MPL-2.0" };
	const grandfathered = [releaseBlocker(restricted)];
	const restrictedReview = review();
	validatePolicy(mplPolicy);
	validateGrandfathered({ schemaVersion: 1, entries: grandfathered });
	validateReview(restrictedReview, grandfathered);
	validateExpressions([restricted], mplPolicy, restrictedReview);
	assert.doesNotThrow(() => validateDispositions([restricted], mplPolicy, restrictedReview, grandfathered));
	assert.throws(() => validateDispositions([restricted], mplPolicy, restrictedReview, []), /No version- and scope-specific distribution disposition/);
});

test("does not let a refreshed inventory add grandfathered release blockers", () => {
	const existing = { ...known, license: "MPL-2.0" };
	const grandfathered = [releaseBlocker(existing)];
	const added = { ...existing, name: "new-restricted" };
	const candidateReview = review({ releaseBlockers: [releaseBlocker(added)] });
	assert.throws(() => validateReview(candidateReview, grandfathered), /Release blockers must be tracked in grandfathered-dependency-review.json/);
	assert.throws(() => validateDispositions([added], mplPolicy, review(), grandfathered), /No version- and scope-specific distribution disposition/);
});

test("does not allow a qualified exception to replace human review for a known expression", () => {
	const restricted = { ...known, license: "MPL-2.0" };
	const exception = {
		...releaseBlocker(restricted),
		reviewer: "qualified reviewer",
		reviewerQualification: "license review qualification",
		reviewedAt: "2026-11-30",
		rationale: "This exception does not satisfy the human-review requirement.",
	};
	const restrictedReview = review({ qualifiedExceptions: [exception] });
	assert.throws(() => validateDispositions([restricted], mplPolicy, restrictedReview, []), /Qualified exceptions cannot replace a reviewed disposition/);
});

test("rejects expired or impossible temporary exception dates", () => {
	const temporary = {
		...releaseBlocker(known),
		status: "temporary-exception",
		reviewer: "qualified reviewer",
		reviewerQualification: "license review qualification",
		reviewedAt: "2026-11-30",
		expiresAt: "2099-01-01",
		rationale: "Temporary review exception.",
	};
	assert.doesNotThrow(() => validateReview(review({ temporaryExceptions: [temporary] })));
	assert.throws(() => validateReview(review({ temporaryExceptions: [{ ...temporary, expiresAt: "2026-02-31" }] })), /Invalid temporary exception/);
});

test("requires distribution review scopes to match exactly", () => {
	const restricted = { ...known, license: "MPL-2.0" };
	const changed = { ...restricted, uses: [{ ...use, direct: false }] };
	assert.throws(
		() => validateDispositions([changed], mplPolicy, review(), [releaseBlocker(restricted)]),
		/Distribution disposition does not match current license\/scope/,
	);
});

test("validates expression risk classifications and disposition schema", () => {
	assert.throws(
		() => validatePolicy({ ...mplPolicy, expressions: [{ ...mplPolicy.expressions[0], humanReviewRequired: false }] }),
		/Invalid review classification/,
	);
	assert.throws(() => validateReview({ schemaVersion: 1, releaseBlockers: [], reviewedDispositions: [] }), /Invalid distribution review schema/);
});

test("rejects unknown or unlicensed terms without an exact qualified exception", () => {
	const unlicensed = { ...known, license: "UNLICENSED" };
	assert.throws(() => validateExpressions([unlicensed], { schemaVersion: 1, expressions: [] }), /UNLICENSED/);
	const exception = {
		name: unlicensed.name,
		version: unlicensed.version,
		license: unlicensed.license,
		scopes: [scope],
		status: "release-blocked-unresolved",
		reviewer: "qualified reviewer",
		reviewerQualification: "license review qualification",
		reviewedAt: "2026-11-30",
		rationale: "Recorded exception for this exact package; distribution remains blocked.",
	};
	const qualified = review({ qualifiedExceptions: [exception] });
	validateReview(qualified);
	assert.doesNotThrow(() => validateExpressions([unlicensed], { schemaVersion: 1, expressions: [] }, qualified));
	assert.doesNotThrow(() => validateDispositions([unlicensed], { schemaVersion: 1, expressions: [] }, qualified, []));
});
