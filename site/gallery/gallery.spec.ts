import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

const externalRequests = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => {
	const blocked: string[] = [];
	externalRequests.set(page, blocked);
	await page.route("**/*", async (route) => {
		const url = new URL(route.request().url());
		if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
			await route.continue();
			return;
		}
		blocked.push(url.href);
		await route.abort();
	});
});
test.afterEach(async ({ page }) => expect(externalRequests.get(page)).toEqual([]));

test("standalone output works offline at root and subpath mounts", async ({ page }) => {
	for (const path of ["/gallery/", "/portents/gallery/"]) {
		await page.goto(path);
		await expect(page.getByRole("heading", { name: "Component gallery" })).toBeVisible();
		await page.goto(`${path}#buttons/normal?theme=dark&viewport=320`);
		await page.reload();
		await expect(page.getByRole("heading", { name: "Buttons · normal" })).toBeVisible();
		await expect(page.locator("body")).toHaveAttribute("data-theme", "dark");
		await expect(page.getByRole("button", { name: "Continue" })).toBeVisible();
		expect(new URL(page.url()).pathname).toBe(path);
	}
});

test("index and production button scenario are navigable", async ({ page }) => {
	await page.goto("/");
	await expect(page.getByRole("heading", { name: "Component gallery" })).toBeVisible();
	await page.getByRole("link", { name: "buttons/normal" }).click();
	await expect(page.getByRole("heading", { name: "Buttons · normal" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Continue" })).toBeVisible();
	await expect(page.locator(".gallery-notice")).toHaveText("Synthetic fixtures · simulated bridge; not real-host verification");
});

test("hierarchical navigation retains expansion and marks the active page", async ({ page }) => {
	await page.goto("/");
	const section = page.locator(".gallery-nav > details").filter({ has: page.getByText("Design system", { exact: true }) });
	await expect(section).toHaveJSProperty("open", true);
	await section.locator(":scope > summary").click();
	await expect(section).toHaveJSProperty("open", false);
	await page.reload();
	const restored = page.locator(".gallery-nav > details").filter({ has: page.getByText("Design system", { exact: true }) });
	await expect(restored).toHaveJSProperty("open", false);
	await restored.locator(":scope > summary").focus();
	await page.keyboard.press("Enter");
	await expect(restored).toHaveJSProperty("open", true);
	await restored.getByRole("link", { name: "Buttons", exact: true }).click();
	await expect(page.locator('.gallery-nav a[aria-current="page"]')).toHaveCount(1);
	await expect(page.locator('.gallery-nav a[aria-current="page"]')).toHaveText("normal");
});

test("focused navigation shares expansion state across disclosures", async ({ page }) => {
	await page.goto("/#buttons/normal");
	const nav = page.getByRole("navigation", { name: "Gallery sections" });
	const cards = nav.locator("details.gallery-nav__component").filter({ has: page.getByText("Cards scenarios", { exact: true }) });
	const forms = nav.locator("details.gallery-nav__component").filter({ has: page.getByText("Form scenarios", { exact: true }) });
	await cards.locator(":scope > summary").click();
	await forms.locator(":scope > summary").click();
	await page.goto("/");
	await expect(
		page.locator(".gallery-nav details.gallery-nav__component").filter({ has: page.getByText("Cards scenarios", { exact: true }) }),
	).toHaveJSProperty("open", true);
	await expect(page.locator(".gallery-nav details.gallery-nav__component").filter({ has: page.getByText("Form scenarios", { exact: true }) })).toHaveJSProperty(
		"open",
		true,
	);
});

test("gallery navigation works when local storage is denied", async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, "localStorage", {
			configurable: true,
			get() {
				throw new DOMException("Blocked", "SecurityError");
			},
		});
	});
	await page.goto("/");
	await expect(page.getByRole("heading", { name: "Component gallery" })).toBeVisible();
	await page.goto("/#buttons/normal");
	await expect(page.getByRole("heading", { name: "Buttons · normal" })).toBeVisible();
	await expect(page.getByRole("link", { name: "buttons/normal" })).toBeVisible();
});

