import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { analyzePackageBoundaries } from "./check-package-boundaries.mjs";

const roots = [];
afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const fixture = (files) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "portents-boundaries-"));
	roots.push(root);
	for (const [name, contents] of Object.entries(files)) {
		const file = path.join(root, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, contents);
	}
	return root;
};
const manifest = (name, sections = {}) =>
	JSON.stringify({
		name,
		version: "0.0.0",
		exports:
			name === "@portents/client"
				? { "./node": "./src/node.ts" }
				: name === "@portents/server"
					? { "./runtime": "./src/runtime.ts" }
					: name === "@portents/setting-greywater"
						? { "./maps/*": "./src/maps/*.ts" }
						: {},
		...sections,
	});
const base = {
	"packages/client/package.json": manifest("@portents/client", {
		peerDependencies: { "@portents/core": "workspace:*" },
		devDependencies: { "@portents/core": "workspace:*" },
	}),
	"packages/ui/package.json": manifest("@portents/ui", {
		peerDependencies: { "@portents/client": "workspace:*", "@portents/core": "workspace:*" },
		devDependencies: { "@portents/client": "workspace:*", "@portents/core": "workspace:*" },
	}),
	"packages/core/package.json": manifest("@portents/core"),
	"packages/content/package.json": manifest("@portents/content", { dependencies: { "@portents/setting-greywater": "workspace:*" } }),
	"packages/setting-greywater/package.json": manifest("@portents/setting-greywater"),
	"packages/engine/package.json": manifest("@portents/engine", {
		peerDependencies: { "@portents/client": "workspace:*" },
		devDependencies: { "@portents/client": "workspace:*" },
	}),
	"packages/mcp/package.json": manifest("@portents/mcp", {
		dependencies: { "@portents/client": "workspace:*" },
	}),
	"packages/server/package.json": manifest("@portents/server", {
		dependencies: { "@portents/engine": "workspace:*", "@portents/mcp": "workspace:*" },
	}),
};
const check = (files) => analyzePackageBoundaries(fixture({ ...base, ...files }));

test("keeps the shared UI package browser-safe and limited to client/core", () => {
	const errors = check({
		"packages/ui/package.json": manifest("@portents/ui", {
			dependencies: { "@portents/server": "workspace:*" },
		}),
		"packages/ui/src/index.ts": 'import "@portents/mcp";',
	});
	assert.ok(errors.some((error) => error.includes("@portents/ui") && error.includes("@portents/server")));
	assert.ok(errors.some((error) => error.includes("@portents/ui") && error.includes("@portents/mcp")));
});

test("keeps React imports confined to the browser-specific UI subpath", () => {
	const errors = check({
		"packages/ui/src/index.ts": 'import { createElement } from "react";',
	});
	assert.ok(errors.some((error) => error.includes("@portents/ui") && error.includes("outside the ./react subpath")));

	const exportedReactEntryErrors = check({
		"packages/ui/src/react.tsx": 'import { createElement } from "react";',
	});
	assert.ok(!exportedReactEntryErrors.some((error) => error.includes("outside the ./react subpath")));
});

test("rejects forbidden workspace manifest coupling", () => {
	const errors = check({
		"packages/client/package.json": manifest("@portents/client", { dependencies: { "@portents/core": "workspace:*", "@portents/server": "workspace:*" } }),
	});
	assert.ok(errors.some((error) => error.includes("@portents/client") && error.includes("@portents/server")));
});

test("rejects static and literal dynamic forbidden package imports", () => {
	const errors = check({
		"packages/client/src/a.ts": 'import { x } from "@portents/engine/session";\n',
		"packages/client/src/b.ts": 'void import("@portents/server/runtime");\nvoid import(`@portents/engine`);\n',
	});
	assert.ok(errors.some((error) => error.includes("imports forbidden @portents/engine/session")));
	assert.ok(errors.some((error) => error.includes("imports forbidden @portents/server/runtime")));
	assert.ok(errors.some((error) => error.includes("imports forbidden @portents/engine")));
});

