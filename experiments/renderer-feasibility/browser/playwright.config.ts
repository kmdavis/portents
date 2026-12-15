import { defineConfig, devices } from "@playwright/test";
export default defineConfig({
	testDir: ".",
	fullyParallel: false,
	reporter: "list",
	use: { ...devices["Desktop Chrome"], baseURL: "http://127.0.0.1:4174", trace: "retain-on-failure" },
	webServer: { command: "npm run preview", url: "http://127.0.0.1:4174", reuseExistingServer: !process.env.CI, timeout: 30_000 },
});
