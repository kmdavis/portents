import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";

export async function runWatchedProcess({ command, args, cwd, env, timeoutMs = 300_000, graceMs = 10_000, progressPath, onChild }) {
	const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
	onChild?.(child);
	let stdout = "",
		stderr = "",
		timedOut = false;
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk) => {
		stderr = (stderr + chunk).slice(-16_000);
	});
	let forceTimer;
	const timeout = setTimeout(() => {
		timedOut = true;
		child.kill("SIGTERM");
		forceTimer = setTimeout(() => child.kill("SIGKILL"), graceMs);
		forceTimer.unref();
	}, timeoutMs);
	try {
		const { code, signal } = await new Promise((resolve, reject) => {
			child.once("error", reject);
			child.once("close", (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
		});
		if (code !== 0) {
			const error = new Error(`${timedOut ? "Worker watchdog expired" : "Worker failed"} (${code ?? signal}): ${stderr.slice(-4000)}`);
			const partialSamples = [];
			if (progressPath) {
				try {
					const lines = (await readFile(progressPath, "utf8")).split(/\r?\n/);
					for (let index = 0; index < lines.length; index++) {
						if (!lines[index]) continue;
						try {
							partialSamples.push(JSON.parse(lines[index]));
						} catch {
							error.partialProgressTail = { line: index + 1, content: lines[index] };
						}
					}
				} catch {}
			}
			error.partialSamples = partialSamples;
			error.stdout = stdout;
			throw error;
		}
		return { stdout, stderr };
	} finally {
		clearTimeout(timeout);
		clearTimeout(forceTimer);
		onChild?.(undefined);
	}
}
