import { mkdir, open, readFile, chmod } from "node:fs/promises";
import { join } from "node:path";
import { createHttpCommandClient } from "@portents/web";
import {
	DEFAULT_DATA_DIRECTORY,
	installLocalServer,
	startServer,
	type RunningServer,
} from "@portents/server";

export type CliCommandClient = ReturnType<typeof createHttpCommandClient>;

interface LocalClientConfig {
	readonly endpoint: string;
	readonly credential: string;
}

function parseLocalConfig(text: string): LocalClientConfig {
	const value: unknown = JSON.parse(text);
	if (typeof value !== "object" || value === null || !("endpoint" in value) || typeof value.endpoint !== "string" ||
		!("credential" in value) || typeof value.credential !== "string" || value.credential.length === 0) {
		throw new Error("Local Portents client credentials are invalid; remove the local client config and reinstall");
	}
	return { endpoint: value.endpoint, credential: value.credential };
}

async function localConfig(): Promise<{ readonly config: LocalClientConfig; readonly dataDir: string }> {
	const dataDir = process.env.PORTENTS_DATA_DIR ?? DEFAULT_DATA_DIRECTORY;
	const path = join(dataDir, "cli-credentials.json");
	let text: string | undefined;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") throw error;
	}
	if (text !== undefined) return { config: parseLocalConfig(text), dataDir };

	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	const installed = await installLocalServer({ dataDir });
	const config = { endpoint: installed.endpoint, credential: installed.credential };
	try {
		const file = await open(path, "wx", 0o600);
		try {
			await file.writeFile(JSON.stringify(config));
		} finally {
			await file.close();
		}
		if (process.platform !== "win32") await chmod(path, 0o600);
	} catch (error) {
		if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST")) throw error;
		return { config: parseLocalConfig(await readFile(path, "utf8")), dataDir };
	}
	return { config, dataDir };
}

function isAddressInUse(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "EADDRINUSE";
}

/** Use configured remote credentials, or automatically provision/start the local server. */
export async function withCommandClient<T>(
	callback: (client: CliCommandClient) => Promise<T>,
	injected?: CliCommandClient,
): Promise<T> {
	if (injected) return callback(injected);
	const endpoint = process.env.PORTENTS_ENDPOINT;
	const credential = process.env.PORTENTS_CREDENTIAL;
	if (endpoint !== undefined || credential !== undefined) {
		if (!endpoint || !credential) throw new Error("Set both PORTENTS_ENDPOINT and PORTENTS_CREDENTIAL");
		return callback(createHttpCommandClient({ endpoint, credential }));
	}

	const { config, dataDir } = await localConfig();
	let server: RunningServer | undefined;
	try {
		const url = new URL(config.endpoint);
		server = await startServer({ dataDir, host: url.hostname, port: Number(url.port) });
	} catch (error) {
		if (!isAddressInUse(error)) throw error;
	}
	try {
		return await callback(createHttpCommandClient(config));
	} finally {
		await server?.close();
	}
}
