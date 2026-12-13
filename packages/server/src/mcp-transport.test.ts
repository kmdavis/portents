import { createServer } from "node:net";
import { once } from "node:events";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { FederatedIdentityProvider, LocalCredentialProvider } from "@portents/identity";
import { PROTOCOL_VERSION } from "@portents/client/protocol";
import type { ServerApp } from "./app.ts";
import { createServerApp } from "./app.ts";
import { installLocalServer, startServer } from "./runtime.ts";
import { SqliteStorage } from "./sqlite-storage.ts";

type TestApp = ServerApp;
const directories: string[] = [];
function directory(): string {
	const path = mkdtempSync(join(tmpdir(), "portents-mcp-transport-"));
	directories.push(path);
	return path;
}
after(() => {
	for (const path of directories) rmSync(path, { recursive: true, force: true });
});
async function availablePort(): Promise<number> {
	const listener = createServer();
	listener.listen(0, "127.0.0.1");
	await once(listener, "listening");
	const address = listener.address();
	assert.ok(address && typeof address !== "string");
	const port = address.port;
	await new Promise<void>((resolve) => listener.close(() => resolve()));
	return port;
}

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((complete) => {
		resolve = complete;
	});
	return {
		promise,
		resolve: resolve as [T] extends [void] ? () => void : (value: T | PromiseLike<T>) => void,
	};
}
const metadata = (port: number) => ({ publicUrl: `http://127.0.0.1:${port}/mcp` });
function req(
	port: number,
	token: string,
	body: BodyInit = JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "transport-test", version: "1" } },
	}),
	extra: HeadersInit = {},
) {
	return new Request(`http://127.0.0.1:${port}/mcp`, {
		method: "POST",
		headers: {
			host: `127.0.0.1:${port}`,
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...Object.fromEntries(new Headers(extra)),
		},
		body,
		...(body instanceof ReadableStream ? { duplex: "half" } : {}),
	} as RequestInit);
}
function federated(tokens: Readonly<Record<string, string>>, calls?: string[]) {
	return new FederatedIdentityProvider(
		{
			async verify(token) {
				calls?.push(token);
				if (!(token in tokens)) return { type: "unrecognized" as const };
				if (tokens[token] === "rejected") return { type: "rejected" as const };
				if (tokens[token] === "throw") throw new Error("synthetic verifier outage");
				return { type: "verified" as const, identity: { issuer: "https://issuer.test", subject: tokens[token]! } };
			},
		},
		{
			async findPrincipal(_issuer, subject) {
				return subject;
			},
		},
	);
}
function clientFor(app: TestApp, token: string, port: number, version = "2026-07-28", onResponse?: (response: Response) => void) {
	const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
		fetch: async (input, init) => {
			const headers = new Headers(init?.headers);
			headers.set("authorization", `Bearer ${token}`);
			headers.set("host", `127.0.0.1:${port}`);
			const response = await app.fetch(new Request(input, { ...init, headers }));
			onResponse?.(response);
			return response;
		},
	});
	const client = new Client(
		{ name: "transport-test", version: "1" },
		version === "2026-07-28" ? { versionNegotiation: { mode: { pin: version } } } : { supportedProtocolVersions: [version] },
	);
	return {
		client,
		transport,
		connect: () => client.connect(transport),
		close: async () => {
			await client.close();
			await transport.close();
		},
	};
}

