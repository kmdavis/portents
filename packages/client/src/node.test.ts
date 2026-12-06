import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { saveLocalCommandConfig, saveRemoteCommandConfig, withCommandClient } from "./node.ts";
import { createCommandClient } from "./client.ts";
import { PROTOCOL_VERSION } from "./protocol.ts";

const original = { data: process.env.PORTENTS_DATA_DIR, endpoint: process.env.PORTENTS_ENDPOINT, credential: process.env.PORTENTS_CREDENTIAL };
let directory: string;
let server: Server;
let endpoint: string;
let calls = 0;
const credential = "test-credential";

before(async () => {
	directory = await mkdtemp(join(tmpdir(), "portents-client-node-"));
	process.env.PORTENTS_DATA_DIR = directory;
	delete process.env.PORTENTS_ENDPOINT;
	delete process.env.PORTENTS_CREDENTIAL;
	server = createServer((request, response) => {
		calls++;
		assert.equal(request.headers.authorization, `Bearer ${credential}`);
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ version: 2, result: { type: "campaigns", campaigns: [] } }));
	});
	const listening = once(server, "listening");
	server.listen(0, "127.0.0.1");
	await listening;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("test server did not bind");
	endpoint = `http://127.0.0.1:${address.port}`;
});

after(async () => {
	const closed = once(server, "close");
	server.close();
	await closed;
	await rm(directory, { recursive: true, force: true });
	for (const [key, value] of Object.entries({
		PORTENTS_DATA_DIR: original.data,
		PORTENTS_ENDPOINT: original.endpoint,
		PORTENTS_CREDENTIAL: original.credential,
	})) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

test("saves authenticated remote config and loads it without logging credentials", async () => {
	await saveRemoteCommandConfig(endpoint, credential);
	const path = join(directory, "cli-credentials.json");
	const config = JSON.parse(await readFile(path, "utf8"));
	assert.deepEqual(config, { mode: "remote", endpoint, credential });
	if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
	const before = calls;
	await withCommandClient(async (client) => assert.deepEqual(await client.execute({ type: "campaign.list" }), { type: "campaigns", campaigns: [] }));
	assert.equal(calls, before + 1);
});

test("requires both environment values and preserves injected clients", async () => {
	process.env.PORTENTS_ENDPOINT = endpoint;
	delete process.env.PORTENTS_CREDENTIAL;
	await assert.rejects(
		withCommandClient(async () => {}),
		/Set both PORTENTS_ENDPOINT and PORTENTS_CREDENTIAL/,
	);
	const injected = createCommandClient(async () => ({
		version: PROTOCOL_VERSION,
		result: { type: "campaigns", campaigns: [] },
	}));
	assert.deepEqual(await withCommandClient((client) => client.execute({ type: "campaign.list" }), injected), { type: "campaigns", campaigns: [] });
});

test("local credential setup authenticates against stable loopback before saving", async () => {
	delete process.env.PORTENTS_ENDPOINT;
	const previousFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		assert.equal(String(input), "http://127.0.0.1:7331/api/commands");
		assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${credential}`);
		return new Response(JSON.stringify({ version: PROTOCOL_VERSION, result: { type: "campaigns", campaigns: [] } }), {
			headers: { "content-type": "application/json" },
		});
	};
	try {
		await saveLocalCommandConfig(credential);
		assert.deepEqual(JSON.parse(await readFile(join(directory, "cli-credentials.json"), "utf8")), {
			mode: "local",
			endpoint: "http://127.0.0.1:7331",
			credential,
		});
	} finally {
		globalThis.fetch = previousFetch;
	}
});

test("requires explicit endpoint confirmation for old local configs and honors remote env override", async () => {
	await writeFile(join(directory, "cli-credentials.json"), JSON.stringify({ mode: "local", credential }));
	const previousFetch = globalThis.fetch;
	const previousEndpoint = process.env.PORTENTS_ENDPOINT;
	const previousCredential = process.env.PORTENTS_CREDENTIAL;
	delete process.env.PORTENTS_ENDPOINT;
	delete process.env.PORTENTS_CREDENTIAL;
	let legacyRequests = 0;
	const callsBefore = calls;
	try {
		globalThis.fetch = async () => {
			legacyRequests++;
			throw new Error("legacy credentials must not be sent");
		};
		await assert.rejects(
			withCommandClient(async () => {}),
			/Legacy local credentials have no saved endpoint/,
		);
		assert.equal(legacyRequests, 0);
		assert.equal(calls, callsBefore);
		globalThis.fetch = previousFetch;
		process.env.PORTENTS_ENDPOINT = endpoint;
		process.env.PORTENTS_CREDENTIAL = credential;
		await withCommandClient(async (client) => assert.deepEqual(await client.execute({ type: "campaign.list" }), { type: "campaigns", campaigns: [] }));
		assert.equal(calls, callsBefore + 1);
	} finally {
		globalThis.fetch = previousFetch;
		if (previousEndpoint === undefined) delete process.env.PORTENTS_ENDPOINT;
		else process.env.PORTENTS_ENDPOINT = previousEndpoint;
		if (previousCredential === undefined) delete process.env.PORTENTS_CREDENTIAL;
		else process.env.PORTENTS_CREDENTIAL = previousCredential;
	}
});
