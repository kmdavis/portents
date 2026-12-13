import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { PROTOCOL_VERSION, type CommandResponse } from "@portents/client/protocol";
import { createServerApp } from "./app.ts";
import { backupServer, DATABASE_FILENAME, installLocalServer, restoreServer, rotateLocalCredential, startServer } from "./runtime.ts";
import { SqliteStorage } from "./sqlite-storage.ts";

const directories: string[] = [];
function temp(): string {
	const path = mkdtempSync(join(tmpdir(), "portents-runtime-"));
	directories.push(path);
	return path;
}
after(() => {
	for (const path of directories) rmSync(path, { recursive: true, force: true });
});
async function command(app: ReturnType<typeof createServerApp>, credential: string, value: unknown, metadata: object = {}) {
	const response = await app.request("/api/commands", {
		method: "POST",
		headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
		body: JSON.stringify({ version: PROTOCOL_VERSION, command: value, ...metadata }),
	});
	return { status: response.status, body: (await response.json()) as CommandResponse };
}

it("keeps the database and SQLite sidecars private in an existing permissive directory", {
	skip: process.platform === "win32" ? "POSIX file mode bits are not portable to Windows" : false,
}, async () => {
	const directory = temp();
	chmodSync(directory, 0o777);
	await installLocalServer({ dataDir: directory });
	const databasePath = join(directory, DATABASE_FILENAME);
	assert.equal(statSync(databasePath).mode & 0o777, 0o600);
	const storage = new SqliteStorage(databasePath);
	try {
		await storage.write("permission-check", "created");
		for (const suffix of ["-wal", "-shm"]) {
			try {
				assert.equal(statSync(`${databasePath}${suffix}`).mode & 0o777, 0o600);
			} catch (error) {
				if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
			}
		}
	} finally {
		await storage.close();
	}
});
it("starts on an OS-assigned ephemeral port when explicitly requested", async () => {
	const dataDir = temp();
	await installLocalServer({ dataDir });
	const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
	try {
		assert.ok(server.port > 0);
		const response = await fetch(`http://${server.host}:${server.port}/api/commands`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		});
		assert.equal(response.status, 401);
	} finally {
		await server.close();
	}
});

it("does not expose an MCP route when MCP is not configured", async () => {
	const dataDir = temp();
	await installLocalServer({ dataDir });
	const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
	try {
		const response = await fetch(`http://${server.host}:${server.port}/mcp`, {
			method: "POST",
			headers: { host: `127.0.0.1:${server.port}`, "content-type": "application/json" },
			body: "{}",
		});
		assert.equal(response.status, 404);
	} finally {
		await server.close();
	}
});

describe("MCP CLI options", () => {
	const cliPath = fileURLToPath(new URL("./cli.ts", import.meta.url));
	const runCli = (...args: string[]) =>
		spawnSync(process.execPath, ["--experimental-strip-types", "--conditions=development", cliPath, ...args], { encoding: "utf8" });

	it("documents MCP options and rejects them outside start", () => {
		const help = runCli("--help");
		assert.equal(help.status, 0, help.stderr);
		assert.match(help.stdout, /--mcp-url URL/);
		assert.match(help.stdout, /--mcp-origin ORIGIN/);
		assert.match(help.stdout, /repeatable/);

		const nonStart = runCli("install", "--mcp-url", "https://example.test/mcp");
		assert.notEqual(nonStart.status, 0);
		assert.match(nonStart.stderr, /only with start/);
		const originOnly = runCli("start", "--mcp-origin", "https://example.test");
		assert.notEqual(originOnly.status, 0);
		assert.match(originOnly.stderr, /requires --mcp-url/);
	});

	it("accepts repeatable MCP origins through the actual start parser", async () => {
		const dataDir = temp();
		await installLocalServer({ dataDir });
		const result = runCli(
			"start",
			"--data-dir",
			dataDir,
			"--mcp-url",
			"http://127.0.0.1:7331/mcp",
			"--mcp-origin",
			"https://one.example",
			"--mcp-origin",
			"null",
		);
		assert.notEqual(result.status, 0);
		assert.doesNotMatch(result.stderr, /cannot be specified more than once/);
		assert.match(result.stderr, /origin/i);
	});
});

