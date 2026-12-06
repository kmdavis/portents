import type { ContentRegistry } from "@portents/core";
import { randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { createHttpCommandClient, type CommandClientOptions } from "@portents/client";
import type { Command, ResultFor } from "@portents/client/protocol";
import { DEFAULT_DATA_DIRECTORY, DEFAULT_SERVER_HOST, DEFAULT_SERVER_PORT, installLocalServer, startServer, type RunningServer } from "./runtime.ts";

export interface ConfiguredCommandClient {
	execute<C extends Command>(command: C, options?: CommandClientOptions): Promise<ResultFor<C>>;
	executeWithRevision<C extends Command>(command: C, options?: CommandClientOptions): Promise<{ readonly result: ResultFor<C>; readonly revision?: number }>;
}

interface LocalClientConfig {
	readonly mode: "local";
	readonly credential: string;
}

interface RemoteClientConfig {
	readonly mode: "remote";
	readonly endpoint: string;
	readonly credential: string;
}

type ClientConfig = LocalClientConfig | RemoteClientConfig;

function recoveryMessage(): string {
	return "CLI credentials are invalid. For a local installation, set PORTENTS_CREDENTIAL and run `portents config save --local`; for a remote server, set PORTENTS_ENDPOINT and PORTENTS_CREDENTIAL and run `portents config save`.";
}

function parseConfig(text: string): ClientConfig {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error(recoveryMessage());
	}
	if (typeof value !== "object" || value === null || !("credential" in value) || typeof value.credential !== "string" || value.credential.length === 0) {
		throw new Error(recoveryMessage());
	}
	if ("mode" in value && value.mode === "remote" && "endpoint" in value && typeof value.endpoint === "string") {
		return { mode: "remote", endpoint: value.endpoint, credential: value.credential };
	}
	if (!("mode" in value) || value.mode === "local") {
		return { mode: "local", credential: value.credential };
	}
	throw new Error(recoveryMessage());
}

async function readConfig(path: string): Promise<ClientConfig | undefined> {
	let info;
	try {
		info = await lstat(path);
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
	if (!info.isFile()) throw new Error(recoveryMessage());
	if (process.platform !== "win32" && (info.mode & 0o077) !== 0) await chmod(path, 0o600);
	return parseConfig(await readFile(path, "utf8"));
}

async function writeConfig(dataDir: string, config: ClientConfig, replace: boolean): Promise<void> {
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	const path = join(dataDir, "cli-credentials.json");
	const temporaryPath = join(dataDir, `cli-credentials.${randomUUID()}.tmp`);
	try {
		const file = await open(temporaryPath, "wx", 0o600);
		try {
			await file.writeFile(JSON.stringify(config));
			await file.sync();
		} finally {
			await file.close();
		}
		if (process.platform !== "win32") await chmod(temporaryPath, 0o600);
		if (replace) await rename(temporaryPath, path);
		else await link(temporaryPath, path);
	} finally {
		await rm(temporaryPath, { force: true });
	}
}

const pendingLocalConfigs = new Map<string, Promise<{ readonly config: ClientConfig; readonly dataDir: string }>>();

async function initializeLocalConfig(dataDir: string): Promise<{ readonly config: ClientConfig; readonly dataDir: string }> {
	const path = join(dataDir, "cli-credentials.json");
	const existing = await readConfig(path);
	if (existing) return { config: existing, dataDir };

	let installed;
	try {
		installed = await installLocalServer({
			dataDir,
			host: DEFAULT_SERVER_HOST,
			port: DEFAULT_SERVER_PORT,
		});
	} catch (error) {
		if (error instanceof Error && /already installed/i.test(error.message)) {
			const raced = await readConfig(path);
			if (raced) return { config: raced, dataDir };
			throw new Error(
				"Local setup is already installed or still in progress, but its CLI credential is unavailable. Retry after setup completes, or recover automatic local access by setting PORTENTS_CREDENTIAL and running `portents config save --local`. To replace a lost credential, explicitly run `portents-server credential-rotate` for this data directory, then set PORTENTS_CREDENTIAL and run `portents config save --local`; rotation revokes the previous token.",
			);
		}
		throw error;
	}

	const config: LocalClientConfig = { mode: "local", credential: installed.credential };
	try {
		await writeConfig(dataDir, config, false);
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") {
			const raced = await readConfig(path);
			if (raced) return { config: raced, dataDir };
		}
		throw new Error(
			"Local server installation succeeded but CLI credentials could not be saved. Campaign data was not removed. Recover with PORTENTS_CREDENTIAL and `portents config save --local`, or explicitly rotate a lost credential with `portents-server credential-rotate`.",
		);
	}
	return { config, dataDir };
}

