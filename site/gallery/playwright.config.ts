import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const galleryDir = dirname(fileURLToPath(import.meta.url));
const siteDir = dirname(galleryDir);
const coordinator = !process.env.PORTENTS_GALLERY_TEST_OUTPUT;
const output = process.env.PORTENTS_GALLERY_TEST_OUTPUT ?? mkdtempSync(join(tmpdir(), "portents-gallery-"));
process.env.PORTENTS_GALLERY_TEST_OUTPUT = output;

let port = Number(process.env.PORTENTS_GALLERY_TEST_PORT);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
	const server = createServer();
	const { promise, resolve } = Promise.withResolvers<void>();
	server.listen(0, "127.0.0.1", () => resolve());
	await promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Could not allocate an isolated gallery test port.");
	port = address.port;
	const closed = Promise.withResolvers<void>();
	server.close(() => closed.resolve());
	await closed.promise;
	process.env.PORTENTS_GALLERY_TEST_PORT = String(port);
}
if (coordinator) {
	execFileSync(process.execPath, [join(galleryDir, "build.mjs"), "--outdir", output], { cwd: siteDir, stdio: "inherit" });
	process.once("exit", () => rmSync(output, { recursive: true, force: true }));
}

export default defineConfig({
	testDir: ".",
	testMatch: "gallery.spec.ts",
	fullyParallel: true,
	reporter: "list",
	outputDir: join(output, "playwright-results"),
	use: { baseURL: `http://127.0.0.1:${port}`, browserName: "chromium", viewport: { width: 1280, height: 900 } },
	webServer: {
		command: `"${process.execPath}" "${join(galleryDir, "serve-test.mjs")}" "${output}" "${port}"`,
		url: `http://127.0.0.1:${port}/`,
		reuseExistingServer: false,
		timeout: 30_000,
	},
});
