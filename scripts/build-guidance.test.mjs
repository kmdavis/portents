import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { test } from "node:test";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const contentPackages = ["content-generic", "content-dnd", "content-pf"];
const sourceDirectories = ["packages/guidance/guidance", ...contentPackages.map((name) => `packages/${name}/guidance`)];
const generatedFiles = ["packages/guidance/src/generated.ts", ...contentPackages.map((name) => `packages/${name}/src/guidance.generated.ts`)];
const fixtureInputs = [
	"packages/guidance/package.json",
	"packages/content-generic/package.json",
	"packages/content-dnd/package.json",
	"packages/content-pf/package.json",
	"packages/content-dnd/NOTICE.md",
	"licenses/content-rights.md",
];

function copyIntoFixture(fixtureRoot, relativePath) {
	const source = resolve(repositoryRoot, relativePath);
	const target = resolve(fixtureRoot, relativePath);
	mkdirSync(dirname(target), { recursive: true });
	cpSync(source, target, { recursive: true });
}

function markdownFiles(directory) {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) return markdownFiles(path);
		return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
	});
}

function setLineEndings(path, newline) {
	const normalized = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
	writeFileSync(path, normalized.replace(/\n/g, newline));
}

function runGenerator(fixtureRoot, ...args) {
	const result = spawnSync(process.execPath, [join(fixtureRoot, "scripts", "build-guidance.mjs"), ...args], {
		cwd: fixtureRoot,
		encoding: "utf8",
	});
	if (result.error) throw result.error;
	return result;
}

function copyGeneratorInputs(fixtureRoot, includeGeneratedSkill = false) {
	for (const path of ["scripts/build-guidance.mjs", ...sourceDirectories, ...generatedFiles, ...fixtureInputs]) {
		copyIntoFixture(fixtureRoot, path);
	}
	if (includeGeneratedSkill) copyIntoFixture(fixtureRoot, "skills/portents-gm");
}

test("guidance freshness check accepts LF and CRLF but rejects content drift", () => {
	const fixtureRoot = mkdtempSync(join(tmpdir(), "portents-guidance-eol-"));
	try {
		copyGeneratorInputs(fixtureRoot, true);
		const textFiles = [
			...sourceDirectories.flatMap((directory) => markdownFiles(join(fixtureRoot, directory))),
			...generatedFiles.map((path) => join(fixtureRoot, path)),
			...markdownFiles(join(fixtureRoot, "skills/portents-gm")),
		];
		for (const path of textFiles) setLineEndings(path, "\n");
		const lf = runGenerator(fixtureRoot, "--check");
		assert.equal(lf.status, 0, lf.stderr || lf.stdout);
		for (const path of textFiles) setLineEndings(path, "\r\n");
		const crlf = runGenerator(fixtureRoot, "--check");
		assert.equal(crlf.status, 0, crlf.stderr || crlf.stdout);
		const changed = join(fixtureRoot, generatedFiles[0]);
		writeFileSync(changed, `${readFileSync(changed, "utf8")}content drift`);
		const stale = runGenerator(fixtureRoot, "--check");
		assert.notEqual(stale.status, 0);
		assert.match(stale.stderr, /stale:/);
	} finally {
		rmSync(fixtureRoot, { recursive: true, force: true });
	}
});

