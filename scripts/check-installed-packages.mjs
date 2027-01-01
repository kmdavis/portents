#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { builtinModules, createRequire } from "node:module";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temp = await mkdtemp(join(tmpdir(), "portents-installed-packages-"));
const pnpm = await findPnpmCommand();
async function findPnpmCommand() {
	if (process.platform !== "win32") return "pnpm";
	if (process.env.PNPM_HOME) {
		// Prefer the active pnpm/action-setup shim over stale PATH wrappers.
		for (const executable of [join(process.env.PNPM_HOME, "bin", "pnpm.cmd"), join(process.env.PNPM_HOME, "pnpm.cmd")]) {
			try {
				await access(executable);
				return executable;
			} catch {}
		}
	}
	return "pnpm.cmd";
}
const cleanEnv = {
	PATH: process.env.PATH,
	...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
	...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
	...(process.env.PNPM_HOME ? { PNPM_HOME: process.env.PNPM_HOME } : {}),
	HOME: temp,
	USERPROFILE: temp,
	APPDATA: temp,
	LOCALAPPDATA: temp,
	TEMP: temp,
	TMP: temp,
	PORTENTS_DATA_DIR: join(temp, "portents-data"),
};
function invoke(command, args, cwd, env, stdio) {
	const options = { cwd, env, encoding: "utf8", stdio, windowsHide: true };
	if (process.platform !== "win32") return spawnSync(command, args, options);
	const quote = (value) => {
		const text = String(value);
		return /[\s"&()^|<>]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
	};
	const commandText = /\s/.test(command) ? quote(command) : command;
	const line = [commandText, ...args.map(quote)].join(" ");
	return spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...options, windowsVerbatimArguments: true });
}
function capture(command, args, cwd, env = cleanEnv) {
	const result = invoke(command, args, cwd, env, "pipe");
	if (result.error) throw result.error;
	return result;
}
function runAsync(command, args, cwd, env = cleanEnv, stdio = "inherit") {
	return new Promise((resolve, reject) => {
		let executable = command;
		let spawnArgs = args;
		let options = { cwd, env, windowsHide: true, stdio };
		if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
			const quote = (value) => `"${String(value).replaceAll('"', '""')}"`;
			executable = process.env.ComSpec ?? "cmd.exe";
			spawnArgs = ["/d", "/s", "/c", `"${[command, ...args].map(quote).join(" ")}"`];
			options = { ...options, windowsVerbatimArguments: true };
		}
		const child = spawn(executable, spawnArgs, options);
		child.once("error", reject);
		child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(" ")} failed with status ${code}`))));
	});
}
async function stopChild(child) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	await new Promise((resolve) => {
		const timeout = setTimeout(() => child.kill(), 10_000);
		child.once("close", () => {
			clearTimeout(timeout);
			resolve();
		});
		if (child.connected) child.send("stop");
		else child.kill();
	});
}
async function pack(directory, destination, name) {
	await runAsync(pnpm, ["pack", "--pack-destination", destination], directory);
	const file = (await readdir(destination)).find((entry) => entry.startsWith(`${name.slice(1).replace("/", "-")}-`) && entry.endsWith(".tgz"));
	assert.ok(file, `pnpm pack did not produce ${name}`);
	return join(destination, file);
}
function tarEntries(buffer) {
	const entries = [];
	for (let offset = 0; offset + 512 <= buffer.length; ) {
		const header = buffer.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break;
		const name = header.subarray(0, 100).toString().replace(/\0.*$/, "");
		const size = Number.parseInt(header.subarray(124, 136).toString().replace(/\0.*$/, "").trim(), 8) || 0;
		const start = offset + 512;
		entries.push({ name, data: buffer.subarray(start, start + size) });
		offset = start + Math.ceil(size / 512) * 512;
	}
	return entries;
}
async function assertLegal(archive, manifest) {
	const entries = new Set(tarEntries(gunzipSync(await readFile(archive))).map(({ name: path }) => path));
	const declared = new Set(manifest.files ?? []);
	for (const file of ["LICENSE", "NOTICE", "NOTICE.md"]) {
		if (declared.has(file)) assert.ok(entries.has(`package/${file}`), `${manifest.name} packed artifact omits declared ${file}`);
	}
}
function packageOverrides(packages) {
	return Object.fromEntries(Object.entries(packages).map(([name, archive]) => [name, `file:${archive}`]));
}
async function installConsumer(name, dependencies, packages, { scripts = false, hostDependencies = {}, devDependencies = {}, externalOverrides = {} } = {}) {
	const cwd = join(temp, name);
	await mkdir(cwd, { recursive: true });
	await writeFile(
		join(cwd, "package.json"),
		JSON.stringify(
			{
				name: `portents-${name}-consumer`,
				private: true,
				type: "module",
				dependencies: { ...Object.fromEntries(dependencies.map((pkg) => [pkg, `file:${packages[pkg]}`])), ...hostDependencies },
				devDependencies,
				pnpm: { overrides: { ...packageOverrides(packages), ...externalOverrides } },
			},
			null,
			2,
		),
	);
	if (scripts) await writeFile(join(cwd, "pnpm-workspace.yaml"), "packages: []\nonlyBuiltDependencies:\n  - better-sqlite3\n");
	await runAsync(pnpm, ["install", ...(scripts ? [] : ["--ignore-scripts"]), "--no-frozen-lockfile"], cwd);
	await assertNoWorkspaceLinks(cwd);
	return cwd;
}
async function installedPackageDirectory(fromDirectory, name) {
	let current = await realpath(fromDirectory);
	const segments = name.split("/");
	while (true) {
		const candidate = join(current, "node_modules", ...segments);
		try {
			await access(join(candidate, "package.json"));
			return candidate;
		} catch {}
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	throw new Error(`Missing installed dependency ${name} required from ${fromDirectory}`);
}

async function detectBundledWindowsSqliteVersion() {
	if (process.platform !== "win32" || process.arch !== "x64") return null;
	const directory = await installedPackageDirectory(join(root, "packages/server"), "better-sqlite3");
	const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
	try {
		await access(join(directory, "prebuilds", "win32-x64.node"));
		return manifest.version;
	} catch {
		return null;
	}
}
const forbiddenRuntimePackages = new Set([
	"@portents/server",
	"@portents/mcp",
	"@modelcontextprotocol/server",
	"@hono/node-server",
	"better-sqlite3",
	"sqlite3",
]);
function dependencyTarget(name, value) {
	if (typeof value !== "string" || !value.startsWith("npm:")) return name;
	const target = value.slice(4).split("/");
	return target[0].startsWith("@") ? `${target[0]}/${target[1]?.split("@")[0]}` : target[0].split("@")[0];
}
function assertGraph(actual, expectedInternal, expectedRuntime = []) {
	assert.deepEqual(actual.internal, [...expectedInternal].sort(), "unexpected internal production graph");
	assert.deepEqual(actual.forbiddenRuntime, [...expectedRuntime].sort(), "unexpected forbidden runtime package graph");
}
async function assertGraphFixture() {
	const cwd = join(temp, "synthetic-production-graph");
	const modules = join(cwd, "node_modules");
	const writePackage = async (pathName, name, fields = {}) => {
		const directory = join(modules, ...pathName.split("/"));
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "package.json"), JSON.stringify({ name, version: "1.0.0", ...fields }, null, 2));
	};
	await mkdir(cwd, { recursive: true });
	await writeFile(
		join(cwd, "package.json"),
		JSON.stringify({ name: "portents-synthetic-graph", private: true, dependencies: { "@portents/pi-installed-fixture": "1.0.0" } }, null, 2),
	);
	await writePackage("@portents/pi-installed-fixture", "@portents/pi-installed-fixture", {
		dependencies: {
			"@portents/client": "1.0.0",
			"@portents/content": "1.0.0",
			"@portents/core": "1.0.0",
			"@portents/guidance": "1.0.0",
		},
	});
	await writePackage("@portents/client", "@portents/client");
	await writePackage("@portents/content", "@portents/content");
	await writePackage("@portents/core", "@portents/core");
	await writePackage("@portents/guidance", "@portents/guidance", {
		dependencies: { "server-alias": "npm:@portents/server@1.0.0" },
		optionalDependencies: { "native-sqlite": "npm:better-sqlite3@1.0.0" },
	});
	await writePackage("server-alias", "@portents/server", {
		peerDependencies: { "engine-peer-alias": "npm:@portents/engine@1.0.0" },
	});
	await writePackage("engine-peer-alias", "@portents/engine");
	await writePackage("native-sqlite", "better-sqlite3");

	const graph = await collectInstalledGraph(cwd);
	assert.ok(graph.internal.includes("@portents/server"), "synthetic aliased server was not detected");
	assert.ok(graph.internal.includes("@portents/engine"), "synthetic aliased peer engine was not detected");
	assert.ok(graph.forbiddenRuntime.includes("better-sqlite3"), "synthetic indirect optional SQLite was not detected");
	assert.ok(graph.forbiddenRuntime.includes("@portents/server"), "synthetic server alias was not marked forbidden");
	const safeInternal = ["@portents/client", "@portents/content", "@portents/core", "@portents/guidance", "@portents/pi-installed-fixture"];
	assert.throws(() => assertGraph(graph, safeInternal, graph.forbiddenRuntime), /unexpected internal production graph/);
	assert.throws(() => assertGraph(graph, graph.internal, []), /unexpected forbidden runtime package graph/);
}
async function collectInstalledGraph(cwd) {
	const rootManifest = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
	const identities = new Set();
	const internal = new Set();
	const forbiddenRuntime = new Set();
	const inspectManifest = (manifest) => {
		if (forbiddenRuntimePackages.has(manifest.name)) forbiddenRuntime.add(manifest.name);
		for (const category of ["dependencies", "optionalDependencies", "peerDependencies"]) {
			for (const [name, value] of Object.entries(manifest[category] ?? {})) {
				const target = dependencyTarget(name, value);
				if (forbiddenRuntimePackages.has(target)) forbiddenRuntime.add(target);
			}
		}
	};
	inspectManifest(rootManifest);
	const visit = async (name, fromDirectory) => {
		if (name.startsWith("node:")) return;
		const directory = await installedPackageDirectory(fromDirectory, name);
		const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
		const identity = `${await realpath(directory)}@${manifest.version}`;
		if (identities.has(identity)) return;
		identities.add(identity);
		inspectManifest(manifest);
		if (manifest.name?.startsWith("@portents/")) internal.add(manifest.name);
		const optionalPeers = manifest.peerDependenciesMeta ?? {};
		const dependencies = new Set([
			...Object.keys(manifest.dependencies ?? {}),
			...Object.keys(manifest.peerDependencies ?? {}).filter((peer) => optionalPeers[peer]?.optional !== true),
		]);
		for (const optional of Object.keys(manifest.optionalDependencies ?? {})) {
			try {
				await installedPackageDirectory(directory, optional);
				dependencies.add(optional);
			} catch {}
		}
		for (const peer of Object.keys(manifest.peerDependencies ?? {}).filter((entry) => optionalPeers[entry]?.optional === true)) {
			try {
				await installedPackageDirectory(directory, peer);
				dependencies.add(peer);
			} catch {}
		}
		for (const dependency of dependencies) await visit(dependency, directory);
	};
	for (const dependency of Object.keys(rootManifest.dependencies ?? {})) await visit(dependency, cwd);
	return {
		internal: [...internal].sort(),
		forbiddenRuntime: [...forbiddenRuntime].sort(),
	};
}
async function assertTree(cwd, expected, { runtimePackages = [] } = {}) {
	const graph = await collectInstalledGraph(cwd);
	console.log(`${cwd.slice(temp.length + 1)} internal production graph: ${graph.internal.join(", ")}`);
	assertGraph(graph, expected, runtimePackages);
}
async function runModule(cwd, name, source, args = [], env = cleanEnv) {
	const path = join(cwd, name);
	await writeFile(path, source);
	await runAsync(process.execPath, [path, ...args], cwd, env);
}
async function assertNoWorkspaceLinks(cwd) {
	const modules = join(cwd, "node_modules/@portents");
	for (const entry of await readdir(modules)) {
		const link = join(modules, entry);
		const resolved = await realpath(link);
		const workspacePackages = join(root, "packages") + (process.platform === "win32" ? "\\" : "/");
		assert.ok(!resolved.startsWith(workspacePackages), `${link} resolves inside the workspace`);
	}
}
const manifests = new Map();
const children = new Set();

try {
	await assertGraphFixture();
	const archives = join(temp, "archives");
	await mkdir(archives);
	const packages = {};
	const packageDirs = (await readdir(join(root, "packages"), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
	for (const directory of packageDirs) {
		if (directory === "pi") continue;
		const manifestPath = join(root, "packages", directory, "package.json");
		let manifest;
		try {
			manifest = JSON.parse(await readFile(manifestPath, "utf8"));
		} catch {
			continue;
		}
		if (!manifest.name?.startsWith("@portents/")) continue;
		if (manifest.name === "@portents/cli") {
			assert.ok(manifest.optionalDependencies?.["@resvg/resvg-js"], "CLI must retain resvg as an optional dependency");
			assert.ok(!manifest.dependencies?.["@resvg/resvg-js"], "resvg must not be a CLI runtime dependency");
			assert.ok(!manifest.peerDependencies?.["@resvg/resvg-js"], "resvg must not be a required CLI peer dependency");
			assert.ok(!manifest.dependencies?.["better-sqlite3"] && !manifest.optionalDependencies?.["better-sqlite3"], "SQLite must not be a CLI dependency");
		}
		manifests.set(manifest.name, manifest);
		packages[manifest.name] = await pack(join(root, "packages", directory), archives, manifest.name);
		await assertLegal(packages[manifest.name], manifest);
	}
	const expected = {
		client: ["@portents/client", "@portents/core"],
		ui: ["@portents/client", "@portents/core", "@portents/ui"],
		uiReact: ["@portents/client", "@portents/core", "@portents/ui"],
		engine: [
			"@portents/client",
			"@portents/content",
			"@portents/content-dnd",
			"@portents/content-generic",
			"@portents/content-pf",
			"@portents/core",
			"@portents/engine",
			"@portents/guidance",
			"@portents/setting-greywater",
		],
		cli: [
			"@portents/cli",
			"@portents/client",
			"@portents/content",
			"@portents/content-dnd",
			"@portents/content-generic",
			"@portents/content-pf",
			"@portents/core",
			"@portents/setting-greywater",
		],
		pi: [
			"@portents/client",
			"@portents/content",
			"@portents/content-dnd",
			"@portents/content-generic",
			"@portents/content-pf",
			"@portents/core",
			"@portents/guidance",
			"@portents/pi-installed-fixture",
			"@portents/setting-greywater",
		],
		mcp: ["@portents/client", "@portents/core", "@portents/mcp", "@portents/ui"],
		server: [
			"@portents/client",
			"@portents/content",
			"@portents/content-dnd",
			"@portents/content-generic",
			"@portents/content-pf",
			"@portents/core",
			"@portents/engine",
			"@portents/guidance",
			"@portents/identity",
			"@portents/mcp",
			"@portents/server",
			"@portents/setting-greywater",
			"@portents/ui",
		],
	};
	for (const name of [
		"@portents/client",
		"@portents/core",
		"@portents/ui",
		"@portents/engine",
		"@portents/mcp",
		"@portents/server",
		"@portents/cli",
		"@portents/guidance",
		"@portents/content",
		"@portents/identity",
	])
		assert.ok(packages[name], `Missing required packed artifact ${name}`);
	const clientConsumer = await installConsumer("client-consumer", ["@portents/client", "@portents/core"], packages);
	await assertTree(clientConsumer, expected.client);
	const uiConsumer = await installConsumer("ui-consumer", ["@portents/ui", "@portents/client", "@portents/core"], packages);
	const uiReactConsumer = await installConsumer("ui-react-consumer", ["@portents/ui", "@portents/client", "@portents/core", "react", "react-dom"], packages, {
		hostDependencies: { react: "19.3.1", "react-dom": "19.3.1" },
	});
	await assertTree(uiReactConsumer, expected.uiReact);
	for (const [name, version] of [
		["react", "19.3.1"],
		["react-dom", "19.3.1"],
	]) {
		const directory = await installedPackageDirectory(uiReactConsumer, name);
		const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
		assert.equal(manifest.version, version, `installed UI React peer ${name} version`);
	}
	const reactDomDirectory = await realpath(await installedPackageDirectory(uiReactConsumer, "react-dom"));
	const reactDomRequire = createRequire(join(reactDomDirectory, "package.json"));
	const schedulerEntry = reactDomRequire.resolve("scheduler");
	const schedulerManifest = JSON.parse(await readFile(join(dirname(schedulerEntry), "package.json"), "utf8"));
	assert.equal(schedulerManifest.version, "0.28.0", "installed React DOM scheduler version");
	await runModule(
		uiReactConsumer,
		"assert-ui-react-installed.mjs",
		`import assert from "node:assert/strict";
import * as ui from "@portents/ui/react";
assert.equal(typeof ui.UiProvider, "function");
assert.equal(typeof ui.Button, "function");`,
	);
	await assertTree(uiConsumer, expected.ui);
	await runModule(
		uiConsumer,
		"assert-ui-installed.mjs",
		`import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as ui from "@portents/ui";
assert.equal(typeof ui.PlayerInteractionSession, "function");
const css = fileURLToPath(import.meta.resolve("@portents/ui/style.css"));
assert.match(await readFile(css, "utf8"), /\\.portents-ui/);`,
	);
	const bundle = await build({
		stdin: {
			contents: 'import * as ui from "@portents/ui"; globalThis.__ui = ui;',
			resolveDir: uiConsumer,
			sourcefile: "ui-entry.mjs",
			loader: "js",
		},
		bundle: true,
		platform: "browser",
		format: "iife",
		write: false,
		metafile: true,
	});
	const externalImports = Object.values(bundle.metafile.outputs).flatMap((output) => output.imports.filter((item) => item.external).map((item) => item.path));
	assert.deepEqual(externalImports, [], "installed UI bundle has external imports");
	const uiInputs = Object.keys(bundle.metafile.inputs).map((input) => input.replaceAll("\\", "/"));
	assert.ok(
		!uiInputs.some(
			(input) =>
				input.includes("node_modules/@portents/server/") ||
				input.includes("node_modules/@portents/mcp/") ||
				input.includes("node_modules/@portents/engine/") ||
				input.includes("node_modules/@portents/content/") ||
				input.includes("node_modules/@portents/guidance/"),
		),
		"installed UI bundle includes forbidden workspace packages",
	);
	assert.ok(
		!uiInputs.some((input) => builtinModules.some((builtin) => input === builtin || input.startsWith(`${builtin}/`) || input === `node:${builtin}`)),
		"installed UI bundle includes native modules",
	);
	for (const moduleName of ["@portents/mcp", "@modelcontextprotocol/server"]) await assert.rejects(installedPackageDirectory(clientConsumer, moduleName));
	const mcpConsumer = await installConsumer("mcp-consumer", ["@portents/mcp", "@portents/core"], packages, {
		devDependencies: { "@modelcontextprotocol/client": "2.5.0" },
	});
	await assertTree(mcpConsumer, expected.mcp, { runtimePackages: ["@portents/mcp", "@modelcontextprotocol/server"] });
	await runModule(
		mcpConsumer,
		"assert-mcp-installed.mjs",
		`import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createPortentsMcpHandler } from "@portents/mcp";
