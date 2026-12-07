import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function findPnpmCommand() {
	if (process.platform !== "win32") return "pnpm";
	if (process.env.PNPM_HOME) {
		for (const executable of [path.join(process.env.PNPM_HOME, "bin", "pnpm.cmd"), path.join(process.env.PNPM_HOME, "pnpm.cmd")]) {
			try {
				await access(executable);
				return executable;
			} catch {}
		}
	}
	return "pnpm.cmd";
}

function run(command, args, extraOptions = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			cwd: root,
			env: process.env,
			stdio: "inherit",
			windowsHide: true,
			...extraOptions,
		});
		child.once("error", reject);
		child.once("close", (code, signal) => resolve({ code, signal }));
	});
}

function resultCode(label, result) {
	if (result.signal) {
		console.error(`${label} terminated by ${result.signal}.`);
		return 1;
	}
	if (result.code !== 0) console.error(`${label} exited with status ${result.code ?? 1}.`);
	return result.code ?? 1;
}

const pnpm = await findPnpmCommand();
const testArgs = ["test"];
const testResult =
	process.platform === "win32"
		? await run(
				process.env.ComSpec ?? "cmd.exe",
				["/d", "/s", "/c", `"${[pnpm, ...testArgs].map((value) => `"${String(value).replaceAll('"', '""')}"`).join(" ")}"`],
				{ windowsVerbatimArguments: true },
			)
		: await run(pnpm, testArgs);
process.exitCode = resultCode("pnpm test", testResult);
