import { PORTENTS_APP_HTML, PORTENTS_APP_URI } from "./app-resource.generated.ts";
import {
	parseCommandRequest,
	parseCommandResponseForRequest,
	PROTOCOL_VERSION,
	ProtocolValidationError,
	type CommandRequest,
	type CommandResponse,
	type ProtocolErrorCode,
} from "@portents/client";
import {
	createMcpHandler as createSdkMcpHandler,
	ProtocolError as SdkProtocolError,
	ProtocolErrorCode as SdkProtocolErrorCode,
	Server,
	type CallToolResult,
} from "@modelcontextprotocol/server";
import { PORTENTS_MCP_TOOLS, type PortentsMcpToolDescriptor } from "./tools.ts";
import { renderToolResult } from "./results.ts";

export type ExecutePortentsCommand = (input: unknown) => Promise<CommandResponse>;

const descriptors = PORTENTS_MCP_TOOLS;
const descriptorByName = new Map<string, PortentsMcpToolDescriptor>(descriptors.map((descriptor) => [descriptor.name, descriptor]));

function schemaProperties(descriptor: PortentsMcpToolDescriptor): Readonly<Record<string, unknown>> {
	const properties = (descriptor.inputSchema as { properties?: unknown }).properties;
	return isRecord(properties) ? properties : {};
}

