import { lstat, realpath } from "node:fs/promises";
import { relative, resolve, sep, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const packageRoot = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const dist = resolve(fileURLToPath(new URL("../dist/", import.meta.url)));
const webRoot = fileURLToPath(new URL("../web/", import.meta.url));
const configFile = fileURLToPath(new URL("../web/vite.config.ts", import.meta.url));
const variants = ["portents-react-dom", "openai-apps-sdk-ui", "neutral-react"];

async function assertSafeOutput(output, expectedRelative) {
	if (expectedRelative !== "dist") {
		const parent = join(packageRoot, "dist");
		const parentEntry = await lstat(parent);
		if (!parentEntry.isDirectory() || parentEntry.isSymbolicLink() || relative(packageRoot, await realpath(parent)) !== "dist")
			throw new Error(`Refusing to build beneath an unsafe output parent: ${parent}`);
	}
	const relativeOutput = relative(packageRoot, output);
	if (relativeOutput !== expectedRelative || relativeOutput.startsWith(`..${sep}`))
		throw new Error(`Refusing to write outside the renderer feasibility package: ${output}`);
	try {
		const existing = await lstat(output);
		if (existing.isSymbolicLink() || !existing.isDirectory())
			throw new Error(`Refusing to empty a symlinked or non-directory build output: ${output}`);
		if (relative(packageRoot, await realpath(output)) !== expectedRelative)
			throw new Error(`Resolved build output escapes the renderer feasibility package: ${output}`);
	} catch (error) {
		if (error instanceof Error && !("code" in error && error.code === "ENOENT")) throw error;
	}
}

async function buildVariant(mode, output, expectedRelative) {
	await assertSafeOutput(output, expectedRelative);
	await build({
		configFile,
		mode,
		root: webRoot,
		build: { outDir: output, emptyOutDir: true, sourcemap: false },
	});
}

await buildVariant("selector", dist, "dist");
for (const variant of variants) await buildVariant(variant, join(dist, variant), join("dist", variant));
await import("./offline-audit.mjs");
