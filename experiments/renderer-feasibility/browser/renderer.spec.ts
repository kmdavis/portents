import { expect, test } from "@playwright/test";
import "../web/debug.ts";

test("unsupported query presets fall back with an explanation", async ({ page }) => {
	await page.goto("/?renderer=unknown&scenario=missing&theme=sepia&viewport=400");
	await expect(page.getByRole("combobox", { name: "Renderer" })).toHaveValue("portents-react-dom");
	await expect(page.getByRole("combobox", { name: "Scenario" })).toHaveValue("roll");
	await expect(page.getByRole("combobox", { name: "Theme" })).toHaveValue("system");
	await expect(page.getByRole("combobox", { name: "Viewport" })).toHaveValue("fluid");
	await expect(page.getByText("Unsupported URL preset", { exact: false })).toBeVisible();
});

test("shareable selectors restore the synthetic scenario, theme, viewport and renderer", async ({ page }) => {
	await page.goto("/?renderer=neutral-react&scenario=status&theme=contrast&viewport=320");
	await expect(page.getByRole("combobox", { name: "Renderer" })).toHaveValue("neutral-react");
	await expect(page.getByRole("combobox", { name: "Theme" })).toHaveValue("contrast");
	await expect(page.getByRole("combobox", { name: "Viewport" })).toHaveValue("320");
	await expect(page.getByRole("combobox", { name: "Scenario" })).toHaveValue("status");
	await page.getByRole("combobox", { name: "Renderer" }).selectOption("openai-apps-sdk-ui");
	await expect(page).toHaveURL(/renderer=openai-apps-sdk-ui/);
	await expect(page.getByRole("combobox", { name: "Theme" })).toHaveValue("contrast");
	await page.reload();
	await expect(page.getByRole("combobox", { name: "Renderer" })).toHaveValue("openai-apps-sdk-ui");
	await expect(page.getByRole("textbox", { name: "HP" })).toBeVisible();
});

test("renderer switching does not cancel an in-flight synthetic action", async ({ page }) => {
	await page.goto("/");
	await page.getByRole("combobox", { name: "Next delivery outcome" }).selectOption("delayed-response");
	await page.getByRole("button", { name: "Roll and record" }).click();
	await expect(page.getByLabel("Requested roll").getByRole("status")).toContainText("Sending");
	await page.getByRole("combobox", { name: "Renderer" }).selectOption("neutral-react");
	await expect(page.getByLabel("Requested roll").getByRole("status")).toContainText("Sending");
	await page.evaluate(() => window.__rendererExperiment!.bridge.releaseDelayedResponse());
	await expect(page.getByLabel("Requested roll").getByRole("status")).toContainText("Result recorded");
	const result = await page.evaluate(() => ({
		count: window.__rendererExperiment!.bridge.sentRequests.length,
		outcome: window.__rendererExperiment!.controller.model.rollOutcome,
	}));
	expect(result).toEqual({ count: 1, outcome: "resolved" });
});

test("scenario reset ignores a late response from its previous generation", async ({ page }) => {
	await page.goto("/");
	await page.getByRole("combobox", { name: "Next delivery outcome" }).selectOption("delayed-response");
	await page.getByRole("button", { name: "Roll and record" }).click();
	await expect(page.getByLabel("Requested roll").getByRole("status")).toContainText("Sending");
	const oldCampaignId = await page.evaluate(() => window.__rendererExperiment!.controller.model.campaignId);
	await page.getByRole("button", { name: "Reset scenario" }).click();
	await expect(page.getByLabel("Requested roll").getByRole("status")).toHaveText("Ready");
	await expect.poll(() => page.evaluate(() => window.__rendererExperiment!.bridge.receipts.size)).toBe(1);
	const replacement = await page.evaluate(() => ({
		campaignId: window.__rendererExperiment!.controller.model.campaignId,
		outcome: window.__rendererExperiment!.controller.model.rollOutcome,
		history: window.__rendererExperiment!.controller.model.history,
		attempts: window.__rendererExperiment!.bridge.attempts.size,
	}));
	expect(replacement.campaignId).not.toBe(oldCampaignId);
	expect(replacement.outcome).toBe("pending");
	expect(replacement.history).toEqual([]);
	expect(replacement.attempts).toBe(0);
});

test("renderer changes preserve an ambiguous attempt and recover its exact envelope once", async ({ page }) => {
	await page.goto("/?renderer=portents-react-dom");
	await page.getByRole("combobox", { name: "Next delivery outcome" }).selectOption("lost-reply-after-commit");
	await page.getByRole("button", { name: "Roll and record" }).click();
	await expect(page.getByLabel("Requested roll").getByRole("status")).toContainText("Delivery is unconfirmed");
	const first = await page.evaluate(() => structuredClone(window.__rendererExperiment!.bridge.sentRequests.at(-1)));
	await page.getByRole("combobox", { name: "Renderer" }).selectOption("openai-apps-sdk-ui");
	await expect(page.getByRole("button", { name: "Recover exact attempt" })).toBeVisible();
	await page.getByRole("button", { name: "Recover exact attempt" }).click();
	await expect(page.getByLabel("Requested roll").getByRole("status")).toContainText("Result recorded");
	const recovered = await page.evaluate(() => {
		const experiment = window.__rendererExperiment!;
		return { requests: experiment.bridge.sentRequests, receipts: experiment.bridge.receipts.size, outcome: experiment.controller.model.rollOutcome };
	});
	expect(recovered.requests).toHaveLength(2);
	expect(recovered.requests[1]).toEqual(first);
	expect(recovered.receipts).toBe(1);
	expect(recovered.outcome).toBe("resolved");
	await page.getByRole("button", { name: "Acknowledge result" }).click();
	await expect(page.getByLabel("Requested roll").getByRole("status")).toContainText("Result acknowledged");
});