test("focused navigation opens the current path by default and active contrast follows theme", async ({ page }) => {
	await page.goto("/#buttons/normal?theme=dark");
	const nav = page.getByRole("navigation", { name: "Gallery sections" });
	const design = nav.locator(":scope > details").filter({ has: page.getByText("Design system", { exact: true }) });
	await expect(design).toHaveJSProperty("open", true);
	await expect(nav.locator("details.gallery-nav__component").filter({ has: page.getByText("Buttons scenarios", { exact: true }) })).toHaveJSProperty(
		"open",
		true,
	);
	await expect(nav.locator("details.gallery-nav__component").filter({ has: page.getByText("Cards scenarios", { exact: true }) })).toHaveJSProperty(
		"open",
		false,
	);
	const active = nav.locator('a[aria-current="page"]');
	await expect(active).toHaveText("normal");
	await expect(active).toHaveCSS("color", "rgb(242, 244, 248)");
	await expect(active).toHaveCSS("background-color", "rgb(57, 72, 94)");
	await page.goto("/#buttons/normal?theme=light");
	await expect(page.locator('.gallery-nav a[aria-current="page"]')).toHaveCSS("color", "rgb(24, 32, 43)");
});

test("direct link opens an isolated preview with a return path", async ({ page }) => {
	await page.goto("/#buttons/normal?theme=dark&viewport=320&preview=1");
	await expect(page.getByRole("heading", { name: "Buttons · normal" })).toBeVisible();
	await expect(page.getByRole("link", { name: "← Return to gallery" })).toBeVisible();
	await expect(page.getByRole("navigation")).toHaveCount(0);
	await expect(page.getByLabel("Theme")).toHaveCount(0);
	await expect(page.locator(".gallery-stage")).toBeVisible();
	await expect(page.locator("body")).toHaveAttribute("data-theme", "dark");
	await page.getByRole("link", { name: "← Return to gallery" }).click();
	await expect(page.getByRole("heading", { name: "Component gallery" })).toBeVisible();
});

test("navigation and preview remain usable at narrow widths", async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 800 });
	await page.goto("/#cards/normal?theme=light&viewport=320");
	await expect(page.getByRole("navigation", { name: "Gallery sections" })).toBeVisible();
	const dimensions = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
	expect(dimensions.width).toBeLessThanOrEqual(dimensions.client);
	await page.getByRole("link", { name: "Open isolated preview-only mode" }).click();
	await expect(page.getByRole("link", { name: "← Return to gallery" })).toBeVisible();
	await expect(page.getByRole("navigation")).toHaveCount(0);
});

test("reset disposes and recreates the current production form", async ({ page }) => {
	await page.goto("/#form/keyboard?theme=dark&viewport=320");
	const field = page.getByLabel("Character name");
	await field.fill("Edited draft");
	await page.getByRole("button", { name: "Reset scenario" }).click();
	await expect(page.getByLabel("Character name")).toHaveValue("");
	await expect(page).toHaveURL(/theme=dark&viewport=320/);
});

test("scenario routes reject unknown IDs and preserve real card empty state", async ({ page }) => {
	await page.goto("/#cards/empty");
	await expect(page.getByRole("heading", { name: "Cards · empty" })).toBeVisible();
	await expect(page.getByText("No cards yet")).toBeVisible();
	await page.goto("/#cards/not-a-scenario");
	await expect(page.getByRole("heading", { name: "Scenario not found" })).toBeVisible();
	await expect(page.getByRole("link", { name: "← Gallery index" })).toBeVisible();
});

test("design-system token swatches and spacing examples remain visible", async ({ page }) => {
	await page.goto("/#theme-tokens/normal");
	await expect(page.getByText("Foreground · semantic token")).toBeVisible();
	await expect(page.getByText("Error · semantic token")).toBeVisible();
	await page.goto("/#spacing/normal");
	await expect(page.getByText("Tight spacing · .5rem")).toBeVisible();
	await expect(page.getByText("Spacious spacing · 2rem")).toBeVisible();
});

test("form submits accessibly by keyboard and reports validation", async ({ page }) => {
	await page.goto("/#form/keyboard");
	await page.getByLabel("Character name").focus();
	await page.keyboard.press("Enter");
	await expect(page.locator('.gallery-stage .portents-ui__status[role="alert"]')).toContainText("Enter a character name");
	await expect(page.locator('.gallery-stage input[aria-invalid="true"]')).toBeVisible();
});

