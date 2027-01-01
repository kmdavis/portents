import { AsyncLocalStorage } from "node:async_hooks";
import { isIP } from "node:net";
import type { Principal } from "@portents/identity";
import { createPortentsMcpHandler, type ExecutePortentsCommand } from "@portents/mcp";
import type { CommandApplication } from "./command-application.ts";
import { protocolFailure } from "./command-application.ts";
import type { RequestAdmission, RequestScope } from "./request-admission.ts";

export interface McpEndpointOptions {
	readonly publicUrl: string;
	readonly allowedOrigins?: readonly string[];
	readonly authorizationServers?: readonly string[];
}

interface McpRequestScope extends RequestScope {
	principal: Principal | undefined;
}

function loopback(hostname: string): boolean {
	const host = hostname.toLowerCase();
	const normalizedHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	return normalizedHost === "localhost" || normalizedHost === "::1" || (isIP(normalizedHost) === 4 && normalizedHost.split(".", 1)[0] === "127");
}

function absoluteUrl(value: string, label: string): URL {
	if (typeof value !== "string" || value.length === 0) throw new TypeError(`${label} must be an absolute URL`);
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new TypeError(`${label} must be an absolute URL`);
	}
	const authority = value.slice(value.indexOf("://") + 3).split(/[/?#]/, 1)[0] ?? "";
	if (url.username || url.password || authority.includes("@") || value.includes("?") || value.includes("#")) {
		throw new TypeError(`${label} must not contain credentials, query, or fragment`);
	}
	return url;
}

function validateOptions(options: McpEndpointOptions): { readonly publicUrl: URL; readonly origins: ReadonlySet<string>; readonly issuers: readonly string[] } {
	const publicUrl = absoluteUrl(options.publicUrl, "MCP publicUrl");
	if (
		publicUrl.pathname !== "/mcp" ||
		options.publicUrl !== publicUrl.href ||
		(publicUrl.protocol !== "https:" && !(publicUrl.protocol === "http:" && loopback(publicUrl.hostname)))
	) {
		throw new TypeError("MCP publicUrl must be a canonical HTTPS /mcp URL (HTTP is allowed only for loopback)");
	}
	const origins = new Set<string>();
	for (const origin of options.allowedOrigins ?? []) {
		const parsed = absoluteUrl(origin, "MCP allowed origin");
		if (origin === "null" || origin === "*" || parsed.origin !== origin || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
			throw new TypeError(`Invalid MCP allowed origin: ${origin}`);
		}
		origins.add(origin);
	}
	if (options.authorizationServers !== undefined && options.authorizationServers.length === 0) {
		throw new TypeError("MCP authorizationServers must not be empty when supplied");
	}
	const issuers: string[] = [];
	for (const issuer of options.authorizationServers ?? []) {
		const parsed = absoluteUrl(issuer, "MCP authorization server");
		if (!issuer || parsed.protocol !== "https:") throw new TypeError("MCP authorization servers must be nonempty HTTPS issuer URLs");
		issuers.push(issuer);
	}
	return { publicUrl, origins, issuers };
}

function effectivePort(url: URL): string {
	return url.port || (url.protocol === "https:" ? "443" : "80");
}

function authorityMatches(hostHeader: string | null, configured: URL): boolean {
	if (
		!hostHeader ||
		hostHeader !== hostHeader.trim() ||
		hostHeader.includes("/") ||
		hostHeader.includes("\\") ||
		hostHeader.includes("@") ||
		hostHeader.includes("?") ||
		hostHeader.includes("#")
	)
		return false;
	for (const character of hostHeader) {
		if (character.trim() === "") return false;
	}
	try {
		const parsed = new URL(`${configured.protocol}//${hostHeader}`);
		return (
			!parsed.username &&
			!parsed.password &&
			parsed.pathname === "/" &&
			parsed.search === "" &&
			parsed.hash === "" &&
			parsed.hostname.toLowerCase() === configured.hostname.toLowerCase() &&
			effectivePort(parsed) === effectivePort(configured)
		);
	} catch {
		return false;
	}
}

const scopes = new AsyncLocalStorage<McpRequestScope>();

function bindAbortableBody(request: Request, scope: RequestScope): Request {
	if (!request.body) return request;
	const reader = request.body.getReader();
	let ended = false;
	const cancel = () => {
		if (ended) return;
		ended = true;
		void reader
			.cancel(scope.signal.reason)
			.catch(() => undefined)
			.finally(() => {
				try {
					reader.releaseLock();
				} catch {
					/* a pending pull still owns the reader */
				}
			});
	};
	if (scope.signal.aborted) cancel();
	else scope.signal.addEventListener("abort", cancel, { once: true });
	const body = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				if (scope.signal.aborted) {
					cancel();
					controller.close();
					return;
				}
				let resolveAborted!: (value: "aborted") => void;
				const aborted = new Promise<"aborted">((resolve) => {
					resolveAborted = resolve;
				});
				const onAbort = () => resolveAborted("aborted");
				scope.signal.addEventListener("abort", onAbort, { once: true });
				try {
					const result = await Promise.race([reader.read(), aborted]);
					if (result === "aborted") {
						cancel();
						controller.close();
					} else if (result.done) {
						ended = true;
						scope.signal.removeEventListener("abort", cancel);
						reader.releaseLock();
						controller.close();
					} else controller.enqueue(result.value);
				} catch (error) {
					ended = true;
					scope.signal.removeEventListener("abort", cancel);
					try {
						reader.releaseLock();
					} catch {
						/* the reader may still be settling */
					}
					controller.error(error);
				} finally {
					scope.signal.removeEventListener("abort", onAbort);
				}
			},
			cancel(reason) {
				ended = true;
				scope.signal.removeEventListener("abort", cancel);
				return reader.cancel(reason).finally(() => reader.releaseLock());
			},
		},
		{ highWaterMark: 0 },
	);
	return new Request(request, { body, duplex: "half" } as RequestInit);
}