it("allows only configured browser origins to preflight and call commands", async () => {
	const dataDir = temp();
	const install = await installLocalServer({ dataDir });
	const server = await startServer({ dataDir, host: "127.0.0.1", port: 0, webOrigins: ["https://play.example"] });
	const endpoint = `http://${server.host}:${server.port}/api/commands`;
	try {
		const preflight = await fetch(endpoint, {
			method: "OPTIONS",
			headers: {
				origin: "https://play.example",
				"access-control-request-method": "POST",
				"access-control-request-headers": "authorization, content-type",
			},
		});
		assert.equal(preflight.status, 204);
		assert.equal(preflight.headers.get("access-control-allow-origin"), "https://play.example");
		assert.equal(preflight.headers.get("access-control-allow-credentials"), null);
		assert.equal(preflight.headers.get("access-control-allow-headers"), "Authorization, Content-Type");

		const denied = await fetch(endpoint, {
			method: "OPTIONS",
			headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
		});
		assert.equal(denied.status, 403);
		assert.equal(denied.headers.get("access-control-allow-origin"), null);

		const missingCredential = await fetch(endpoint, {
			method: "POST",
			headers: { origin: "https://play.example", "content-type": "application/json" },
			body: "{}",
		});
		assert.equal(missingCredential.status, 401);
		assert.equal(missingCredential.headers.get("access-control-allow-origin"), "https://play.example");

		const deniedOrigin = await fetch(endpoint, {
			method: "POST",
			headers: { origin: "https://evil.example", authorization: `Bearer ${install.credential}`, "content-type": "application/json" },
			body: JSON.stringify({ version: PROTOCOL_VERSION, command: { type: "campaign.list" } }),
		});
		assert.equal(deniedOrigin.headers.get("access-control-allow-origin"), null);
		const extraHeader = await fetch(endpoint, {
			method: "OPTIONS",
			headers: { origin: "https://play.example", "access-control-request-method": "POST", "access-control-request-headers": "x-custom" },
		});
		assert.equal(extraHeader.status, 403);
	} finally {
		await server.close();
	}
});

it("rejects wildcard and malformed configured browser origins", async () => {
	await assert.rejects(() => startServer({ dataDir: temp(), webOrigins: ["*"] }), /Invalid web origin/);
	await assert.rejects(() => startServer({ dataDir: temp(), webOrigins: ["https://example.com/path"] }), /Invalid web origin/);
});
it("reads the browser-origin allowlist from the environment", async () => {
	const previous = process.env.PORTENTS_WEB_ORIGINS;
	const dataDir = temp();
	await installLocalServer({ dataDir });
	process.env.PORTENTS_WEB_ORIGINS = "https://env.example";
	try {
		const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
		try {
			const response = await fetch(`http://${server.host}:${server.port}/api/commands`, {
				method: "OPTIONS",
				headers: { origin: "https://env.example", "access-control-request-method": "POST" },
			});
			assert.equal(response.status, 204);
			assert.equal(response.headers.get("access-control-allow-origin"), "https://env.example");
		} finally {
			await server.close();
		}
	} finally {
		if (previous === undefined) delete process.env.PORTENTS_WEB_ORIGINS;
		else process.env.PORTENTS_WEB_ORIGINS = previous;
	}
});

