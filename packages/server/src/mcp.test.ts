import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { FederatedIdentityProvider, LocalCredentialProvider } from "@portents/identity";
import { PROTOCOL_VERSION, type CommandResponse } from "@portents/client/protocol";
import { createServerApp } from "./app.ts";
import { SqliteStorage } from "./sqlite-storage.ts";

type TestApp = {
	fetch(request: Request): Response | Promise<Response>;
	request(input: string | Request, init?: RequestInit): Response | Promise<Response>;
	close(): Promise<void>;
};
type ClientConnection = {
	readonly client: Client;
	readonly transport: StreamableHTTPClientTransport;
	readonly seen: Response[];
};
function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}
const publicUrl = "http://127.0.0.1:7331/mcp";
const authority = "127.0.0.1:7331";
const directories: string[] = [];
function temporaryDirectory(): string {
	const path = mkdtempSync(join(tmpdir(), "portents-mcp-server-"));
	directories.push(path);
	return path;
}
after(() => {
	for (const path of directories) rmSync(path, { recursive: true, force: true });
});

function makeApp(storage: SqliteStorage, allowedOrigins?: readonly string[], authorizationServers?: readonly string[]): TestApp {
	return createServerApp(storage, {
		mcp: {
			publicUrl,
			...(allowedOrigins ? { allowedOrigins } : {}),
			...(authorizationServers ? { authorizationServers } : {}),
		},
		...(authorizationServers
			? {
					federatedProviders: {
						mcp: [
							new FederatedIdentityProvider(
								{
									async verify() {
										return { type: "unrecognized" };
									},
								},
								{
									async findPrincipal() {
										return null;
									},
								},
							),
						],
					},
				}
			: {}),
	});
}

async function postHttpCommand(app: TestApp, credential: string, command: unknown, metadata: object = {}) {
	const response = await app.request("/api/commands", {
		method: "POST",
		headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
		body: JSON.stringify({ version: PROTOCOL_VERSION, command, ...metadata }),
	});
	return { status: response.status, body: (await response.json()) as CommandResponse };
}

async function connect(app: TestApp, credential: string, version = "2026-07-28"): Promise<ClientConnection> {
	const seen: Response[] = [];
	const transport = new StreamableHTTPClientTransport(new URL(publicUrl), {
		fetch: async (input, init) => {
			const headers = new Headers(init?.headers);
			headers.set("authorization", `Bearer ${credential}`);
			headers.set("host", authority);
			const response = await app.fetch(new Request(input, { ...init, headers }));
			seen.push(response.clone());
			return response;
		},
	});
	const client = new Client(
		{ name: "portents-server-test", version: "1.0.0" },
		version === "2026-07-28" ? { versionNegotiation: { mode: { pin: version } } } : { supportedProtocolVersions: [version] },
	);
	await client.connect(transport);
	return { client, transport, seen };
}

async function closeClient(connection: ClientConnection): Promise<void> {
	await connection.client.close();
	await connection.transport.close();
}

function structured(result: unknown): Record<string, unknown> {
	assert.ok(result && typeof result === "object" && "structuredContent" in result);
	const value = result.structuredContent;
	assert.ok(value && typeof value === "object");
	return value as Record<string, unknown>;
}