function trackMcpResponse(response: Response, scope: RequestScope): Response {
	if (!response.body || !response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
		scope.markDeliveryDone();
		return response;
	}
	const reader = response.body.getReader();
	let ended = false;
	const finish = () => {
		if (ended) return;
		ended = true;
		scope.signal.removeEventListener("abort", abort);
		scope.markDeliveryDone();
		try {
			reader.releaseLock();
		} catch {
			/* reader may have been canceled */
		}
	};
	const abort = () => {
		void reader
			.cancel(scope.signal.reason)
			.catch(() => undefined)
			.finally(finish);
	};
	if (scope.signal.aborted) abort();
	else scope.signal.addEventListener("abort", abort, { once: true });
	const body = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					const next = await reader.read();
					if (next.done) {
						controller.close();
						finish();
					} else controller.enqueue(next.value);
				} catch (error) {
					controller.error(error);
					finish();
				}
			},
			async cancel(reason) {
				try {
					await reader.cancel(reason);
				} finally {
					finish();
				}
			},
		},
		{ highWaterMark: 0 },
	);
	return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function json(status: number, body: unknown, headers?: HeadersInit): Response {
	const resultHeaders = new Headers(headers);
	resultHeaders.set("content-type", "application/json; charset=UTF-8");
	return new Response(JSON.stringify(body), { status, headers: resultHeaders });
}

function errorResponse(error: unknown): Response {
	const failure = protocolFailure(error);
	return json(failure.status, { version: 2, error: failure.error });
}

