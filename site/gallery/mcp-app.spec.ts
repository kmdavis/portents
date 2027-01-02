import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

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

const denied = { version: 2, error: { code: "NOT_FOUND", message: "Unavailable" } };
const choices = {
	version: 2,
	result: {
		type: "campaigns",
		campaigns: [
			{ id: campaignId, name: "Harbor" },
			{ id: "b", name: "Quarry" },
			{ id: "c", name: "Market" },
		],
	},
};

function playerView(name: string, summary: string) {
	return {
		version: 2,
		revision: 7,
		result: {
			type: "player-view",
			campaign: { name, system: "generic" },
			scene: { summary },
			characters: [],
			clocks: [],
			journal: [],
			resources: [],
			maps: [],
			rolls: [],
		},
	};
}

async function controlledHost(
	page: Page,
	input: Record<string, unknown>,
	respond: (name: string, arguments_: { campaignId?: string }) => unknown,
	withAttempt = false,
) {
	const calls: { name: string; campaignId?: string }[] = [];
	await page.exposeFunction("fixtureTool", (name: string, args: { campaignId?: string }) => {
		calls.push({ name, ...("campaignId" in args ? { campaignId: args.campaignId } : {}) });
		return respond(name, args);
	});
	await page.goto("/");
	await page.evaluate(
		({ content, input, attempt }) => {
			const { fixtureTool } = window as unknown as {
				fixtureTool(name: string, args: Record<string, unknown>): Promise<unknown>;
			};
			if (attempt) sessionStorage.setItem(JSON.stringify(["portents.app.attempt.v1", attempt.resourceId, attempt.campaignId]), JSON.stringify(attempt));
			const frame = document.createElement("iframe");
			frame.id = "app-view";
			document.body.replaceChildren(frame);
			const send = (payload: Record<string, unknown>) => frame.contentWindow?.postMessage({ jsonrpc: "2.0", ...payload }, "*");
			window.addEventListener("message", ({ source, data }) => {
				if (source !== frame.contentWindow || data?.jsonrpc !== "2.0") return;
				if (data.method === "ui/initialize") {
					send({
						id: data.id,
						result: {
							protocolVersion: data.params.protocolVersion,
							hostInfo: { name: "Test host", version: "1" },
							hostCapabilities: { serverTools: {} },
							hostContext: {},
						},
					});
				} else if (data.method === "ui/notifications/initialized") {
					send({ method: "ui/notifications/tool-input", params: { arguments: input } });
				} else if (data.method === "tools/call") {
					void fixtureTool(data.params.name, data.params.arguments)
						.then(
							(structuredContent) => send({ id: data.id, result: { content: [], structuredContent } }),
							() => send({ id: data.id, error: { code: -32603, message: "Fixture reply lost" } }),
						)
						.finally(() => {
							frame.dataset.replies = String(Number(frame.dataset.replies ?? 0) + 1);
						});
				}
			});
			frame.srcdoc = content;
		},
		{ content: html, input, attempt: withAttempt ? savedAttempt : undefined },
	);
	const frame = page.locator("#app-view");
	const view = page.frameLocator("#app-view");
	return {
		calls,
		frame,
		view,
		input: (args: Record<string, unknown>) =>
			frame.evaluate((element: HTMLIFrameElement, arguments_) => {
				element.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: arguments_ } }, "*");
			}, args),
		focus: () => view.locator("html").evaluate(() => window.dispatchEvent(new Event("focus"))),
		press: (name: string) => view.getByRole("button", { name, exact: true }).evaluate((element: HTMLButtonElement) => element.click()),
	};
}

test("fresh same-campaign host input reauthorizes and superseded replies never replace a denied picker", async ({ page }) => {
	const delayed = Promise.withResolvers<ReturnType<typeof playerView>>();
	let reads = 0;
	const host = await controlledHost(
		page,
		{ campaignId },
		(name) => (name === "portents_campaign_list" ? denied : ++reads === 1 ? playerView("Harbor", "Original scene") : delayed.promise),
		true,
	);
	await expect(host.view.getByText("Original scene")).toBeVisible();
	await expect(host.view.getByRole("button", { name: "Retry roll" })).toBeVisible();

	await host.input({ campaignId });
	await expect.poll(() => reads).toBe(2);
	await expect(host.view.getByText("Original scene")).toHaveCount(0);
	await expect(host.view.getByRole("button", { name: "Stop recovery" })).toHaveCount(0);
	await host.input({});
	await expect(host.view.getByText("Unable to load campaigns.", { exact: true })).toBeVisible();
	delayed.resolve(playerView("Harbor", "Superseded scene"));
	await expect(host.frame).toHaveAttribute("data-replies", "3");
	await expect(host.view.getByText("Unable to load campaigns.", { exact: true })).toBeVisible();
	await expect(host.view.getByText("Superseded scene")).toHaveCount(0);
	await expect(host.view.getByText("Player view is current.", { exact: true })).toHaveCount(0);
	expect(host.calls.map(({ name }) => name)).toEqual(["portents_player_view", "portents_player_view", "portents_campaign_list"]);
});

