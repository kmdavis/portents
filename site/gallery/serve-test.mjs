import { createServer } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
const root = resolve(process.argv[2]);
const port = Number(process.argv[3]);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new TypeError("A test server port is required.");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".map": "application/json" };
createServer((req, res) => {
	let pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
	if (pathname.startsWith("/portents/")) pathname = pathname.slice("/portents".length);
	if (pathname.startsWith("/gallery/")) pathname = pathname.slice("/gallery".length);
	const path = pathname.startsWith("/") ? pathname.slice(1) : pathname;
	const file = resolve(root, path || "index.html");
	const fromRoot = relative(root, file);
	if (isAbsolute(fromRoot) || fromRoot.startsWith("..")) {
		res.writeHead(403).end();
		return;
	}
	try {
		statSync(file);
		res.setHeader("content-type", types[extname(file)] ?? "application/octet-stream");
		createReadStream(file).pipe(res);
	} catch {
		res.writeHead(404).end();
	}
}).listen(port, "127.0.0.1");