describe("authenticated MCP endpoint", () => {
	it("uses the official stateless protocol client and shares durable command receipts with HTTP", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), "mcp.sqlite"));
		const credentials = new LocalCredentialProvider(storage);
		const owner = await credentials.issue("mcp-owner");
		const app = makeApp(storage);
		let connection: ClientConnection | undefined;
		try {
			connection = await connect(app, owner.credential);
			const { resources } = await connection.client.listResources();
			assert.equal(resources[0]?.uri, "ui://portents/bridge.html");
			const uri = resources[0]!.uri;
			const anonymous = await app.request(publicUrl, {
				method: "POST",
				headers: { host: authority, "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri } }),
			});
			assert.equal(anonymous.status, 401);
			const resource = (await connection.client.readResource({ uri })).contents[0]!;
			assert.ok("text" in resource && typeof resource.text === "string" && resource.text.includes(publicUrl));
			const inventory = await connection.client.listTools();
			assert.deepEqual(
				inventory.tools.map(({ name }) => name),
				[
					"portents_campaign_list",
					"portents_open_campaign_picker",
					"portents_open_player_view",
					"portents_campaign_create",
					"portents_campaign_open",
					"portents_gm_metadata",
					"portents_gm_brief",
					"portents_gm_context",
					"portents_player_view",
					"portents_gm_agreement",
					"portents_journal",
					"portents_scene",
					"portents_setting",
					"portents_system",
					"portents_clock",
					"portents_gm_world",
					"portents_world_append",
					"portents_roll",
					"portents_unrecorded_roll",
					"portents_odds",
					"portents_decks",
					"portents_tables",
					"portents_deck",
					"portents_unrecorded_deck",
					"portents_deck_status",
					"portents_deck_shuffle",
					"portents_gm_deck_recent",
					"portents_table",
					"portents_unrecorded_table",
					"portents_oracle",
					"portents_unrecorded_oracle",
					"portents_unrecorded_map",
					"portents_map_move",
					"portents_map_save",
					"portents_gm_sheet_list",
					"portents_gm_sheet_read",
					"portents_sheet_create",
					"portents_sheet_visibility",
					"portents_sheet_main",
					"portents_sheet_status",
					"portents_sheet_section_set",
					"portents_sheet_section_append",
					"portents_gm_verify_roll",
					"portents_ask_roll",
					"portents_player_roll_resolve",
					"portents_player_roll_decline",
					"portents_player_roll_acknowledge",
					"portents_gm_roll_visibility",
					"portents_gm_journal_search",
					"portents_gm_journal_get",
					"portents_gm_recall",
					"portents_remember",
					"portents_guidance",
				],
			);
			assert.ok(connection.seen.every((response) => response.headers.get("mcp-session-id") === null));
			const created = await connection.client.callTool({
				name: "portents_campaign_create",
				arguments: { name: "MCP Durability", system: "generic", idempotencyKey: "mcp-create" },
			});
			const createEnvelope = structured(created);
			assert.equal(createEnvelope.version, PROTOCOL_VERSION);
			const createResult = createEnvelope.result as { campaigns: readonly { id: string }[] };
			const campaignId = createResult.campaigns[0]!.id;

			const rollArgs = { campaignId, expression: "1d1", expectedRevision: 0, idempotencyKey: "mcp-roll-1" };
			const first = await connection.client.callTool({ name: "portents_roll", arguments: rollArgs });
			const firstEnvelope = structured(first);
			assert.equal(firstEnvelope.revision, 1);
			assert.equal((firstEnvelope.result as { type: string }).type, "roll");
			const replay = await postHttpCommand(
				app,
				owner.credential,
				{ type: "dice.roll", campaignId, expression: "1d1" },
				{ expectedRevision: 0, idempotencyKey: "mcp-roll-1" },
			);
			assert.equal(replay.status, 200);
			assert.deepEqual(replay.body, firstEnvelope);

			const conflicting = await connection.client.callTool({
				name: "portents_journal",
				arguments: { campaignId, heading: "Wrong payload", body: "must conflict", audience: "all", expectedRevision: 0, idempotencyKey: "mcp-roll-1" },
			});
			assert.equal(conflicting.isError, true);
			assert.equal((structured(conflicting).error as { code: string }).code, "IDEMPOTENCY_CONFLICT");
			const list = await connection.client.callTool({ name: "portents_campaign_list", arguments: {} });
			assert.equal((structured(list).result as { campaigns: readonly unknown[] }).campaigns.length, 1);
		} finally {
			if (connection) await closeClient(connection);
			await app.close();
			await storage.close();
		}
	});

	it("enforces host, origin, constrained preflight, and protected-resource discovery before SDK dispatch", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), "mcp-gates.sqlite"));
		const credentials = new LocalCredentialProvider(storage);
		const owner = await credentials.issue("gate-owner");
		const app = makeApp(storage, ["https://play.example"], ["https://issuer.example/tenant/"]);
		try {
			const wrongHost = await app.request(publicUrl, {
				method: "POST",
				headers: { host: "127.0.0.1.evil:7331", authorization: `Bearer ${owner.credential}` },
				body: "{}",
			});
			assert.equal(wrongHost.status, 403);
			const wrongOrigin = await app.request(publicUrl, {
				method: "POST",
				headers: { host: authority, origin: "null", authorization: `Bearer ${owner.credential}` },
				body: "{}",
			});
			assert.equal(wrongOrigin.status, 403);

			const options = await app.request(publicUrl, {
				method: "OPTIONS",
				headers: {
					host: authority,
					origin: "https://play.example",
					"access-control-request-method": "POST",
					"access-control-request-headers": "authorization,content-type,accept,mcp-protocol-version,mcp-method,mcp-name",
				},
			});
			assert.equal(options.status, 204);
			assert.equal(options.headers.get("access-control-allow-origin"), "https://play.example");
			assert.match(options.headers.get("vary") ?? "", /Origin/i);
			assert.equal(options.headers.get("access-control-allow-credentials"), null);
			const forbiddenPreflight = await app.request(publicUrl, {
				method: "OPTIONS",
				headers: {
					host: authority,
					origin: "https://play.example",
					"access-control-request-method": "POST",
					"access-control-request-headers": "authorization,mcp-session-id",
				},
			});
			assert.equal(forbiddenPreflight.status, 403);

			const unauthorized = await app.request(publicUrl, {
				method: "POST",
				headers: { host: authority, origin: "https://play.example", "content-type": "application/json" },
				body: "{}",
			});
			assert.equal(unauthorized.status, 401);
			assert.equal(unauthorized.headers.get("access-control-allow-origin"), "https://play.example");
			assert.match(unauthorized.headers.get("www-authenticate") ?? "", /oauth-protected-resource\/mcp/);
			assert.match(unauthorized.headers.get("access-control-expose-headers") ?? "", /WWW-Authenticate/i);
			assert.match(unauthorized.headers.get("vary") ?? "", /Origin/i);
			assert.equal(unauthorized.headers.get("cache-control"), "no-store");

			const metadata = await app.request("http://127.0.0.1:7331/.well-known/oauth-protected-resource/mcp", { headers: { host: authority } });
			assert.equal(metadata.status, 200);
			assert.equal(metadata.headers.get("access-control-allow-origin"), "*");
			assert.equal(metadata.headers.get("access-control-allow-credentials"), null);
			assert.deepEqual(await metadata.json(), { resource: publicUrl, authorization_servers: ["https://issuer.example/tenant/"] });
		} finally {
			await app.close();
			await storage.close();
		}
	});

	it("sanitizes player projection output and retains the GM warning on GM-visible results", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), "mcp-disclosure.sqlite"));
		const credentials = new LocalCredentialProvider(storage);
		const owner = await credentials.issue("disclosure-owner");
		const app = makeApp(storage);
		let connection: ClientConnection | undefined;
		try {
			connection = await connect(app, owner.credential);
			const created = await connection.client.callTool({
				name: "portents_campaign_create",
				arguments: { name: "Disclosure", system: "generic", idempotencyKey: "disclosure-create" },
			});
			const campaignId = (structured(created).result as { campaigns: readonly { id: string }[] }).campaigns[0]!.id;
			const gmJournal = await connection.client.callTool({
				name: "portents_journal",
				arguments: {
					campaignId,
					heading: "private heading",
					body: "PRIVATE_SENTINEL_MCP_7f91",
					audience: "gm",
					expectedRevision: 0,
					idempotencyKey: "private-journal",
				},
			});
			assert.equal(gmJournal.isError, undefined);
			const publicScene = await connection.client.callTool({
				name: "portents_scene",
				arguments: {
					campaignId,
					summary: "PUBLIC_SCENE_SENTINEL",
					audience: "all",
					expectedRevision: 1,
					idempotencyKey: "public-scene",
				},
			});
			assert.equal(publicScene.isError, undefined);
			const omittedAudienceUpdate = await connection.client.callTool({
				name: "portents_scene",
				arguments: {
					campaignId,
					summary: "OMITTED_AUDIENCE_SCENE_SENTINEL",
					expectedRevision: 2,
					idempotencyKey: "omitted-scene-audience",
				},
			});
			assert.equal(omittedAudienceUpdate.isError, true);
			const stillPublic = await connection.client.callTool({ name: "portents_player_view", arguments: { campaignId } });
			assert.match(JSON.stringify(stillPublic), /PUBLIC_SCENE_SENTINEL/);
			assert.doesNotMatch(JSON.stringify(stillPublic), /OMITTED_AUDIENCE_SCENE_SENTINEL/);
			const privateSceneUpdate = await connection.client.callTool({
				name: "portents_scene",
				arguments: {
					campaignId,
					summary: "PRIVATE_SCENE_SENTINEL",
					audience: "gm",
					expectedRevision: 2,
					idempotencyKey: "private-scene",
				},
			});
			assert.equal(privateSceneUpdate.isError, undefined);
			const privateSceneView = await connection.client.callTool({ name: "portents_player_view", arguments: { campaignId } });
			assert.doesNotMatch(JSON.stringify(privateSceneView), /PRIVATE_SCENE_SENTINEL/);
			assert.doesNotMatch(JSON.stringify(privateSceneView), /PUBLIC_SCENE_SENTINEL/);
			const playerView = await connection.client.callTool({ name: "portents_player_view", arguments: { campaignId } });
			assert.doesNotMatch(JSON.stringify(playerView), /PRIVATE_SENTINEL_MCP_7f91/);
			const overview = await connection.client.callTool({ name: "portents_open_player_view", arguments: { campaignId, panel: "overview" } });
			assert.deepEqual(structured(overview), structured(playerView));
			const picker = await connection.client.callTool({ name: "portents_open_campaign_picker", arguments: {} });
			const list = await connection.client.callTool({ name: "portents_campaign_list", arguments: {} });
			assert.deepEqual(structured(picker), structured(list));
			assert.equal(Object.hasOwn(structured(picker), "revision"), false);
			const context = await connection.client.callTool({ name: "portents_gm_context", arguments: { campaignId } });
			assert.match(
				JSON.stringify(context.content),
				/SPOILERS: GM-facing data is visible to the host model, platform, and potentially the user\. This is not a secrecy boundary\./,
			);
			assert.match(JSON.stringify(context), /PRIVATE_SENTINEL_MCP_7f91/);
		} finally {
			if (connection) await closeClient(connection);
			await app.close();
			await storage.close();
		}
	});
	it("enforces player lifecycle policy over MCP and resumes the exact pending request through native commands", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), "mcp-player-lifecycle.sqlite"));
		const credentials = new LocalCredentialProvider(storage);
		const owner = await credentials.issue("mcp-player-lifecycle");
		const app = makeApp(storage);
		let connection: ClientConnection | undefined;
		try {
			connection = await connect(app, owner.credential);
			const create = await connection.client.callTool({
				name: "portents_campaign_create",
				arguments: { name: "MCP lifecycle", system: "generic", idempotencyKey: "lifecycle-create" },
			});
			const campaignId = (structured(create).result as { campaigns: readonly { id: string }[] }).campaigns[0]!.id;
			let revision = 0;
			const ask = async (requestId: string, reason: string) => {
				const result = await connection!.client.callTool({
					name: "portents_ask_roll",
					arguments: { campaignId, requestId, expression: "1d1", reason, expectedRevision: revision, idempotencyKey: `ask-${requestId}` },
				});
				assert.equal(result.isError, undefined, JSON.stringify(structured(result)));
				if (result.isError) {
					const diagnostic = await postHttpCommand(
						app,
						owner.credential,
						{ type: "campaign.roll.request", campaignId, requestId, expression: "1d1", reason, audience: "player" },
						{ expectedRevision: revision, idempotencyKey: `diagnostic-${requestId}` },
					);
					assert.fail(JSON.stringify(diagnostic.body));
				}
				assert.equal(structured(result).revision, revision + 1);
				revision++;
				return result;
			};
			const snapshot = async () => Promise.all((await storage.list("")).map(async (key) => [key, await storage.read(key)] as const));
			const gmAsk = await postHttpCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.request", campaignId, requestId: "gm_target", expression: "1d1", reason: "GM_ONLY_LIFECYCLE_SENTINEL", audience: "gm" },
				{ expectedRevision: revision, idempotencyKey: "ask-gm-target" },
			);
			assert.equal(gmAsk.status, 200);
			revision++;
			const beforeRejected = await snapshot();
			for (const [name, key] of [
				["portents_player_roll_resolve", "gm-resolve"],
				["portents_player_roll_decline", "gm-decline"],
				["portents_player_roll_acknowledge", "gm-acknowledge"],
			] as const) {
				const rejected = await connection.client.callTool({
					name,
					arguments: { campaignId, requestId: "gm_target", expectedRevision: revision, idempotencyKey: key },
				});
				assert.equal(rejected.isError, true);
				assert.deepEqual(structured(rejected).error, { code: "NOT_FOUND", message: "The requested resource is unavailable" });
				assert.doesNotMatch(JSON.stringify(rejected), /GM_ONLY_LIFECYCLE_SENTINEL/);
				assert.deepEqual(await snapshot(), beforeRejected, `${name} must not mutate or write a receipt`);
			}
			const gmActionPath = `campaigns/${campaignId}/campaigns/mcp-lifecycle/actions/gm_target.json`;
			const gmAction = JSON.parse((await storage.read(gmActionPath))!) as Record<string, unknown>;
			delete gmAction.audience;
			await storage.write(gmActionPath, `${JSON.stringify(gmAction)}\n`);
			const legacyBaseline = await snapshot();
			for (const [name, key] of [
				["portents_player_roll_resolve", "legacy-resolve"],
				["portents_player_roll_decline", "legacy-decline"],
				["portents_player_roll_acknowledge", "legacy-acknowledge"],
			] as const) {
				const rejected = await connection.client.callTool({
					name,
					arguments: { campaignId, requestId: "gm_target", expectedRevision: revision, idempotencyKey: key },
				});
				assert.equal(rejected.isError, true);
				assert.deepEqual(structured(rejected).error, { code: "NOT_FOUND", message: "The requested resource is unavailable" });
				assert.doesNotMatch(JSON.stringify(rejected), /GM_ONLY_LIFECYCLE_SENTINEL/);
				assert.deepEqual(await snapshot(), legacyBaseline, `${name} must not mutate or write a receipt for legacy audience`);
			}
			await storage.write(gmActionPath, `${JSON.stringify({ ...gmAction, audience: "gm" })}\n`);
			const gmCleanup = await postHttpCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.resolve", campaignId, requestId: "gm_target" },
				{ expectedRevision: revision, idempotencyKey: "resolve-gm-target-for-test-cleanup" },
			);
			assert.equal(gmCleanup.status, 200);
			revision++;
			const gmAcknowledge = await postHttpCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.acknowledge", campaignId, requestId: "gm_target" },
				{ expectedRevision: revision, idempotencyKey: "acknowledge-gm-target-for-test-cleanup" },
			);
			assert.equal(gmAcknowledge.status, 200);
			revision++;
			await ask("native_continue", "PLAYER_ROLL_REASON_SENTINEL");
			const playerViewBeforeNative = await connection.client.callTool({ name: "portents_player_view", arguments: { campaignId } });
			assert.match(JSON.stringify(structured(playerViewBeforeNative)), /native_continue/);
			const nativeResolution = await postHttpCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.resolve", campaignId, requestId: "native_continue" },
				{ expectedRevision: revision, idempotencyKey: "native-exact-player-resolve" },
			);
			assert.equal(nativeResolution.status, 200);
			assert.equal(nativeResolution.body.result?.type, "roll");
			revision++;
			const refreshed = await connection.client.callTool({ name: "portents_player_view", arguments: { campaignId } });
			assert.match(JSON.stringify(structured(refreshed)), /native_continue/);
			assert.match(JSON.stringify(structured(refreshed)), /completed/);
			assert.doesNotMatch(JSON.stringify(refreshed), /GM_ONLY_LIFECYCLE_SENTINEL/);
			assert.match(JSON.stringify(refreshed), /PLAYER_ROLL_REASON_SENTINEL/);
			const nativeAcknowledge = await postHttpCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.acknowledge", campaignId, requestId: "native_continue" },
				{ expectedRevision: revision, idempotencyKey: "native-acknowledge-exact-request" },
			);
			assert.equal(nativeAcknowledge.status, 200);
			revision++;

			await ask("player_resolve", "PLAYER_ROLL_REASON_SENTINEL");
			const resolveRevision = revision;
			const resolveKey = "mcp-player-resolve";
			const playerResolve = await connection.client.callTool({
				name: "portents_player_roll_resolve",
				arguments: { campaignId, requestId: "player_resolve", expectedRevision: resolveRevision, idempotencyKey: resolveKey },
			});
			assert.equal((structured(playerResolve).result as { type: string }).type, "roll");
			revision++;
			const hide = await connection.client.callTool({
				name: "portents_gm_roll_visibility",
				arguments: { campaignId, requestId: "player_resolve", audience: "gm", expectedRevision: revision, idempotencyKey: "hide-resolved-roll" },
			});
			assert.equal(structured(hide).revision, revision + 1);
			revision++;
			const beforeHiddenReplay = await snapshot();
			const hiddenReplay = await connection.client.callTool({
				name: "portents_player_roll_resolve",
				arguments: { campaignId, requestId: "player_resolve", expectedRevision: resolveRevision, idempotencyKey: resolveKey },
			});
			assert.deepEqual(structured(hiddenReplay).result, { type: "redacted" });
			assert.deepEqual(await snapshot(), beforeHiddenReplay, "replaying after an audience change must not write");
			const reveal = await connection.client.callTool({
				name: "portents_gm_roll_visibility",
				arguments: { campaignId, requestId: "player_resolve", audience: "player", expectedRevision: revision, idempotencyKey: "reveal-resolved-roll" },
			});
			assert.equal(structured(reveal).revision, revision + 1);
			revision++;
			const visibleReplay = await connection.client.callTool({
				name: "portents_player_roll_resolve",
				arguments: { campaignId, requestId: "player_resolve", expectedRevision: resolveRevision, idempotencyKey: resolveKey },
			});
			assert.equal((structured(visibleReplay).result as { type: string }).type, "roll");

			const resolveAcknowledge = await connection.client.callTool({
				name: "portents_player_roll_acknowledge",
				arguments: { campaignId, requestId: "player_resolve", expectedRevision: revision, idempotencyKey: "acknowledge-mcp-resolved-roll" },
			});
			assert.equal((structured(resolveAcknowledge).result as { type: string }).type, "empty");
			revision++;
			await ask("player_decline", "decline request");
			const declineRevision = revision;
			const decline = await connection.client.callTool({
				name: "portents_player_roll_decline",
				arguments: { campaignId, requestId: "player_decline", expectedRevision: revision, idempotencyKey: "mcp-player-decline" },
			});
			assert.equal((structured(decline).result as { type: string }).type, "empty");
			revision++;
			const declineActionPath = `campaigns/${campaignId}/campaigns/mcp-lifecycle/actions/player_decline.json`;
			const hideDeclined = await connection.client.callTool({
				name: "portents_gm_roll_visibility",
				arguments: { campaignId, requestId: "player_decline", audience: "gm", expectedRevision: revision, idempotencyKey: "hide-declined-roll" },
			});
			assert.equal(structured(hideDeclined).revision, revision + 1);
			revision++;
			const declinedAction = await storage.read(declineActionPath);
			const declineReplay = await connection.client.callTool({
				name: "portents_player_roll_decline",
				arguments: { campaignId, requestId: "player_decline", expectedRevision: declineRevision, idempotencyKey: "mcp-player-decline" },
			});
			assert.equal((structured(declineReplay).result as { type: string }).type, "empty");
			assert.equal(structured(declineReplay).revision, declineRevision + 1);
			assert.equal(await storage.read(declineActionPath), declinedAction);
			await ask("player_acknowledge", "acknowledge request");
			const ackResolve = await connection.client.callTool({
				name: "portents_player_roll_resolve",
				arguments: { campaignId, requestId: "player_acknowledge", expectedRevision: revision, idempotencyKey: "ack-resolve" },
			});
			assert.equal((structured(ackResolve).result as { type: string }).type, "roll");
			revision++;
			const ackRevision = revision;
			const acknowledge = await connection.client.callTool({
				name: "portents_player_roll_acknowledge",
				arguments: { campaignId, requestId: "player_acknowledge", expectedRevision: revision, idempotencyKey: "mcp-player-acknowledge" },
			});
			assert.equal((structured(acknowledge).result as { type: string }).type, "empty");
			revision++;
			const ackActionPath = `campaigns/${campaignId}/campaigns/mcp-lifecycle/actions/player_acknowledge.json`;
			const hideAcknowledged = await connection.client.callTool({
				name: "portents_gm_roll_visibility",
				arguments: { campaignId, requestId: "player_acknowledge", audience: "gm", expectedRevision: revision, idempotencyKey: "hide-acknowledged-roll" },
			});
			assert.equal(structured(hideAcknowledged).revision, revision + 1);
			revision++;
			const acknowledgedAction = await storage.read(ackActionPath);
			const acknowledgeReplay = await connection.client.callTool({
				name: "portents_player_roll_acknowledge",
				arguments: { campaignId, requestId: "player_acknowledge", expectedRevision: ackRevision, idempotencyKey: "mcp-player-acknowledge" },
			});
			assert.equal((structured(acknowledgeReplay).result as { type: string }).type, "empty");
			assert.equal(structured(acknowledgeReplay).revision, ackRevision + 1);
			assert.equal(await storage.read(ackActionPath), acknowledgedAction);
			assert.doesNotMatch(JSON.stringify([playerViewBeforeNative, refreshed, hiddenReplay, visibleReplay]), /GM_ONLY_LIFECYCLE_SENTINEL/);
		} finally {
			if (connection) await closeClient(connection);
			await app.close();
			await storage.close();
		}
	});
	it("runs a durable guidance gameplay path across MCP and native commands", async () => {
		const databasePath = join(temporaryDirectory(), "mcp-guidance.sqlite");
		let storage = new SqliteStorage(databasePath);
		const credentials = new LocalCredentialProvider(storage);
		const owner = await credentials.issue("mcp-guidance");
		let app = makeApp(storage);
		let connection: ClientConnection | undefined;
		let campaignId = "";
		let rollAttempt: Record<string, unknown> | undefined;
		let rollEnvelope: Record<string, unknown> | undefined;
		let revision = 0;
		try {
			connection = await connect(app, owner.credential);
			const unrecorded = await connection.client.callTool({ name: "portents_unrecorded_roll", arguments: { expression: "1d6" } });
			const unrecordedEnvelope = structured(unrecorded);
			assert.equal((unrecordedEnvelope.result as { type: string }).type, "roll");
			assert.equal(unrecordedEnvelope.revision, undefined);
			assert.deepEqual((unrecordedEnvelope.result as { ledger: readonly unknown[] }).ledger, []);
			const total = (unrecordedEnvelope.result as { totals: readonly number[] }).totals[0]!;
			assert.ok(total >= 1 && total <= 6);
			const noCampaigns = await connection.client.callTool({ name: "portents_campaign_list", arguments: {} });
			assert.equal((structured(noCampaigns).result as { campaigns: readonly unknown[] }).campaigns.length, 0);
			const created = await connection.client.callTool({
				name: "portents_campaign_create",
				arguments: { name: "Guidance Walkthrough", system: "generic", idempotencyKey: "guidance-create" },
			});
			campaignId = (structured(created).result as { campaigns: readonly { id: string }[] }).campaigns[0]!.id;
			assert.ok(campaignId);
			rollAttempt = { campaignId, expression: "1d6", expectedRevision: 0, idempotencyKey: "guidance-roll-1" };
			const recorded = await connection.client.callTool({ name: "portents_roll", arguments: rollAttempt });
			rollEnvelope = structured(recorded);
			assert.equal(rollEnvelope.revision, 1);
			const roll = rollEnvelope.result as { type: string; ledger: readonly { id: string; kind: string }[] };
			assert.equal(roll.type, "roll");
			const ledgerId = roll.ledger[0]!.id;
			assert.ok(ledgerId);
			const verified = await connection.client.callTool({
				name: "portents_gm_verify_roll",
				arguments: { campaignId, id: ledgerId },
			});
			assert.equal(verified.isError, undefined);
			assert.match(JSON.stringify(verified), new RegExp(ledgerId));
			revision = 1;
			const scene = await connection.client.callTool({
				name: "portents_scene",
				arguments: { campaignId, summary: "Guidance public scene", audience: "all", expectedRevision: revision, idempotencyKey: "guidance-scene" },
			});
			revision++;
			assert.equal(structured(scene).revision, revision);
			const journal = await connection.client.callTool({
				name: "portents_journal",
				arguments: {
					campaignId,
					heading: "Session",
					body: "The party reached the old bridge.",
					audience: "all",
					expectedRevision: revision,
					idempotencyKey: "guidance-journal",
				},
			});
			revision++;
			assert.equal(structured(journal).revision, revision);
			const page = await connection.client.callTool({ name: "portents_gm_journal_search", arguments: { campaignId, query: "bridge" } });
			assert.match(JSON.stringify(structured(page).result), /j-1/);
			const exact = await connection.client.callTool({ name: "portents_gm_journal_get", arguments: { campaignId, id: "j-1" } });
			assert.equal(structured(exact).revision, revision);
			assert.match(JSON.stringify(structured(exact).result), /The party reached the old bridge/);
			const privateNote = await connection.client.callTool({
				name: "portents_remember",
				arguments: {
					campaignId,
					resource: {
						kind: "note",
						name: "Guidance hidden note",
						supersedes: "portents/greywater/npc/nesta",
						metadata: { certainty: "rumor" },
						body: "GUIDANCE_HIDDEN_SENTINEL",
						audience: ["gm"],
					},
					expectedRevision: revision,
					idempotencyKey: "guidance-private-note",
				},
			});
			revision++;
			assert.equal(structured(privateNote).revision, revision);
			const privateNoteResult = structured(privateNote).result;
			assert.ok(privateNoteResult && typeof privateNoteResult === "object" && "id" in privateNoteResult && typeof privateNoteResult.id === "string");
			const privateNoteId = privateNoteResult.id;
			const recalled = await connection.client.callTool({
				name: "portents_gm_recall",
				arguments: { campaignId, id: privateNoteId },
			});
			assert.match(JSON.stringify(recalled), /rumor.*GUIDANCE_HIDDEN_SENTINEL/s);
			assert.match(JSON.stringify(recalled), /GUIDANCE_HIDDEN_SENTINEL/);
			const pending = await connection.client.callTool({
				name: "portents_ask_roll",
				arguments: {
					campaignId,
					requestId: "guidance-player-1",
					expression: "1d6",
					reason: "Test the bridge",
					expectedRevision: revision,
					idempotencyKey: "guidance-player-ask",
				},
			});
			revision++;
			assert.equal(structured(pending).revision, revision);
			assert.equal((structured(pending).result as { type: string }).type, "empty");
			assert.doesNotMatch(JSON.stringify(pending), /total|ledgerId/);
			const pendingView = await connection.client.callTool({ name: "portents_player_view", arguments: { campaignId } });
			assert.match(JSON.stringify(pendingView), /guidance-player-1/);
			assert.doesNotMatch(JSON.stringify(pendingView), /GUIDANCE_HIDDEN_SENTINEL/);
			await closeClient(connection);
			connection = undefined;
			await app.close();
			await storage.close();
			storage = new SqliteStorage(databasePath);
			app = makeApp(storage);
			connection = await connect(app, owner.credential);
			const opened = await connection.client.callTool({ name: "portents_campaign_open", arguments: { campaignId } });
			assert.match(JSON.stringify(opened), /Guidance Walkthrough/);
			const brief = await connection.client.callTool({ name: "portents_gm_brief", arguments: { campaignId } });
			assert.match(JSON.stringify(brief), /Guidance public scene/);
			assert.match(JSON.stringify(brief), /The party reached the old bridge/);
			const resumedView = await connection.client.callTool({ name: "portents_player_view", arguments: { campaignId } });
			assert.match(JSON.stringify(resumedView), /guidance-player-1/);
			assert.doesNotMatch(JSON.stringify(resumedView), /GUIDANCE_HIDDEN_SENTINEL/);
			const replay = await connection.client.callTool({ name: "portents_roll", arguments: rollAttempt! });
			assert.deepEqual(structured(replay), rollEnvelope);
			const latest = await connection.client.callTool({ name: "portents_gm_brief", arguments: { campaignId } });
			revision = structured(latest).revision as number;
			const resolved = await postHttpCommand(
				app,
				owner.credential,
				{ type: "campaign.roll.resolve", campaignId, requestId: "guidance-player-1" },
				{ expectedRevision: revision, idempotencyKey: "guidance-native-resolve" },
			);
			assert.equal(resolved.status, 200);
			assert.equal(resolved.body.result?.type, "roll");
			const completed = await connection.client.callTool({ name: "portents_player_view", arguments: { campaignId } });
			assert.match(JSON.stringify(completed), /guidance-player-1/);
			assert.match(JSON.stringify(completed), /completed/);
			assert.doesNotMatch(JSON.stringify(completed), /GUIDANCE_HIDDEN_SENTINEL/);
		} finally {
			if (connection) await closeClient(connection);
			await app.close();
			await storage.close();
		}
	});

	it("sanitizes stale and conflicting player-roll failures while preserving visible state", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), "mcp-player-failure.sqlite"));
		const credentials = new LocalCredentialProvider(storage);
		const owner = await credentials.issue("mcp-player-failure");
		const app = makeApp(storage);
		let connection: ClientConnection | undefined;
		try {
			connection = await connect(app, owner.credential);
			const created = await connection.client.callTool({
				name: "portents_campaign_create",
				arguments: { name: "Player failures", system: "generic", idempotencyKey: "player-failure-create" },
			});
			const campaignId = (structured(created).result as { campaigns: readonly { id: string }[] }).campaigns[0]!.id;
			const askArgs = {
				campaignId,
				requestId: "visible-pending",
				expression: "1d6",
				reason: "PLAYER_FAILURE_SENTINEL",
				expectedRevision: 0,
				idempotencyKey: "visible-pending-key",
			};
			const accepted = await connection.client.callTool({ name: "portents_ask_roll", arguments: askArgs });
			assert.equal(structured(accepted).revision, 1);
			const failureAttempts = [
				{ ...askArgs, expectedRevision: 0, idempotencyKey: "stale-player-key" },
				{ ...askArgs, reason: "different payload", expectedRevision: 1 },
			];
			for (const attempt of failureAttempts) {
				const failure = await connection.client.callTool({ name: "portents_ask_roll", arguments: attempt });
				assert.equal(failure.isError, true);
				assert.deepEqual(structured(failure).error, { code: "NOT_FOUND", message: "The requested resource is unavailable" });
				assert.doesNotMatch(JSON.stringify(failure), /STALE_REVISION|IDEMPOTENCY_CONFLICT|PLAYER_FAILURE_SENTINEL/);
				const refreshed = await connection.client.callTool({ name: "portents_player_view", arguments: { campaignId } });
				const envelope = structured(refreshed);
				assert.equal(envelope.revision, 1);
				assert.match(JSON.stringify(envelope), /visible-pending/);
				assert.match(JSON.stringify(envelope), /PLAYER_FAILURE_SENTINEL/);
				assert.doesNotMatch(JSON.stringify(envelope), /STALE_REVISION|IDEMPOTENCY_CONFLICT/);
			}
		} finally {
			if (connection) await closeClient(connection);
			await app.close();
			await storage.close();
		}
	});

	it("supports stateless 2025 protocol clients and rejects credentials before SDK dispatch", async () => {
		const storage = new SqliteStorage(join(temporaryDirectory(), "mcp-compat.sqlite"));
		const credentials = new LocalCredentialProvider(storage);
		const owner = await credentials.issue("compat-owner");
		const app = makeApp(storage);
		let connection: ClientConnection | undefined;
		try {
			for (const version of ["2025-06-18", "2025-11-25"]) {
				connection = await connect(app, owner.credential, version);
				const result = await connection.client.callTool({ name: "portents_unrecorded_roll", arguments: { expression: "1d1" } });
				assert.equal((structured(result).result as { type: string }).type, "roll");
				assert.ok(connection.seen.every((response) => response.headers.get("mcp-session-id") === null));
				await closeClient(connection);
				connection = undefined;
			}
			const missing = await app.request(publicUrl, { method: "POST", headers: { host: authority, "content-type": "application/json" }, body: "not-json" });
			assert.equal(missing.status, 401);
			const invalid = await app.request(publicUrl, {
				method: "POST",
				headers: { host: authority, authorization: "Bearer not-a-token", "content-type": "application/json" },
				body: "not-json",
			});
			assert.equal(invalid.status, 401);
			const noToken = await app.request(publicUrl, {
				method: "POST",
				headers: { host: authority, "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
			});
			assert.equal(noToken.status, 401);
			assert.equal(noToken.headers.get("www-authenticate"), "Bearer");
			const revoked = await credentials.issue("compat-revoked");
			assert.equal(await credentials.revoke("compat-revoked", revoked.id), true);
			const revokedRequest = await app.request(publicUrl, {
				method: "POST",
				headers: { host: authority, authorization: `Bearer ${revoked.credential}`, "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} }),
			});
			assert.equal(revokedRequest.status, 401);
			assert.equal(revokedRequest.headers.get("www-authenticate"), "Bearer");
			for (const method of ["GET", "DELETE"]) {
				const response = await app.request(publicUrl, { method, headers: { host: authority, authorization: `Bearer ${owner.credential}` } });
				assert.equal(response.status, 405);
			}
		} finally {
			if (connection) await closeClient(connection);
			await app.close();
			await storage.close();
		}
	});

	it("drains a blocked credential lookup before app.close completes", async () => {
		const { promise: gate, resolve: release } = deferred();
		const { promise: reached, resolve: started } = deferred();
		const storage = new SqliteStorage(join(temporaryDirectory(), "mcp-drain.sqlite"));
		const credentials = new LocalCredentialProvider(storage);
		const owner = await credentials.issue("drain-owner");
		const originalFind = storage.findByDigest.bind(storage);
		storage.findByDigest = async (digest) => {
			started();
			await gate;
			return originalFind(digest);
		};
		const app = makeApp(storage);
		try {
			const pending = app.request(publicUrl, {
				method: "POST",
				headers: { host: authority, authorization: `Bearer ${owner.credential}`, "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
			});
			await reached;
			let closed = false;
			const closing = app.close().then(() => {
				closed = true;
			});
			await Promise.resolve();
			assert.equal(closed, false);
			release();
			const response = await pending;
			assert.ok(response.status === 200 || response.status === 500 || response.status === 503);
			await closing;
			assert.equal(closed, true);
		} finally {
			release();
			await app.close();
			await storage.close();
		}
	});
});
