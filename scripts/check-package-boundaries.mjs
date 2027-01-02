#!/usr/bin/env node
/** Enforce workspace package edges in manifests and source imports. */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { builtinModules } from "node:module";
const forbidden = {
	"@portents/client": new Set(["@portents/engine", "@portents/server", "@portents/mcp", "@portents/content", "@portents/guidance", "@portents/identity"]),
	"@portents/ui": new Set([
		"@portents/server",
		"@portents/mcp",
		"@portents/engine",
		"@portents/content",
		"@portents/guidance",
		"@portents/identity",
		"@portents/site",
		"@portents/pi",
		"@portents/cli",
	]),
	"@portents/engine": new Set(["@portents/server"]),
	"@portents/mcp": new Set(["@portents/server", "@portents/engine", "@portents/identity", "@portents/content", "@portents/guidance"]),
};
const browserPackages = new Set([
	"@portents/client",
	"@portents/content",
	"@portents/content-dnd",
	"@portents/content-generic",
	"@portents/content-pf",
	"@portents/core",
	"@portents/engine",
	"@portents/guidance",
	"@portents/room",
	"@portents/ui",
	"@portents/setting-greywater",
	"@portents/site",
]);
// Identity is server-side, not browser-safe; its node:crypto use is intentional.
const forbiddenRuntimePackages = new Set([
	"@portents/server",
	"@portents/mcp",
	"@modelcontextprotocol/server",
	"@hono/node-server",
	"better-sqlite3",
	"sqlite3",
]);
const remoteHosts = new Set(["@portents/cli", "@portents/pi"]);
const nodeBuiltinRoots = new Set(builtinModules.map((name) => name.replace(/^node:/, "").split("/")[0]));
const isNodeBuiltin = (specifier) => {
	const name = specifier.replace(/^node:/, "");
	const root = name.split("/")[0];
	return nodeBuiltinRoots.has(root);
};
const packageOfDependency = (name, value) => {
	if (typeof value === "string" && value.startsWith("npm:")) {
		const target = value.slice(4).split("/");
		return target[0].startsWith("@") ? `${target[0]}/${target[1]?.split("@")[0]}` : target[0].split("@")[0];
	}
	return name;
};
const isNativeAdapterSource = (name, file, directory, test) => {
	if (test) return true;
	const relative = path.relative(path.join(directory, "src"), file);
	return (name === "@portents/client" && relative === "node.ts") || (name === "@portents/core" && relative.startsWith(`adapters${path.sep}node${path.sep}`));
};
const reachesNodeOnlyEntry = (name, file, specifier, info) => {
	const targetPackage = workspaceName(specifier);
	if (targetPackage === "@portents/client" || targetPackage === "@portents/core") {
		return specifier === `${targetPackage}/node`;
	}
	if (!specifier.startsWith(".")) return false;
	const target = path.resolve(path.dirname(file), specifier).replace(/\.[cm]?[jt]sx?$/, "");
	const nodeEntry = nodeOnlyEntryPath(name, info.directory);
	return nodeEntry !== null && (target === nodeEntry || target.startsWith(`${nodeEntry}${path.sep}`));
};
const nodeOnlyEntryPath = (name, directory) =>
	name === "@portents/client" ? path.join(directory, "src", "node") : name === "@portents/core" ? path.join(directory, "src", "adapters", "node") : null;