test("focus rechecks picker and player access and restores the saved attempt without replay", async ({ page }) => {
	let allowed = true;
	const host = await controlledHost(
		page,
		{},
		(name) => (name === "portents_campaign_list" ? choices : allowed ? playerView("Harbor", "Authorized scene") : denied),
		true,
	);
	await expect(host.view.getByRole("button", { name: "Harbor", exact: true })).toBeVisible();
	await host.focus();
	await expect.poll(() => host.calls.filter(({ name }) => name === "portents_campaign_list").length).toBe(2);
	await host.press("Harbor");
	await expect(host.view.getByText("Authorized scene")).toBeVisible();
	await expect(host.view.getByText("Campaign fixture, roll request roll-1.")).toBeVisible();

	allowed = false;
	await host.focus();
	await expect(host.view.getByText("Player view unavailable. Retry to refresh access.")).toBeVisible();
	await expect(host.view.getByText("Authorized scene")).toHaveCount(0);
	await expect(host.view.getByRole("button", { name: "Quarry" })).toHaveCount(0);
	await expect(host.view.getByText("Campaign fixture, roll request roll-1.")).toHaveCount(0);
	await expect(host.view.getByRole("button", { name: "Retry roll" })).toHaveCount(0);
	await expect(host.view.getByRole("button", { name: "Stop recovery" })).toHaveCount(0);

	allowed = true;
	await host.focus();
	await expect(host.view.getByText("Authorized scene")).toBeVisible();
	await expect(host.view.getByRole("button", { name: "Retry roll" })).toBeVisible();
	await expect(host.view.getByRole("button", { name: "Quarry" })).toBeVisible();
	expect(host.calls.every(({ name }) => name === "portents_campaign_list" || name === "portents_player_view")).toBe(true);
});

test("resolving the original attempt invalidates the named destination confirmation", async ({ page }) => {
	const host = await controlledHost(
		page,
		{},
		(name, args) => {
			if (name === "portents_campaign_list") return choices;
			if (name === "portents_player_roll_resolve") return { version: 2, revision: 7, result: { type: "redacted" } };
			return args.campaignId === campaignId ? playerView("Harbor", "Harbor scene") : playerView("Market", "Market scene");
		},
		true,
	);
	await host.press("Harbor");
	await expect(host.view.getByRole("button", { name: "Retry roll" })).toBeVisible();
	await host.press("Quarry");
	await expect(host.view.getByText("Keep the saved action here and switch to Quarry?")).toBeVisible();
	const confirmation = host.view.getByRole("button", { name: "Keep attempt and switch" });
	await expect(confirmation).toBeVisible();
	await host.press("Retry roll");
	await expect(confirmation).toHaveCount(0);
	await expect(host.view.getByText("Player view is current.", { exact: true })).toBeVisible();
	await host.press("Market");
	await expect(host.view.getByText("Market scene")).toBeVisible();
	await expect(confirmation).toHaveCount(0);
	expect(host.calls.filter(({ name, campaignId }) => name === "portents_player_view" && campaignId === "b")).toEqual([]);
});