test("declining a roll is explicit and creates no synthetic roll receipt", async ({ page }) => {
	await page.goto("/");
	await page.getByRole("button", { name: "Decline request" }).click();
	await expect(page.getByLabel("Requested roll").getByRole("status")).toContainText("Request declined");
	const result = await page.evaluate(() => ({
		outcome: window.__rendererExperiment!.controller.model.rollOutcome,
		receipts: [...window.__rendererExperiment!.bridge.receipts.values()],
	}));
	expect(result.outcome).toBe("declined");
	expect(result.receipts).toHaveLength(1);
	expect(result.receipts[0]?.result?.type).toBe("empty");
});

test("Portents primitive scopes carry selected theme tokens", async ({ page }) => {
	await page.goto("/?renderer=portents-react-dom&theme=dark");
	let themes = await page.evaluate(() => {
		const button = document.querySelector(".portents-ui__button");
		const field = document.querySelector(".rf-status-card .portents-ui");
		const status = document.querySelector(".rf-roll-card .portents-ui");
		return [button?.closest(".portents-ui")?.getAttribute("data-theme"), field?.getAttribute("data-theme"), status?.getAttribute("data-theme")];
	});
	expect(themes).toEqual(["dark", "dark", "dark"]);
	await page.getByRole("combobox", { name: "Theme" }).selectOption("contrast");
	themes = await page.evaluate(() => Array.from(document.querySelectorAll(".portents-ui[data-theme]"), (node) => node.getAttribute("data-theme")));
	expect(themes.length).toBeGreaterThan(0);
	expect(themes.every((theme) => theme === "contrast")).toBe(true);
});

test("status validation focuses the invalid field when Save is clicked", async ({ page }) => {
	await page.goto("/?scenario=status");
	const input = page.getByRole("textbox", { name: "HP" });
	await input.fill("");
	await page.getByRole("button", { name: "Save synthetic status" }).click();
	await expect(page.getByRole("alert")).toHaveText("Enter a status value.");
	await expect(input).toBeFocused();
	await expect(page.locator("[data-theme] .rf-notice")).toContainText("Correct the highlighted");
});

test("compiled OpenAI component styles are offline and CSP blocks external font connections", async ({ page }) => {
	const externalResponses: string[] = [];
	page.on("response", (response) => { if (new URL(response.url()).origin !== "http://127.0.0.1:4174") externalResponses.push(response.url()); });
	await page.addInitScript(() => {
		window.__cspViolations = [];
		document.addEventListener("securitypolicyviolation", (event) => window.__cspViolations?.push({ directive: event.violatedDirective, blocked: event.blockedURI }));
	});
	await page.goto("/?renderer=openai-apps-sdk-ui");
	await expect(page.getByRole("button", { name: "Roll and record" })).toBeVisible();
	const contentSecurityPolicy = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
	expect(contentSecurityPolicy).toContain("connect-src 'none'");
	expect(contentSecurityPolicy).toContain("font-src 'self' data:");
	const stylesheetUrls = await page.locator('link[rel="stylesheet"]').evaluateAll((links) => links.map((link) => (link as HTMLLinkElement).href));
	const css = (await Promise.all(stylesheetUrls.map(async (url) => await (await page.request.get(url)).text()))).join("\n");
	const remoteFontRefs = css.split("https://cdn.openai.com/common/fonts/katex/").length - 1;
	expect(remoteFontRefs).toBeGreaterThan(0);
	await page.evaluate(() => document.fonts.load('16px "KaTeX_Main"').catch(() => []));
	await expect.poll(async () => (await page.evaluate(() => window.__cspViolations ?? [])).some((entry) => entry.directive === "font-src" && entry.blocked.includes("cdn.openai.com"))).toBe(true);
	// CSP-blocked font references generate request attempts but no network response.
	// Assert the browser received no external resources, not that CSS avoided references.
	expect(externalResponses).toEqual([]);
});

test("each isolated provider build renders from the same entry without a renderer switch", async ({ page }) => {
	for (const renderer of ["portents-react-dom", "openai-apps-sdk-ui", "neutral-react"]) {
		await page.goto(`/${renderer}/?scenario=status&theme=dark&viewport=320`);
		await expect(page.getByRole("combobox", { name: "Renderer" })).toBeDisabled();
		await expect(page.getByRole("combobox", { name: "Renderer" })).toHaveValue(renderer);
		await expect(page.getByRole("textbox", { name: "HP" })).toBeVisible();
		await expect(page.getByLabel("Synthetic status editor")).toBeVisible();
	}
});

test("URL and reset do not conflate renderer switching with scenario reset", async ({ page }) => {
	await page.goto("/?scenario=roll&theme=dark&viewport=768");
	await page.getByRole("combobox", { name: "Theme" }).selectOption("light");
	await page.getByRole("combobox", { name: "Renderer" }).selectOption("neutral-react");
	await page.getByRole("combobox", { name: "Scenario" }).selectOption("status");
	const input = page.getByRole("textbox", { name: "HP" });
	await input.fill("5");
	await input.press("Enter");
	await expect(input).toHaveValue("5");
	await page.getByRole("combobox", { name: "Renderer" }).selectOption("openai-apps-sdk-ui");
	await expect(input).toHaveValue("5");
	await expect(page).toHaveURL(/theme=light/);
	await expect(page).toHaveURL(/viewport=768/);
	await page.getByRole("button", { name: "Reset scenario" }).click();
	await expect(page).toHaveURL(/renderer=openai-apps-sdk-ui/);
	await expect(page).toHaveURL(/theme=light/);
	await expect(page).toHaveURL(/scenario=status/);
	await expect(page.getByRole("textbox", { name: "HP" })).toHaveValue("12");
});
