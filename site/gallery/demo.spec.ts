import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { PlayerViewResult } from "@portents/client/protocol";

const demo = (name: string) => fileURLToPath(new URL(`../../docs/${name}`, import.meta.url));
const campaign = { name: "Harbor", system: "generic" };
const rollResult = { lines: ["12"], totals: [12], ledger: [{ id: "r-1", kind: "roll" }] };
const pending = { requestId: "roll-1", expression: "1d20", reason: "Test roll", status: "pending" } as const;
const projection: PlayerViewResult = {
	type: "player-view",
	campaign,
	characters: [],
	clocks: [],
	journal: [],
	resources: [],
	maps: [],
	rolls: [],
};

for (const scenario of [
	{ name: "waits for a clear startup check before one greeting", initialReadFails: true, pendingRoll: false },
	{ name: "waits for a roll to be recovered before allowing play", initialReadFails: true, pendingRoll: true },
	{ name: "offers a fresh check after an initial stale roll", initialReadFails: false, pendingRoll: true, rollFailure: "stale" },
	{ name: "offers a fresh check after a stale roll on recovery retry", initialReadFails: true, pendingRoll: true, rollFailure: "stale" },
	{ name: "reads a roll another client completed after a stale request", initialReadFails: false, pendingRoll: true, rollFailure: "stale", completed: true },
	{ name: "does not resolve a reopened roll when pressing Escape", initialReadFails: false, pendingRoll: true, rollFailure: "stale", dismiss: "escape" },
	{
		name: "does not resolve a reopened roll when closed without a value",
		initialReadFails: false,
		pendingRoll: true,
		rollFailure: "stale",
		dismiss: "close",
	},
	{ name: "only offers exact retry after an ambiguous roll", initialReadFails: false, pendingRoll: true, rollFailure: "ambiguous" },
] as const) {
	test(`HTTP recovery ${scenario.name}`, async ({ page, baseURL }) => {
		const first = Promise.withResolvers<void>();
		const retry = Promise.withResolvers<void>();
		let reads = 0;
		const modelCalls: string[] = [];
		const commands: string[] = [];
		const rolls: (string | null)[] = [];
		const pendingRead = scenario.initialReadFails ? 2 : 1;
		await page.route("**/demo.html", (route) => route.fulfill({ path: demo("demo.html") }));
		await page.route(/\/demo\.js(?:\?|$)/, (route) => route.fulfill({ path: demo("demo.js") }));
		await page.route("**/fixture-model/**", async (route) => {
			modelCalls.push(route.request().postData() ?? "");
			await route.fulfill({ status: 400, json: { error: { message: "End fixture model turn", type: "invalid_request_error" } } });
		});
		await page.route("**/fixture-server/api/commands", async (route) => {
			const { command } = route.request().postDataJSON() as { command: { type: string } };
			commands.push(command.type);
			switch (command.type) {
				case "campaign.list":
					await route.fulfill({ json: { version: 2, result: { type: "campaigns", campaigns: [{ ...campaign, id: "harbor" }] } } });
					break;
				case "campaign.open":
					await route.fulfill({ json: { version: 2, revision: 4, result: { type: "text", text: "Opened Harbor" } } });
					break;
				case "campaign.context":
					await route.fulfill({
						json: {
							version: 2,
							revision: 4,
							result: {
								type: "context",
								audience: "gm",
								campaign: { ...campaign, systemLine: "generic" },
								characters: [],
								clocks: [],
								recentLedger: [],
								resources: [],
							},
						},
					});
					break;
				case "campaign.playerView":
					reads++;
					if (reads === 1) {
						await first.promise;
						if (scenario.initialReadFails) {
							await route.fulfill({ status: 403, json: { version: 2, error: { code: "FORBIDDEN", message: "Unavailable" } } });
							break;
						}
					} else if (reads === 2 && scenario.initialReadFails) {
						await retry.promise;
					}
					await route.fulfill({
						json: {
							version: 2,
							revision: reads > pendingRead ? 5 : 4,
							result: {
								...projection,
								rolls:
									scenario.pendingRoll && (reads === pendingRead || ("dismiss" in scenario && reads === pendingRead + 1))
										? [pending]
										: "completed" in scenario
											? [{ ...pending, status: "completed", result: rollResult }]
											: [],
							},
						},
					});
					break;
				case "campaign.roll.resolve":
					rolls.push(route.request().postData());
					if (rolls.length === 1 && "rollFailure" in scenario) {
						const stale = scenario.rollFailure === "stale";
						await route.fulfill({
							status: stale ? 409 : 500,
							json: {
								version: 2,
								error: { code: stale ? "STALE_REVISION" : "INTERNAL_ERROR", message: stale ? "Campaign advanced" : "Roll reply unavailable" },
							},
						});
						break;
					}
					await route.fulfill({
						json: { version: 2, revision: 5, result: { type: "roll", ...rollResult } },
					});
					break;
				case "campaign.roll.decline":
					await route.fulfill({ json: { version: 2, revision: 6, result: { type: "empty" } } });
					break;
				default:
					await route.fulfill({ status: 400, json: { version: 2, error: { code: "INVALID_COMMAND", message: "Unexpected fixture command" } } });
			}
		});

		const address = new URL("/demo.html", baseURL);
		address.hostname = "localhost";
		await page.goto(address.href);
		const origin = address.origin;
		await page.locator("#server-url").fill(origin + "/fixture-server");
		await page.locator("#server-token").fill("fixture-bearer");
		await page.locator("#api-key").fill("sk-fixture");
		await page.locator("#base-url").fill(origin + "/fixture-model");
		await page.getByRole("button", { name: "Connect to server" }).click();
		await page.getByRole("button", { name: "Open campaign" }).click();
		await expect.poll(() => reads).toBe(1);

		const textarea = page.locator("#say");
		const submit = page.locator("#send");
		const retryButton = page.getByRole("button", { name: "Retry roll recovery check" });
		async function assertBlocked(draft: string) {
			await expect(submit).toBeDisabled();
			await expect(textarea).toBeDisabled();
			await textarea.evaluate((element: HTMLTextAreaElement, text) => {
				element.value = text;
				element.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			}, draft);
			await expect(textarea).toHaveValue(draft);
			expect(modelCalls).toEqual([]);
			expect(commands).not.toContain("dice.roll");
			expect(commands).not.toContain("campaign.roll.resolve");
		}

		await assertBlocked("A message before the first check");
		first.resolve();
		if (scenario.initialReadFails) {
			await expect(retryButton).toBeVisible();
			await expect(page.getByRole("button", { name: "Change server" })).toBeEnabled();
			await assertBlocked("I open the door.");
			await assertBlocked("/roll 1d20");

			await retryButton.click();
			await expect.poll(() => reads).toBe(2);
			await assertBlocked("A draft while retrying");
			retry.resolve();
		}

		if (scenario.pendingRoll) {
			const dialog = page.locator("#roll-dialog");
			await expect(dialog).toBeVisible();
			await assertBlocked("/roll 1d20");
			await dialog.getByRole("button", { name: "Roll", exact: true }).click();
			if ("rollFailure" in scenario) {
				const exactRetry = page.getByRole("button", { name: "Retry the exact pending server command" });
				const stale = scenario.rollFailure === "stale";
				await expect(page.getByText(stale ? /Campaign advanced/ : /Roll reply unavailable/)).toBeVisible();
				await expect(submit).toBeDisabled();
				await expect(textarea).toBeDisabled();
				expect(rolls).toHaveLength(1);
				expect(modelCalls).toEqual([]);
				expect(reads).toBe(pendingRead);
				if (stale) {
					await expect(exactRetry).toHaveCount(0);
					await retryButton.click();
					if ("completed" in scenario) {
						await expect(page.getByText("I rolled 1d20 myself: 12")).toBeVisible();
						expect(modelCalls).toEqual([]);
					} else if ("dismiss" in scenario) {
						await expect(dialog).toBeVisible();
						if (scenario.dismiss === "escape") await page.keyboard.press("Escape");
						else await dialog.evaluate((element: HTMLDialogElement) => element.close());
						await expect(dialog).toBeHidden();
						await expect
							.poll(() => commands.filter((command) => command.startsWith("campaign.roll.")))
							.toEqual(["campaign.roll.resolve", "campaign.roll.decline"]);
						await expect(page.getByText("I chose to do something else instead of making the pending roll.")).toBeVisible();
						expect(modelCalls).toEqual([]);
					} else {
						await expect.poll(() => modelCalls.length).toBe(1);
					}
					expect(rolls).toHaveLength(1);
					expect(reads).toBeGreaterThan(pendingRead);
				} else {
					await expect(retryButton).toHaveCount(0);
					await exactRetry.click();
					await expect(submit).toBeEnabled();
					await expect(exactRetry).toHaveCount(0);
					expect(rolls).toEqual([rolls[0], rolls[0]]);
					expect(modelCalls).toEqual([]);
				}
			} else {
				await expect(page.getByText("I rolled 1d20 myself: 12")).toBeVisible();
				expect(rolls).toHaveLength(1);
				expect(modelCalls).toEqual([]);
			}
		} else {
			await expect.poll(() => modelCalls.length).toBe(1);
			expect(modelCalls[0]).toContain("Begin. Check the selected server campaign and greet me");
		}
		await expect(submit).toBeEnabled();
		await expect(retryButton).toHaveCount(0);
		expect(commands).not.toContain("dice.roll");
	});
}