function schemaStringPattern(descriptor: PortentsMcpToolDescriptor, field: string): RegExp | undefined {
	const schema = schemaProperties(descriptor)[field];
	if (!isRecord(schema) || typeof schema.pattern !== "string") return undefined;
	return new RegExp(schema.pattern);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredSchemaFields(descriptor: PortentsMcpToolDescriptor): readonly string[] {
	const required = (descriptor.inputSchema as { required?: unknown }).required;
	return Array.isArray(required) && required.every((field) => typeof field === "string") ? required : [];
}

function makeRequest(descriptor: PortentsMcpToolDescriptor, input: unknown): CommandRequest {
	if (!isRecord(input)) throw new ProtocolValidationError("Tool arguments must be an object");
	for (const field of requiredSchemaFields(descriptor)) {
		if (!Object.hasOwn(input, field)) throw new ProtocolValidationError("Tool arguments are missing a required field");
	}
	const allowed = new Set(Object.keys(schemaProperties(descriptor)));
	for (const key of Object.keys(input)) {
		if (!allowed.has(key)) throw new ProtocolValidationError("Tool arguments contain an unsupported field");
	}
	if (Object.hasOwn(input, "idempotencyKey")) {
		const pattern = schemaStringPattern(descriptor, "idempotencyKey");
		if (typeof input.idempotencyKey !== "string" || pattern === undefined || !pattern.test(input.idempotencyKey)) {
			throw new ProtocolValidationError("Tool arguments contain invalid metadata");
		}
	}
	if (Object.hasOwn(input, "panel") && (descriptor.display !== "overview" || input.panel !== "overview"))
		throw new ProtocolValidationError("Unsupported App panel");
	const command: Record<string, unknown> = { type: descriptor.command.type };
	for (const key of descriptor.inputFields) {
		if (Object.hasOwn(input, key)) command[key] = input[key];
	}
	Object.assign(command, descriptor.command.fixed);
	const request = {
		version: PROTOCOL_VERSION,
		command,
		...(descriptor.projection === undefined ? {} : { projection: descriptor.projection }),
		...(Object.hasOwn(input, "expectedRevision") ? { expectedRevision: input.expectedRevision } : {}),
		...(Object.hasOwn(input, "idempotencyKey") ? { idempotencyKey: input.idempotencyKey } : {}),
	};
	return parseCommandRequest(request);
}

function unavailableResponse(): CommandResponse {
	return {
		version: PROTOCOL_VERSION,
		error: { code: "NOT_FOUND", message: "The requested resource is unavailable" },
	};
}

function invalidResponse(code: ProtocolErrorCode = "INVALID_INPUT"): CommandResponse {
	return {
		version: PROTOCOL_VERSION,
		error: {
			code,
			message: code === "NOT_FOUND" ? "The requested resource is unavailable" : "Tool request is invalid",
		},
	};
}

function isPlayerTool(descriptor: PortentsMcpToolDescriptor): boolean {
	return descriptor.exposure === "player";
}

async function callTool(execute: ExecutePortentsCommand, name: string, input: unknown): Promise<CallToolResult> {
	const descriptor = descriptorByName.get(name);
	if (!descriptor) throw new SdkProtocolError(SdkProtocolErrorCode.InvalidParams, "Unknown tool");

	let request: CommandRequest;
	try {
		request = makeRequest(descriptor, input);
	} catch (error) {
		const code = error instanceof ProtocolValidationError ? error.code : "INVALID_INPUT";
		return renderToolResult(descriptor, isPlayerTool(descriptor) ? unavailableResponse() : invalidResponse(code));
	}

	try {
		const response = await execute(request);
		const validated = parseCommandResponseForRequest(request, response);
		return renderToolResult(descriptor, isPlayerTool(descriptor) && validated.error ? unavailableResponse() : validated);
	} catch {
		return renderToolResult(descriptor, isPlayerTool(descriptor) ? unavailableResponse() : invalidResponse("INTERNAL_ERROR"));
	}
}

export interface PortentsMcpOptions {
	readonly resourceId: string;
}

function canonicalResourceId(value: string): string {
	const url = new URL(value);
	const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
	if (
		value !== url.href ||
		url.pathname !== "/mcp" ||
		url.username ||
		url.password ||
		/[?#]/.test(value) ||
		(url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
	) {
		throw new TypeError("App resource ID must be a canonical HTTPS /mcp URL, or HTTP on loopback");
	}
	return value;
}

export function createPortentsMcpServer(execute: ExecutePortentsCommand, options: PortentsMcpOptions): Server {
	const resourceId = canonicalResourceId(options.resourceId);
	const server = new Server({ name: "portents", version: "0.0.0" }, { capabilities: { tools: {}, resources: {} } });
	const resource = { uri: PORTENTS_APP_URI, name: "Portents App", mimeType: "text/html;profile=mcp-app" };
	const escapedId = resourceId.replace(/[&<>"']/g, (value) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[value]!);
	server.setRequestHandler("resources/list", async () => ({ resources: [resource] }));
	server.setRequestHandler("resources/read", async ({ params }) => {
		if (params.uri !== resource.uri) throw new SdkProtocolError(SdkProtocolErrorCode.InvalidParams, "Unknown App resource");
		return {
			contents: [
				{
					uri: resource.uri,
					mimeType: resource.mimeType,
					text: PORTENTS_APP_HTML.replace("__PORTENTS_RESOURCE_ID__", () => escapedId),
					_meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } } },
				},
			],
		};
	});
	server.setRequestHandler("tools/list", async () => ({
		tools: descriptors.map((descriptor) => ({
			name: descriptor.name,
			description: descriptor.description,
			inputSchema: descriptor.inputSchema as { type: "object"; [key: string]: unknown },
			outputSchema: descriptor.outputSchema,
			annotations: descriptor.annotations,
			_meta: { ui: { visibility: descriptor.visibility, ...(descriptor.display ? { resourceUri: PORTENTS_APP_URI } : {}) } },
		})),
	}));
	server.setRequestHandler("tools/call", async (request) => {
		const params = request.params as { name: string; arguments?: unknown };
		return callTool(execute, params.name, params.arguments === undefined ? {} : params.arguments);
	});
	return server;
}

export interface PortentsMcpHandler {
	fetch(request: Request): Promise<Response>;
	close(): Promise<void>;
}

export function createPortentsMcpHandler(resolveExecutor: (request: Request) => ExecutePortentsCommand, options: PortentsMcpOptions): PortentsMcpHandler {
	const resourceId = canonicalResourceId(options.resourceId);
	const handler = createSdkMcpHandler(
		(context) => {
			if (!context.requestInfo) throw new Error("Missing request context");
			return createPortentsMcpServer(resolveExecutor(context.requestInfo), { resourceId });
		},
		{
			legacy: "stateless",
			responseMode: "auto",
			maxRequestBodySize: 1_048_576,
			maxSubscriptions: 0,
			logger: {
				debug: () => undefined,
				warn: () => undefined,
			},
			onerror: () => undefined,
		},
	);
	return {
		fetch: (request) => handler.fetch(request),
		close: () => handler.close(),
	};
}
