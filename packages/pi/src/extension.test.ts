/**
 * Exercise the extension through a fake pi, in a temporary home.
 *
 * The parity suite covers the dice engine. This covers the adapter: that tools
 * register, that they reach the library, that a tool result says what the GM
 * needs, and that the banner carries the state a compaction would otherwise
 * lose.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { commonContent } from "@portents/content";
import { LIKELIHOODS, ORACLE_KINDS, parseDocument, stringifyDocument, type ContentRegistry, createRegistry } from "@portents/core";
import { CORE_GUIDANCE, GUIDANCE_TOPICS, guidanceTopic } from "@portents/guidance";
import { SqliteStorage, installLocalServer, startServer } from "@portents/server";
import { createHttpCommandClient, type CommandClientOptions } from "@portents/client";
import type { ConfiguredCommandClient } from "@portents/client/node";
import type { Command, ResultFor } from "@portents/client/protocol";
import { saveRemoteCommandConfig } from "@portents/client/node";

/** The same registry the extension builds, so these tests see the shipped prose. */
const registry: ContentRegistry = createRegistry(commonContent);
import { after, before, describe, it } from "node:test";

const home = mkdtempSync(join(tmpdir(), "portents-ext-"));
const fakeSessionFile = join(home, "persisted-session.jsonl");
writeFileSync(fakeSessionFile, "{}\n");
process.env.PORTENTS_DATA_DIR = home;
delete process.env.PORTENTS_ENDPOINT;
delete process.env.PORTENTS_CREDENTIAL;
let closeFixtureServer: (() => Promise<void>) | undefined;
before(async () => {
	const installed = await installLocalServer({ dataDir: home, host: "127.0.0.1" });
	const server = await startServer({ dataDir: home, host: "127.0.0.1", port: 0 });
	closeFixtureServer = server.close;
	await saveRemoteCommandConfig(`http://127.0.0.1:${server.port}`, installed.credential);
});
after(async () => {
	await closeFixtureServer?.();
	rmSync(home, { recursive: true, force: true });
});

interface ToolDef {
	name: string;
	description: string;
	promptGuidelines?: string[];
	parameters: unknown;
	execute: (
		id: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
		onUpdate?: unknown,
		ctx?: unknown,
	) => Promise<{ content: Array<{ type: string; text: string }>; details?: Record<string, unknown> }>;
}

interface CommandDef {
	description: string;
	handler: (args: string, ctx: unknown) => Promise<void> | void;
	getArgumentCompletions?: (prefix: string) => unknown;
}

interface Harness {
	tools: Map<string, ToolDef>;
	commands: Map<string, CommandDef>;
	handlers: Map<string, Array<(event: unknown, ctx: unknown) => unknown>>;
	entries: Array<{ type?: string; customType?: string; data?: unknown; message?: Record<string, unknown> }>;
	messages: Array<{ message: Record<string, unknown>; options?: Record<string, unknown> }>;
	widgets: Record<string, string[]>;
	statuses: Record<string, string | undefined>;
	notifications: Array<{ text: string; level: string }>;
	confirms: Array<{ title: string; message: string }>;
	confirmAnswer: boolean;
	sessionPersisted: boolean;
	activeTools: string[];
	activeSetCalls: string[][];
}

/** Stand-ins for pi's own tools, which the extension must never switch off. */
const BUILTIN_TOOLS = ["read", "bash", "edit"];

/**
 * Every piece of prose this extension can put in front of a model.
 *
 * Taken from the packages rather than by walking a directory, which is what these
 * tests used to do. The prose moved out of this package -- neutral guidance to
 * `@portents/guidance`, system rules to the content packs -- and checking the shipped
 * strings is both simpler and closer to what a session actually sees.
 */
function allGuidance(reg: ContentRegistry): Array<{ label: string; text: string }> {
	return [
		{ label: "core", text: CORE_GUIDANCE },
		...GUIDANCE_TOPICS.map((topic) => ({ label: `topic:${topic}`, text: guidanceTopic(topic)! })),
		...reg.guidanceIds().map((id) => ({ label: `system:${id}`, text: reg.guidanceFor(id)!.body })),
	];
}

function makeHarness(sessionManager?: SessionManager) {
	const h: Harness = {
		tools: new Map(),
		commands: new Map(),
		handlers: new Map(),
		entries: [],
		sessionPersisted: true,
		messages: [],
		widgets: {},
		statuses: {},
		notifications: [],
		confirms: [],
		confirmAnswer: true,
		activeTools: [...BUILTIN_TOOLS],
		activeSetCalls: [],
	};
	const pi = {
		registerTool: (tool: ToolDef) => {
			h.tools.set(tool.name, tool);
			if (!h.activeTools.includes(tool.name)) h.activeTools.push(tool.name);
		},
		getActiveTools: () => [...h.activeTools],
		setActiveTools: (names: string[]) => {
			h.activeSetCalls.push([...names]);
			h.activeTools = names.filter((name) => h.tools.has(name) || BUILTIN_TOOLS.includes(name));
		},
		registerCommand: (name: string, def: CommandDef) => h.commands.set(name, def),
		on: (event: string, handler: (e: unknown, c: unknown) => unknown) => {
			h.handlers.set(event, [...(h.handlers.get(event) ?? []), handler]);
		},
		appendEntry: (customType: string, data: unknown) => {
			h.entries.push({ type: "custom", customType, data });
			sessionManager?.appendCustomEntry(customType, data);
		},
		sendMessage: (message: Record<string, unknown>, options?: Record<string, unknown>) => {
			h.messages.push({ message, options });
			h.entries.push({ type: "message", message: { role: "custom", ...message, timestamp: Date.now() } });
			if (sessionManager) {
				sessionManager.appendCustomMessageEntry(String(message.customType ?? ""), (message.content ?? "") as string, message.display === true, message.details);
			}
		},
		sendUserMessage: () => {},
	};
	return { pi, h };
}

function makeCtx(h: Harness, overrides: Record<string, unknown> = {}) {
	return {
		hasUI: true,
		mode: "tui",
		cwd: home,
		isIdle: () => true,
		sessionManager: {
			getEntries: () => h.entries.map((entry) => (entry.type === "message" ? entry : { type: "custom", ...entry })),
			getBranch: () => h.entries.map((entry) => (entry.type === "message" ? entry : { type: "custom", ...entry })),
			getSessionFile: () => (h.sessionPersisted ? fakeSessionFile : undefined),
		},
		ui: {
			notify: (text: string, level = "info") => h.notifications.push({ text, level }),
			setStatus: (key: string, value: string | undefined) => {
				h.statuses[key] = value;
			},
			setWidget: (key: string, lines: string[]) => {
				h.widgets[key] = lines;
			},
			select: async () => undefined,
			confirm: async (title: string, message: string) => {
				h.confirms.push({ title, message });
				return h.confirmAnswer;
			},
			input: async () => undefined,
		},
		...overrides,
	};
}

function persistToolResult(
	h: Harness,
	toolCallId: string,
	toolName: string,
	result: { content: Array<{ type: string; text: string }>; details?: Record<string, unknown> },
): void {
	h.entries.push({
		type: "message",
		message: {
			role: "toolResult",
			toolCallId,
			toolName,
			content: result.content,
			details: result.details,
			isError: false,
			timestamp: Date.now(),
		},
	});
}

function appendAssistantMessage(sessionManager: SessionManager): void {
	sessionManager.appendMessage({
		role: "assistant",
		content: [],
		timestamp: Date.now(),
	} as never);
}

async function settle(h: Harness, ctx: unknown): Promise<void> {
	for (const handler of h.handlers.get("agent_settled") ?? []) await handler({}, ctx);
}

function selectedCampaignId(h: Harness): string | undefined {
	for (const entry of [...h.entries].reverse()) {
		if (entry.customType !== "portents-active-campaign") continue;
		const data = entry.data as { campaignId?: string };
		if (data.campaignId) return data.campaignId;
	}
	return undefined;
}

/**
 * pi is an ordinary devDependency, so this suite simply runs.
 *
 * It did not used to be. `@earendil-works/pi-coding-agent` and `pi-ai` were
 * symlinked out of an installed pi, on the belief that they were not on any registry
 * this machine could reach -- a belief that was wrong, and that cost two failure
 * modes: `pnpm install` hit EPERM chmodding pi's read-only bin scripts, and pnpm
 * pruned the links it did not know about. Roughly two hundred lines of linking,
 * unlinking and self-healing hooks were replaced by two lines in `devDependencies`.
 *
 * The three-state detection that lived here went with them. It existed to tell "pi
 * absent" from "pi present but unimportable", because a dereferenced copy could not
 * resolve its own `chalk` and this suite silently dropped 38 tests while exiting 0.
 * A normal dependency cannot be half-installed, so that distinction has no subject:
 * if the import fails now, the suite fails, which is correct.
 */
const extensionModule = await import("./index.ts");
const loaded = extensionModule.default as (pi: unknown) => void;
const createPortentsExtension = extensionModule.createPortentsExtension as typeof extensionModule.createPortentsExtension;

describe("configured content", () => {
	it("rejects an exact registry combined with extra packs", () => {
		assert.throws(() => createPortentsExtension({ registry: createRegistry([]), extraPacks: [] }), /either registry or extraPacks/);
	});
});