test("detects source cycles and statically known require edges", () => {
	const errors = check({
		"packages/client/src/a.ts": 'const engine = require("@portents/engine");\n',
		"packages/engine/src/a.ts": 'import "@portents/client/protocol";\nimport "@portents/client/node";\n',
	});
	assert.ok(errors.some((error) => error.includes("Workspace dependency cycle")));
	assert.ok(errors.some((error) => error.includes("reaches Node-only package entry") && error.includes("@portents/client/node")));
});

test("rejects production imports satisfied only by a development dependency", () => {
	const errors = check({
		"packages/engine/package.json": manifest("@portents/engine", { devDependencies: { "@portents/client": "workspace:*" } }),
		"packages/engine/src/run.ts": 'import "@portents/client";\n',
	});
	assert.ok(errors.some((error) => error.includes("runtime import @portents/client lacks a matching manifest dependency")));
});

test("accepts Node subpath and test-only host/server imports", () => {
	const errors = check({
		"packages/cli/package.json": manifest("@portents/cli", {
			dependencies: { "@portents/client": "workspace:*" },
			devDependencies: { "@portents/server": "workspace:*" },
		}),
		"packages/cli/src/config.ts": 'import "@portents/client/node";\n',
		"packages/cli/src/integration.test.ts": 'import "@portents/server/runtime";\n',
	});
	assert.deepEqual(errors, []);
});
test("rejects a test-only import placed in production dependencies", () => {
	const errors = check({
		"packages/cli/package.json": manifest("@portents/cli", { dependencies: { "@portents/server": "workspace:*" } }),
		"packages/cli/src/integration.test.ts": 'import "@portents/server/runtime";\n',
	});
	assert.ok(errors.some((error) => error.includes("test-only @portents/server in dependencies")));
});