const externalPackageName = (specifier) => {
	const parts = specifier.split("/");
	return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
};
const allowed = {
	"@portents/cli": ["@portents/client", "@portents/content", "@portents/core", "@portents/server"],
	"@portents/client": ["@portents/core"],
	"@portents/ui": ["@portents/client", "@portents/core", "react", "react-dom"],
	"@portents/content": ["@portents/content-dnd", "@portents/content-generic", "@portents/content-pf", "@portents/setting-greywater", "@portents/core"],
	"@portents/content-dnd": ["@portents/content-generic", "@portents/core"],
	"@portents/content-generic": ["@portents/core"],
	"@portents/content-pf": ["@portents/content-generic", "@portents/core"],
	"@portents/engine": ["@portents/client", "@portents/content", "@portents/core", "@portents/guidance"],
	"@portents/mcp": ["@portents/client", "@portents/ui"],
	"@portents/pi": ["@portents/client", "@portents/content", "@portents/core", "@portents/guidance", "@portents/server"],
	"@portents/room": ["@portents/core"],
	"@portents/server": [
		"@portents/client",
		"@portents/content",
		"@portents/core",
		"@portents/engine",
		"@portents/guidance",
		"@portents/identity",
		"@portents/mcp",
	],
	"@portents/setting-greywater": ["@portents/core"],
	"@portents/site": ["@portents/client", "@portents/content", "@portents/core", "@portents/engine", "@portents/guidance", "@portents/ui", "react", "react-dom"],
	"@portents/guidance": [],
	"@portents/identity": [],
	"@portents/core": [],
};
const placement = {
	"@portents/cli": {
		"@portents/client": ["dependencies"],
		"@portents/content": ["dependencies"],
		"@portents/core": ["dependencies"],
		"@portents/server": ["devDependencies"],
	},
	"@portents/client": { "@portents/core": ["peerDependencies", "devDependencies"] },
	"@portents/ui": {
		"@portents/client": ["peerDependencies", "devDependencies"],
		"@portents/core": ["peerDependencies", "devDependencies"],
		react: ["peerDependencies", "devDependencies"],
		"react-dom": ["devDependencies"],
	},
	"@portents/content": {
		"@portents/content-dnd": ["dependencies"],
		"@portents/content-generic": ["dependencies"],
		"@portents/content-pf": ["dependencies"],
		"@portents/setting-greywater": ["dependencies"],
		"@portents/core": ["peerDependencies", "devDependencies"],
	},
	"@portents/content-dnd": { "@portents/core": ["peerDependencies", "devDependencies"], "@portents/content-generic": ["devDependencies"] },
	"@portents/content-generic": { "@portents/core": ["peerDependencies", "devDependencies"] },
	"@portents/content-pf": { "@portents/core": ["peerDependencies", "devDependencies"], "@portents/content-generic": ["devDependencies"] },
	"@portents/engine": {
		"@portents/client": ["peerDependencies", "devDependencies"],
		"@portents/content": ["peerDependencies", "devDependencies"],
		"@portents/core": ["peerDependencies", "devDependencies"],
		"@portents/guidance": ["peerDependencies", "devDependencies"],
	},
	"@portents/mcp": { "@portents/client": ["dependencies"], "@portents/ui": ["dependencies"] },
	"@portents/pi": {
		"@portents/client": ["dependencies"],
		"@portents/guidance": ["dependencies"],
		"@portents/core": ["peerDependencies", "devDependencies"],
		"@portents/content": ["peerDependencies", "devDependencies"],
		"@portents/server": ["devDependencies"],
	},
	"@portents/room": { "@portents/core": ["peerDependencies", "devDependencies"] },
	"@portents/server": {
		"@portents/client": ["dependencies"],
		"@portents/content": ["dependencies"],
		"@portents/core": ["dependencies"],
		"@portents/engine": ["dependencies"],
		"@portents/guidance": ["dependencies"],
		"@portents/identity": ["dependencies"],
		"@portents/mcp": ["dependencies"],
	},
	"@portents/setting-greywater": { "@portents/core": ["peerDependencies", "devDependencies"] },
	"@portents/site": {
		react: ["dependencies"],
		"react-dom": ["dependencies"],
		"@portents/client": ["dependencies"],
		"@portents/content": ["dependencies"],
		"@portents/core": ["dependencies"],
		"@portents/engine": ["dependencies"],
		"@portents/guidance": ["dependencies"],
		"@portents/ui": ["dependencies"],
	},
	"@portents/guidance": {},
	"@portents/identity": {},
	"@portents/core": {},
};
const workspaceName = (specifier) => /^(@portents\/[^/]+)(?:\/.*)?$/.exec(specifier)?.[1] ?? null;
const relativeWorkspaceName = (file, specifier, packages, owner) => {
	if (!specifier.startsWith(".")) return null;
	const target = path.resolve(path.dirname(file), specifier);
	for (const [name, info] of packages) {
		if (name === owner) continue;
		const relative = path.relative(info.directory, target);
		if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) return name;
	}
	return null;
};
const isTestFile = (file) => /(?:\.test|\.spec)\.[cm]?[jt]sx?$/.test(file) || file.split(path.sep).includes("__tests__");
const listFiles = (directory) => {
	if (!fs.existsSync(directory)) return [];
	return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(directory, entry.name);
		return entry.isDirectory() ? listFiles(full) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [full] : [];
	});
};
const sourceSpecifiers = (file) => {
	const source = fs.readFileSync(file, "utf8");
	const extension = path.extname(file);
	const plugins = [];
	if ([".ts", ".mts", ".cts", ".tsx"].includes(extension)) plugins.push("typescript");
	if ([".tsx", ".jsx"].includes(extension)) plugins.push("jsx");
	const tree = parse(source, { sourceType: "unambiguous", plugins, errorRecovery: false });
	const found = [];
	const add = (node) => {
		if (node && (node.type === "StringLiteral" || (node.type === "Literal" && typeof node.value === "string"))) {
			found.push({ specifier: node.value, line: source.slice(0, node.start).split("\n").length });
		} else if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
			const specifier = node.quasis[0]?.value.cooked;
			if (specifier !== null && specifier !== undefined) found.push({ specifier, line: source.slice(0, node.start).split("\n").length });
		}
	};
	const visit = (node) => {
		if (!node || typeof node !== "object") return;
		if ((node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && node.source) add(node.source);
		if (node.type === "ImportExpression") add(node.source);
		if (node.type === "TSImportEqualsDeclaration" && node.moduleReference?.type === "TSExternalModuleReference") add(node.moduleReference.expression);
		if (node.type === "CallExpression" && node.callee.type === "Import" && node.arguments.length >= 1) add(node.arguments[0]);
		if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require" && node.arguments.length === 1)
			add(node.arguments[0]);
		for (const [key, value] of Object.entries(node)) {
			if (key === "loc" || key === "start" || key === "end" || key === "extra" || key === "comments" || key === "tokens") continue;
			if (Array.isArray(value)) for (const child of value) visit(child);
			else if (value && typeof value === "object") visit(value);
		}
	};
	visit(tree);
	return found;
};
const hasExport = (exports, subpath) => {
	if (!exports || typeof exports !== "object") return false;
	if (Object.hasOwn(exports, subpath)) return true;
	return Object.keys(exports).some((pattern) => {
		const wildcard = pattern.indexOf("*");
		return wildcard >= 0 && subpath.startsWith(pattern.slice(0, wildcard)) && subpath.endsWith(pattern.slice(wildcard + 1));
	});
};

