import assert from "node:assert/strict";
import test from "node:test";

import { compareInventory, validateExpressions } from "./check-dependency-licenses.mjs";

const packageManager = "pnpm@10.28.0";
const use = { workspace: "@portents/site", dependencyType: "runtime", direct: true, optional: false, peer: false };
const licenseFile = { name: "LICENSE", sha256: "a".repeat(64) };
const known = { name: "example", version: "1.0.0", license: "MIT", licenseFiles: [licenseFile], uses: [use] };
const baseline = (packages) => ({ schemaVersion: 1, packageManager, packages });
const actual = (packages) => ({ schemaVersion: 1, packageManager, packages });

test("accepts an installed platform subset of the reviewed inventory", () => {
	const platformVariant = { name: "example-linux-x64", version: "1.0.0", license: "MIT", licenseFiles: [], uses: [] };
	assert.deepEqual(compareInventory(actual([known]), baseline([known, platformVariant]), packageManager), []);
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

test("rejects an unknown license expression until the policy explicitly classifies it", () => {
	assert.throws(() => validateExpressions([{ ...known, license: "UNLICENSED" }], { expressions: [] }), /UNLICENSED/);
});