describe("remote server transport", () => {
	it("uses saved endpoint credentials for durable authenticated campaign rolls", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "portents-pi-remote-"));
		const previousDataDir = process.env.PORTENTS_DATA_DIR;
		const previousEndpoint = process.env.PORTENTS_ENDPOINT;
		const previousCredential = process.env.PORTENTS_CREDENTIAL;
		const installed = await installLocalServer({ dataDir, host: "127.0.0.1" });
		const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
		try {
			process.env.PORTENTS_DATA_DIR = dataDir;
			delete process.env.PORTENTS_ENDPOINT;
			delete process.env.PORTENTS_CREDENTIAL;
			await saveRemoteCommandConfig(`http://127.0.0.1:${server.port}`, installed.credential);
			const { pi, h } = makeHarness();
			createPortentsExtension()(pi as never);
			const ctx = makeCtx(h);
			const campaignResult = await h.tools
				.get("portents_campaign")!
				.execute("remote-create", { action: "create", name: "Remote Pi Campaign", system: "generic" }, undefined, undefined, ctx);
			assert.match(campaignResult.content[0].text, /Remote Pi Campaign/);
			const campaignId = selectedCampaignId(h)!;
			const roll = await h.tools.get("portents_roll")!.execute("remote-roll", { expression: "1d1", kind: "damage" }, undefined, undefined, ctx);
			assert.match(roll.content[0].text, /1/);
			const remoteClient = createHttpCommandClient({
				endpoint: `http://127.0.0.1:${server.port}`,
				credential: installed.credential,
			});
			const campaigns = await remoteClient.execute({ type: "campaign.list" });
			assert.equal(campaigns.campaigns.length, 1);
			assert.equal(campaigns.campaigns[0]?.name, "Remote Pi Campaign");
			const context = await remoteClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(context.campaign.rolls, 1);
			assert.equal(context.recentLedger.length, 1);
			assert.equal(context.recentLedger[0]?.kind, "damage");
		} finally {
			if (previousDataDir === undefined) delete process.env.PORTENTS_DATA_DIR;
			else process.env.PORTENTS_DATA_DIR = previousDataDir;
			if (previousEndpoint === undefined) delete process.env.PORTENTS_ENDPOINT;
			else process.env.PORTENTS_ENDPOINT = previousEndpoint;
			if (previousCredential === undefined) delete process.env.PORTENTS_CREDENTIAL;
			else process.env.PORTENTS_CREDENTIAL = previousCredential;
			await server.close();
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	it("reports unavailable configured servers without exposing credentials or creating local storage", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "portents-pi-unavailable-"));
		const previousDataDir = process.env.PORTENTS_DATA_DIR;
		const previousEndpoint = process.env.PORTENTS_ENDPOINT;
		const previousCredential = process.env.PORTENTS_CREDENTIAL;
		const secret = "pi-test-secret-must-not-appear";
		try {
			process.env.PORTENTS_DATA_DIR = dataDir;
			process.env.PORTENTS_ENDPOINT = "http://127.0.0.1:1";
			process.env.PORTENTS_CREDENTIAL = secret;
			const { pi, h } = makeHarness();
			createPortentsExtension()(pi as never);
			await assert.rejects(
				() => h.tools.get("portents_campaign")!.execute("offline", { action: "list" }, undefined, undefined, makeCtx(h)),
				(error: Error) => {
					assert.match(error.message, /server|start/i);
					assert.equal(error.message.includes(secret), false);
					return true;
				},
			);
			assert.equal(existsSync(join(dataDir, "portents.sqlite")), false);
			assert.equal(existsSync(join(dataDir, "cli-credentials.json")), false);
		} finally {
			if (previousDataDir === undefined) delete process.env.PORTENTS_DATA_DIR;
			else process.env.PORTENTS_DATA_DIR = previousDataDir;
			if (previousEndpoint === undefined) delete process.env.PORTENTS_ENDPOINT;
			else process.env.PORTENTS_ENDPOINT = previousEndpoint;
			if (previousCredential === undefined) delete process.env.PORTENTS_CREDENTIAL;
			else process.env.PORTENTS_CREDENTIAL = previousCredential;
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
	it("uses the independently configured server registry for custom table rolls", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "portents-pi-custom-registry-"));
		const fallbackDir = mkdtempSync(join(tmpdir(), "portents-pi-custom-registry-fallback-"));
		const names = ["PORTENTS_DATA_DIR", "PORTENTS_ENDPOINT", "PORTENTS_CREDENTIAL"] as const;
		const previous = new Map(names.map((name) => [name, process.env[name]]));
		const customPack = {
			id: "server-only-pack",
			tables: [
				{
					id: "server-only-table",
					name: "Server-only table",
					dice: "1d1",
					entries: [{ range: [1, 1] as const, text: "from the independent server registry" }],
				},
			],
		};
		const serverRegistry = createRegistry([...commonContent, customPack]);
		const installed = await installLocalServer({ dataDir, host: "127.0.0.1" });
		const server = await startServer({ dataDir, host: "127.0.0.1", port: 0, registry: serverRegistry });
		try {
			process.env.PORTENTS_DATA_DIR = fallbackDir;
			process.env.PORTENTS_ENDPOINT = `http://127.0.0.1:${server.port}`;
			process.env.PORTENTS_CREDENTIAL = installed.credential;
			const { pi, h } = makeHarness();
			createPortentsExtension({ extraPacks: [customPack] })(pi as never);
			const result = await h.tools
				.get("portents_table")!
				.execute("custom-server-table", { action: "roll", table: "server-only-table" }, undefined, undefined, makeCtx(h));
			assert.match(result.content[0]?.text ?? "", /from the independent server registry/);
			assert.equal(existsSync(join(fallbackDir, "portents.sqlite")), false);
			assert.equal(existsSync(join(fallbackDir, "cli-credentials.json")), false);
		} finally {
			for (const [name, value] of previous) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			await server.close();
			rmSync(dataDir, { recursive: true, force: true });
			rmSync(fallbackDir, { recursive: true, force: true });
		}
	});

	it("preserves authentication errors and never falls back to local storage", async () => {
		const serverDataDir = mkdtempSync(join(tmpdir(), "portents-pi-invalid-auth-server-"));
		const fallbackDir = mkdtempSync(join(tmpdir(), "portents-pi-invalid-auth-fallback-"));
		const names = ["PORTENTS_DATA_DIR", "PORTENTS_ENDPOINT", "PORTENTS_CREDENTIAL"] as const;
		const previous = new Map(names.map((name) => [name, process.env[name]]));
		const installed = await installLocalServer({ dataDir: serverDataDir, host: "127.0.0.1" });
		const server = await startServer({ dataDir: serverDataDir, host: "127.0.0.1", port: 0 });
		const invalidCredential = "invalid-remote-credential";
		try {
			process.env.PORTENTS_DATA_DIR = fallbackDir;
			process.env.PORTENTS_ENDPOINT = `http://127.0.0.1:${server.port}`;
			process.env.PORTENTS_CREDENTIAL = invalidCredential;
			const { pi, h } = makeHarness();
			createPortentsExtension()(pi as never);
			await assert.rejects(
				() => h.tools.get("portents_campaign")!.execute("invalid-auth", { action: "list" }, undefined, undefined, makeCtx(h)),
				(error: Error) => {
					assert.equal(error.name, "ProtocolCommandError");
					assert.equal(error.message, "Authentication is required");
					assert.doesNotMatch(error.message, new RegExp(invalidCredential));
					return true;
				},
			);
			assert.equal(existsSync(join(fallbackDir, "portents.sqlite")), false);
			assert.equal(existsSync(join(fallbackDir, "cli-credentials.json")), false);
		} finally {
			for (const [name, value] of previous) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			await server.close();
			rmSync(serverDataDir, { recursive: true, force: true });
			rmSync(fallbackDir, { recursive: true, force: true });
		}
	});

	it("resumes an id-less legacy roll over HTTP without inventing actor attribution", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "portents-pi-legacy-roll-"));
		const installed = await installLocalServer({ dataDir, host: "127.0.0.1" });
		let server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
		try {
			const httpClient = createHttpCommandClient({
				endpoint: `http://127.0.0.1:${server.port}`,
				credential: installed.credential,
			});
			const { pi, h } = makeHarness();
			createPortentsExtension({ client: httpClient })(pi as never);
			const ctx = makeCtx(h);
			await h.handlers.get("session_start")![0]({}, ctx);
			await h.tools
				.get("portents_campaign")!
				.execute("legacy-create", { action: "create", name: "Legacy Actor", system: "generic" }, undefined, undefined, ctx);
			const campaignId = selectedCampaignId(h)!;
			assert.ok(campaignId);

			const port = server.port;
			await server.close();
			const storage = new SqliteStorage(join(dataDir, "portents.sqlite"));
			try {
				const root = `campaigns/${campaignId}/campaigns/legacy-actor`;
				const campaignText = await storage.read(`${root}/campaign.md`);
				assert.ok(campaignText);
				const campaign = parseDocument(campaignText);
				await storage.write(
					`${root}/campaign.md`,
					stringifyDocument({
						data: {
							...campaign.data,
							pendingRoll: {
								expression: "1d20+3",
								reason: "legacy request without actor",
								requestedAt: "2026-01-01T00:00:00.000Z",
							},
						},
						body: campaign.body,
					}),
				);
			} finally {
				await storage.close();
			}
			server = await startServer({ dataDir, host: "127.0.0.1", port });

			await h.commands.get("roll")!.handler("1d20+3", ctx);
			await settle(h, ctx);
			const context = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			const rollEntries = context.recentLedger.filter((entry) => entry.kind === "roll");
			assert.equal(context.campaign.rolls, 1);
			assert.equal(rollEntries.length, 1, "resuming the legacy request appends exactly one ledger result");
			const recovery = h.entries.filter((entry) => entry.customType === "portents-roll-recovery").at(-1)?.data as Record<string, unknown> | undefined;
			assert.ok(recovery);
			assert.equal("actor" in recovery, false, "recovery metadata preserves the absent legacy actor");
			const delivery = (h.messages.at(-1)?.message.details as { portentsRollDelivery?: Record<string, unknown> } | undefined)?.portentsRollDelivery;
			assert.ok(delivery);
			assert.equal("actor" in delivery, false, "delivery metadata preserves the absent legacy actor");
			assert.equal(context.pendingRoll, undefined, "the original request is acknowledged");
			assert.match(h.messages.at(-1)?.message.content as string, new RegExp(rollEntries[0]!.id));
			await server.close();
			const ledgerStorage = new SqliteStorage(join(dataDir, "portents.sqlite"));
			try {
				const ledgerText = await ledgerStorage.read(`campaigns/${campaignId}/campaigns/legacy-actor/rolls.jsonl`);
				assert.ok(ledgerText);
				const ledgerRecords = ledgerText
					.trim()
					.split(/\r?\n/)
					.map((line) => JSON.parse(line) as Record<string, unknown>);
				assert.equal(ledgerRecords.length, 1);
				assert.equal("actor" in ledgerRecords[0]!, false, "the server ledger does not invent actor attribution");
			} finally {
				await ledgerStorage.close();
			}
		} finally {
			await server.close();
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	it("binds an id-less legacy roll only when /roll supplies its exact expression", async () => {
		let requests = 0;
		let resolves = 0;
		let acknowledgements = 0;
		const legacyPending = {
			expression: "1d20+3",
			reason: "legacy request",
			requestedAt: "2026-01-01T00:00:00.000Z",
		};
		const client: ConfiguredCommandClient = {
			async execute<C extends Command>(command: C): Promise<ResultFor<C>> {
				let result: unknown;
				if (command.type === "campaign.brief") {
					result = { type: "text", text: "legacy campaign" };
				} else if (command.type === "campaign.context") {
					result = {
						type: "context",
						audience: "gm",
						campaign: { name: "Legacy", system: "generic", systemLine: "generic" },
						characters: [],
						clocks: [],
						pendingRoll: legacyPending,
						recentLedger: [],
						resources: [],
					};
				} else if (command.type === "campaign.roll.request") {
					requests++;
					assert.equal(command.actor, undefined, "legacy actor absence must be preserved when binding the request");
					result = { type: "empty" };
				} else if (command.type === "campaign.roll.resolve") {
					resolves++;
					result = { type: "roll", lines: ["r-1  18"], totals: [18], ledger: [{ id: "r-1", kind: "roll" }] };
				} else if (command.type === "campaign.roll.acknowledge") {
					acknowledgements++;
					result = { type: "empty" };
				} else {
					throw new Error(`Unexpected command ${command.type}`);
				}
				return result as ResultFor<C>;
			},
			async executeWithRevision<C extends Command>(command: C): Promise<{ result: ResultFor<C>; revision: number }> {
				return { result: await this.execute(command), revision: 1 };
			},
		};
		const { pi, h } = makeHarness();
		h.entries.push({ customType: "portents-active-campaign", data: { campaignId: "legacy-campaign" } });
		createPortentsExtension({ client })(pi as never);
		const ctx = makeCtx(h);
		await h.handlers.get("session_start")![0]({}, ctx);

		await h.commands.get("roll")!.handler("1d20+4", ctx);
		assert.equal(requests, 0, "mismatched expression must not bind the legacy request");
		assert.equal(resolves, 0, "mismatched expression must not resolve the legacy request");
		assert.equal(h.messages.length, 0, "mismatched expression must not emit a roll");

		await h.commands.get("roll")!.handler("1d20+3", ctx);
		assert.equal(requests, 1, "exact expression binds the legacy request once");
		assert.equal(resolves, 1, "exact expression resolves once");
		await settle(h, ctx);
		assert.equal(acknowledgements, 1, "exact expression acknowledges once");
		assert.match(h.messages.at(-1)?.message.content as string, /`r-1`/);
	});

	it("replays a committed player roll after its HTTP response is lost", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "portents-pi-retry-"));
		const installed = await installLocalServer({ dataDir, host: "127.0.0.1" });
		const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
		const httpClient = createHttpCommandClient({
			endpoint: `http://127.0.0.1:${server.port}`,
			credential: installed.credential,
		});
		let resolveAttempts = 0;
		let losePostResolveStatus = true;
		let loseAckResponses = 0;
		let acknowledgeAttempts = 0;
		let loseResolveBeforeCommit = 0;
		let loseAckBeforeCommit = 0;
		const client: ConfiguredCommandClient = {
			async execute<C extends Command>(command: C, options?: CommandClientOptions): Promise<ResultFor<C>> {
				if (command.type === "campaign.roll.acknowledge") acknowledgeAttempts++;
				if (command.type === "campaign.roll.resolve" && loseResolveBeforeCommit > 0) {
					loseResolveBeforeCommit--;
					throw new Error("simulated lost resolve before commit");
				}
				if (command.type === "campaign.roll.acknowledge" && loseAckBeforeCommit > 0) {
					loseAckBeforeCommit--;
					throw new Error("simulated lost acknowledgement before commit");
				}
				const result = await httpClient.execute(command, options);
				if (command.type === "campaign.roll.resolve") {
					resolveAttempts++;
					if (resolveAttempts <= 2) throw new Error("simulated lost response");
				}
				if (command.type === "campaign.context" && resolveAttempts >= 3 && losePostResolveStatus) {
					losePostResolveStatus = false;
					throw new Error("simulated status refresh failure");
				}
				if (command.type === "campaign.roll.acknowledge" && loseAckResponses > 0) {
					loseAckResponses--;
					throw new Error("simulated lost acknowledgement response");
				}
				return result as ResultFor<C>;
			},
			executeWithRevision: httpClient.executeWithRevision,
		};
		try {
			const { pi, h } = makeHarness();
			createPortentsExtension({ client })(pi as never);
			const ctx = makeCtx(h);
			await h.handlers.get("session_start")![0]({}, ctx);
			await h.tools
				.get("portents_campaign")!
				.execute("create-for-retry", { action: "create", name: "Retry Test", system: "generic" }, undefined, undefined, ctx);
			const campaignId = selectedCampaignId(h)!;
			const result = await h.tools
				.get("portents_ask_roll")!
				.execute("ask-for-retry", { expression: "1d20+3", reason: "response-loss test" }, undefined, undefined, ctx);
			assert.match(result.content[0]!.text, /Could not resolve/);
			assert.equal(resolveAttempts, 2);
			const { pi: restartedPi, h: restartedHarness } = makeHarness();
			restartedHarness.entries.push(...h.entries);
			createPortentsExtension({ client })(restartedPi as never);
			const restartedCtx = makeCtx(restartedHarness);
			await restartedHarness.handlers.get("session_start")![0]({}, restartedCtx);
			await restartedHarness.tools
				.get("portents_campaign")!
				.execute("resume-after-loss", { action: "load", name: campaignId }, undefined, undefined, restartedCtx);
			await restartedHarness.commands.get("roll")!.handler("1d20+3", restartedCtx);
			await settle(restartedHarness, restartedCtx);
			assert.equal(resolveAttempts, 2, "recovery should use the committed result without another resolve request");
			const context = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(context.campaign.rolls, 1);
			assert.equal(context.recentLedger.filter((entry) => entry.kind === "roll").length, 1);
			const rollEntry = context.recentLedger.find((entry) => entry.kind === "roll");
			assert.ok(rollEntry);
			const recoveredText = restartedHarness.messages.at(-1)?.message.content as string | undefined;
			assert.ok(recoveredText?.includes(rollEntry.id), "restart recovery must return the original ledger citation");
			assert.equal(context.pendingRoll, undefined, "recovery acknowledges the completed request");
			const pendingRevision = await httpClient.executeWithRevision({ type: "campaign.brief", campaignId });
			if (pendingRevision.revision === undefined) throw new Error("Server did not return a campaign revision");
			await httpClient.execute(
				{
					type: "campaign.roll.request",
					campaignId,
					requestId: "r".repeat(128),
					expression: "1d20+4",
					reason: "long request id",
					kind: "roll",
					actor: "player",
					audience: "player",
				},
				{
					expectedRevision: pendingRevision.revision,
					idempotencyKey: "long-request-create",
				},
			);
			await h.commands.get("roll")!.handler("1d20+4", ctx);
			await settle(h, ctx);
			const afterLongRequest = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(afterLongRequest.pendingRoll, undefined);
			assert.equal(afterLongRequest.campaign.rolls, 2);
			const ackResult = await h.tools
				.get("portents_ask_roll")!
				.execute("ask-lost-ack", { expression: "1d20+6", reason: "lost acknowledgement response" }, undefined, undefined, ctx);
			const delivery = ackResult.details?.portentsRollDelivery as { requestId?: string } | undefined;
			assert.ok(delivery?.requestId);
			const requestId = delivery.requestId!;
			const recoveryEntry = h.entries.filter((entry) => entry.customType === "portents-roll-recovery").at(-1)?.data as
				| {
						campaignId?: string;
						requestId?: string;
						toolCallId?: string;
						result?: { ledger?: Array<{ id: string }> };
				  }
				| undefined;
			assert.equal(recoveryEntry?.campaignId, campaignId);
			assert.equal(recoveryEntry?.requestId, requestId);
			assert.equal(recoveryEntry?.toolCallId, "ask-lost-ack");
			const beforeTranscript = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(beforeTranscript.campaign.rolls, 3);
			assert.ok(beforeTranscript.pendingRoll, "the server keeps the result pending until transcript delivery");

			await h.tools
				.get("portents_campaign")!
				.execute("create-second-campaign", { action: "create", name: "Second Recovery Campaign", system: "generic" }, undefined, undefined, ctx);
			const secondCampaignId = selectedCampaignId(h)!;
			const otherCampaignResult = await h.tools
				.get("portents_ask_roll")!
				.execute("same-details-other-campaign", { expression: "1d20+6", reason: "lost acknowledgement response" }, undefined, undefined, ctx);
			persistToolResult(h, "same-details-other-campaign", "portents_ask_roll", otherCampaignResult);
			await settle(h, ctx);
			const secondCampaignContext = await httpClient.execute({
				type: "campaign.context",
				campaignId: secondCampaignId,
				audience: "gm",
			});
			assert.equal(secondCampaignContext.campaign.rolls, 1, "an unresolved result from another campaign must not block this campaign");
			assert.ok(
				h.entries.some((entry) => {
					if (entry.customType !== "portents-roll-recovery") return false;
					const recovery = entry.data as { requestId?: string } | undefined;
					return recovery?.requestId === requestId;
				}),
				"delivering another campaign's result must not overwrite the unresolved recovery",
			);
			await h.tools.get("portents_campaign")!.execute("restore-first-campaign", { action: "load", name: campaignId }, undefined, undefined, ctx);
			const sessionAEntries = [...h.entries];
			h.entries = [{ customType: "portents-active-campaign", data: { campaignId: secondCampaignId } }];
			await h.handlers.get("session_start")![0]({}, ctx);
			const switchedSessionResult = await h.tools
				.get("portents_ask_roll")!
				.execute("same-details-new-session", { expression: "1d20+6", reason: "lost acknowledgement response" }, undefined, undefined, ctx);
			persistToolResult(h, "same-details-new-session", "portents_ask_roll", switchedSessionResult);
			await settle(h, ctx);
			const afterSessionSwitch = await httpClient.execute({
				type: "campaign.context",
				campaignId: secondCampaignId,
				audience: "gm",
			});
			assert.equal(afterSessionSwitch.campaign.rolls, 2, "a new session must not inherit stale recovery state");

			h.entries = sessionAEntries;
			await h.handlers.get("session_start")![0]({}, ctx);
			const { pi: ackRestartPi, h: ackRestartHarness } = makeHarness();
			ackRestartHarness.entries.push(...sessionAEntries);
			createPortentsExtension({ client })(ackRestartPi as never);
			const ackRestartCtx = makeCtx(ackRestartHarness);
			await ackRestartHarness.handlers.get("session_start")![0]({}, ackRestartCtx);
			const recoveredResult = await ackRestartHarness.tools
				.get("portents_ask_roll")!
				.execute("ask-lost-ack", { expression: "1d20+6", reason: "lost acknowledgement response" }, undefined, undefined, ackRestartCtx);
			const recoveredDelivery = recoveredResult.details?.portentsRollDelivery as { requestId?: string } | undefined;
			assert.equal(recoveredDelivery?.requestId, requestId, "restart replays the same request ID and result");
			assert.ok(recoveredResult.content[0]!.text.includes(recoveryEntry!.result!.ledger![0]!.id));
			assert.equal(resolveAttempts, 6, "same tool call recovery must not resolve again");
			const recoveryKindMismatch = await ackRestartHarness.tools
				.get("portents_ask_roll")!
				.execute("ask-lost-ack", { expression: "1d20+6", reason: "lost acknowledgement response", kind: "save" }, undefined, undefined, ackRestartCtx);
			assert.match(recoveryKindMismatch.content[0]!.text, /different completed roll/);
			assert.equal(resolveAttempts, 6, "a same-call-ID retry with another kind cannot replay the result");
			ackRestartHarness.sessionPersisted = false;
			persistToolResult(ackRestartHarness, "ask-lost-ack", "portents_ask_roll", recoveredResult);
			await settle(ackRestartHarness, ackRestartCtx);
			const beforeSessionPersistence = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.ok(beforeSessionPersistence.pendingRoll, "a transcript entry in an unsaved session is not durable delivery evidence");
			ackRestartHarness.sessionPersisted = true;
			const validResultIndex = ackRestartHarness.entries.findIndex((entry) => entry.type === "message" && entry.message?.toolCallId === "ask-lost-ack");
			assert.notEqual(validResultIndex, -1);
			const [validToolResultEntry] = ackRestartHarness.entries.splice(validResultIndex, 1);
			const deliveryMetadata = recoveredResult.details?.portentsRollDelivery as Record<string, unknown>;
			const alteredDelivery = (changes: Record<string, unknown>) => ({
				content: recoveredResult.content,
				details: {
					...(recoveredResult.details ?? {}),
					portentsRollDelivery: { ...deliveryMetadata, ...changes },
				},
			});
			const invalidEvidence = [
				{ toolCallId: "ask-lost-ack", toolName: "portents_roll", result: recoveredResult },
				{ toolCallId: "unrelated-tool-call", toolName: "portents_ask_roll", result: recoveredResult },
				{ toolCallId: "ask-lost-ack", toolName: "portents_ask_roll", result: alteredDelivery({ campaignId: "another-campaign" }) },
				{ toolCallId: "ask-lost-ack", toolName: "portents_ask_roll", result: alteredDelivery({ expression: "2d6" }) },
				{ toolCallId: "ask-lost-ack", toolName: "portents_ask_roll", result: alteredDelivery({ kind: "save" }) },
				{ toolCallId: "ask-lost-ack", toolName: "portents_ask_roll", result: alteredDelivery({ actor: "different actor" }) },
			];
			for (const evidence of invalidEvidence) {
				const entryIndex = ackRestartHarness.entries.length;
				persistToolResult(ackRestartHarness, evidence.toolCallId, evidence.toolName, evidence.result);
				await settle(ackRestartHarness, ackRestartCtx);
				const context = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
				assert.ok(context.pendingRoll, `unrelated ${evidence.toolName} delivery evidence must not acknowledge the request`);
				ackRestartHarness.entries.splice(entryIndex, 1);
			}
			assert.ok(validToolResultEntry);
			ackRestartHarness.entries.push(validToolResultEntry);
			const acknowledgeAttemptsBeforeLoss = acknowledgeAttempts;
			loseAckResponses = 2;
			await settle(ackRestartHarness, ackRestartCtx);
			assert.equal(acknowledgeAttempts - acknowledgeAttemptsBeforeLoss, 2, "both lost responses should be retried");
			const afterLostAck = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(afterLostAck.campaign.rolls, 3);
			assert.equal(
				ackRestartHarness.entries.some((entry) => {
					if (entry.customType !== "portents-roll-recovery-delivered") return false;
					const data = entry.data as { requestId?: string } | undefined;
					return data?.requestId === requestId;
				}),
				false,
				"lost acknowledgement responses must leave recovery available",
			);

			const { pi: finalPi, h: finalHarness } = makeHarness();
			finalHarness.entries.push(...ackRestartHarness.entries);
			createPortentsExtension({ client })(finalPi as never);
			const finalCtx = makeCtx(finalHarness);
			const acknowledgeAttemptsBeforeRestart = acknowledgeAttempts;
			await finalHarness.handlers.get("session_start")![0]({}, finalCtx);
			assert.equal(acknowledgeAttempts, acknowledgeAttemptsBeforeRestart + 1, "restart retries the durable acknowledgment");
			const afterRecovery = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(afterRecovery.campaign.rolls, 3, "transcript recovery must not append another roll");
			assert.equal(afterRecovery.recentLedger.filter((entry) => entry.reason === "lost acknowledgement response").length, 1);
			const deliveredEntry = finalHarness.entries.find((entry) => {
				if (entry.customType !== "portents-roll-recovery-delivered") return false;
				const data = entry.data as { requestId?: string } | undefined;
				return data?.requestId === requestId;
			});
			assert.ok(
				deliveredEntry,
				`a persisted transcript result reconciles the durable server acknowledgement: ${JSON.stringify(
					finalHarness.entries.filter(
						(entry) => entry.customType === "portents-roll-recovery" || entry.customType === "portents-roll-recovery-delivered" || entry.type === "message",
					),
				)}`,
			);
			const sameToolCallReplay = await finalHarness.tools
				.get("portents_ask_roll")!
				.execute("ask-lost-ack", { expression: "1d20+6", reason: "lost acknowledgement response" }, undefined, undefined, finalCtx);
			const replayedDelivery = sameToolCallReplay.details?.portentsRollDelivery as { requestId?: string } | undefined;
			assert.equal(replayedDelivery?.requestId, requestId);
			const persistedKindMismatch = await finalHarness.tools
				.get("portents_ask_roll")!
				.execute("ask-lost-ack", { expression: "1d20+6", reason: "lost acknowledgement response", kind: "save" }, undefined, undefined, finalCtx);
			assert.match(persistedKindMismatch.content[0]!.text, /different roll details or campaign/);
			assert.equal(resolveAttempts, 6, "persisted replay also rejects a changed roll kind");
			assert.equal(resolveAttempts, 6, "replaying a persisted tool result must not issue another roll");
			await finalHarness.tools
				.get("portents_campaign")!
				.execute("switch-to-second-campaign", { action: "load", name: secondCampaignId }, undefined, undefined, finalCtx);
			const staleCampaignReplay = await finalHarness.tools
				.get("portents_ask_roll")!
				.execute("ask-lost-ack", { expression: "1d20+6", reason: "lost acknowledgement response" }, undefined, undefined, finalCtx);
			assert.match(staleCampaignReplay.content[0]!.text, /different roll details or campaign/);
			assert.equal(resolveAttempts, 6, "a persisted result must not leak into another active campaign");
			await finalHarness.tools
				.get("portents_campaign")!
				.execute("switch-back-to-first-campaign", { action: "load", name: campaignId }, undefined, undefined, finalCtx);
			const mismatchedRetry = await finalHarness.tools
				.get("portents_ask_roll")!
				.execute("ask-lost-ack", { expression: "2d6", reason: "lost acknowledgement response" }, undefined, undefined, finalCtx);
			assert.match(mismatchedRetry.content[0]!.text, /different roll details or campaign/);
			assert.equal(resolveAttempts, 6, "a mismatched tool retry must not create another roll");

			loseResolveBeforeCommit = 1;
			const laterIdenticalRoll = await finalHarness.tools
				.get("portents_ask_roll")!
				.execute("later-legitimate-identical-roll", { expression: "1d20+6", reason: "lost acknowledgement response" }, undefined, undefined, finalCtx);
			const laterDelivery = laterIdenticalRoll.details?.portentsRollDelivery as { requestId?: string } | undefined;
			assert.ok(laterDelivery?.requestId);
			assert.notEqual(laterDelivery.requestId, requestId, "a new tool call with identical details is a new roll");
			assert.equal(resolveAttempts, 7, "a lost pre-commit resolve request is retried once");
			persistToolResult(finalHarness, "later-legitimate-identical-roll", "portents_ask_roll", laterIdenticalRoll);
			loseAckBeforeCommit = 1;
			await settle(finalHarness, finalCtx);
			const afterIdenticalRoll = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(afterIdenticalRoll.campaign.rolls, 4);
			assert.equal(afterIdenticalRoll.recentLedger.filter((entry) => entry.reason === "lost acknowledgement response").length, 2);
			assert.ok(
				finalHarness.entries.some((entry) => {
					if (entry.customType !== "portents-roll-recovery-delivered") return false;
					const data = entry.data as { requestId?: string } | undefined;
					return data?.requestId === laterDelivery.requestId;
				}),
				"a pre-commit acknowledgement failure is retried after transcript persistence",
			);
		} finally {
			await server.close();
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
	it("refuses in-memory player rolls and reconciles delivery from a real Pi session file", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "portents-pi-session-"));
		const sessionDir = mkdtempSync(join(dataDir, "sessions-"));
		const installed = await installLocalServer({ dataDir, host: "127.0.0.1" });
		const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
		const httpClient = createHttpCommandClient({
			endpoint: `http://127.0.0.1:${server.port}`,
			credential: installed.credential,
		});
		let loseAckResponses = 0;
		let acknowledgeAttempts = 0;
		const client: ConfiguredCommandClient = {
			async execute<C extends Command>(command: C, options?: CommandClientOptions): Promise<ResultFor<C>> {
				if (command.type === "campaign.roll.acknowledge") acknowledgeAttempts++;
				const result = await httpClient.execute(command, options);
				if (command.type === "campaign.roll.acknowledge" && loseAckResponses > 0) {
					loseAckResponses--;
					throw new Error("simulated lost acknowledgement response");
				}
				return result as ResultFor<C>;
			},
			executeWithRevision: httpClient.executeWithRevision,
		};
		try {
			const memoryManager = SessionManager.inMemory(home);
			const { pi: memoryPi, h: memoryHarness } = makeHarness(memoryManager);
			createPortentsExtension({ client })(memoryPi as never);
			const memoryCtx = makeCtx(memoryHarness, { sessionManager: memoryManager });
			await memoryHarness.handlers.get("session_start")![0]({}, memoryCtx);
			await memoryHarness.tools
				.get("portents_campaign")!
				.execute("create-memory-campaign", { action: "create", name: "In-memory Roll Test", system: "generic" }, undefined, undefined, memoryCtx);
			const campaignId = selectedCampaignId(memoryHarness)!;
			assert.ok(campaignId);

			const refusedAsk = await memoryHarness.tools
				.get("portents_ask_roll")!
				.execute("memory-player-roll", { expression: "1d20+3", reason: "no-session refusal" }, undefined, undefined, memoryCtx);
			assert.equal(refusedAsk.details?.error, true);
			assert.match(refusedAsk.content[0]!.text, /persisted Pi session/);
			await memoryHarness.commands.get("roll")!.handler("1d20+3", memoryCtx);
			assert.equal(memoryHarness.messages.length, 0, "an unprompted campaign roll must not mutate from an in-memory session");
			assert.match(memoryHarness.notifications.at(-1)?.text ?? "", /persisted Pi session/);
			const beforePending = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(beforePending.campaign.rolls, 0);
			assert.equal(beforePending.pendingRoll, undefined, "a no-session ask must not create a server request");

			const brief = await httpClient.executeWithRevision({ type: "campaign.brief", campaignId });
			assert.notEqual(brief.revision, undefined);
			await httpClient.execute(
				{
					type: "campaign.roll.request",
					campaignId,
					requestId: "durable-pending-roll",
					expression: "1d20+3",
					reason: "restart recovery",
					kind: "roll",
					actor: "player",
					audience: "player",
				},
				{ expectedRevision: brief.revision!, idempotencyKey: "create-durable-pending-roll" },
			);
			await memoryHarness.commands.get("roll")!.handler("1d20+3", memoryCtx);
			assert.equal(memoryHarness.messages.length, 0, "an in-memory session must not resolve a durable pending request");
			const stillPending = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(stillPending.campaign.rolls, 0);
			assert.equal(stillPending.pendingRoll?.id, "durable-pending-roll");

			const sessionManager = SessionManager.create(home, sessionDir);
			const sessionFile = sessionManager.getSessionFile();
			assert.ok(sessionFile);
			sessionManager.appendCustomEntry("portents-active-campaign", { campaignId });
			assert.equal(existsSync(sessionFile), false, "getSessionFile is only a prospective path before the first assistant flush");

			const { pi, h } = makeHarness(sessionManager);
			createPortentsExtension({ client })(pi as never);
			const ctx = makeCtx(h, { sessionManager });
			await h.handlers.get("session_start")![0]({}, ctx);
			await h.commands.get("roll")!.handler("1d20+3", ctx);
			assert.equal(h.messages.length, 0, "a prospective session path must not authorize resolving a pending roll");
			const beforeFlush = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(beforeFlush.campaign.rolls, 0);
			assert.equal(beforeFlush.pendingRoll?.id, "durable-pending-roll");
			appendAssistantMessage(sessionManager);
			assert.ok(existsSync(sessionFile), "the assistant entry flushes the real SessionManager's initial session file");
			loseAckResponses = 2;
			await h.commands.get("roll")!.handler("1d20+3", ctx);
			assert.equal(h.messages.length, 1);
			const firstMessage = h.messages[0]!.message.content as string;
			appendAssistantMessage(sessionManager);
			const fileBeforeAck = readFileSync(sessionFile, "utf8")
				.trim()
				.split(/\r?\n/)
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			const persistedRollMessage = fileBeforeAck.find((entry) => entry.type === "custom_message" && entry.customType === "portents-roll");
			assert.ok(persistedRollMessage, "the delivery entry is present in SessionManager's JSONL file");
			const slashDelivery = (
				persistedRollMessage.details as {
					portentsRollDelivery?: { requestId?: string; kind?: string; actor?: string };
				}
			).portentsRollDelivery;
			assert.equal(slashDelivery?.requestId, "durable-pending-roll");
			assert.equal(slashDelivery?.kind, "roll");
			assert.equal(slashDelivery?.actor, "player");

			const firstAckAttempt = acknowledgeAttempts;
			await settle(h, ctx);
			assert.equal(acknowledgeAttempts - firstAckAttempt, 2, "both committed acknowledgement responses are lost");
			assert.equal(
				sessionManager.getBranch().some((entry) => entry.type === "custom" && entry.customType === "portents-roll-recovery-delivered"),
				false,
				"lost responses leave the local recovery marker available",
			);
			await h.commands.get("roll")!.handler("1d20+3", ctx);
			assert.equal(h.messages.length, 1, "retrying a delivered slash roll does not emit duplicate narrative");
			assert.equal(h.messages[0]!.message.content, firstMessage);
			const afterSlashRetry = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(afterSlashRetry.campaign.rolls, 1, "the retry retains the original ledger result");
			const originalLedger = afterSlashRetry.recentLedger.find((entry) => entry.reason === "restart recovery");
			assert.ok(originalLedger);
			assert.ok(firstMessage.includes(originalLedger.id), "the retry preserves the original ledger citation");
			assert.equal(afterSlashRetry.pendingRoll, undefined);
			assert.ok(sessionManager.getBranch().some((entry) => entry.type === "custom" && entry.customType === "portents-roll-recovery-delivered"));

			await h.commands.get("roll")!.handler("1d20+3", ctx);
			assert.equal(h.messages.length, 2, "an intentional later /roll remains a new roll");
			const afterIntentionalRoll = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(afterIntentionalRoll.campaign.rolls, 2);
			const campaignRolls = afterIntentionalRoll.recentLedger.filter((entry) => entry.kind === "roll");
			assert.equal(campaignRolls.length, 2);
			const laterLedger = campaignRolls.find((entry) => entry.id !== originalLedger.id);
			assert.ok(laterLedger);
			assert.ok((h.messages[1]!.message.content as string).includes(laterLedger.id));

			const toolResult = await h.tools
				.get("portents_ask_roll")!
				.execute("file-backed-tool-call", { expression: "1d20+2", reason: "file-backed tool result", kind: "save" }, undefined, undefined, ctx);
			const delivery = toolResult.details?.portentsRollDelivery as { requestId?: string; kind?: string; actor?: string } | undefined;
			assert.ok(delivery?.requestId);
			assert.equal(delivery.kind, "save");
			assert.equal(delivery.actor, "player");
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "file-backed-tool-call",
				toolName: "portents_ask_roll",
				content: toolResult.content,
				details: toolResult.details,
				isError: false,
				timestamp: Date.now(),
			} as never);
			appendAssistantMessage(sessionManager);
			const fileWithToolResult = readFileSync(sessionFile, "utf8")
				.trim()
				.split(/\r?\n/)
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			const persistedToolResultEntry = fileWithToolResult.find((entry) => {
				const message = entry.message as { role?: string; toolCallId?: string; toolName?: string } | undefined;
				return message?.role === "toolResult" && message.toolCallId === "file-backed-tool-call" && message.toolName === "portents_ask_roll";
			});
			assert.ok(persistedToolResultEntry, "the successful tool result is persisted as a real Pi SessionManager message");
			const toolDelivery = (persistedToolResultEntry.message as { details?: Record<string, unknown> }).details?.portentsRollDelivery as {
				kind?: string;
				actor?: string;
			};
			assert.equal(toolDelivery.kind, "save");
			assert.equal(toolDelivery.actor, "player");

			loseAckResponses = 2;
			const toolAckAttempt = acknowledgeAttempts;
			await settle(h, ctx);
			assert.equal(acknowledgeAttempts - toolAckAttempt, 2);
			const persistedFileSession = SessionManager.open(sessionFile);
			assert.ok(
				persistedFileSession.getBranch().some((entry) => {
					if (entry.type !== "message") return false;
					const message = entry.message as { role?: string; toolCallId?: string } | undefined;
					return message?.role === "toolResult" && message.toolCallId === "file-backed-tool-call";
				}),
				"reopening the pinned SessionManager restores the persisted tool result",
			);
			const { pi: restartedPi, h: restartedHarness } = makeHarness(persistedFileSession);
			createPortentsExtension({ client })(restartedPi as never);
			const restartedCtx = makeCtx(restartedHarness, { sessionManager: persistedFileSession });
			const restartAckAttempt = acknowledgeAttempts;
			await restartedHarness.handlers.get("session_start")![0]({}, restartedCtx);
			assert.equal(acknowledgeAttempts - restartAckAttempt, 1, "restart reconciles the persisted tool result against the durable server request");
			const afterRestart = await httpClient.execute({ type: "campaign.context", campaignId, audience: "gm" });
			assert.equal(afterRestart.campaign.rolls, 3);
			assert.equal(afterRestart.pendingRoll, undefined);
			assert.ok(persistedFileSession.getBranch().some((entry) => entry.type === "custom" && entry.customType === "portents-roll-recovery-delivered"));
			assert.ok(readFileSync(sessionFile, "utf8").includes("portents-roll-recovery-delivered"), "the reconciled marker is written back to the session file");
		} finally {
			await server.close();
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});