test("rejects relative source imports that cross into another workspace package", () => {
	const errors = check({
		"packages/engine/src/bypass.ts": 'export * from "../../client/src/protocol.ts";\n',
	});
	assert.ok(errors.some((error) => error.includes("crosses workspace boundary with relative import")));
});
test("matches export wildcards while rejecting unavailable package subpaths", () => {
	const errors = check({
		"packages/content/src/maps.ts": 'import "@portents/setting-greywater/maps/ruins";\nimport "@portents/setting-greywater/private";\n',
	});
	assert.ok(!errors.some((error) => error.includes("unexported @portents/setting-greywater/maps/ruins")));
	assert.ok(errors.some((error) => error.includes("unexported @portents/setting-greywater/private")));
});
test("rejects a workspace package without an explicit graph policy", () => {
	const errors = check({
		"packages/unreviewed/package.json": manifest("@portents/unreviewed"),
	});
	assert.ok(errors.some((error) => error.includes("Unlisted workspace package @portents/unreviewed")));
});
test("keeps the MCP adapter isolated and server-only", () => {
	const errors = check({
		"packages/mcp/package.json": manifest("@portents/mcp", {
			dependencies: {
				"@portents/client": "workspace:*",
				"@portents/server": "workspace:*",
				"@portents/engine": "workspace:*",
				"@modelcontextprotocol/server": "2.5.0",
				"better-sqlite3": "^13.2.0",
			},
		}),
		"packages/mcp/src/index.ts":
			'import "@portents/server";\nimport "@portents/engine";\nimport "@portents/identity";\nimport "@portents/content";\nimport "better-sqlite3";\nimport "@modelcontextprotocol/server";\n',
		"packages/server/src/mcp.ts": 'import "@portents/mcp";\n',
		"packages/client/src/mcp.ts": 'import "@portents/mcp";\nimport "@modelcontextprotocol/server";\n',
	});
	assert.ok(errors.some((error) => error.includes("@portents/mcp must not depend on @portents/server")));
	assert.ok(errors.some((error) => error.includes("@portents/mcp must not depend on @portents/engine")));
	assert.ok(errors.some((error) => error.includes("@portents/mcp") && error.includes("imports forbidden @portents/identity")));
	assert.ok(errors.some((error) => error.includes("@portents/mcp") && error.includes("imports forbidden @portents/content")));
	assert.ok(errors.some((error) => error.includes("@portents/client") && error.includes("forbidden @portents/mcp")));
	assert.ok(errors.some((error) => error.includes("@portents/mcp must not declare browser-incompatible better-sqlite3 in dependencies")));
	assert.ok(errors.some((error) => error.includes("@portents/mcp") && error.includes("imports browser-incompatible better-sqlite3")));
	assert.ok(!errors.some((error) => error.includes("@portents/server/src/mcp.ts") && error.includes("forbidden @portents/mcp")));
	assert.ok(errors.some((error) => error.includes("@portents/client") && error.includes("browser-incompatible @modelcontextprotocol/server")));
	assert.ok(!errors.some((error) => error.includes("@portents/mcp") && error.includes("browser-incompatible @modelcontextprotocol/server")));
});
test("rejects browser-incompatible runtime dependencies in every manifest category and through npm aliases", () => {
	const errors = check({
		"packages/core/package.json": manifest("@portents/core", {
			optionalDependencies: { "better-sqlite3": "^12.2.0" },
		}),
		"packages/client/package.json": manifest("@portents/client", {
			peerDependencies: { "native-sqlite": "npm:better-sqlite3@^12.2.0" },
			devDependencies: { "@portents/core": "workspace:*" },
		}),
		"packages/engine/package.json": manifest("@portents/engine", {
			dependencies: { "local-server": "npm:@portents/server@workspace:*", "@hono/node-server": "^1.0.0" },
		}),
		"packages/pi/package.json": manifest("@portents/pi", {
			dependencies: { "better-sqlite3": "^12.2.0" },
			devDependencies: { "@portents/server": "workspace:*" },
		}),
	});
	assert.ok(errors.some((error) => error.includes("browser-incompatible better-sqlite3 in optionalDependencies")));
	assert.ok(errors.some((error) => error.includes("browser-incompatible better-sqlite3 in peerDependencies")));
	assert.ok(errors.some((error) => error.includes("browser-incompatible @portents/server in dependencies")));
	assert.ok(errors.some((error) => error.includes("browser-incompatible @hono/node-server in dependencies")));
	assert.ok(errors.some((error) => error.includes("@portents/pi must not declare browser-incompatible better-sqlite3 in dependencies")));
	assert.ok(!errors.some((error) => error.includes("@portents/pi must not declare browser-incompatible @portents/server in devDependencies")));
});

test("rejects browser-facing imports of native and server runtime packages", () => {
	const errors = check({
		"packages/client/src/native.ts": 'import Database from "better-sqlite3";\nimport "fs";\n',
		"packages/core/src/native.ts": 'import "node:sqlite";\n',
		"packages/engine/src/server.ts": 'import "@portents/server/runtime";\nimport "@hono/node-server";\n',
	});
	assert.ok(errors.some((error) => error.includes("imports browser-incompatible better-sqlite3")));
	assert.ok(errors.some((error) => error.includes("imports Node builtin fs")));
	assert.ok(errors.some((error) => error.includes("imports Node builtin node:sqlite")));
	assert.ok(errors.some((error) => error.includes("imports browser-incompatible @portents/server/runtime")));
	assert.ok(errors.some((error) => error.includes("imports browser-incompatible @hono/node-server")));
});

test("rejects client self and relative imports that reach its Node-only entry", () => {
	const errors = check({
		"packages/client/src/browser.ts": 'import "@portents/client/node";\nimport "./node.ts";\n',
	});
	assert.ok(errors.filter((error) => error.includes("reaches Node-only package entry") && error.includes("@portents/client/node")).length === 1);
	assert.ok(errors.some((error) => error.includes("reaches Node-only package entry") && error.includes("./node.ts")));
});
test("allows the server-only identity package to import Node crypto", () => {
	const errors = check({
		"packages/identity/package.json": manifest("@portents/identity"),
		"packages/identity/src/index.ts": 'import { createHash } from "node:crypto";\n',
	});
	assert.ok(!errors.some((error) => error.includes("Node builtin node:crypto")));
});