let executions = 0;
const handler = createPortentsMcpHandler(() => async () => { executions++; throw new Error("invalid input reached executor"); }, { resourceId: "https://portents.test/mcp" });
const transport = new StreamableHTTPClientTransport(new URL("http://portents.test/mcp"), {
	fetch: (input, init) => handler.fetch(new Request(input, init)),
});
const client = new Client({ name: "installed-mcp-consumer", version: "1.0.0" });
try {
	await client.connect(transport);
	const { resources } = await client.listResources();
	assert.deepEqual(resources.map(({ uri }) => uri), ["ui://portents/bridge.html"]);
	const { contents } = await client.readResource({ uri: resources[0].uri });
	assert.equal(contents[0].mimeType, "text/html;profile=mcp-app");
	assert.ok(contents[0].text.includes("https://portents.test/mcp"));
	let rejected = false;
	try {
		const result = await client.callTool({ name: "portents_campaign_create", arguments: { name: "invalid" } });
		rejected = result.isError === true;
	} catch {
		rejected = true;
	}
	assert.equal(rejected, true);
	assert.equal(executions, 0);
} finally {
	await client.close();
	await transport.close();
	await handler.close();
}`,
	);
	await runModule(
		clientConsumer,
		"assert-client-exports.mjs",
		`import assert from "node:assert/strict";