describe("extension", async () => {
	const { pi, h } = makeHarness();
	loaded(pi);
	const ctx = makeCtx(h);
	let harnessCampaignId = "";

	let toolCallCounter = 0;
	async function call(name: string, params: Record<string, unknown> = {}, useCtx: unknown = ctx) {
		const tool = h.tools.get(name);
		assert.ok(tool, `no tool ${name}`);
		const toolCallId = `test-call-${++toolCallCounter}`;
		const out = await tool.execute(toolCallId, params, undefined, undefined, useCtx);
		if (name === "portents_ask_roll" && out.details?.portentsRollDelivery) {
			persistToolResult(h, toolCallId, name, out);
			await settle(h, useCtx);
		}
		return out.content.map((part) => part.text).join("\n");
	}

	before(async () => {
		await call("portents_campaign", {
			action: "create",
			name: "Harness Test",
			system: "5e",
			premise: "A test.",
		});
		harnessCampaignId = selectedCampaignId(h)!;
	});

	it("uses the explicitly configured isolated fixture server", () => {
		assert.ok(existsSync(join(home, "cli-credentials.json")));
		assert.ok(existsSync(join(home, "portents.sqlite")));
		assert.ok(harnessCampaignId.length > 0);
	});

	it("registers every tool and command", () => {
		for (const name of [
			"portents_roll",
			"portents_ask_roll",
			"portents_odds",
			"portents_deck",
			"portents_table",
			"portents_oracle",
			"portents_map",
			"portents_campaign",
			"portents_sheet",
			"portents_agreement",
			"portents_journal_search",
			"portents_journal_get",
			"portents_recall",
			"portents_remember",
			"portents_verify_roll",
		]) {
			assert.ok(h.tools.has(name), `missing tool ${name}`);
		}
		const oracle = h.tools.get("portents_oracle");
		assert.ok(oracle);
		const oracleSchema = oracle.parameters as {
			properties: {
				kind: { enum?: readonly string[] };
				likelihood: { enum?: readonly string[] };
			};
			required?: readonly string[];
		};
		assert.deepEqual(oracleSchema.properties.kind.enum, ORACLE_KINDS);
		assert.deepEqual(oracleSchema.properties.likelihood.enum, LIKELIHOODS);
		assert.deepEqual(oracleSchema.required, ["kind"]);
		for (const name of ["roll", "portents", "sheet", "draw", "oracle", "portents-status"]) {
			assert.ok(h.commands.has(name), `missing command ${name}`);
		}
	});

	it("uses the portents_ prefix, never the old dnd_ one", () => {
		for (const name of h.tools.keys()) assert.match(name, /^portents_/, name);
	});

	it("names its own tool in every prompt guideline", () => {
		// A guideline is injected without its surrounding context, so one that
		// says "it" rather than the tool name is useless.
		for (const [name, tool] of h.tools) {
			for (const guideline of tool.promptGuidelines ?? []) {
				assert.ok(guideline.includes(name), `guideline on ${name} does not name it: ${JSON.stringify(guideline)}`);
			}
		}
	});

	it("rolls dice and returns a citable ledger id", async () => {
		const out = await call("portents_roll", { expression: "4d6kh3", reason: "ability score" });
		assert.match(out, /`r-\d+`/, out);
	});

	it("prefixes the id by kind, so a citation carries its own checksum", async () => {
		assert.match(await call("portents_roll", { expression: "1d20", kind: "hit" }), /`h-\d+`/);
		assert.match(await call("portents_roll", { expression: "1d8", kind: "damage" }), /`d-\d+`/);
		assert.match(await call("portents_roll", { expression: "1d20", kind: "death-save" }), /`k-\d+`/);
	});

	it("reports success and failure against a DC", async () => {
		assert.match(await call("portents_roll", { expression: "1d20+100", dc: 15 }), /\*\*success\*\*/);
		assert.match(await call("portents_roll", { expression: "1d20-100", dc: 15 }), /\*\*failure\*\*/);
	});

	it("rolls six ability scores from one call", async () => {
		const out = await call("portents_roll", { expression: "6#4d6kh3" });
		assert.equal((out.match(/`r-\d+`/g) ?? []).length, 6, out);
		assert.match(out, /Totals: /);
	});

	it("verifies a real id and exposes a fabricated one", async () => {
		const rolled = await call("portents_roll", { expression: "1d20", kind: "hit", reason: "shortbow" });
		const id = /`(h-\d+)`/.exec(rolled)![1];
		assert.match(await call("portents_verify_roll", { id }), /attack roll/);
		assert.match(await call("portents_verify_roll", { id: "h-9999" }), /never rolled/);
	});

	it("refuses campaign work with no campaign loaded", async () => {
		// A fresh registration has nothing open.
		const { pi: pi2, h: h2 } = makeHarness();
		loaded!(pi2);
		const tool = h2.tools.get("portents_sheet")!;
		await assert.rejects(() => tool.execute("t", { action: "list" }, undefined, undefined, makeCtx(h2)), /No campaign loaded/);
	});

	describe("asking the player to roll", () => {
		it("puts a dialog up naming the reason, expression and DC", async () => {
			h.confirms.length = 0;
			h.confirmAnswer = true;
			await call("portents_ask_roll", { expression: "1d20+7", reason: "Stealth", dc: 15, kind: "skill" });
			assert.equal(h.confirms.length, 1);
			assert.match(h.confirms[0].title, /Stealth/);
			assert.match(h.confirms[0].title, /DC 15/);
			assert.match(h.confirms[0].message, /1d20\+7/);
		});

		it("rolls on confirm and hands the result back at once", async () => {
			h.confirmAnswer = true;
			const out = await call("portents_ask_roll", { expression: "1d20+7", reason: "Stealth", kind: "skill" });
			assert.match(out, /`s-\d+`/, out);
			assert.match(out, /Resolve it now/);
			assert.doesNotMatch(out, /wait/i);
		});

		it("treats cancelling as a choice, not a failure", async () => {
			h.confirmAnswer = false;
			const out = await call("portents_ask_roll", { expression: "1d20", reason: "Stealth" });
			assert.match(out, /declined/);
			assert.match(out, /do not roll it for them/);
			assert.doesNotMatch(out, /`[a-z]-\d+`/, "a declined roll must not produce a result");
			h.confirmAnswer = true;
		});

		it("clears the request when the expression cannot be rolled", async () => {
			// Otherwise the player's next unrelated /roll answers a request nobody
			// could have rolled.
			h.confirmAnswer = true;
			const out = await call("portents_ask_roll", { expression: "not dice", reason: "nonsense" });
			assert.match(out, /Could not create the roll request/);
			h.messages.length = 0;
			await h.commands.get("roll")!.handler("1d6", ctx);
			assert.notEqual(h.messages[0].options?.triggerTurn, true, "a later roll was treated as answering the failed request");
		});

		it("files an answered request under the kind the GM asked for", async () => {
			await call("portents_ask_roll", { expression: "1d20", reason: "a save", kind: "save", dc: 12 }, makeCtx(h, { hasUI: false }));
			h.messages.length = 0;
			await h.commands.get("roll")!.handler("1d20", ctx);
			await settle(h, ctx);
			assert.match(h.messages[0].message.content as string, /`v-\d+`/, "an answered save should get the save prefix, not the generic one");
		});

		it("falls back to a pending /roll with no UI", async () => {
			const out = await call("portents_ask_roll", { expression: "1d20", reason: "Stealth" }, makeCtx(h, { hasUI: false }));
			assert.match(out, /No interactive UI/);
			assert.match(out, /do not narrate an outcome yet/);
		});
	});

	describe("the briefing", () => {
		/** Both halves of what before_agent_start returns, kept apart. */
		async function brief() {
			const handler = h.handlers.get("before_agent_start")![0];
			const result = (await handler({ systemPrompt: "BASE" }, ctx)) as
				| { systemPrompt?: string; message?: { content: string; customType: string; display: boolean } }
				| undefined;
			return { standing: result?.systemPrompt ?? "", state: result?.message?.content ?? "", message: result?.message };
		}

		it("surfaces the next commitment and removes it when paused", async () => {
			const metadata = { origin: "commitment", state: "active", progress: "Seeking passage", nextQuestion: "Who sails?", targetLevel: 5 };
			await call("portents_remember", { kind: "goal", name: "Voyage", metadata });
			assert.match((await brief()).state, /Voyage.*level 5/);
			await call("portents_remember", { path: "goal/voyage.md", metadata: { ...metadata, state: "paused" } });
			assert.doesNotMatch(await call("portents_recall", { kind: "goal", goalState: "active" }), /Voyage/);
			assert.match(await call("portents_recall", { kind: "goal", goalState: "paused", offset: 0 }), /Voyage/);
			assert.doesNotMatch((await brief()).state, /Voyage/);
		});
		it("refreshes private boundaries and drops removed preferences", async () => {
			await call("portents_agreement", { section: "Table agreements", body: "No spiders" });
			await call("portents_agreement", { section: "Preferences", body: "Cozy inns" });
			assert.match((await brief()).state, /Cozy inns/);
			await call("portents_agreement", { section: "Preferences", body: "" });
			const { state } = await brief();
			assert.match(state, /No spiders/);
			assert.doesNotMatch(state, /Cozy inns/);
		});
		it("carries the state a compaction would lose", async () => {
			await call("portents_campaign", {
				action: "scene",
				summary: "At the causeway.",
				location: "Wrenfield",
			});
			await call("portents_campaign", { action: "clock", clock_name: "Tide", filled: 2, segments: 6 });
			await call("portents_sheet", {
				action: "create",
				character: "Brannoc",
				status: { HP: "26/26", AC: "15" },
			});
			const { standing, state } = await brief();
			assert.match(standing, /^BASE/);
			assert.match(standing, /Harness Test/);
			// The volatile facts still reach the model, just not through the prompt prefix.
			assert.match(state, /At the causeway\./);
			assert.match(state, /Tide 2\/6/);
			assert.match(state, /Brannoc/);
			assert.match(state, /HP 26\/26/);
		});

		it("keeps the system prompt byte-identical while state churns", async () => {
			// The regression test for a real defect: HP, clocks and the last five
			// ledger ids used to live in the system prompt, so every roll changed the
			// front of the request and invalidated the provider's cached prefix on
			// every turn of a long game.
			const before = (await brief()).standing;

			await call("portents_campaign", { action: "scene", summary: "The tide turns.", location: "Causeway" });
			await call("portents_campaign", { action: "clock", clock_name: "Tide", filled: 5, segments: 6 });
			await call("portents_roll", { expression: "1d20", reason: "a roll that lands in the ledger" });

			const after = await brief();
			assert.equal(after.standing, before, "state leaked into the system prompt and broke the prompt cache");
			// ...and the churn is genuinely visible somewhere. HP is asserted without
			// patching it, so this test does not mutate a sheet other tests read.
			assert.match(after.state, /HP 26\/26/);
			assert.match(after.state, /Tide 5\/6/);
			assert.match(after.state, /The tide turns\./);
			assert.match(after.state, /Recent results:/);
		});

		it("hides the state message from the transcript", async () => {
			// The player is reading fiction, not a status block. It is for the model.
			const { message } = await brief();
			assert.equal(message?.display, false);
			assert.equal(message?.customType, "portents-state");
		});

		it("states the secrecy rule, which prompting alone keeps losing", async () => {
			const { standing } = await brief();
			assert.match(standing, /Never cite an id, name a tool, or describe the mechanism/);
			assert.match(standing, /oracle answers, scene checks, table rolls, card draws/);
		});

		it("tells the GM to cite ids for the player's own mechanics", async () => {
			assert.match((await brief()).standing, /Cite the ledger id only for mechanics the player can see/);
		});
	});

	describe("content", () => {
		it("lists and rolls a table without leaking the mechanism", async () => {
			assert.match(await call("portents_table", { action: "list" }), /`weather`/);
			const out = await call("portents_table", { action: "roll", table: "weather" });
			assert.ok(out.trim().length > 0);
			assert.doesNotMatch(out, /`[a-z]-\d+`/, "a table result must not carry a citable id");
		});

		it("draws from a deck and keeps the card gone", async () => {
			const first = await call("portents_deck", { action: "draw", deck: "crit-hits" });
			assert.match(first, /left\._$/m);
			const status = await call("portents_deck", { action: "status", deck: "crit-hits" });
			assert.match(status, /of \d+ left/);
		});

		it("refuses status and shuffle without a campaign instead of drawing a card", async () => {
			// These used to fall through to an ephemeral draw, handing back a random
			// card that the GM would then narrate as a real result.
			const { pi: pi2, h: h2 } = makeHarness();
			loaded!(pi2);
			const tool = h2.tools.get("portents_deck")!;
			for (const action of ["status", "shuffle", "recent"]) {
				await assert.rejects(
					() => tool.execute("t", { action, deck: "crit-hits" }, undefined, undefined, makeCtx(h2)),
					/needs a loaded campaign/,
					`${action} did not refuse`,
				);
			}
		});

		it("says which decks exist when asked for one that does not", async () => {
			await assert.rejects(() => call("portents_deck", { action: "draw", deck: "nope" }), /Available: /);
		});

		it("answers the oracle with no citable id", async () => {
			const out = await call("portents_oracle", { kind: "yes_no", question: "Is the gate guarded?" });
			assert.ok(out.trim().length > 0);
			assert.doesNotMatch(out, /`[a-z]-\d+`/);
		});

		it("supports every oracle kind", async () => {
			for (const kind of ["yes_no", "meaning", "how_many", "reaction", "scene", "gm_move"]) {
				const out = await call("portents_oracle", { kind, question: "x" });
				assert.ok(out.trim().length > 0, `${kind} produced nothing`);
			}
		});

		it("generates a dungeon that is reproducible from its seed", async () => {
			const first = await call("portents_map", { rooms: 4, seed: "fixed-seed" });
			const second = await call("portents_map", { rooms: 4, seed: "fixed-seed" });
			assert.equal(first, second, "same seed gave a different dungeon");
			assert.match(first, /Seed: `fixed-seed`/);
		});
	});

	describe("campaign action parity", () => {
		it("reads back a legacy world section it wrote", async () => {
			await call("portents_campaign", { action: "world", section: "NPCs", body: "**Nesta.** Keeps the shrine." });
			assert.match(await call("portents_campaign", { action: "world", section: "NPCs" }), /Nesta/);
		});

		it("offers and loads the bundled predefined setting", async () => {
			assert.match(await call("portents_campaign", { action: "list" }), /Greywater.*portents\/greywater/);
			await call("portents_campaign", {
				action: "create",
				name: "Greywater Harness",
				system: "generic",
				setting: "portents/greywater",
			});
			await call("portents_campaign", { action: "journal", heading: "Dock", body: "A promise to Nesta." });
			const page = JSON.parse(await call("portents_journal_search", { query: "promise" }));
			assert.match(await call("portents_journal_get", { id: page.matches[0].id }), /A promise to Nesta/);
			assert.match(await call("portents_recall", { query: "old shrine" }), /Old Riverside Shrine/);
			await call("portents_remember", {
				kind: "event",
				name: "Retirement",
				supersedes: "portents/greywater/npc/nesta",
				metadata: { certainty: "confirmed" },
				body: "She retired to the coast.",
			});
			assert.match(await call("portents_recall", { id: "portents/greywater/npc/nesta", updateOffset: 1 }), /No more direct updates/);
			assert.match(await call("portents_recall", { query: "shrine keeper" }), /confirmed.*retired to the coast/s);
			await call("portents_campaign", { action: "load", name: harnessCampaignId });
		});

		it("remembers and recalls a topic resource", async () => {
			const remembered = await call("portents_remember", {
				kind: "npc",
				name: "Nesta",
				aliases: ["shrine keeper"],
				body: "Nesta keeps the false river token.",
			});
			assert.match(remembered, /npc\/nesta\.md/);
			assert.match(await call("portents_recall", { query: "river token" }), /Nesta/);
			assert.match(await call("portents_recall", { id: "campaign/harness-test/npc/nesta" }), /false river token/);
		});

		it("accepts open as an alias for load", async () => {
			const { pi: freshPi, h: freshHarness } = makeHarness();
			loaded(freshPi);
			const tool = freshHarness.tools.get("portents_campaign")!;
			const out = await tool.execute("t", { action: "open", name: harnessCampaignId }, undefined, undefined, makeCtx(freshHarness));
			assert.match(out.content[0].text, /# Harness Test/);
		});
	});

	describe("the sheet", () => {
		it("patches status with a delta and persists it", async () => {
			await call("portents_sheet", { action: "patch_status", character: "Brannoc", status: { HP: "-7" } });
			assert.match(await call("portents_sheet", { action: "read", character: "Brannoc" }), /19\/26/);
		});

		it("gives a character the sections its own system asks for", async () => {
			// This campaign is 5e, so 5E headings are correct here. The bug was a
			// hardcoded list that gave them to every system; the assertion that
			// matters is that the sections follow the campaign, which the Cthulhu
			// case below pins from the other direction.
			const raw = await call("portents_sheet", { action: "read", character: "Brannoc" });
			assert.match(raw, /## Attacks & Spellcasting/, "a 5e campaign should get 5e sections");
		});

		it("gives a different system different sections", async () => {
			await call("portents_campaign", { action: "create", name: "Arkham Harness", system: "Call of Cthulhu 7e" });
			const out = await call("portents_sheet", { action: "create", character: "Ashcombe" });
			assert.match(out, /## Concept/);
			assert.match(out, /Generic scaffold/i, "should say it fell back");
			assert.doesNotMatch(out, /Attacks & Spellcasting/, "5E headings on an investigator");
			// Put the 5e campaign back for the tests that follow.
			await call("portents_campaign", { action: "load", name: harnessCampaignId });
		});

		it("lists characters", async () => {
			assert.match(await call("portents_sheet", { action: "list" }), /brannoc/);
		});

		it("appends to a section", async () => {
			await call("portents_sheet", {
				action: "append_section",
				character: "Brannoc",
				section: "Equipment",
				body: "- Longbow",
			});
			assert.match(await call("portents_sheet", { action: "read", character: "Brannoc" }), /Longbow/);
		});

		it("can deliberately change the main character", async () => {
			await call("portents_sheet", { action: "create", character: "Alric" });
			assert.match(await call("portents_sheet", { action: "set_main", character: "Alric" }), /main character/);
			await call("portents_sheet", { action: "set_main", character: "Brannoc" });
		});
	});

	describe("commands", () => {
		it("/roll answers an outstanding request and makes the GM respond", async () => {
			// A headless ask_roll test in the shared harness leaves a request behind.
			// Resolve it before creating this test's request so ordering cannot leak state.
			await h.commands.get("roll")!.handler("1d20", ctx);
			await settle(h, ctx);
			await call("portents_ask_roll", { expression: "1d20+7", reason: "initiative", dc: 12 }, makeCtx(h, { hasUI: false }));
			h.messages.length = 0;
			await h.commands.get("roll")!.handler("1d20+7", ctx);
			await settle(h, ctx);
			assert.equal(h.messages.length, 1, h.notifications.map((notification) => notification.text).join("\n"));
			assert.equal(h.messages[0].options?.triggerTurn, true, "a requested roll should make the GM respond");
			assert.match(h.messages[0].message.content as string, /Requested for: initiative/);
		});

		it("/roll shows an unprompted roll at once rather than queueing it", async () => {
			// nextTurn waits for the next user prompt, which reads as a hung command.
			// Nothing is owed here, because the test above consumed the request.
			h.messages.length = 0;
			await h.commands.get("roll")!.handler("2d6", ctx);
			assert.equal(h.messages.length, 1);
			assert.notEqual(h.messages[0].options?.deliverAs, "nextTurn");
			assert.notEqual(h.messages[0].options?.triggerTurn, true);
			assert.equal(h.messages[0].message.display, true);
		});

		it("/roll handles a # comment just as promptly", async () => {
			h.messages.length = 0;
			await h.commands.get("roll")!.handler("4d6kh3 # stats", ctx);
			assert.equal(h.messages.length, 1);
			assert.match(h.messages[0].message.content as string, /stats/);
		});

		it("/roll reports a bad expression instead of throwing", async () => {
			h.notifications.length = 0;
			await h.commands.get("roll")!.handler("not dice", ctx);
			assert.match(h.notifications.at(-1)!.text, /Bad dice expression/);
		});

		it("/portents-status lists recent rolls", async () => {
			h.entries.length = 0;
			await h.commands.get("portents-status")!.handler("", ctx);
			const entry = h.entries.find((e) => e.customType === "portents-status");
			assert.ok(entry, "no status entry appended");
			assert.match((entry.data as { text: string }).text, /Harness Test/);
		});

		it("/draw persists its player-facing pile state without reading hidden ledger details", async () => {
			const before = await call("portents_deck", { action: "recent", deck: "npc-sparks" });
			await h.commands.get("draw")!.handler("npc-sparks", ctx);
			const after = await call("portents_deck", { action: "recent", deck: "npc-sparks" });
			assert.notEqual(after, before);
			h.entries.length = 0;
			await h.commands.get("portents-status")!.handler("", ctx);
			const status = (h.entries.find((entry) => entry.customType === "portents-status")!.data as { text: string }).text;
			assert.match(status, /Rolls:/);
			assert.doesNotMatch(status, /`c-\d+`/);
		});

		it("/draw completes deck ids", () => {
			const items = h.commands.get("draw")!.getArgumentCompletions!("crit") as Array<{ value: string }>;
			assert.ok(items.some((item) => item.value === "crit-hits"));
		});
	});

	describe("lazy tool activation", () => {
		it("exposes only the way in before a game starts", async () => {
			// The reason this exists: a coding session should not carry ten tabletop
			// tools. Everything is registered so pi can defer-load it; almost nothing
			// is active.
			const { pi: freshPi, h: fresh } = makeHarness();
			loaded(freshPi);
			await fresh.handlers.get("session_start")![0]({}, makeCtx(fresh));

			const portentActive = fresh.activeTools.filter((name) => name.startsWith("portents_")).sort();
			assert.deepEqual(portentActive, ["portents_campaign", "portents_roll"]);
			assert.ok(fresh.tools.size >= 11, `only ${fresh.tools.size} tools registered`);
			// Deactivating ours must not take pi's with it: setActiveTools governs
			// built-in tools too, so a replace instead of a subtract disables the session.
			for (const builtin of BUILTIN_TOOLS) {
				assert.ok(fresh.activeTools.includes(builtin), `deactivation removed the built-in ${builtin}`);
			}
		});

		it("carries the trigger text on the tool that starts a game", async () => {
			// This replaced a skill's frontmatter description. If it stops saying what
			// it is for, nothing else advertises the extension at all.
			const description = h.tools.get("portents_campaign")!.description;
			for (const phrase of ["play D&D", "Pathfinder", "one-shot", "DM or GM", "resume"]) {
				assert.ok(description.includes(phrase), `portents_campaign no longer mentions ${phrase}`);
			}
		});

		it("activates the rest when a campaign starts", async () => {
			const { pi: freshPi, h: fresh } = makeHarness();
			loaded(freshPi);
			const freshCtx = makeCtx(fresh);
			await fresh.handlers.get("session_start")![0]({}, freshCtx);

			await fresh.tools
				.get("portents_campaign")!
				.execute("t", { action: "create", name: "Activation Test", system: "5e (2024)" }, undefined, undefined, freshCtx);

			for (const name of ["portents_ask_roll", "portents_deck", "portents_oracle", "portents_sheet", "portents_guidance"]) {
				assert.ok(fresh.activeTools.includes(name), `${name} did not activate`);
			}
		});

		it("only ever adds once a game is under way", async () => {
			// pi's docs: a non-additive change loses native deferred loading. One
			// subtraction at startup is deliberate and free (no request has been made
			// yet); every call after it must be a superset of the one before.
			const { pi: freshPi, h: fresh } = makeHarness();
			loaded(freshPi);
			const freshCtx = makeCtx(fresh);
			await fresh.handlers.get("session_start")![0]({}, freshCtx);
			await fresh.tools.get("portents_campaign")!.execute("t", { action: "create", name: "Additive Test", system: "pf2e" }, undefined, undefined, freshCtx);

			const calls = fresh.activeSetCalls;
			assert.ok(calls.length >= 2, `expected a subtraction then an addition, got ${calls.length} calls`);
			for (let i = 1; i < calls.length; i++) {
				for (const name of calls[i - 1]) {
					assert.ok(calls[i].includes(name), `call ${i} dropped ${name}, losing deferred loading`);
				}
			}
		});

		it("re-activates on a resumed session without starting a game again", async () => {
			const { pi: freshPi, h: fresh } = makeHarness();
			loaded(freshPi);
			fresh.entries.push({ customType: "portents-active-campaign", data: { campaignId: harnessCampaignId } });
			await fresh.handlers.get("session_start")![0]({}, makeCtx(fresh));
			assert.ok(fresh.activeTools.includes("portents_sheet"), "a resumed game came back without its tools");
		});
	});

	describe("guidance", () => {
		it("puts the standing guidance in the system prompt", async () => {
			const handler = h.handlers.get("before_agent_start")![0];
			const result = (await handler({ systemPrompt: "BASE" }, ctx)) as { systemPrompt: string };
			assert.match(result.systemPrompt, /Running a solo game/);
			assert.match(result.systemPrompt, /The scene loop/);
		});

		it("includes the printing in play and not the other one", async () => {
			const handler = h.handlers.get("before_agent_start")![0];
			const { systemPrompt } = (await handler({ systemPrompt: "" }, ctx)) as { systemPrompt: string };
			// The harness campaign is 5e (2024).
			assert.match(systemPrompt, /System guidance: dnd-5e-2024/);
			assert.match(systemPrompt, /[Ww]eapon mastery/);
			assert.doesNotMatch(systemPrompt, /force barrage/, "PF2E guidance leaked into a 5E game");
		});

		it("keeps the deep topics out of the prompt and behind the tool", async () => {
			const handler = h.handlers.get("before_agent_start")![0];
			const { systemPrompt } = (await handler({ systemPrompt: "" }, ctx)) as { systemPrompt: string };
			// Named, so the GM knows to ask; not inlined, because it is not needed every turn.
			assert.match(systemPrompt, /portents_guidance \{ topic: "character-creation" \}/);
			assert.doesNotMatch(systemPrompt, /Rolling ability scores/, "a deep topic was inlined");

			const body = (await call("portents_guidance", { topic: "character-creation" })) as string;
			assert.match(body, /# Character creation/);
		});

		it("reports a missing topic rather than failing the turn", async () => {
			// A GM without a reference is worse, not broken.
			const body = (await call("portents_guidance", { topic: "combat" })) as string;
			assert.ok(body.length > 100, "combat guidance is missing from the package");
		});
	});

	it("has guidance that names only tools that exist", () => {
		// A rename that misses a guidance file leaves the GM being told to call a
		// tool that is not registered, and the failure looks like model error.
		const documents = allGuidance(registry);
		assert.ok(documents.length >= 10, `only ${documents.length} guidance documents`);

		const referenced = new Set<string>();
		for (const { label, text } of documents) {
			assert.doesNotMatch(text, /\bdnd_/, `${label} still references a dnd_ tool`);
			assert.doesNotMatch(text, /PI_DND_HOME/, `${label} still references the old home var`);
			for (const match of text.matchAll(/\bportents_[a-z_]+/g)) referenced.add(match[0]);
		}
		for (const commonTool of ["portents_roll", "portents_ask_roll", "portents_oracle", "portents_guidance"]) {
			assert.ok(referenced.has(commonTool), `shared guidance omits ${commonTool}`);
		}
		for (const name of referenced) {
			assert.ok(h.tools.has(name), `guidance references ${name}, which is not registered`);
		}
	});

	it("has guidance whose tool calls all typecheck against the real schemas", () => {
		// The rename pass caught tool names but not parameters, so the skills went
		// on describing an `edition` argument and a `kind: "wilderness"` map that
		// no longer existed. Checked against the registered TypeBox schemas rather
		// than a copy of them, so this cannot drift.
		const paramsOf = (name: string): Set<string> => {
			const schema = h.tools.get(name)!.parameters as { properties?: Record<string, unknown> };
			return new Set(Object.keys(schema.properties ?? {}));
		};
		const enumOf = (name: string, key: string): string[] | undefined => {
			const schema = h.tools.get(name)!.parameters as {
				properties?: Record<string, { enum?: string[]; anyOf?: Array<{ const?: string }> }>;
			};
			const prop = schema.properties?.[key];
			if (!prop) return undefined;
			if (prop.enum) return prop.enum;
			if (prop.anyOf) return prop.anyOf.map((entry) => entry.const!).filter(Boolean);
			return undefined;
		};

		const problems: string[] = [];
		for (const { label, text } of allGuidance(registry)) {
			for (const match of text.matchAll(/(portents_[a-z_]+)\s*\{([^{}]*)\}/g)) {
				const [, tool, body] = match;
				if (!h.tools.has(tool)) {
					problems.push(`${label}: unknown tool ${tool}`);
					continue;
				}
				const allowed = paramsOf(tool);
				for (const key of body.matchAll(/([a-z_]+)\s*:/g)) {
					if (!allowed.has(key[1])) problems.push(`${label}: ${tool} has no parameter \`${key[1]}\``);
				}
				for (const key of ["action", "kind"]) {
					const used = new RegExp(`${key}\\s*:\\s*"([\\w_-]+)"`).exec(body);
					const values = enumOf(tool, key);
					if (used && values && !values.includes(used[1])) {
						problems.push(`${label}: ${tool} ${key} "${used[1]}" is not one of ${values.join(", ")}`);
					}
				}
			}

			for (const match of text.matchAll(/`\/([a-z-]+)/g)) {
				const name = match[1];
				if (!h.commands.has(name) && name !== "compact") {
					problems.push(`${label}: unknown command /${name}`);
				}
			}
		}
		assert.deepEqual(problems, [], `skills disagree with the tools:\n  ${problems.join("\n  ")}`);
	});

	it("reads campaign and sheet data through server-backed projections", async () => {
		assert.match(await call("portents_campaign", { action: "brief" }), /# Harness Test/);
		assert.match(await call("portents_campaign", { action: "world", section: "NPCs" }), /Nesta/);
		assert.match(await call("portents_sheet", { action: "read", character: "Brannoc" }), /HP/);
	});
});
