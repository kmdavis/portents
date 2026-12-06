#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temp = await mkdtemp(join(tmpdir(), "portents-installed-packages-"));
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const cleanEnv = {
	PATH: process.env.PATH,
	...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
	...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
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
function run(command, args, cwd, env = cleanEnv) {
	const result = invoke(command, args, cwd, env, "inherit");
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed with status ${result.status}`);
}
function capture(command, args, cwd, env = cleanEnv) {
	const result = invoke(command, args, cwd, env, "pipe");
	if (result.error) throw result.error;
	return result;
}
async function pack(directory, destination, name) {
	run(pnpm, ["pack", "--pack-destination", destination], directory);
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
		if (declared.has(file)) {
			assert.ok(entries.has(`package/${file}`), `${manifest.name} packed artifact omits declared ${file}`);
		}
	}
}
function packageOverrides(packages) {
	return Object.fromEntries(Object.entries(packages).map(([name, archive]) => [name, `file:${archive}`]));
}
async function installConsumer(name, dependencies, packages, { scripts = false } = {}) {
	const cwd = join(temp, name);
	await mkdir(cwd, { recursive: true });
	await writeFile(
		join(cwd, "package.json"),
		JSON.stringify(
			{
				name: `portents-${name}-consumer`,
				private: true,
				type: "module",
				dependencies: Object.fromEntries(dependencies.map((pkg) => [pkg, `file:${packages[pkg]}`])),
				pnpm: { overrides: packageOverrides(packages) },
			},
			null,
			2,
		),
	);
	if (scripts) await writeFile(join(cwd, "pnpm-workspace.yaml"), "packages: []\nonlyBuiltDependencies:\n  - better-sqlite3\n");
	run(pnpm, ["install", ...(scripts ? [] : ["--ignore-scripts"]), "--no-frozen-lockfile"], cwd);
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
async function assertTree(cwd, expected, { server = false, sqlite = false } = {}) {
	const rootManifest = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
	const names = new Set();
	let sqliteInstalled = false;
	const visit = async (name, fromDirectory) => {
		if (!name.startsWith("@portents/") || names.has(name)) return;
		const directory = await installedPackageDirectory(fromDirectory, name);
		const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
		assert.equal(manifest.name, name, `resolved unexpected package for ${name}`);
		names.add(name);
		if (Object.hasOwn(manifest.dependencies ?? {}, "better-sqlite3")) {
			sqliteInstalled = true;
			await installedPackageDirectory(directory, "better-sqlite3");
		}
		for (const dependency of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) await visit(dependency, directory);
	};
	for (const dependency of Object.keys(rootManifest.dependencies ?? {})) await visit(dependency, cwd);
	const actual = [...names].sort();
	const wanted = [...expected].sort();
	console.log(`${cwd.slice(temp.length + 1)} internal production graph: ${actual.join(", ")}`);
	assert.deepEqual(actual, wanted, `unexpected internal production graph in ${cwd}`);
	assert.equal(names.has("@portents/server"), server, "unexpected @portents/server presence in production graph");
	assert.equal(sqliteInstalled, sqlite, "unexpected better-sqlite3 presence in production graph");
}
async function runModule(cwd, name, source, args = [], env = cleanEnv) {
	const path = join(cwd, name);
	await writeFile(path, source);
	run(process.execPath, [path, ...args], cwd, env);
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
function internalClosure(entries) {
	const closure = new Set();
	const visit = (name) => {
		if (closure.has(name) || !name.startsWith("@portents/")) return;
		closure.add(name);
		const manifest = manifests.get(name);
		if (!manifest) return;
		for (const dependency of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) visit(dependency);
	};
	for (const name of entries) visit(name);
	return closure;
}
try {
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
			assert.ok(!manifest.dependencies?.["better-sqlite3"], "better-sqlite3 must not be a CLI dependency");
			assert.ok(!manifest.optionalDependencies?.["better-sqlite3"], "better-sqlite3 must not be a CLI optional dependency");
		}
		manifests.set(manifest.name, manifest);
		packages[manifest.name] = await pack(join(root, "packages", directory), archives, manifest.name);
		await assertLegal(packages[manifest.name], manifest);
	}

	for (const name of ["@portents/client", "@portents/core", "@portents/engine"]) {
		assert.ok(packages[name], `Missing required packed artifact ${name}`);
	}
	const clientConsumer = await installConsumer("client-consumer", ["@portents/client", "@portents/core"], packages);
	await assertTree(clientConsumer, internalClosure(["@portents/client", "@portents/core"]));
	await runModule(
		clientConsumer,
		"assert-client-exports.mjs",
		`import assert from "node:assert/strict";
import * as client from "@portents/client";
import * as protocol from "@portents/client/protocol";
assert.equal(typeof client.createCommandClient, "function");
assert.equal(typeof protocol.parseCommandRequest, "function");
`,
	);
	const engineDirect = ["@portents/engine", ...Object.keys(manifests.get("@portents/engine").peerDependencies ?? {})];
	const engineConsumer = await installConsumer("engine-consumer", engineDirect, packages);
	await assertTree(engineConsumer, internalClosure(["@portents/engine"]));
	await runModule(
		engineConsumer,
		"assert-engine-exports.mjs",
		`import assert from "node:assert/strict";
import * as engine from "@portents/engine";
assert.equal(typeof engine.GameSession, "function");
assert.equal(typeof engine.executeCommand, "function");
`,
	);

	// The remote CLI consumer has CLI as its only declared product package.
	const cliConsumer = await installConsumer("cli-consumer", ["@portents/cli"], packages);
	await assertTree(cliConsumer, internalClosure(["@portents/cli"]));
	const cliBin = join(cliConsumer, "node_modules/@portents/cli/bin/portents.mjs");
	const emptyData = join(temp, "missing-cli-data");
	const missing = capture(process.execPath, [cliBin, "campaign", "list"], cliConsumer, { ...cleanEnv, PORTENTS_DATA_DIR: emptyData });
	assert.notEqual(missing.status, 0);
	assert.match(missing.stderr, /portents-server install/i, "missing-server error is not actionable");
	assert.doesNotMatch(missing.stderr, /sqlite|credentials\.json|secret|token/i, "missing-server error exposes local details");
	await assert.rejects(access(emptyData));
	const unavailableData = join(temp, "unavailable-cli-data");
	const dummyCredential = "nonsecret-installed-package-check-credential";
	const unavailable = capture(process.execPath, [cliBin, "campaign", "list"], cliConsumer, {
		...cleanEnv,
		PORTENTS_DATA_DIR: unavailableData,
		PORTENTS_ENDPOINT: "http://127.0.0.1:1",
		PORTENTS_CREDENTIAL: dummyCredential,
	});
	assert.notEqual(unavailable.status, 0);
	assert.match(unavailable.stderr, /portents-server install/i);
	assert.match(unavailable.stderr, /portents-server start/i);
	assert.doesNotMatch(unavailable.stderr, /127\.0\.0\.1:1|nonsecret-installed-package-check-credential|sqlite|credentials\.json/i);
	await assert.rejects(access(unavailableData));

	// Compile Pi to a private JS fixture; Node cannot strip TypeScript in node_modules.
	const originalPi = JSON.parse(await readFile(join(root, "packages/pi/package.json"), "utf8"));
	const stage = join(temp, "pi-stage");
	await build({
		entryPoints: [join(root, "packages/pi/src/index.ts")],
		bundle: true,
		outfile: join(stage, "dist/index.js"),
		platform: "node",
		format: "esm",
		target: "node22",
		packages: "external",
	});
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
	for (const dependency of [...Object.keys(piDependencies), ...Object.keys(piPeers)]) {
		assert.ok(packages[dependency], `Missing Pi dependency artifact ${dependency}`);
	}
	manifests.set(piManifest.name, piManifest);
	await writeFile(join(stage, "package.json"), JSON.stringify(piManifest, null, 2));
	const piArchive = await pack(stage, archives, "@portents/pi-installed-fixture");
	const piConsumer = join(temp, "pi-consumer");
	await mkdir(piConsumer);
	const piExternalDev = Object.fromEntries(Object.entries(originalPi.devDependencies ?? {}).filter(([name]) => !name.startsWith("@portents/")));
	await writeFile(
		join(piConsumer, "package.json"),
		JSON.stringify(
			{
				name: "portents-pi-consumer",
				private: true,
				type: "module",
				dependencies: {
					"@portents/pi-installed-fixture": `file:${piArchive}`,
					"@portents/client": `file:${packages["@portents/client"]}`,
					...Object.fromEntries(Object.keys(piPeers).map((name) => [name, `file:${packages[name]}`])),
				},
				devDependencies: { ...piExternalDev, "@portents/server": `file:${packages["@portents/server"]}` },
				pnpm: { overrides: packageOverrides(packages) },
			},
			null,
			2,
		),
	);
	await writeFile(join(piConsumer, "pnpm-workspace.yaml"), "packages: []\nonlyBuiltDependencies:\n  - better-sqlite3\n");
	run(pnpm, ["install", "--no-frozen-lockfile"], piConsumer);
	await assertNoWorkspaceLinks(piConsumer);
	const piGraph = internalClosure(["@portents/pi-installed-fixture"]);
	await assertTree(piConsumer, piGraph);

	const serverConsumer = await installConsumer("server-harness", ["@portents/server"], packages, { scripts: true });
	await assertTree(serverConsumer, internalClosure(["@portents/server"]), { server: true, sqlite: true });
	const serverData = join(temp, "server-data");
	const cliData = join(temp, "cli-live-data");
	await mkdir(serverData);
	await runModule(
		piConsumer,
		"installed-interop.mjs",
		`import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { installLocalServer, startServer } from "@portents/server";
import { createPortentsExtension } from "@portents/pi-installed-fixture";
import { PROTOCOL_VERSION } from "@portents/client/protocol";
const dataDir = ${JSON.stringify(serverData)};
const cliBin = ${JSON.stringify(cliBin)};
const runCli = (args, environment) => new Promise(resolve => {
 execFile(process.execPath, [cliBin, ...args], { env: environment, encoding: "utf8", timeout: 10_000 }, (error, stdout, stderr) => {
  resolve({ status: error ? 1 : 0, stdout, stderr, error });
 });
});
let running;
try {
 const installed = await installLocalServer({ dataDir, host: "127.0.0.1", port: 7331 });
 running = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
 assert.ok(running.port > 0, "server did not bind to an ephemeral port");
 const env = ${JSON.stringify({ ...cleanEnv, PORTENTS_DATA_DIR: cliData })};
 env.PORTENTS_ENDPOINT = "http://127.0.0.1:" + running.port;
 env.PORTENTS_CREDENTIAL = installed.credential;
 process.env.PORTENTS_DATA_DIR = ${JSON.stringify(cliData)};
 process.env.PORTENTS_ENDPOINT = env.PORTENTS_ENDPOINT;
 process.env.PORTENTS_CREDENTIAL = installed.credential;
 const ready = await fetch(env.PORTENTS_ENDPOINT + "/api/commands", { method: "POST", headers: { authorization: "Bearer " + installed.credential, "content-type": "application/json" }, body: JSON.stringify({ version: PROTOCOL_VERSION, command: { type: "campaign.list" } }), signal: AbortSignal.timeout(5000) });
 const readyBody = await ready.json();
 assert.equal(ready.status, 200, "server endpoint did not respond: " + JSON.stringify(readyBody));
 const cli = await runCli(["campaign", "list"], env);
 assert.equal(cli.status, 0, cli.error?.message ?? cli.stderr);
 assert.match(cli.stdout, /campaign|no campaigns/i);
 const tools = new Map();
 const extension = { registerTool: tool => tools.set(tool.name, tool), registerCommand() {}, on() {}, getActiveTools: () => [], setActiveTools() {}, appendEntry() {}, sendMessage() {}, sendUserMessage() {} };
 createPortentsExtension()(extension);
 assert.ok(tools.has("portents_campaign"), "installed Pi extension did not register campaign tool");
 const ctx = { hasUI: true, mode: "tui", cwd: ${JSON.stringify(temp)}, isIdle: () => true, sessionManager: { getEntries: () => [], getBranch: () => [], getSessionFile: () => "fixture-session" }, ui: { notify() {}, setStatus() {}, setWidget() {}, select: async () => undefined, confirm: async () => true, input: async () => undefined } };
 const campaignCreated = await tools.get("portents_campaign").execute("installed-smoke", { action: "create", name: "Installed smoke", system: "generic" }, undefined, undefined, ctx);
 assert.match(campaignCreated.content[0].text, /Installed smoke/);
 const campaignList = await fetch("http://127.0.0.1:" + running.port + "/api/commands", { method: "POST", headers: { authorization: "Bearer " + installed.credential, "content-type": "application/json" }, body: JSON.stringify({ version: PROTOCOL_VERSION, command: { type: "campaign.list" } }) });
 assert.equal(campaignList.status, 200);
 const { result } = await campaignList.json();
 assert.equal(result.campaigns.length, 1);
 assert.equal(result.campaigns[0].name, "Installed smoke");
 const absent = await runCli(["campaign", "list"], { ...${JSON.stringify(cleanEnv)}, PORTENTS_DATA_DIR: ${JSON.stringify(cliData)}, PORTENTS_ENDPOINT: "http://127.0.0.1:1" });
 assert.notEqual(absent.status, 0);
 assert.match(absent.stderr, /Set both PORTENTS_ENDPOINT and PORTENTS_CREDENTIAL/i);
 assert.doesNotMatch(absent.stderr, /127\\.0\\.0\\.1:1|sqlite/i);
} finally { if (running) await running.close(); }
`,
	);
	console.log("Installed package isolation, exports, legal artifacts, CLI, Pi extension, and authenticated server checks passed.");
} finally {
	await rm(temp, { recursive: true, force: true });
}