function withCors(response: Response, origin: string | null, allowed: ReadonlySet<string>): Response {
	const headers = new Headers(response.headers);
	headers.set("cache-control", "no-store");
	if (origin && allowed.has(origin)) {
		headers.set("access-control-allow-origin", origin);
		headers.set("vary", "Origin");
		headers.set("access-control-expose-headers", "WWW-Authenticate");
	}
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const preflightHeaders = new Set(["authorization", "content-type", "accept", "mcp-protocol-version", "mcp-method", "mcp-name"]);

export interface McpRoute {
	fetch(request: Request): Promise<Response>;
	close(): Promise<void>;
}

export function createMcpRoute(
	options: McpEndpointOptions,
	application: CommandApplication,
	admission: RequestAdmission,
	mcpProvidersConfigured: boolean,
): McpRoute {
	const config = validateOptions(options);
	if (config.issuers.length && !mcpProvidersConfigured) throw new TypeError("MCP authorization servers require a configured MCP federated identity provider");
	const endpoint = createPortentsMcpHandler(
		(request): ExecutePortentsCommand => {
			const scope = scopes.getStore();
			if (!scope?.principal) throw new Error("MCP request scope has no authenticated principal");
			const principal = scope.principal;
			return (input) => {
				if (scope.signal.aborted) return Promise.reject(new Error("Request aborted"));
				return scope.track(application.execute(principal, input));
			};
		},
		{ resourceId: config.publicUrl.href },
	);
	const authChallenge = config.issuers.length ? `Bearer resource_metadata="${config.publicUrl.origin}/.well-known/oauth-protected-resource/mcp"` : "Bearer";
	return {
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/.well-known/oauth-protected-resource/mcp" && request.method === "GET" && config.issuers.length) {
				return json(
					200,
					{ resource: config.publicUrl.href, authorization_servers: config.issuers },
					{
						"cache-control": "no-store",
						"access-control-allow-origin": "*",
					},
				);
			}
			if (url.pathname !== "/mcp") return new Response(null, { status: 404 });
			const origin = request.headers.get("origin");
			if (!authorityMatches(request.headers.get("host"), config.publicUrl)) return withCors(new Response(null, { status: 403 }), origin, config.origins);
			if (origin !== null && !config.origins.has(origin)) return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
			if (request.method === "OPTIONS") {
				const requestedMethod = request.headers.get("access-control-request-method");
				const requestedHeaders = (request.headers.get("access-control-request-headers") ?? "")
					.split(",")
					.map((name) => name.trim().toLowerCase())
					.filter(Boolean);
				if (!origin || requestedMethod?.toUpperCase() !== "POST" || requestedHeaders.some((header) => !preflightHeaders.has(header))) {
					return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
				}
				return new Response(null, {
					status: 204,
					headers: {
						"access-control-allow-origin": origin,
						"access-control-allow-methods": "POST, OPTIONS",
						"access-control-allow-headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
						"access-control-expose-headers": "WWW-Authenticate",
						vary: "Origin",
					},
				});
			}
			if (request.method !== "POST") {
				return withCors(new Response(null, { status: 405, headers: { allow: "POST, OPTIONS" } }), origin, config.origins);
			}
			const scope = admission.admit(request);
			if (!scope)
				return withCors(
					json(503, { version: 2, error: { code: "SERVER_BUSY", message: "The server is at capacity; retry the request" } }, { "cache-control": "no-store" }),
					origin,
					config.origins,
				);
			let response: Response;
			try {
				if (scope.signal.aborted) throw new Error("Request aborted");
				const principal = await scope.track(application.authenticate(request.headers.get("authorization"), "mcp"));
				scope.principal = principal;
				if (scope.signal.aborted) throw new Error("Request aborted");
				const declared = request.headers.get("content-length");
				if (declared !== null && Number(declared) > 1_048_576) {
					response = json(413, { version: 2, error: { code: "INVALID_INPUT", message: "Request body exceeds 1048576 bytes" } });
				} else {
					const boundRequest = bindAbortableBody(request, scope);
					response = await scopes.run(scope, () => endpoint.fetch(boundRequest));
				}
			} catch (error) {
				response = errorResponse(error);
				if (response.status === 401) response.headers.set("www-authenticate", authChallenge);
			} finally {
				scope.markDispatchDone();
			}
			response.headers.set("cache-control", "no-store");
			if (!response.body || !response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
				scope.markDeliveryDone();
			} else response = trackMcpResponse(response, scope);
			return withCors(response, origin, config.origins);
		},
		close: () => endpoint.close(),
	};
}
