#!/usr/bin/env node
/** Enforce workspace package edges in manifests and source imports. */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
const forbidden = {
	"@portents/client": new Set(["@portents/engine", "@portents/server", "@portents/content", "@portents/guidance", "@portents/identity"]),
	"@portents/engine": new Set(["@portents/server"]),
};
const allowed = {
	"@portents/cli": ["@portents/client", "@portents/content", "@portents/core", "@portents/server"],
	"@portents/client": ["@portents/core"],
	"@portents/content": ["@portents/content-dnd", "@portents/content-generic", "@portents/content-pf", "@portents/setting-greywater", "@portents/core"],
	"@portents/content-dnd": ["@portents/content-generic", "@portents/core"],
	"@portents/content-generic": ["@portents/core"],
	"@portents/content-pf": ["@portents/content-generic", "@portents/core"],
	"@portents/engine": ["@portents/client", "@portents/content", "@portents/core", "@portents/guidance"],
	"@portents/pi": ["@portents/client", "@portents/content", "@portents/core", "@portents/guidance", "@portents/server"],
	"@portents/room": ["@portents/core"],
	"@portents/server": ["@portents/client", "@portents/content", "@portents/core", "@portents/engine", "@portents/guidance", "@portents/identity"],
	"@portents/setting-greywater": ["@portents/core"],
	"@portents/site": ["@portents/client", "@portents/content", "@portents/core", "@portents/engine", "@portents/guidance"],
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
	},
	"@portents/setting-greywater": { "@portents/core": ["peerDependencies", "devDependencies"] },
	"@portents/site": {
		"@portents/client": ["dependencies"],
		"@portents/content": ["dependencies"],
		"@portents/core": ["dependencies"],
		"@portents/engine": ["dependencies"],
		"@portents/guidance": ["dependencies"],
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
			for (const dependency of Object.keys(manifest[category] ?? {})) {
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
					if (!dependency || dependency === name) continue;
					const test = isTestFile(file);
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