test("portable skill generation is deterministic, local, and preserves unrelated files", () => {
	const fixtureRoot = mkdtempSync(join(tmpdir(), "portents-guidance-skill-"));
	try {
		copyGeneratorInputs(fixtureRoot);
		const missing = runGenerator(fixtureRoot, "--check");
		assert.notEqual(missing.status, 0);
		assert.match(missing.stderr, /stale: skills[\\/]+portents-gm[\\/]+SKILL\.md/);
		const destination = join(fixtureRoot, "skills", "portents-gm");
		const generated = runGenerator(fixtureRoot);
		assert.equal(generated.status, 0, generated.stderr || generated.stdout);
		assert.ok(existsSync(join(destination, "SKILL.md")));
		const skillPath = join(destination, "SKILL.md");
		const skill = readFileSync(skillPath, "utf8");
		const frontmatter = skill.match(/^---\n([\s\S]*?)\n---\n/);
		assert.ok(frontmatter, "SKILL.md has YAML frontmatter");
		const metadata = parseYaml(frontmatter[1]);
		assert.equal(metadata.name, "portents-gm");
		assert.equal(metadata.compatibility, "Requires an authenticated Portents MCP connection; host skill loading and MCP Apps support vary.");
		assert.equal(
			metadata.description,
			"Run or resume solo tabletop RPG sessions with Portents MCP tools, persistent campaigns, verified dice, and player-directed choices.",
		);
		assert.doesNotMatch(skill, /allowed-tools|approval UX/i);
		const links = [...skill.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]);
		assert.ok(links.length > 0);
		for (const link of links) {
			assert.ok(!link.startsWith("/") && !link.includes(".."), `link is local: ${link}`);
			assert.ok(existsSync(join(destination, link.split("/").join(sep))), `link resolves: ${link}`);
		}
		const references = join(destination, "references");
		const correspondence = [
			["packages/guidance/guidance/core.md", "core.md"],
			["packages/guidance/guidance/mcp.md", "mcp.md"],
			...markdownFiles(join(fixtureRoot, "packages/guidance/guidance/topics")).map((path) => [
				`packages/guidance/guidance/topics/${path.split(sep).at(-1)}`,
				`topic-${path.split(sep).at(-1)}`,
			]),
			...["content-generic", "content-dnd", "content-pf"].flatMap((pkg) =>
				markdownFiles(join(fixtureRoot, "packages", pkg, "guidance")).map((path) => [
					`packages/${pkg}/guidance/${path.split(sep).at(-1)}`,
					`system-${path.split(sep).at(-1)}`,
				]),
			),
		];
		for (const [source, target] of correspondence) {
			const actual = readFileSync(join(references, target), "utf8")
				.replace(/^<!-- Generated by scripts\/build-guidance\.mjs\. Do not edit\. -->\n\n/, "")
				.trim();
			assert.equal(actual, readFileSync(join(fixtureRoot, source), "utf8").replace(/\r\n?/g, "\n").trim(), `${target} corresponds to ${source}`);
		}
		const systems = readFileSync(join(references, "systems.md"), "utf8");
		assert.match(systems, /`generic` — Generic d20 fantasy: `generic`, `generic d20`, `d20`/);
		assert.match(
			systems,
			/`dnd-5e-2024` — D&D 5E — 2024 printing: `5e`, `dnd`, `d&d`, `dnd 5e`, `d&d 5e`, `5e \(2024\)`, `5e 2024`, `dnd 5e 2024`, `d&d 5e 2024`/,
		);
		assert.match(systems, /`dnd-5e-2014` — D&D 5E — 2014 printing: `5e \(2014\)`, `5e 2014`, `dnd 5e 2014`, `d&d 5e 2014`/);
		assert.match(
			systems,
			/`pf2e-remaster` — Pathfinder 2E — remaster: `pf2e`, `pathfinder 2e`, `pf2e \(remaster\)`, `pf2e remaster`, `pathfinder 2e remaster`/,
		);
		assert.match(systems, /`pf2e-legacy` — Pathfinder 2E — legacy: `pf2e \(legacy\)`, `pf2e legacy`, `pathfinder 2e legacy`/);
		assert.ok(existsSync(join(references, "system-dnd-5e-2024.md")));
		assert.ok(existsSync(join(references, "system-dnd-5e-2014.md")));
		const notices = readFileSync(join(destination, "NOTICES.md"), "utf8");
		assert.match(notices, /content-dnd\/NOTICE\.md/);
		assert.match(notices, /CC-BY-4\.0 AND CC0-1\.0/);
		assert.match(notices, /packages\/content-dnd\/guidance\/dnd-5e-2024\.md.*CC-BY-4\.0 AND CC0-1\.0/);
		const dndNoticeSource = readFileSync(join(fixtureRoot, "packages/content-dnd/NOTICE.md"), "utf8");
		assert.match(dndNoticeSource, /System Reference Document 5\.1/);
		assert.match(dndNoticeSource, /System Reference Document 5\.2\.1/);
		assert.match(dndNoticeSource, /Modified:/);
		assert.ok(notices.includes(dndNoticeSource.trim()));
		assert.match(notices, /packages\/guidance\/package\.json.*CC0-1\.0/);

		const altered = join(references, "core.md");
		writeFileSync(altered, `${readFileSync(altered, "utf8")}content drift\n`);
		assert.notEqual(runGenerator(fixtureRoot, "--check").status, 0);
		runGenerator(fixtureRoot);
		assert.equal(runGenerator(fixtureRoot, "--check").status, 0);
		const unmarked = join(destination, "user-notes.md");
		writeFileSync(unmarked, "keep me");
		const obsolete = join(references, "topic-removed.md");
		writeFileSync(obsolete, "<!-- Generated by scripts/build-guidance.mjs. Do not edit. -->\n\nold\n");
		const stale = runGenerator(fixtureRoot, "--check");
		assert.notEqual(stale.status, 0);
		assert.match(stale.stderr, /obsolete generated file/);
		runGenerator(fixtureRoot);
		assert.ok(existsSync(unmarked));
		assert.equal(existsSync(obsolete), false);
		assert.equal(runGenerator(fixtureRoot, "--check").status, 0);
	} finally {
		rmSync(fixtureRoot, { recursive: true, force: true });
	}
});