for (const during of ["initial selection", "a previous focus refresh"] as const) {
	test(`focus supersedes a player read during ${during}`, async ({ page }) => {
		const earlier = Promise.withResolvers<ReturnType<typeof playerView>>();
		const fresh = Promise.withResolvers<typeof denied>();
		const duringSelection = during === "initial selection";
		const staleRead = duringSelection ? 1 : 2;
		let reads = 0;
		const host = await controlledHost(
			page,
			{},
			(name) => {
				if (name === "portents_campaign_list") return choices;
				if (name !== "portents_player_view") throw new Error("Unexpected mutation");
				reads++;
				if (reads === staleRead) return earlier.promise;
				if (reads > staleRead) return fresh.promise;
				return playerView("Harbor", "Previously visible scene");
			},
			true,
		);
		await host.press("Harbor");
		if (!duringSelection) {
			await expect(host.view.getByText("Previously visible scene")).toBeVisible();
			await expect(host.view.getByRole("button", { name: "Retry roll" })).toBeVisible();
			await host.focus();
		}
		await expect.poll(() => reads).toBe(staleRead);
		await host.focus();
		await expect.poll(() => reads).toBe(staleRead + 1);
		await expect(host.view.getByText("Previously visible scene")).toHaveCount(0);
		await expect(host.view.getByRole("button", { name: "Retry roll" })).toHaveCount(0);

		const replies = Number(await host.frame.getAttribute("data-replies"));
		earlier.resolve(playerView("Harbor", "Superseded scene"));
		await expect(host.frame).toHaveAttribute("data-replies", String(replies + 1));
		await expect(host.view.getByText("Superseded scene")).toHaveCount(0);
		await expect(host.view.getByRole("button", { name: "Stop recovery" })).toHaveCount(0);

		fresh.resolve(denied);
		await expect(host.view.getByText("Player view unavailable. Retry to refresh access.")).toBeVisible();
		await expect(host.view.getByText("Superseded scene")).toHaveCount(0);
		await expect(host.view.getByRole("button", { name: "Quarry" })).toHaveCount(0);
		await expect(host.view.getByText("Campaign fixture, roll request roll-1.")).toHaveCount(0);
		await expect(host.view.getByRole("button", { name: "Retry roll" })).toHaveCount(0);
		await expect(host.view.getByRole("button", { name: "Stop recovery" })).toHaveCount(0);
		const checkpoint = await page.evaluate(
			({ resourceId, campaignId }) => sessionStorage.getItem(JSON.stringify(["portents.app.attempt.v1", resourceId, campaignId])),
			savedAttempt,
		);
		expect(JSON.parse(checkpoint ?? "null")).toEqual(savedAttempt);
		expect(host.calls.every(({ name }) => name === "portents_campaign_list" || name === "portents_player_view")).toBe(true);
	});
}

test("focus queues reauthorization while a roll reply is outstanding", async ({ page }) => {
	const mutation = Promise.withResolvers<never>();
	let allowed = true;
	const host = await controlledHost(
		page,
		{},
		(name) => {
			if (name === "portents_campaign_list") return choices;
			if (name === "portents_player_view") return allowed ? playerView("Harbor", "Authorized scene") : denied;
			return mutation.promise;
		},
		true,
	);
	await host.press("Harbor");
	await expect(host.view.getByRole("button", { name: "Retry roll" })).toBeVisible();
	await host.press("Retry roll");
	const names = () => host.calls.map(({ name }) => name);
	await expect.poll(names).toContain("portents_player_roll_resolve");
	const reads = names().filter((name) => name === "portents_player_view").length;
	allowed = false;
	await host.focus();
	await expect(host.view.getByText("Refreshing access after the current action.")).toBeVisible();
	await expect(host.view.getByText("Authorized scene")).toHaveCount(0);
	await expect(host.view.getByRole("button", { name: "Quarry" })).toHaveCount(0);
	expect(names().filter((name) => name === "portents_player_view")).toHaveLength(reads);

	mutation.reject(new Error("Lost reply"));
	await expect(host.view.getByText("Player view unavailable. Retry to refresh access.")).toBeVisible();
	await expect(host.view.getByText("Authorized scene")).toHaveCount(0);
	await expect(host.view.getByText("Campaign fixture, roll request roll-1.")).toHaveCount(0);
	await expect(host.view.getByRole("button", { name: "Retry roll" })).toHaveCount(0);
	await expect(host.view.getByRole("button", { name: "Stop recovery" })).toHaveCount(0);
	expect(names().filter((name) => name === "portents_player_view")).toHaveLength(reads + 1);
	expect(names().filter((name) => name.startsWith("portents_player_roll_"))).toEqual(["portents_player_roll_resolve"]);
	const checkpoint = await page.evaluate(
		({ resourceId, campaignId }) => sessionStorage.getItem(JSON.stringify(["portents.app.attempt.v1", resourceId, campaignId])),
		savedAttempt,
	);
	expect(JSON.parse(checkpoint ?? "null")).toEqual(savedAttempt);
});

