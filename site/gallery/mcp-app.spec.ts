import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const source = readFileSync(new URL("../../packages/mcp/src/app-resource.generated.ts", import.meta.url), "utf8");
const html = (JSON.parse(source.split("export const PORTENTS_APP_HTML: string = ")[1]!.trim().slice(0, -1)) as string).replace(
	"__PORTENTS_RESOURCE_ID__",
	"https://portents.test/mcp",
);
const campaignId = "fixture";
const savedAttempt = {
	version: 1,
	resourceId: "https://portents.test/mcp",
	campaignId,
	recovery: "active",
	request: {
		version: 2,
		projection: "player",
		expectedRevision: 4,
		idempotencyKey: "original-key",
		command: { type: "campaign.roll.resolve", campaignId, requestId: "roll-1" },
	},
};

for (const [action, label] of [
	["resolve", "Retry roll"],
	["decline", "Retry decline"],
	["acknowledge", "Retry acknowledgment"],
] as const) {
	test(`generated App shows and retries the original ${action} request`, async ({ page }) => {
		const attempt = { ...savedAttempt, request: { ...savedAttempt.request, command: { ...savedAttempt.request.command, type: `campaign.roll.${action}` } } };
		await page.goto("/");
		await page.evaluate(
			({ html, attempt }) => {
				sessionStorage.setItem(JSON.stringify(["portents.app.attempt.v1", attempt.resourceId, attempt.campaignId]), JSON.stringify(attempt));
				const views: string[] = [];
				const calls: { name: string; arguments: Record<string, unknown> }[] = [];
				const frame = document.createElement("iframe");
				frame.id = "app-view";
				const log = document.createElement("pre");
				log.id = "app-wire";
				document.body.replaceChildren(frame, log);
				function send(message: Record<string, unknown>) {
					frame.contentWindow?.postMessage({ jsonrpc: "2.0", ...message }, "*");
				}
				window.addEventListener("message", ({ source, data }) => {
					if (source !== frame.contentWindow || data?.jsonrpc !== "2.0") return;
					if (data.method) views.push(data.method);
					if (data.method === "ui/initialize") {
						send({
							id: data.id,
							result: {
								protocolVersion: data.params.protocolVersion,
								hostInfo: { name: "Fixture host", version: "1" },
								hostCapabilities: { serverTools: {} },
								hostContext: { theme: "light" },
							},
						});
					} else if (data.method === "ui/notifications/initialized") {
						send({ method: "ui/notifications/tool-input-partial", params: { arguments: { campaignId: "other" } } });
						send({ method: "ui/notifications/tool-input", params: { arguments: { campaignId: attempt.campaignId } } });
						send({ method: "ui/notifications/host-context-changed", params: { theme: "dark" } });
					} else if (data.method === "tools/call") {
						calls.push({ name: data.params.name, arguments: data.params.arguments });
						const result =
							data.params.name === "portents_player_view"
								? {
										version: 2,
										revision: 7,
										result: {
											type: "player-view",
											campaign: { name: "Fixture", system: "generic" },
											characters: [],
											clocks: [],
											journal: [],
											resources: [],
											maps: [],
											rolls: [],
										},
									}
								: { version: 2, revision: 5, result: { type: "redacted" } };
						send({ id: data.id, result: { content: [], structuredContent: result } });
					}
					log.textContent = JSON.stringify({ views, calls });
				});
				frame.srcdoc = html;
			},
			{ html, attempt },
		);
		const view = page.frameLocator("#app-view");
		await expect(view.getByRole("button", { name: label, exact: true })).toBeVisible();
		await expect(view.getByText("Campaign fixture, roll request roll-1.", { exact: true })).toBeVisible();
		await expect(view.getByText("Retrying may perform this action for the first time.", { exact: true })).toBeVisible();
		await expect(view.locator("html")).toHaveAttribute("data-theme", "dark");
		const log = async () => JSON.parse((await page.locator("#app-wire").textContent())!) as { views: string[]; calls: unknown[] };
		expect((await log()).calls).toEqual([{ name: "portents_player_view", arguments: { campaignId } }]);
		await expect.poll(async () => (await log()).views).toContain("ui/notifications/size-changed");
		if (action === "resolve") {
			await view.locator("html").evaluate(() => {
				Storage.prototype.setItem = () => {
					throw new DOMException("Write blocked in fixture", "QuotaExceededError");
				};
			});
			await view.getByRole("button", { name: "Stop recovery", exact: true }).click();
			await expect(view.getByText(/Stopping recovery could not be saved.*may reappear/)).toBeVisible();
			await expect(view.getByRole("button", { name: label, exact: true })).toBeVisible();
			expect((await log()).calls.every((call) => (call as { name: string }).name === "portents_player_view")).toBe(true);
		}
		const initialized = "ui/notifications/initialized";
		const mounts = (await log()).views.filter((method) => method === initialized).length;
		await page.locator("#app-view").evaluate((frame: HTMLIFrameElement, content) => {
			frame.srcdoc = content;
		}, html);
		await expect.poll(async () => (await log()).views.filter((method) => method === initialized).length).toBe(mounts + 1);
		await expect(view.getByRole("button", { name: label, exact: true })).toBeVisible();
		const beforeRetry = (await log()).calls;
		expect(beforeRetry.length).toBeGreaterThanOrEqual(2);
		expect(beforeRetry).toEqual(beforeRetry.map(() => ({ name: "portents_player_view", arguments: { campaignId } })));
		await view.getByRole("button", { name: label, exact: true }).click();
		const retry = {
			name: `portents_player_roll_${action}`,
			arguments: { campaignId, requestId: "roll-1", expectedRevision: 4, idempotencyKey: "original-key" },
		};
		await expect.poll(async () => (await log()).calls.filter((call) => (call as { name: string }).name === retry.name)).toEqual([retry]);
		const calls = (await log()).calls as { name: string }[];
		const retryIndex = calls.findIndex(({ name }) => name === retry.name);
		expect(retryIndex).toBeGreaterThanOrEqual(3);
		expect(calls.slice(0, retryIndex).every(({ name }) => name === "portents_player_view")).toBe(true);
		await page.locator("#app-view").evaluate((frame: HTMLIFrameElement) => {
			frame.contentWindow?.postMessage({ jsonrpc: "2.0", id: "teardown", method: "ui/resource-teardown", params: {} }, "*");
		});
		await expect(view.getByRole("heading", { name: "Portents" })).toHaveCount(0);
		expect((await log()).calls.filter((call) => (call as { name: string }).name === retry.name)).toHaveLength(1);
	});
}