import * as client from "@portents/client";
import * as protocol from "@portents/client/protocol";
assert.equal(typeof client.createCommandClient, "function");
assert.equal(typeof protocol.parseCommandRequest, "function");`,
	);
	for (const [entry, source] of [
		[".", "@portents/client"],
		["./protocol", "@portents/client/protocol"],
	]) {
		const result = await build({
			stdin: {
				contents: `import * as entry from ${JSON.stringify(source)}; globalThis.__entry = entry;`,
				resolveDir: clientConsumer,
				sourcefile: "entry.mjs",
				loader: "js",
			},
			bundle: true,
			platform: "browser",
			format: "iife",
			write: false,
			metafile: true,
		});
		const externals = Object.values(result.metafile.outputs).flatMap((output) => output.imports.filter((item) => item.external).map((item) => item.path));
		assert.deepEqual(externals, [], `browser client ${entry} has external imports`);
		for (const input of Object.keys(result.metafile.inputs)) {
			assert.ok(
				!builtinModules.some((builtin) => input === builtin || input.startsWith(`${builtin}/`) || input === `node:${builtin}`),
				`browser client ${entry} bundles native import ${input}`,
			);
		}
		runInNewContext(
			result.outputFiles[0].text,
			{
				console,
				URL,
				URLSearchParams,
				TextEncoder,
				TextDecoder,
				AbortController,
				fetch: () => {
					throw new Error("unexpected network access");
				},
				globalThis: {},
			},
			{ timeout: 5000 },
		);
	}
	const engineConsumer = await installConsumer(
		"engine-consumer",
		["@portents/engine", "@portents/client", "@portents/core", "@portents/content", "@portents/guidance"],
		packages,
	);
	await assertTree(engineConsumer, expected.engine);
	const cliConsumer = await installConsumer("cli-consumer", ["@portents/cli"], packages);
	await assertTree(cliConsumer, expected.cli);
	const cliBin = join(cliConsumer, "node_modules/@portents/cli/bin/portents.mjs");
	const missing = capture(process.execPath, [cliBin, "campaign", "list"], cliConsumer, { ...cleanEnv, PORTENTS_DATA_DIR: join(temp, "missing-cli-data") });
	assert.notEqual(missing.status, 0);
	assert.match(missing.stderr, /portents-server install/i);
	assert.doesNotMatch(missing.stderr, /sqlite|credentials\.json|secret|token/i);
	const unavailableData = join(temp, "unavailable-cli-data");
	const unavailable = capture(process.execPath, [cliBin, "campaign", "list"], cliConsumer, {
		...cleanEnv,
		PORTENTS_DATA_DIR: unavailableData,
		PORTENTS_ENDPOINT: "http://127.0.0.1:1",
		PORTENTS_CREDENTIAL: "nonsecret-installed-package-check-credential",
	});
	assert.notEqual(unavailable.status, 0);
	assert.match(unavailable.stderr, /portents-server install/i);
	assert.match(unavailable.stderr, /portents-server start/i);
	assert.doesNotMatch(unavailable.stderr, /127\.0\.0\.1:1|nonsecret-installed-package-check-credential|sqlite|credentials\.json/i);
	await assert.rejects(access(unavailableData));

	const originalPi = JSON.parse(await readFile(join(root, "packages/pi/package.json"), "utf8"));
	const stage = join(temp, "pi-stage");
	await mkdir(join(stage, "dist"), { recursive: true });
	const piResult = await build({
		entryPoints: [join(root, "packages/pi/src/index.ts")],
		bundle: true,
		outfile: join(stage, "dist/index.js"),
		platform: "node",
		format: "esm",
		target: "node22",
		packages: "external",
	});
	void piResult;
	const piDependencies = Object.fromEntries(Object.keys(originalPi.dependencies ?? {}).map((name) => [name, manifests.get(name).version]));
	const piPeers = Object.fromEntries(Object.keys(originalPi.peerDependencies ?? {}).map((name) => [name, manifests.get(name).version]));
	const piManifest = {
		name: "@portents/pi-installed-fixture",
		version: "0.0.0",
		private: true,
		type: "module",
		main: "./dist/index.js",
		exports: { ".": "./dist/index.js" },
		dependencies: piDependencies,
		peerDependencies: piPeers,
	};
	for (const dependency of [...Object.keys(piDependencies), ...Object.keys(piPeers)])
		assert.ok(packages[dependency], `Missing Pi dependency artifact ${dependency}`);
	await writeFile(join(stage, "package.json"), JSON.stringify(piManifest, null, 2));
	const piArchive = await pack(stage, archives, piManifest.name);
	const piHostDependencies = Object.fromEntries(Object.entries(originalPi.devDependencies ?? {}).filter(([name]) => !name.startsWith("@portents/")));
	const piConsumer = await installConsumer(
		"pi-consumer",
		["@portents/pi-installed-fixture", ...Object.keys(piPeers), "@portents/client"],
		{
			...packages,
			"@portents/pi-installed-fixture": piArchive,
		},
		{ hostDependencies: piHostDependencies },
	);
	await assertTree(piConsumer, expected.pi);
	for (const moduleName of ["@portents/server", "@portents/mcp", "@modelcontextprotocol/server", "better-sqlite3"]) {
		await assert.rejects(installedPackageDirectory(piConsumer, moduleName), {
			message: new RegExp(`Missing installed dependency ${moduleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
		});
		await assert.rejects(installedPackageDirectory(join(piConsumer, "node_modules/@portents/pi-installed-fixture"), moduleName));
	}

	const bundledWindowsSqliteVersion = await detectBundledWindowsSqliteVersion();
	// Use the package's exact bundled Windows prebuild only on matching hosts; elsewhere run install scripts normally.
	const serverConsumer = await installConsumer("server-harness", ["@portents/server"], packages, {
		scripts: bundledWindowsSqliteVersion === null,
		devDependencies: { "@modelcontextprotocol/client": "2.5.0" },
		externalOverrides: bundledWindowsSqliteVersion === null ? {} : { "better-sqlite3": bundledWindowsSqliteVersion },
	});
	await assertTree(serverConsumer, expected.server, {
		runtimePackages: ["@portents/server", "@portents/mcp", "@modelcontextprotocol/server", "@hono/node-server", "better-sqlite3"],
	});
	const serverData = join(temp, "server-data");
	const cliData = join(temp, "cli-live-data");
	await mkdir(serverData);
	const serverRun = join(serverConsumer, "installed-server-check.mjs");
	await writeFile(
		serverRun,
		`import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { installLocalServer, startServer } from "@portents/server";
const dataDir = ${JSON.stringify(serverData)};
const installed = process.argv[2] === "restart" ? undefined : await installLocalServer({ dataDir, host: "127.0.0.1", port: 7331 });
const running = await startServer({ dataDir, host: "127.0.0.1", port: 7331, mcp: { publicUrl: "http://127.0.0.1:7331/mcp" } });
if (installed?.credential) {
	const credential = installed.credential;
	const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:7331/mcp"), {
		fetch: async (input, init) => {
			const headers = new Headers(init?.headers);
			headers.set("authorization", \`Bearer \${credential}\`);
			return fetch(input, { ...init, headers });
		},
	});
	const client = new Client({ name: "installed-server-mcp-check", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
	try {
		await client.connect(transport);
		const result = await client.callTool({ name: "portents_unrecorded_roll", arguments: { expression: "1d1" } });
		const envelope = result.structuredContent;
		if (!envelope || envelope.result?.type !== "roll" || envelope.result.totals?.[0] !== 1 || envelope.result.ledger?.length !== 0)
			throw new Error("installed MCP returned an invalid unrecorded roll envelope");
	} finally {
		await client.close();
		await transport.close();
	}
}
process.stdout.write(JSON.stringify({ port: running.port, credential: installed?.credential ?? null }) + "\\n");
const close = async () => { await running.close(); };
process.on("SIGTERM", () => { close().finally(() => process.exit(0)); });
process.on("SIGINT", () => { close().finally(() => process.exit(0)); });
process.on("message", message => { if (message === "stop") close().then(() => process.exit(0)); });`,
	);
	const serverProcess = spawn(process.execPath, [serverRun], {
		cwd: serverConsumer,
		env: cleanEnv,
		windowsHide: true,
		stdio: ["ignore", "pipe", "inherit", "ipc"],
	});
	children.add(serverProcess);
	serverProcess.once("exit", () => children.delete(serverProcess));
	const { port, credential } = await new Promise((resolve, reject) => {
		let output = "";
		const timer = setTimeout(() => reject(new Error("installed server did not report readiness")), 30_000);
		serverProcess.stdout.on("data", (chunk) => {
			output += chunk;
			const newline = output.indexOf("\n");
			if (newline >= 0) {
				clearTimeout(timer);
				try {
					resolve(JSON.parse(output.slice(0, newline)));
				} catch (error) {
					reject(error);
				}
			}
		});
		serverProcess.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		serverProcess.once("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`installed server exited before ready (${code})`));
		});
	});
	try {
		const endpoint = `http://127.0.0.1:${port}`;
		const credentialEnv = { ...cleanEnv, PORTENTS_DATA_DIR: cliData, PORTENTS_ENDPOINT: endpoint, PORTENTS_CREDENTIAL: credential };
		const cliCall = (args) =>
			new Promise((resolve, reject) => {
				const child = spawn(process.execPath, [cliBin, ...args], {
					cwd: cliConsumer,
					env: credentialEnv,
					windowsHide: true,
					stdio: ["ignore", "pipe", "pipe"],
				});
				let stdout = "",
					stderr = "";
				child.stdout.setEncoding("utf8").on("data", (chunk) => {
					stdout += chunk;
				});
				child.stderr.setEncoding("utf8").on("data", (chunk) => {
					stderr += chunk;
				});
				child.once("error", reject);
				child.once("close", (code) => resolve({ code, stdout, stderr }));
			});
		const initial = await cliCall(["campaign", "list"]);
		assert.equal(initial.code, 0, initial.stderr);
		const piScript = `import assert from "node:assert/strict";
import { createPortentsExtension } from "@portents/pi-installed-fixture";
const tools = new Map();
const extension = { registerTool: tool => tools.set(tool.name, tool), registerCommand() {}, on() {}, getActiveTools: () => [], setActiveTools() {}, appendEntry() {}, sendMessage() {}, sendUserMessage() {} };
createPortentsExtension()(extension);
assert.ok(tools.has("portents_campaign"));
const ctx = { hasUI: true, mode: "tui", cwd: ${JSON.stringify(temp)}, isIdle: () => true, sessionManager: { getEntries: () => [], getBranch: () => [], getSessionFile: () => "fixture-session" }, ui: { notify() {}, setStatus() {}, setWidget() {}, select: async () => undefined, confirm: async () => true, input: async () => undefined } };
const result = await tools.get("portents_campaign").execute("installed-smoke", { action: "create", name: "Installed smoke", system: "generic" }, undefined, undefined, ctx);
assert.match(result.content[0].text, /Installed smoke/);`;
		await runModule(piConsumer, "installed-pi-call.mjs", piScript, [], credentialEnv);
		const listed = await cliCall(["campaign", "list"]);
		assert.equal(listed.code, 0, listed.stderr);
		assert.match(listed.stdout, /Installed smoke/);
		await stopChild(serverProcess);
		let restarted;
		try {
			restarted = spawn(process.execPath, [serverRun, "restart"], {
				cwd: serverConsumer,
				env: cleanEnv,
				windowsHide: true,
				stdio: ["ignore", "pipe", "inherit", "ipc"],
			});
			children.add(restarted);
			restarted.once("exit", () => children.delete(restarted));
			const restartedInfo = await new Promise((resolve, reject) => {
				let output = "";
				const timer = setTimeout(() => reject(new Error("restarted installed server did not report readiness")), 30_000);
				restarted.stdout.on("data", (chunk) => {
					output += chunk;
					const newline = output.indexOf("\n");
					if (newline >= 0) {
						clearTimeout(timer);
						try {
							resolve(JSON.parse(output.slice(0, newline)));
						} catch (error) {
							reject(error);
						}
					}
				});
				restarted.once("error", (error) => {
					clearTimeout(timer);
					reject(error);
				});
				restarted.once("exit", (code) => {
					clearTimeout(timer);
					reject(new Error(`restarted server exited before ready (${code})`));
				});
			});
			credentialEnv.PORTENTS_ENDPOINT = `http://127.0.0.1:${restartedInfo.port}`;
			const afterRestart = await cliCall(["campaign", "list"]);
			assert.equal(afterRestart.code, 0, afterRestart.stderr);
			assert.match(afterRestart.stdout, /Installed smoke/);
			assert.ok(restartedInfo.port > 0);
		} finally {
			await stopChild(restarted);
		}
	} finally {
		await stopChild(serverProcess);
	}
	console.log("Installed package isolation, exports, legal artifacts, MCP and authenticated server consumers, CLI, and Pi extension checks passed.");
} finally {
	await Promise.all([...children].map(stopChild));
	await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
