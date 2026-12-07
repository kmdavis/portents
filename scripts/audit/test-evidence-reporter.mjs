import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { Transform } from "node:stream";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const output = process.env.PORTENTS_AUDIT_RUN_DIR;
const cwd = process.cwd();
const resultFile = output ? resolve(output, "test-results", `${process.pid}.ndjson`) : undefined;

function packageName() {
	let directory = resolve(cwd);
	const outsideProject = directory !== projectRoot && !directory.startsWith(`${projectRoot}${sep}`);
	if (outsideProject) {
		try {
			const manifest = JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8"));
			if (manifest.name) return manifest.name;
		} catch {}
		return "external-fixture";
	}
	while (directory.startsWith(projectRoot)) {
		try {
			const manifest = JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8"));
			if (manifest.name) return manifest.name;
		} catch {}
		if (directory === projectRoot) break;
		directory = dirname(directory);
	}
	return "root";
}

function outcome(event, data) {
	const detail = data.details ?? {};
	if (event.type === "test:skip" || data.skip || detail.skip) return "skipped";
	if (event.type === "test:todo" || data.todo || detail.todo) return "todo";
	if (event.type === "test:cancelled" || data.cancelled || detail.cancelled) return "cancelled";
	if (event.type === "test:fail" || data.passed === false) return "failed";
	if (event.type === "test:pass" || data.passed === true) return "passed";
	return undefined;
}

if (resultFile) mkdirSync(dirname(resultFile), { recursive: true });
const resultEvents = new Set(["test:pass", "test:fail", "test:skip", "test:todo", "test:cancelled"]);
const reporter = new Transform({
	writableObjectMode: true,
	transform(event, _encoding, callback) {
		const data = event.data ?? {};
		const isSummary = event.type === "test:summary";
		const result = resultEvents.has(event.type) ? outcome(event, data) : undefined;
		if (resultFile && (result || isSummary)) {
			const sourceFile = data.file ?? data.entryFile;
			const reason = data.skip ?? data.todo ?? data.details?.skip ?? data.details?.todo;
			const record = {
				cwd: relative(projectRoot, cwd).replaceAll("\\", "/") || ".",
				package: packageName(),
				file: typeof sourceFile === "string" ? (isAbsolute(sourceFile) ? relative(cwd, sourceFile) : sourceFile).replaceAll("\\", "/") : undefined,
				event: event.type,
				outcome: result,
				name: typeof data.name === "string" ? data.name : undefined,
				testType: typeof data.type === "string" ? data.type : typeof data.details?.type === "string" ? data.details.type : undefined,
				reason: typeof reason === "string" ? reason : undefined,
				counts: isSummary ? data.counts : undefined,
				success: isSummary ? data.success : undefined,
			};
			appendFileSync(resultFile, `${JSON.stringify(record)}\n`);
		}
		callback();
	},
});

export default reporter;