const pendingRoll = { requestId: "saved-roll", expression: "1d20+5", reason: "Cross the slippery bridge", dc: 14, status: "pending" };
const completedRoll = {
	...pendingRoll,
	status: "completed",
	result: { lines: ["1d20+5 = 17"], totals: [17], ledger: [{ id: "r-1", kind: "roll" }] },
};

for (const action of ["resolve", "decline"] as const) {
	test(`a saved roll requires explicit ${action} and result acknowledgment`, async ({ page }) => {
		let rolls: unknown[] = [pendingRoll];
		let revision = 7;
		const mutations: { name: string; args: Record<string, unknown> }[] = [];
		const host = await controlledHost(page, { campaignId }, (name, args) => {
			if (name === "portents_player_view") {
				const view = playerView("Harbor", "At the bridge");
				return { ...view, revision, result: { ...view.result, rolls } };
			}
			mutations.push({ name, args });
			revision++;
			rolls = name === "portents_player_roll_resolve" ? [completedRoll] : [];
			return { version: 2, revision, result: { type: name === "portents_player_roll_resolve" ? "redacted" : "empty" } };
		});
		await expect(host.view.getByRole("heading", { name: "Roll request" })).toBeVisible();
		await expect(host.view.getByText("Cross the slippery bridge")).toBeVisible();
		await expect(host.view.getByText("1d20+5", { exact: true })).toBeVisible();
		await expect(host.view.getByText(/DC 14/)).toBeVisible();
		expect(mutations).toEqual([]);

		await host.view.getByRole("button", { name: action === "resolve" ? "Roll" : "Decline roll", exact: true }).press("Enter");
		if (action === "resolve") {
			await expect(host.view.getByText("1d20+5 = 17")).toBeVisible();
			await expect(host.view.getByRole("button", { name: "Acknowledge result" })).toBeEnabled();
			expect(mutations).toHaveLength(1);
			await host.press("Acknowledge result");
		} else {
			await expect(host.view.getByText("Roll declined.", { exact: true })).toBeVisible();
		}
		await expect(host.view.getByText("No roll needs your attention.")).toBeVisible();
		expect(mutations).toEqual(
			(action === "resolve" ? ["resolve", "acknowledge"] : ["decline"]).map((kind, index) => ({
				name: `portents_player_roll_${kind}`,
				args: { campaignId, requestId: "saved-roll", expectedRevision: 7 + index, idempotencyKey: expect.any(String) },
			})),
		);
		if (mutations.length === 2) expect(mutations[0]?.args.idempotencyKey).not.toEqual(mutations[1]?.args.idempotencyKey);
	});
}

test("retry of an explicitly started saved roll reuses its original request", async ({ page }) => {
	const mutations: Record<string, unknown>[] = [];
	let rolled = false;
	const host = await controlledHost(page, { campaignId }, (name, args) => {
		if (name === "portents_player_view") {
			const view = playerView("Harbor", "At the bridge");
			return { ...view, revision: rolled ? 10 : 7, result: { ...view.result, rolls: [rolled ? completedRoll : pendingRoll] } };
		}
		if (name !== "portents_player_roll_resolve") throw new Error("Unexpected fixture tool");
		mutations.push(args);
		if (mutations.length === 1) return Promise.reject(new Error("Fixture reply lost"));
		rolled = true;
		return { version: 2, revision: 10, result: { type: "redacted" } };
	});
	await host.press("Roll");
	await expect(host.view.getByRole("button", { name: "Retry roll" })).toBeVisible();
	await expect(host.view.getByRole("button", { name: "Roll", exact: true })).toBeDisabled();
	expect(mutations).toHaveLength(1);
	await host.press("Retry roll");
	await expect(host.view.getByText("1d20+5 = 17")).toBeVisible();
	expect(mutations).toEqual([mutations[0], mutations[0]]);
	expect(mutations[0]).toEqual({ campaignId, requestId: "saved-roll", expectedRevision: 7, idempotencyKey: expect.any(String) });
	const sends = host.calls.map(({ name }) => name);
	expect(sends).toEqual([
		"portents_player_view",
		"portents_player_roll_resolve",
		"portents_player_view",
		"portents_player_roll_resolve",
		"portents_player_view",
	]);
});