test("form renderer changes preserve draft, focus, and validation state", async ({ page }) => {
	await page.goto("/#form/invalid");
	const field = page.getByLabel("Character name");
	await field.focus();
	await expect(page.locator('.gallery-stage input[aria-invalid="true"]')).toBeVisible();
	await expect(page.locator('.gallery-stage .portents-ui__status[role="alert"]')).toContainText("Enter a valid character name.");

	await page.evaluate(() => {
		const renderer = document.querySelector<HTMLSelectElement>('select[aria-label="Renderer"]')!;
		renderer.value = "alternate-test";
		renderer.dispatchEvent(new Event("change", { bubbles: true }));
	});
	await expect(page.locator(".gallery-stage .portents-ui__button[data-renderer='alternate']")).toBeVisible();
	await expect(field).toHaveValue("Mara");
	await expect(field).toBeFocused();
	await expect(page.locator('.gallery-stage input[aria-invalid="true"]')).toBeVisible();
	await expect(page.locator('.gallery-stage .portents-ui__status[role="alert"]')).toContainText("Enter a valid character name.");

	await field.fill("Mara draft");
	await expect(page.locator('.gallery-stage input[aria-invalid="true"]')).toHaveCount(0);
	await page.evaluate(() => {
		const renderer = document.querySelector<HTMLSelectElement>('select[aria-label="Renderer"]')!;
		renderer.value = "portents";
		renderer.dispatchEvent(new Event("change", { bubbles: true }));
	});
	await expect(field).toHaveValue("Mara draft");
	await expect(field).toBeFocused();
	await expect(page.locator(".gallery-stage .portents-ui__button[data-renderer='alternate']")).toHaveCount(0);
	await expect(page.locator('.gallery-stage input[aria-invalid="true"]')).toHaveCount(0);
});
test("renderer changes preserve the active controller and ambiguous exact attempt; reset replaces it", async ({ page }) => {
	await page.goto("/#bridge/recoverable");
	await page.getByRole("button", { name: "Acknowledge synthetic roll" }).click();
	await expect(page.getByRole("button", { name: "Recover exact action" })).toBeVisible();
	const request = await page.getByTestId("mock-request-envelopes").textContent();
	await expect(page.getByTestId("mock-metrics")).toHaveText("Attempts: 1 · committed effects: 1");

	const renderer = page.getByRole("combobox", { name: "Renderer" });
	await renderer.selectOption("alternate-test");
	await expect(page.getByRole("button", { name: "Recover exact action" })).toHaveAttribute("data-renderer", "alternate");
	await expect(page.getByRole("button", { name: "Recover exact action" })).toBeVisible();
	await expect(page.getByTestId("mock-request-envelopes")).toHaveText(request!);
	await expect(page.getByTestId("mock-metrics")).toHaveText("Attempts: 1 · committed effects: 1");

	await renderer.selectOption("portents");
	await expect(page.locator(".gallery-stage .portents-ui__button[data-renderer='alternate']")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Recover exact action" })).toBeVisible();
	await expect(page.getByTestId("mock-request-envelopes")).toHaveText(request!);
	await page.getByRole("button", { name: "Recover exact action" }).click();
	await expect(page.getByTestId("mock-metrics")).toHaveText("Attempts: 2 · committed effects: 1");

	await page.getByRole("button", { name: "Reset scenario" }).click();
	await expect(page.getByTestId("mock-metrics")).toHaveText("Attempts: 0 · committed effects: 0");
	await expect(page.getByRole("button", { name: "Recover exact action" })).toHaveCount(0);
});
test("mock bridge recovers a post-commit lost reply using the exact attempt", async ({ page }) => {
	await page.goto("/#bridge/recoverable");
	await page.getByRole("button", { name: "Acknowledge synthetic roll" }).click();
	await expect(page.getByRole("status")).toContainText("unconfirmed");
	const firstRequests = JSON.parse((await page.getByTestId("mock-request-envelopes").textContent()) ?? "[]");
	await page.getByRole("button", { name: "Recover exact action" }).click();
	await expect(page.getByText("Attempts: 2 · committed effects: 1")).toBeVisible();
	const replayedRequests = JSON.parse((await page.getByTestId("mock-request-envelopes").textContent()) ?? "[]");
	expect(replayedRequests).toHaveLength(2);
	expect(replayedRequests[1]).toEqual(firstRequests[0]);
	await expect(page.getByRole("status")).toContainText("Reconciled");
});

test("reset invalidates a late reply from the disposed scenario", async ({ page }) => {
	await page.goto("/#bridge/initializing");
	await page.getByRole("button", { name: "Acknowledge synthetic roll" }).click();
	await expect(page.getByRole("status")).toContainText("Sending synthetic action");
	await page.getByRole("button", { name: "Reset scenario" }).click();
	await expect(page.getByRole("status")).toContainText("Initializing");
	await page.waitForTimeout(900);
	await expect(page.getByRole("status")).toContainText("Initializing");
	await expect(page.getByTestId("mock-metrics")).toHaveText("Attempts: 0 · committed effects: 0");
});

test("precommit loss recovers the same attempt and commits exactly once", async ({ page }) => {
	await page.goto("/#bridge/disconnected");
	await page.getByRole("button", { name: "Acknowledge synthetic roll" }).click();
	await expect(page.getByRole("status")).toContainText("unconfirmed");
	const firstRequests = JSON.parse((await page.getByTestId("mock-request-envelopes").textContent()) ?? "[]");
	await page.getByRole("button", { name: "Recover exact action" }).click();
	await expect(page.getByText("Attempts: 2 · committed effects: 1")).toBeVisible();
	const replayedRequests = JSON.parse((await page.getByTestId("mock-request-envelopes").textContent()) ?? "[]");
	expect(replayedRequests).toHaveLength(2);
	expect(replayedRequests[1]).toEqual(firstRequests[0]);
});

test("no-storage and unavailable bridge states are explicit", async ({ page }) => {
	await page.goto("/#bridge/no-storage");
	await page.getByRole("button", { name: "Acknowledge synthetic roll" }).click();
	await expect(page.getByRole("status")).toContainText("Attempt storage unavailable");
	await expect(page.getByRole("status")).toContainText("Reconciled");
	await page.goto("/#bridge/unavailable");
	await page.getByRole("button", { name: "Acknowledge synthetic roll" }).click();
	await expect(page.getByRole("status")).toContainText("could not be confirmed");
	await expect(page.getByRole("button", { name: "Recover exact action" })).toHaveCount(0);
});

test("unavailable response exposes explicit abandonment and reconciliation", async ({ page }) => {
	await page.goto("/#bridge/unavailable");
	await page.getByRole("button", { name: "Acknowledge synthetic roll" }).click();
	await expect(page.getByRole("status")).toContainText("could not be confirmed");
	await expect(page.getByRole("button", { name: "Recover exact action" })).toHaveCount(0);
	await page.getByRole("button", { name: "Abandon recovery" }).click();
	await expect(page.getByRole("button", { name: "Discard checkpoint" })).toBeVisible();
	await page.getByRole("button", { name: "Discard checkpoint" }).click();
	await expect(page.getByRole("status")).toContainText("Reconciled");
	await expect(page.getByText("Attempts: 1 · committed effects: 0")).toBeVisible();
});

test("system theme follows browser preference; direction and motion controls apply", async ({ page }) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.goto("/#cards/normal?theme=system&viewport=fluid");
	await expect(page.locator("body")).toHaveAttribute("data-theme", "dark");
	await expect(page.locator(".gallery-stage > .portents-ui[data-theme]")).toHaveAttribute("data-theme", "dark");
	await expect(page.locator(".portents-ui__card")).toHaveCSS("background-color", "rgb(23, 27, 34)");
	await page.emulateMedia({ colorScheme: "light" });
	await expect(page.locator("body")).toHaveAttribute("data-theme", "light");
	await expect(page.locator(".gallery-stage > .portents-ui[data-theme]")).toHaveAttribute("data-theme", "light");
	await page.getByLabel("Direction").selectOption("rtl");
	await page.getByLabel("Motion").selectOption("reduce");
	await expect(page.locator(".gallery-stage")).toHaveAttribute("dir", "rtl");
	await expect(page.locator("body")).toHaveAttribute("data-motion", "reduce");
});

test("deep link restores presets and invalid values explain fallback", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/#form/empty?theme=dark&viewport=320");
	await expect(page.getByRole("heading", { name: "Form · empty" })).toBeVisible();
	await expect(page.locator("body")).toHaveAttribute("data-theme", "dark");
	await expect(page.getByLabel("Character name")).toHaveValue("");
	await page.getByLabel("Theme").selectOption("contrast");
	await expect(page).toHaveURL(/theme=contrast/);
	await page.goto("/#cards/normal?theme=neon&viewport=999");
	await expect(page.locator("body")).toHaveAttribute("data-theme", "light");
	await expect(page.getByText("Unsupported preset; using a supported default.")).toBeVisible();
});
