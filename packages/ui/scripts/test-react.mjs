import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
const outputDir = await mkdtemp(join(packageDir, ".react-test-"));
try {
	const outputFile = join(outputDir, "react.test.mjs");
	await build({
		entryPoints: [join(packageDir, "src/react.test.tsx")],
		outfile: outputFile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node26",
		jsx: "automatic",
		external: ["react", "react/*", "react-dom/*", "jsdom"],
	});
	const result = spawnSync(process.execPath, ["--test", outputFile], { stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0) process.exitCode = result.status ?? 1;
} finally {
	await rm(outputDir, { recursive: true, force: true });
}