describe("server lifecycle", () => {
	it("restores authentication, ownership, revision, receipts, and ledger; rotates credentials locally", async () => {
		const sourceDir = temp();
		const backup = join(temp(), "backup.sqlite");
		const install = await installLocalServer({ dataDir: sourceDir });
		const storage = new SqliteStorage(join(sourceDir, DATABASE_FILENAME));
		let campaignId: string;
		let rollResult: unknown;
		try {
			const app = createServerApp(storage);
			const created = await command(app, install.credential, { type: "campaign.create", name: "Greywater", system: "5e" }, { idempotencyKey: "create" });
			assert.equal(created.status, 200);
			if (created.body.result?.type !== "campaigns") throw new Error("Missing created campaign");
			campaignId = created.body.result.campaigns[0]!.id;
			const changed = await command(
				app,
				install.credential,
				{ type: "campaign.journal", campaignId, heading: "Opening", body: "Rain." },
				{ expectedRevision: 0, idempotencyKey: "journal" },
			);
			assert.equal(changed.body.revision, 1);
			const rolled = await command(
				app,
				install.credential,
				{ type: "dice.roll", campaignId, expression: "1d20" },
				{ expectedRevision: 1, idempotencyKey: "roll" },
			);
			assert.equal(rolled.status, 200);
			assert.equal(rolled.body.revision, 2);
			rollResult = rolled.body.result;
			await backupServer(sourceDir, backup);
			await assert.rejects(() => backupServer(sourceDir, backup));
			// Windows does not enforce POSIX file mode bits; backup and restore are still tested there.
			if (process.platform !== "win32") assert.equal(statSync(backup).mode & 0o777, 0o600);
		} finally {
			await storage.close();
		}
		const targetDir = temp();
		await restoreServer(backup, targetDir);
		const restored = new SqliteStorage(join(targetDir, DATABASE_FILENAME));
		try {
			const app = createServerApp(restored);
			assert.equal((await command(app, install.credential, { type: "campaign.list" })).status, 200);
			const stranger = await command(app, "ptl1_" + "x".repeat(43), { type: "campaign.list" });
			assert.equal(stranger.status, 401);
			const replay = await command(
				app,
				install.credential,
				{ type: "campaign.journal", campaignId: campaignId!, heading: "Opening", body: "Rain." },
				{ expectedRevision: 0, idempotencyKey: "journal" },
			);
			assert.equal(replay.status, 200);
			assert.equal(replay.body.revision, 1);
			const replayedRoll = await command(
				app,
				install.credential,
				{ type: "dice.roll", campaignId: campaignId!, expression: "1d20" },
				{ expectedRevision: 1, idempotencyKey: "roll" },
			);
			assert.equal(replayedRoll.status, 200);
			assert.equal(replayedRoll.body.revision, 2);
			assert.deepEqual(replayedRoll.body.result, rollResult);
			const changedPayload = await command(
				app,
				install.credential,
				{ type: "campaign.journal", campaignId: campaignId!, heading: "Other", body: "Changed." },
				{ expectedRevision: 0, idempotencyKey: "journal" },
			);
			assert.equal(changedPayload.status, 409);
			const current = await command(app, install.credential, { type: "campaign.brief", campaignId: campaignId! });
			assert.equal(current.body.revision, 2);
			const journal = await restored.read(`campaigns/${campaignId}/campaigns/greywater/journal.md`);
			assert.equal((journal?.match(/## Opening/g) ?? []).length, 1);
			const rotated = await rotateLocalCredential(targetDir);
			assert.equal(rotated.principalId, install.principalId);
			const rotatedStorage = new SqliteStorage(join(targetDir, DATABASE_FILENAME));
			try {
				const rotatedApp = createServerApp(rotatedStorage);
				assert.equal((await command(rotatedApp, install.credential, { type: "campaign.list" })).status, 401);
				assert.equal((await command(rotatedApp, rotated.credential, { type: "campaign.list" })).status, 200);
			} finally {
				await rotatedStorage.close();
			}
			assert.ok((await restored.list(`server/owners/${install.principalId}/`)).includes(`server/owners/${install.principalId}/${campaignId}`));
			assert.ok((await restored.list(`server/create-replays/${install.principalId}/`)).includes(`server/create-replays/${install.principalId}/create`));
			const campaignKeys = await restored.list(`campaigns/${campaignId}/`);
			assert.ok(campaignKeys.some((key) => key.endsWith("rolls.jsonl")));
			const rolls = await restored.read(`campaigns/${campaignId}/campaigns/greywater/rolls.jsonl`);
			assert.ok(rolls && rolls.length > 0);
			assert.ok(campaignKeys.some((key) => key.endsWith("journal.md")));
		} finally {
			await restored.close();
		}
	});

	it("refuses restore into database or stale sidecar destinations", async () => {
		const source = temp();
		const backup = join(temp(), "backup.sqlite");
		await installLocalServer({ dataDir: source });
		await backupServer(source, backup);
		const dirty = temp();
		copyFileSync(backup, join(dirty, DATABASE_FILENAME));
		await assert.rejects(() => restoreServer(backup, dirty), /clean/);
		const sidecar = temp();
		writeFileSync(join(sidecar, `${DATABASE_FILENAME}-wal`), "stale");
		await assert.rejects(() => restoreServer(backup, sidecar), /clean/);
	});
});
