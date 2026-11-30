import assert from "node:assert/strict";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_HOME_DIRNAME, HOME_ENV_VAR, portentsHome } from "./home.ts";

describe("portentsHome", () => {
	it("defaults to ~/.portents", () => {
		assert.equal(portentsHome({}), join(homedir(), ".portents"));
		assert.equal(DEFAULT_HOME_DIRNAME, ".portents");
	});

	it("honours PORTENTS_HOME", () => {
		const configured = join(tmpdir(), "portents-test");
		assert.equal(portentsHome({ [HOME_ENV_VAR]: configured }), resolve(configured));
	});

	it("resolves a relative override to an absolute path", () => {
		const relative = portentsHome({ [HOME_ENV_VAR]: "./data" });
		assert.equal(relative, resolve("./data"));
		assert.ok(isAbsolute(relative));
	});

	it("ignores a blank override", () => {
		assert.equal(portentsHome({ [HOME_ENV_VAR]: "   " }), join(homedir(), ".portents"));
	});

	it("has no fallback to the prototype's ~/dnd", () => {
		// A deliberate break. One existing user, one mv, no shim to maintain.
		assert.notEqual(portentsHome({}), join(homedir(), "dnd"));
	});
});