describe("MCP transport boundaries", () => {
	it("selects federated verifiers by resource, stops on errors, and isolates concurrent principals", async () => {
		const storage = new SqliteStorage(join(directory(), "identity.sqlite"));
		const apiCalls: string[] = [];
		const mcpCalls: string[] = [];
		const app = createServerApp(storage, {
			mcp: metadata(7332),
			federatedProviders: {
				api: [federated({ "api-token": "api-owner", "reject-token": "rejected", "error-token": "throw" }, apiCalls)],
				mcp: [federated({ "mcp-token": "mcp-owner", "mcp-a": "owner-a", "mcp-b": "owner-b", "reject-token": "rejected", "error-token": "throw" }, mcpCalls)],
			},
		});
		const callApi = async (token: string) =>
			app.request("/api/commands", {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify({ version: PROTOCOL_VERSION, command: { type: "campaign.list" } }),
			});
		const list = async (token: string) =>
			app.fetch(req(7332, token, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "portents_campaign_list", arguments: {} } })));
		try {
			assert.equal((await callApi("api-token")).status, 200);
			assert.equal((await list("mcp-token")).status, 200);
			assert.equal((await callApi("mcp-token")).status, 401);
			assert.equal((await list("api-token")).status, 401);
			assert.equal((await callApi("reject-token")).status, 401);
			assert.equal((await list("reject-token")).status, 401);
			assert.equal((await callApi("error-token")).status, 500);
			assert.equal((await list("error-token")).status, 500);
			assert.deepEqual(apiCalls, ["api-token", "mcp-token", "reject-token", "error-token"]);
			assert.deepEqual(mcpCalls, ["mcp-token", "api-token", "reject-token", "error-token"]);

			const ownerA = clientFor(app, "mcp-a", 7332);
			const ownerB = clientFor(app, "mcp-b", 7332);
			await Promise.all([ownerA.connect(), ownerB.connect()]);
			await Promise.all([
				ownerA.client.callTool({ name: "portents_campaign_create", arguments: { name: "Owner A", system: "generic", idempotencyKey: "owner-a-create" } }),
				ownerB.client.callTool({ name: "portents_campaign_create", arguments: { name: "Owner B", system: "generic", idempotencyKey: "owner-b-create" } }),
			]);
			const [listA, listB] = await Promise.all([
				ownerA.client.callTool({ name: "portents_campaign_list", arguments: {} }),
				ownerB.client.callTool({ name: "portents_campaign_list", arguments: {} }),
			]);
			const campaignsA = (listA.structuredContent as { result: { campaigns: readonly { name: string }[] } }).result.campaigns;
			const campaignsB = (listB.structuredContent as { result: { campaigns: readonly { name: string }[] } }).result.campaigns;
			assert.deepEqual(
				campaignsA.map(({ name }) => name),
				["Owner A"],
			);
			assert.deepEqual(
				campaignsB.map(({ name }) => name),
				["Owner B"],
			);
			await Promise.all([ownerA.close(), ownerB.close()]);
		} finally {
			await app.close();
			await storage.close();
		}
	});

	it("enforces the encoded body limit before pulling and permits exactly 1 MiB", async () => {
		const storage = new SqliteStorage(join(directory(), "bytes.sqlite"));
		const credential = await new LocalCredentialProvider(storage).issue("bytes-owner");
		const app = createServerApp(storage, { mcp: metadata(7333) });
		try {
			let pulls = 0;
			const oversized = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						pulls++;
						controller.enqueue(new Uint8Array([0x20]));
					},
				},
				{ highWaterMark: 0 },
			);
			const rejected = await app.fetch(req(7333, credential.credential, oversized, { "content-length": "1048577" }));
			assert.equal(rejected.status, 413);
			assert.equal(pulls, 0, "declared oversize is rejected before body pull");

			const base = JSON.stringify({
				jsonrpc: "2.0",
				id: 3,
				method: "initialize",
				params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "x", version: "x" } },
			});
			const exact = `${base}${" ".repeat(1_048_576 - Buffer.byteLength(base))}`;
			assert.equal(Buffer.byteLength(exact), 1_048_576);
			const accepted = await app.fetch(req(7333, credential.credential, exact, { "content-length": "1048576" }));
			assert.equal(accepted.status, 200);
			assert.match(accepted.headers.get("content-type") ?? "", /json|event-stream/i);

			const actualOversize = `${base}${" ".repeat(1_048_577 - Buffer.byteLength(base))}`;
			const streamed = await app.fetch(req(7333, credential.credential, actualOversize));
			assert.equal(streamed.status, 413);
		} finally {
			await app.close();
			await storage.close();
		}
	});

	it("shares capacity across MCP and HTTP and holds canceled authentication until it settles", async () => {
		const reached = deferred<number>();
		const release = deferred();
		let starts = 0;
		const provider = new FederatedIdentityProvider(
			{
				async verify(token) {
					if (token !== "blocked") return { type: "unrecognized" };
					starts++;
					if (starts === 64) reached.resolve(starts);
					await release.promise;
					return { type: "verified", identity: { issuer: "https://issuer.test", subject: "blocked-owner" } };
				},
			},
			{
				async findPrincipal() {
					return "blocked-owner";
				},
			},
		);
		const storage = new SqliteStorage(join(directory(), "capacity.sqlite"));
		const app = createServerApp(storage, { mcp: metadata(7334), federatedProviders: { mcp: [provider] } });
		try {
			const requests = Array.from({ length: 64 }, (_, id) =>
				app.fetch(
					req(
						7334,
						"blocked",
						JSON.stringify({
							jsonrpc: "2.0",
							id,
							method: "initialize",
							params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "x", version: "x" } },
						}),
					),
				),
			);
			await reached.promise;
			const overloadedMcp = await app.fetch(req(7334, "blocked"));
			assert.equal(overloadedMcp.status, 503);
			const overloadedHttp = await app.request("/api/commands", {
				method: "POST",
				headers: { authorization: "Bearer blocked", "content-type": "application/json" },
				body: JSON.stringify({ version: PROTOCOL_VERSION, command: { type: "campaign.list" } }),
			});
			assert.equal(overloadedHttp.status, 503);
			release.resolve();
			const settled = await Promise.all(requests);
			assert.equal(settled.length, 64);
		} finally {
			release.resolve();
			await app.close();
			await storage.close();
		}
	});

	it("settles aborted authentication without dispatch and cancels a stalled request body", async () => {
		const entered = deferred();
		const release = deferred();
		let bodyCanceled = false;
		const provider = new FederatedIdentityProvider(
			{
				async verify(token) {
					if (token === "auth-block") {
						entered.resolve();
						await release.promise;
					}
					return { type: "verified", identity: { issuer: "https://issuer.test", subject: "cancel-owner" } };
				},
			},
			{
				async findPrincipal() {
					return "cancel-owner";
				},
			},
		);
		const storage = new SqliteStorage(join(directory(), "abort.sqlite"));
		const app = createServerApp(storage, { mcp: metadata(7335), federatedProviders: { mcp: [provider] } });
		try {
			const controller = new AbortController();
			const pending = app.fetch(
				new Request("http://127.0.0.1:7335/mcp", {
					method: "POST",
					signal: controller.signal,
					headers: {
						host: "127.0.0.1:7335",
						authorization: "Bearer auth-block",
						"content-type": "application/json",
						accept: "application/json, text/event-stream",
					},
					body: "{}",
				}),
			);
			await entered.promise;
			controller.abort();
			release.resolve();
			await pending;
			const check = clientFor(app, "auth-block", 7335);
			await check.connect();
			const list = await check.client.callTool({ name: "portents_campaign_list", arguments: {} });
			const data = list.structuredContent;
			assert.ok(data && typeof data === "object" && "result" in data);
			assert.deepEqual((data.result as { campaigns: readonly unknown[] }).campaigns, []);
			await check.close();

			const stalled = new ReadableStream<Uint8Array>(
				{
					start() {},
					cancel() {
						bodyCanceled = true;
					},
				},
				{ highWaterMark: 0 },
			);
			const controller2 = new AbortController();
			const bodyPending = app.fetch(
				new Request("http://127.0.0.1:7335/mcp", {
					method: "POST",
					signal: controller2.signal,
					headers: {
						host: "127.0.0.1:7335",
						authorization: "Bearer cancel-token",
						"content-type": "application/json",
						accept: "application/json, text/event-stream",
					},
					body: stalled,
					duplex: "half",
				} as RequestInit),
			);
			await new Promise<void>((resolve) => setImmediate(resolve));
			controller2.abort();
			await bodyPending;
			assert.equal(bodyCanceled, true);
		} finally {
			release.resolve();
			await app.close();
			await storage.close();
		}
	});

	it("uses bounded stateless legacy SSE, rejects lookalike Host names, and drains enabled runtime shutdown", async () => {
		const storage = new SqliteStorage(join(directory(), "legacy.sqlite"));
		const credential = await new LocalCredentialProvider(storage).issue("legacy-owner");
		const app = createServerApp(storage, { mcp: metadata(7336) });
		try {
			for (const host of ["127.0.0.1.evil:7336", "evil127.0.0.1:7336", "127.0.0.1:73360"]) {
				assert.equal(
					(
						await app.fetch(
							new Request("http://127.0.0.1:7336/mcp", {
								method: "POST",
								headers: { host, authorization: `Bearer ${credential.credential}`, "content-type": "application/json" },
								body: "{}",
							}),
						)
					).status,
					403,
				);
			}
			const responses: Response[] = [];
			const legacy = clientFor(app, credential.credential, 7336, "2025-11-25", (response) => responses.push(response));
			await legacy.connect();
			await legacy.client.listTools();
			assert.ok(
				responses.some((response) => response.headers.get("content-type")?.includes("text/event-stream")),
				"legacy stateless requests use finite SSE",
			);
			await legacy.close();
		} finally {
			await app.close();
			await storage.close();
		}

		const dataDir = directory();
		await installLocalServer({ dataDir });
		const entered = deferred();
		const release = deferred();
		const runtimeProvider = new FederatedIdentityProvider(
			{
				async verify(token) {
					if (token === "runtime-block") {
						entered.resolve();
						await release.promise;
					}
					return { type: "verified", identity: { issuer: "https://issuer.test", subject: "runtime-owner" } };
				},
			},
			{
				async findPrincipal() {
					return "runtime-owner";
				},
			},
		);
		const runtimePort = await availablePort();
		const runtime = await startServer({
			dataDir,
			host: "127.0.0.1",
			port: runtimePort,
			mcp: { publicUrl: `http://127.0.0.1:${runtimePort}/mcp` },
			federatedProviders: { mcp: [runtimeProvider] },
		});
		try {
			const endpoint = `http://${runtime.host}:${runtime.port}/mcp`;
			const request = fetch(endpoint, {
				method: "POST",
				headers: { host: `127.0.0.1:${runtimePort}`, authorization: "Bearer runtime-block", "content-type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "runtime", version: "1" } },
				}),
			});
			await entered.promise;
			let closed = false;
			const closing = runtime.close().then(() => {
				closed = true;
			});
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(closed, false, "runtime shutdown waits for in-flight authentication");
			release.resolve();
			await request;
			await closing;
			assert.equal(closed, true);
		} finally {
			release.resolve();
			await runtime.close();
		}
	});
});