export function analyzePackageBoundaries(root) {
	const errors = [];
	for (const [name, dependencies] of Object.entries(allowed)) {
		if (!Object.hasOwn(placement, name)) errors.push(`${name} has no manifest placement policy`);
		for (const dependency of dependencies) {
			if (!placement[name]?.[dependency]) errors.push(`${name} allows ${dependency} without a manifest placement policy`);
		}
	}
	const packages = new Map();
	const packageRoot = path.join(root, "packages");
	const directories = [
		...fs
			.readdirSync(packageRoot, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => path.join(packageRoot, entry.name)),
		path.join(root, "site"),
	];
	for (const directory of directories) {
		const manifestPath = path.join(directory, "package.json");
		if (!fs.existsSync(manifestPath)) continue;
		const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
		if (!manifest.name?.startsWith("@portents/")) continue;
		const name = manifest.name;
		if (!Object.hasOwn(allowed, name)) errors.push(`Unlisted workspace package ${name} at ${path.relative(root, directory)}`);
		if (packages.has(name)) errors.push(`Duplicate workspace package name ${name}`);
		packages.set(name, { directory, manifest });
	}
	const graph = new Map([...packages.keys()].map((name) => [name, new Set()]));
	for (const [name, info] of packages) {
		const manifest = info.manifest;
		for (const category of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
			for (const [dependency, value] of Object.entries(manifest[category] ?? {})) {
				const target = packageOfDependency(dependency, value);
				const runtimeSensitive = browserPackages.has(name) || remoteHosts.has(name) || name === "@portents/mcp";
				const allowedServerTestDependency =
					category === "devDependencies" && remoteHosts.has(name) && dependency === "@portents/server" && value === "workspace:*";
				const allowedMcpSdkDependency = name === "@portents/mcp" && target === "@modelcontextprotocol/server";
				if (runtimeSensitive && forbiddenRuntimePackages.has(target) && !allowedServerTestDependency && !allowedMcpSdkDependency) {
					errors.push(`${name} must not declare browser-incompatible ${target} in ${category}`);
				}
				if (!dependency.startsWith("@portents/")) continue;
				if (forbidden[name]?.has(dependency)) errors.push(`${name} must not depend on ${dependency}`);
				if (category === "optionalDependencies") errors.push(`${name} must not place workspace dependency ${dependency} in optionalDependencies`);
				const categories = placement[name]?.[dependency];
				if (!categories) errors.push(`${name} has no manifest placement policy for ${dependency}`);
				else if (!categories.includes(category)) errors.push(`${name} places ${dependency} in ${category}; allowed: ${categories.join(", ")}`);
				if (category !== "devDependencies" && packages.has(dependency)) graph.get(name).add(dependency);
			}
		}
		// The sole Node-only public entry remains explicitly isolated from the browser root.
		if (name === "@portents/client" && manifest.exports?.["./node"] === undefined) errors.push("@portents/client must expose its explicit ./node entry");
		const sourceRoots = [path.join(info.directory, "src")];
		if (name === "@portents/cli") sourceRoots.push(path.join(info.directory, "bin"));
		for (const sourceRoot of sourceRoots) {
			for (const file of listFiles(sourceRoot)) {
				for (const { specifier, line } of sourceSpecifiers(file)) {
					const relativeTarget = relativeWorkspaceName(file, specifier, packages, name);
					const dependency = workspaceName(specifier) ?? relativeTarget;
					const runtimePackage = dependency ?? externalPackageName(specifier);
					const test = isTestFile(file);
					const nativeAdapterSource = isNativeAdapterSource(name, file, info.directory, test);
					if (name === "@portents/ui" && ["react", "react-dom"].includes(runtimePackage)) {
						const reactSource = path.relative(path.join(info.directory, "src"), file);
						const reactEntry = reactSource === "react.tsx" || reactSource.startsWith(`react${path.sep}`);
						if (!test && !reactEntry) errors.push(`${name} ${reactSource}:${line} imports ${runtimePackage} outside the ./react subpath`);
					}
					if (browserPackages.has(name) && !nativeAdapterSource && reachesNodeOnlyEntry(name, file, specifier, info)) {
						errors.push(`${name} ${path.relative(info.directory, file)}:${line} reaches Node-only package entry via ${specifier}`);
					}
					const runtimeImportSensitive = browserPackages.has(name) || (remoteHosts.has(name) && !test) || (name === "@portents/mcp" && !test);
					const allowedMcpSdkImport = name === "@portents/mcp" && runtimePackage === "@modelcontextprotocol/server";
					if (runtimeImportSensitive && forbiddenRuntimePackages.has(runtimePackage) && !allowedMcpSdkImport) {
						errors.push(`${name} ${path.relative(info.directory, file)}:${line} imports browser-incompatible ${specifier}`);
					}
					if (browserPackages.has(name) && isNodeBuiltin(specifier) && !nativeAdapterSource) {
						errors.push(`${name} ${path.relative(info.directory, file)}:${line} imports Node builtin ${specifier} outside a test or explicit native adapter`);
					}
					if (!dependency || dependency === name) continue;
					if (!test && packages.has(dependency)) graph.get(name).add(dependency);
					if (relativeTarget) {
						errors.push(`${name} ${path.relative(info.directory, file)}:${line} crosses workspace boundary with relative import ${specifier}`);
						continue;
					}
					if (dependency === "@portents/client" && specifier === "@portents/client/node" && !["@portents/cli", "@portents/pi"].includes(name)) {
						errors.push(`${name} ${path.relative(info.directory, file)}:${line} imports Node-only @portents/client/node outside CLI/Pi`);
					}
					if (!allowed[name]?.includes(dependency) || forbidden[name]?.has(dependency)) {
						errors.push(`${name} ${path.relative(info.directory, file)}:${line} imports forbidden ${specifier}`);
						continue;
					}
					const targetExports = packages.get(dependency)?.manifest.exports;
					if (targetExports && specifier !== dependency) {
						const subpath = `./${specifier.slice(dependency.length + 1)}`;
						if (!hasExport(targetExports, subpath)) errors.push(`${name} ${path.relative(info.directory, file)}:${line} imports unexported ${specifier}`);
					}
					const deps = manifest.dependencies ?? {};
					const peers = manifest.peerDependencies ?? {};
					const dev = manifest.devDependencies ?? {};
					if (test ? !(dependency in deps || dependency in peers || dependency in dev) : !(dependency in deps || dependency in peers)) {
						errors.push(
							`${name} ${path.relative(info.directory, file)}:${line} ${test ? "test" : "runtime"} import ${specifier} lacks a matching manifest dependency`,
						);
					}
				}
			}
		}
	}
	const sourceUses = new Map();
	for (const [name, info] of packages) {
		const sourceRoots = [path.join(info.directory, "src")];
		if (name === "@portents/cli") sourceRoots.push(path.join(info.directory, "bin"));
		for (const sourceRoot of sourceRoots) {
			for (const file of listFiles(sourceRoot)) {
				for (const { specifier } of sourceSpecifiers(file)) {
					const dependency = workspaceName(specifier) ?? relativeWorkspaceName(file, specifier, packages, name);
					if (!dependency || dependency === name) continue;
					const key = `${name}|${dependency}`;
					const usage = sourceUses.get(key) ?? { runtime: false, test: false };
					usage[isTestFile(file) ? "test" : "runtime"] = true;
					sourceUses.set(key, usage);
				}
			}
		}
		for (const dependency of Object.keys(info.manifest.dependencies ?? {})) {
			const usage = sourceUses.get(`${name}|${dependency}`);
			if (usage?.test && !usage.runtime) errors.push(`${name} places test-only ${dependency} in dependencies; use devDependencies`);
		}
	}
	const visiting = new Set();
	const visited = new Set();
	const visit = (name, chain) => {
		if (visiting.has(name)) {
			errors.push(`Workspace dependency cycle: ${[...chain, name].join(" -> ")}`);
			return;
		}
		if (visited.has(name)) return;
		visiting.add(name);
		for (const next of graph.get(name) ?? []) visit(next, [...chain, name]);
		visiting.delete(name);
		visited.add(name);
	};
	for (const name of graph.keys()) visit(name, []);
	return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const errors = analyzePackageBoundaries(process.cwd());
	if (errors.length) {
		console.error(errors.map((error) => `  ${error}`).join("\n"));
		process.exitCode = 1;
	} else console.log("Package boundaries are valid.");
}