function localConfig(): Promise<{ readonly config: ClientConfig; readonly dataDir: string }> {
	const dataDir = process.env.PORTENTS_DATA_DIR ?? DEFAULT_DATA_DIRECTORY;
	const existing = pendingLocalConfigs.get(dataDir);
	if (existing) return existing;
	let pending: Promise<{ readonly config: ClientConfig; readonly dataDir: string }>;
	pending = initializeLocalConfig(dataDir).finally(() => {
		if (pendingLocalConfigs.get(dataDir) === pending) pendingLocalConfigs.delete(dataDir);
	});
	pendingLocalConfigs.set(dataDir, pending);
	return pending;
}

/** Persist explicitly configured credentials without changing the server identity. */
export async function saveRemoteCommandConfig(endpoint: string, credential: string): Promise<void> {
	createHttpCommandClient({ endpoint, credential });
	await writeConfig(
		process.env.PORTENTS_DATA_DIR ?? DEFAULT_DATA_DIRECTORY,
		{
			mode: "remote",
			endpoint,
			credential,
		},
		true,
	);
}

/** Validate and persist an existing credential for automatic local server startup. */
export async function saveLocalCommandConfig(credential: string): Promise<void> {
	if (!credential) throw new TypeError("PORTENTS_CREDENTIAL must not be empty");
	const dataDir = process.env.PORTENTS_DATA_DIR ?? DEFAULT_DATA_DIRECTORY;
	const server = await startServer({ dataDir, host: DEFAULT_SERVER_HOST, port: 0 });
	try {
		const client = createHttpCommandClient({
			endpoint: `http://${DEFAULT_SERVER_HOST}:${server.port}`,
			credential,
		});
		await client.execute({ type: "campaign.list" });
	} finally {
		await server.close();
	}
	await writeConfig(dataDir, { mode: "local", credential }, true);
}

/** Use configured remote credentials, or start the local server on a private ephemeral loopback port. */
export async function withCommandClient<T>(
	callback: (client: ConfiguredCommandClient) => Promise<T>,
	injected?: ConfiguredCommandClient,
	registry?: ContentRegistry,
): Promise<T> {
	if (injected) return callback(injected);
	const endpoint = process.env.PORTENTS_ENDPOINT;
	const credential = process.env.PORTENTS_CREDENTIAL;
	if (endpoint !== undefined || credential !== undefined) {
		if (!endpoint || !credential) throw new Error("Set both PORTENTS_ENDPOINT and PORTENTS_CREDENTIAL");
		return callback(createHttpCommandClient({ endpoint, credential }));
	}

	const { config, dataDir } = await localConfig();
	if (config.mode === "remote") {
		return callback(createHttpCommandClient({ endpoint: config.endpoint, credential: config.credential }));
	}

	let server: RunningServer;
	try {
		server = await startServer({ dataDir, host: DEFAULT_SERVER_HOST, port: 0, ...(registry ? { registry } : {}) });
	} catch (error) {
		throw new Error("Could not start the local Portents server; no request or credential was sent to the configured port.", { cause: error });
	}
	try {
		return await callback(
			createHttpCommandClient({
				endpoint: `http://${DEFAULT_SERVER_HOST}:${server.port}`,
				credential: config.credential,
			}),
		);
	} finally {
		await server.close();
	}
}
