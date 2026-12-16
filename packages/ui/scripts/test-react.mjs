import { build } from "esbuild";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
const outputDir = await mkdtemp(join(packageDir, ".react-test-"));
try {
	const outputFile = join(outputDir, "react-tests.mjs");
	await build({
		entryPoints: [join(packageDir, "src/react.test.tsx")],
		outfile: outputFile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node26",
		jsx: "automatic",
		sourcemap: "inline",
		sourcesContent: true,
		external: ["react", "react/*", "react-dom/*", "jsdom"],
	});
	const sourceTests = (await readdir(join(packageDir, "src"))).filter((name) => name.endsWith(".test.ts")).map((name) => join("src", name));
	const result = spawnSync(process.execPath, ["--conditions=development", "--test", ...sourceTests, outputFile], {
		cwd: packageDir,
		stdio: "inherit",
	});
	if (result.error) throw result.error;
	if (result.status !== 0) process.exitCode = result.status ?? 1;
} finally {
	await rm(outputDir, { recursive: true, force: true });
}