test("sandboxed App reports unavailable host tools and storage without calling tools", async ({ page }) => {
	await page.goto("/");
	await page.evaluate((content) => {
		const frame = document.createElement("iframe");
		frame.id = "app-view";
		frame.sandbox.add("allow-scripts");
		const log = document.createElement("pre");
		log.id = "app-wire";
		document.body.replaceChildren(frame, log);
		window.addEventListener("message", ({ source, data }) => {
			if (source !== frame.contentWindow || data?.jsonrpc !== "2.0") return;
			if (data.method === "tools/call") log.textContent += data.params.name;
			if (data.method === "ui/initialize") {
				frame.contentWindow?.postMessage(
					{
						jsonrpc: "2.0",
						id: data.id,
						result: { protocolVersion: data.params.protocolVersion, hostInfo: { name: "Fixture host", version: "1" }, hostCapabilities: {}, hostContext: {} },
					},
					"*",
				);
			}
		});
		frame.srcdoc = content;
	}, html);
	const view = page.frameLocator("#app-view");
	await expect(view.getByText(/This host cannot call server tools/)).toBeVisible();
	await expect(view.getByText(/Checkpoint storage unavailable/)).toBeVisible();
	await expect(view.getByRole("button")).toHaveCount(0);
	await expect(page.locator("#app-wire")).toBeEmpty();
});

test("picker lists duplicate names and opens only the chosen authorized projection", async ({ page }) => {
	await page.goto("/");
	await page.evaluate((content) => {
		const frame = document.createElement("iframe");
		frame.id = "app-view";
		const log = document.createElement("pre");
		log.id = "app-wire";
		const calls: string[] = [];
		document.body.replaceChildren(frame, log);
		const send = (payload: Record<string, unknown>) => frame.contentWindow?.postMessage({ jsonrpc: "2.0", ...payload }, "*");
		window.addEventListener("message", ({ source, data }) => {
			if (source !== frame.contentWindow || data?.jsonrpc !== "2.0") return;
			if (data.method === "ui/initialize") {
				send({
					id: data.id,
					result: {
						protocolVersion: data.params.protocolVersion,
						hostInfo: { name: "Fixture host", version: "1" },
						hostCapabilities: { serverTools: {} },
						hostContext: {},
					},
				});
			} else if (data.method === "ui/notifications/initialized") {
				send({ method: "ui/notifications/tool-input", params: { arguments: {} } });
			} else if (data.method === "tools/call") {
				const { name, arguments: args } = data.params;
				calls.push(name === "portents_campaign_list" ? name : name + ":" + args.campaignId);
				log.textContent = JSON.stringify(calls);
				const result =
					name === "portents_campaign_list"
						? {
								version: 2,
								result: {
									type: "campaigns",
									campaigns: [
										{ id: "west", name: "Harbor" },
										{ id: "east", name: "Harbor" },
									],
								},
							}
						: args.campaignId === "east"
							? {
									version: 2,
									revision: 3,
									result: {
										type: "player-view",
										campaign: { name: "Harbor", system: "Generic" },
										scene: { summary: "Ferry has arrived" },
										characters: [],
										clocks: [],
										journal: [],
										resources: [{ id: "notice/1", kind: "notice", name: "Ferry schedule", body: "Schedule text" }],
										maps: [],
										rolls: [],
									},
								}
							: { version: 2, error: { code: "NOT_FOUND", message: "Unavailable" } };
				send({ id: data.id, result: { content: [], structuredContent: result } });
			}
		});
		frame.srcdoc = content;
	}, html);
	const view = page.frameLocator("#app-view");
	await expect(view.getByRole("button", { name: "Harbor · west" })).toBeVisible();
	await expect(page.locator("#app-wire")).toHaveText('["portents_campaign_list"]');
	await view.getByRole("button", { name: "Harbor · east" }).press("Enter");
	await expect(view.getByText("Ferry has arrived")).toBeVisible();
	await expect(view.getByText("Ferry schedule · notice")).toBeVisible();
	await view.getByRole("button", { name: "Harbor · west" }).click();
	await expect(view.getByText(/Player view unavailable/)).toBeVisible();
	await expect(view.getByText("Ferry has arrived")).toHaveCount(0);
	await expect(page.locator("#app-wire")).toContainText("portents_player_view:west");
	expect(await page.locator("#app-wire").textContent()).not.toContain("campaign_context");
});
