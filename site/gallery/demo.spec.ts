import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { PlayerViewResult } from "@portents/client/protocol";

const demo = (name: string) => fileURLToPath(new URL(`../../docs/${name}`, import.meta.url));
const campaign = { name: "Harbor", system: "generic" };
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

for (const pendingRoll of [false, true]) {
	test(`HTTP composer waits for recovery before ${pendingRoll ? "recovering the roll" : "sending one greeting"}`, async ({ page, baseURL }) => {
		const first = Promise.withResolvers<void>();
		const retry = Promise.withResolvers<void>();
		let reads = 0;
		const modelCalls: string[] = [];
		const commands: string[] = [];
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
						await route.fulfill({ status: 403, json: { version: 2, error: { code: "FORBIDDEN", message: "Unavailable" } } });
						break;
					}
					await retry.promise;
					await route.fulfill({
						json: {
							version: 2,
							revision: 4,
							result:
								pendingRoll && reads === 2
									? { ...projection, rolls: [{ requestId: "roll-1", expression: "1d20", reason: "Test roll", status: "pending" }] }
									: projection,
						},
					});
					break;
				case "campaign.roll.resolve":
					await route.fulfill({
						json: { version: 2, revision: 5, result: { type: "roll", lines: ["12"], totals: [12], ledger: [{ id: "r-1", kind: "roll" }] } },
					});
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
		await expect(retryButton).toBeVisible();
		await expect(page.getByRole("button", { name: "Change server" })).toBeEnabled();
		await assertBlocked("I open the door.");
		await assertBlocked("/roll 1d20");

		await retryButton.click();
		await expect.poll(() => reads).toBe(2);
		await assertBlocked("A draft while retrying");
		retry.resolve();

		if (pendingRoll) {
			const dialog = page.locator("#roll-dialog");
			await expect(dialog).toBeVisible();
			await assertBlocked("/roll 1d20");
			await dialog.getByRole("button", { name: "Roll", exact: true }).click();
			await expect(page.getByText("I rolled 1d20 myself: 12")).toBeVisible();
			expect(commands.filter((command) => command === "campaign.roll.resolve")).toHaveLength(1);
			expect(modelCalls).toEqual([]);
		} else {
			await expect.poll(() => modelCalls.length).toBe(1);
			expect(modelCalls[0]).toContain("Begin. Check the selected server campaign and greet me");
		}
		await expect(submit).toBeEnabled();
		await expect(retryButton).toHaveCount(0);
		expect(commands).not.toContain("dice.roll");
	});
}
