import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CommandClientOptions } from "./client.ts";
import { createHttpCommandClient } from "./http-client.ts";
import type { Command, ResultFor } from "./protocol.ts";
export interface ConfiguredCommandClient {
	execute<C extends Command>(command: C, options?: CommandClientOptions): Promise<ResultFor<C>>;
	executeWithRevision<C extends Command>(command: C, options?: CommandClientOptions): Promise<{ readonly result: ResultFor<C>; readonly revision?: number }>;
}

interface ClientConfig {
	readonly mode: "local" | "remote";
	readonly endpoint: string;
	readonly credential: string;
}

const DEFAULT_ENDPOINT = "http://127.0.0.1:7331";
const DEFAULT_DATA_DIRECTORY = join(homedir(), ".portents");
const recovery =
	"Configure the independent Portents server with `portents-server install` and start it with `portents-server start`; then run `portents config save --local` with PORTENTS_CREDENTIAL, or set both PORTENTS_ENDPOINT and PORTENTS_CREDENTIAL and run `portents config save`.";

function parseConfig(text: string): ClientConfig {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error(`Invalid CLI credentials configuration. ${recovery}`);
	}
	if (typeof value !== "object" || value === null || !("credential" in value) || typeof value.credential !== "string" || !value.credential) {
		throw new Error(`Invalid CLI credentials configuration. ${recovery}`);
	}
	if ("mode" in value && value.mode === "remote" && "endpoint" in value && typeof value.endpoint === "string") {
		return { mode: "remote", endpoint: value.endpoint, credential: value.credential };
	}
	if (!("mode" in value) || value.mode === "local") return { mode: "local", endpoint: DEFAULT_ENDPOINT, credential: value.credential };
	throw new Error(`Invalid CLI credentials configuration. ${recovery}`);
}

async function readConfig(path: string): Promise<ClientConfig | undefined> {
	let info;
	try {
		info = await lstat(path);
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
	if (!info.isFile()) throw new Error(`CLI credentials path is not a regular file. ${recovery}`);
	if (process.platform !== "win32" && (info.mode & 0o077) !== 0) await chmod(path, 0o600);
	return parseConfig(await readFile(path, "utf8"));
}

async function writeConfig(config: ClientConfig): Promise<void> {
	const dir = process.env.PORTENTS_DATA_DIR ?? DEFAULT_DATA_DIRECTORY;
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, "cli-credentials.json");
	const temporaryPath = join(dir, `cli-credentials.${randomUUID()}.tmp`);
	try {
		const file = await open(temporaryPath, "wx", 0o600);
		try {
			await file.writeFile(JSON.stringify(config));
			await file.sync();
		} finally {
			await file.close();
		}
		if (process.platform !== "win32") await chmod(temporaryPath, 0o600);
		await rename(temporaryPath, path);
	} finally {
		await rm(temporaryPath, { force: true });
	}
}

function environmentConfig(): ClientConfig | undefined {
	const endpoint = process.env.PORTENTS_ENDPOINT;
	const credential = process.env.PORTENTS_CREDENTIAL;
	if (endpoint === undefined && credential === undefined) return undefined;
	if (!endpoint || !credential) throw new Error("Set both PORTENTS_ENDPOINT and PORTENTS_CREDENTIAL to configure a remote server.");
	return { mode: "remote", endpoint, credential };
}

async function authenticate(config: ClientConfig): Promise<ConfiguredCommandClient> {
	const client = createHttpCommandClient({ endpoint: config.endpoint, credential: config.credential });
	try {
		await client.execute({ type: "campaign.list" });
	} catch {
		throw new Error(`Cannot authenticate with the configured Portents server. ${recovery}`);
	}
	return client;
}

export async function saveRemoteCommandConfig(endpoint: string, credential: string): Promise<void> {
	const config: ClientConfig = { mode: "remote", endpoint, credential };
	await authenticate(config);
	await writeConfig(config);
}

export async function saveLocalCommandConfig(credential: string): Promise<void> {
	if (!credential) throw new TypeError("PORTENTS_CREDENTIAL must not be empty");
	const config: ClientConfig = { mode: "local", endpoint: DEFAULT_ENDPOINT, credential };
	await authenticate(config);
	await writeConfig(config);
}

export async function withCommandClient<T>(callback: (client: ConfiguredCommandClient) => Promise<T>, injected?: ConfiguredCommandClient): Promise<T> {
	if (injected) return callback(injected);
	const config = environmentConfig() ?? (await readConfig(join(process.env.PORTENTS_DATA_DIR ?? DEFAULT_DATA_DIRECTORY, "cli-credentials.json")));
	if (!config) throw new Error(`No Portents server is configured. ${recovery}`);
	return callback(await authenticate(config));
}
