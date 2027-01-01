import { createHash, randomUUID } from "node:crypto";
import {
	defaultRandomSource,
	assertValidKey,
	createRegistry,
	executeCampaignCommand,
	IdempotencyConflictError,
	type JsonValue,
	isCampaignRetryKey,
	readCampaignRevision,
	StorageError,
	StaleCampaignRevisionError,
	type Storage,
	type TransactionalStorage,
	type ContentRegistry,
} from "@portents/core";
import { MemoryStorage } from "@portents/core/memory";
import {
	authenticateBearer,
	LocalCredentialProvider,
	requireOwnedCampaign,
	ResourceUnavailableError,
	UnauthenticatedError,
	type Principal,
	type FederatedIdentityProvider,
} from "@portents/identity";
import { commonContent } from "@portents/content";
import { executeCommand, GameSession, projectPlayerRollResult } from "@portents/engine";
import { parseCommandResponse } from "@portents/client";
import {
	normalizeProtocolError,
	parseCommandRequest,
	PROTOCOL_VERSION,
	ProtocolValidationError,
	type Command,
	type CommandRequest,
	type CommandResponse,
	type CommandResult,
	type ProtocolError,
} from "@portents/client/protocol";
import { SqliteStorage } from "./sqlite-storage.ts";
import {
	campaignMetadata,
	ownerIndexPrefix,
	requireOpaqueSegment,
	campaignRoot,
	campaignStorage,
	TransactionCampaignOwnership,
	campaignSlug,
	identityMap,
} from "./campaign-access.ts";

function serverSession(storage: Storage, registry?: ContentRegistry): GameSession {
	return new GameSession({ storage, random: defaultRandomSource(), ...(registry ? { registry } : {}) });
}
export interface ServerCommandOutcome {
	readonly result: CommandResult;
	readonly revision?: number;
}
function requireIdempotencyKey(request: CommandRequest): string {
	const key = request.idempotencyKey;
	if (!isCampaignRetryKey(key)) {
		throw new ProtocolValidationError("Mutating commands require an idempotency key containing only letters, digits, _ or - (max 128 characters)");
	}
	return key;
}

function fingerprint(request: CommandRequest): string {
	const canonical = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(canonical);
		if (typeof value !== "object" || value === null) return value;
		return Object.fromEntries(
			Object.entries(value)
				.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
				.map(([key, child]) => [key, canonical(child)]),
		);
	};
	return createHash("sha256")
		.update(JSON.stringify({ version: request.version, command: canonical(request.command) }))
		.digest("hex");
}
export function enforceCommandBounds(request: CommandRequest): void {
	const command = request.command;
	if ("expression" in command && typeof command.expression === "string" && command.expression.length > 4096) {
		throw new ProtocolValidationError("Dice expression exceeds the 4096-character server limit");
	}
	if (command.type === "map.generate" && (command.rooms ?? 20) > 100) throw new ProtocolValidationError("Map generation is limited to 100 rooms per command");
	if (command.type === "deck.draw" && (command.count ?? 1) > 50) throw new ProtocolValidationError("Deck draws are limited to 50 cards per command");
	if (command.type === "map.moveActor" && (command.actors.length > 256 || (command.explored?.length ?? 0) > 10_000)) {
		throw new ProtocolValidationError("Map movement is limited to 256 actors and 10000 explored cells per command");
	}
}
function campaignMutation(command: Command): boolean {
	switch (command.type) {
		case "campaign.agreement":
		case "campaign.journal":
		case "campaign.scene":
		case "campaign.setting":
		case "campaign.system":
		case "campaign.clock":
		case "campaign.roll.request":
		case "campaign.roll.resolve":
		case "campaign.roll.decline":
		case "campaign.roll.acknowledge":
		case "campaign.roll.visibility":
		case "sheet.create":
		case "sheet.visibility":
		case "sheet.setMain":
		case "sheet.patchStatus":
		case "sheet.setSection":
		case "sheet.appendSection":
		case "campaign.map.save":
			return true;
		case "remember":
			return true;
		case "deck.pile":
			return command.operation !== "recent";
		case "campaign.world":
			return command.body !== undefined;
		case "dice.roll":
		case "deck.draw":
		case "table.roll":
		case "oracle.answer":
			return command.campaignId !== undefined;
		default:
			return false;
	}
}

function validateMetadata(request: CommandRequest, kind: "create" | "campaign-mutation" | "read"): void {
	if (kind === "create") {
		if (request.expectedRevision !== undefined) throw new ProtocolValidationError("Campaign creation does not use an expected revision");
		requireIdempotencyKey(request);
		return;
	}
	if (kind === "campaign-mutation") {
		if (request.expectedRevision === undefined || !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0) {
			throw new ProtocolValidationError("Mutating campaign commands require a non-negative expectedRevision");
		}
		requireIdempotencyKey(request);
		return;
	}
	if (request.expectedRevision !== undefined || request.idempotencyKey !== undefined) {
		throw new ProtocolValidationError("Read-only commands do not accept revision or idempotency metadata");
	}
}

function parseCreateReplay(value: string, expectedFingerprint: string, key: string): { readonly campaignId: string; readonly result: CommandResult } {
	let replay: unknown;
	try {
		replay = JSON.parse(value);
	} catch {
		throw new StorageError("Campaign creation replay record is corrupt", assertValidKey("server/create-replays"));
	}
	if (
		typeof replay !== "object" ||
		replay === null ||
		!("version" in replay) ||
		replay.version !== 1 ||
		!("fingerprint" in replay) ||
		typeof replay.fingerprint !== "string" ||
		!("campaignId" in replay) ||
		typeof replay.campaignId !== "string" ||
		!("result" in replay)
	) {
		throw new StorageError("Campaign creation replay record is corrupt", assertValidKey("server/create-replays"));
	}
	if (replay.fingerprint !== expectedFingerprint) throw new IdempotencyConflictError(key);
	try {
		const response = parseCommandResponse({ version: PROTOCOL_VERSION, result: replay.result, revision: 0 });
		if (response.result === undefined) throw new Error("missing result");
		return { campaignId: requireOpaqueSegment(replay.campaignId, "Campaign ID"), result: response.result };
	} catch {
		throw new StorageError("Campaign creation replay result is corrupt", assertValidKey("server/create-replays"));
	}
}

async function createCampaign(
	storage: SqliteStorage,
	principal: Principal,
	request: CommandRequest,
	registry?: ContentRegistry,
): Promise<ServerCommandOutcome> {
	validateMetadata(request, "create");
	const key = requireIdempotencyKey(request);
	const replayKey = assertValidKey(`server/create-replays/${requireOpaqueSegment(principal.id, "Principal ID")}/${key}`);
	const commandFingerprint = fingerprint(request);
	return storage.transaction(async (transaction) => {
		const stored = await transaction.read(replayKey);
		if (stored !== undefined) {
			const replay = parseCreateReplay(stored, commandFingerprint, key);
			const owner = await transaction.read(campaignMetadata(replay.campaignId, "owner"));
			if (owner !== principal.id) throw new ResourceUnavailableError();
			return { result: replay.result, revision: 0 };
		}
		const campaignId = randomUUID();
		const root = campaignRoot(campaignId);
		const session = serverSession(campaignStorage(transaction, root), registry);
		const result = await executeCommand(session, request, { campaignIdentity: identityMap(campaignId, "") });
		const created = result.type === "campaigns" ? result.campaigns[0] : undefined;
		if (!created || created.id !== campaignId || !session.campaign) {
			throw new StorageError("Campaign creation identity mapping failed", root);
		}
		const slug = session.campaign.slug;
		await transaction.write(campaignMetadata(campaignId, "owner"), principal.id);
		await transaction.write(campaignMetadata(campaignId, "slug"), slug);
		await transaction.write(assertValidKey(`${ownerIndexPrefix(principal.id)}${campaignId}`), "1");
		await transaction.write(replayKey, JSON.stringify({ version: 1, fingerprint: commandFingerprint, campaignId, result }));
		return { result, revision: 0 };
	});
}

async function listCampaigns(storage: TransactionalStorage, principal: Principal, registry?: ContentRegistry): Promise<ServerCommandOutcome> {
	return storage.transaction(async (transaction) => {
		const ownership = new TransactionCampaignOwnership(transaction);
		const ids = await ownership.listOwnedCampaignIds(principal.id);
		const campaigns: { id: string; name: string; system: string }[] = [];
		for (const id of ids) {
			const campaignId = requireOpaqueSegment(id, "Campaign ID");
			await requireOwnedCampaign(principal, campaignId, ownership);
			const slug = await campaignSlug(transaction, campaignId);
			const session = new GameSession({ storage: campaignStorage(transaction, campaignRoot(campaignId), true), ...(registry ? { registry } : {}) });
			const campaign = await session.loadCampaign(slug);
			campaigns.push({ id: campaignId, name: campaign.name, system: campaign.systemLine });
		}
		return { result: { type: "campaigns", campaigns } };
	});
}

async function executeCampaignRead(
	storage: TransactionalStorage,
	principal: Principal,
	request: CommandRequest,
	campaignId: string,
	registry?: ContentRegistry,
): Promise<ServerCommandOutcome> {
	validateMetadata(request, "read");
	const id = requireOpaqueSegment(campaignId, "Campaign ID");
	const root = campaignRoot(id);
	return storage.transaction(async (transaction) => {
		await requireOwnedCampaign(principal, id, new TransactionCampaignOwnership(transaction));
		const slug = await campaignSlug(transaction, id);
		const revision = await readCampaignRevision(transaction, root);
		const playerSafeRead =
			request.command.type === "campaign.playerView" || (request.command.type === "campaign.context" && request.command.audience === "player");
		const result =
			request.projection === "player" && !playerSafeRead
				? { type: "redacted" as const }
				: await executeCommand(serverSession(campaignStorage(transaction, root, true), registry), request, {
						campaignIdentity: identityMap(id, slug),
					});
		return { result, revision };
	});
}

function isPlayerRollLifecycleCommand(
	command: Command,
): command is Extract<Command, { type: "campaign.roll.resolve" | "campaign.roll.decline" | "campaign.roll.acknowledge" }> {
	return command.type === "campaign.roll.resolve" || command.type === "campaign.roll.decline" || command.type === "campaign.roll.acknowledge";
}

async function requirePlayerRollActionPolicy(
	session: GameSession,
	slug: string,
	command: Extract<Command, { type: "campaign.roll.resolve" | "campaign.roll.decline" | "campaign.roll.acknowledge" }>,
): Promise<void> {
	const campaign = await session.loadCampaign(slug);
	const action = await campaign.readRollAction(command.requestId);
	if (action?.audience !== "player") throw new ResourceUnavailableError();
}

async function executeCampaignMutation(
	storage: TransactionalStorage,
	principal: Principal,
	request: CommandRequest,
	campaignId: string,
	registry?: ContentRegistry,
): Promise<ServerCommandOutcome> {
	validateMetadata(request, "campaign-mutation");
	const id = requireOpaqueSegment(campaignId, "Campaign ID");
	const root = campaignRoot(id);
	let slug = "";
	const receipt = await executeCampaignCommand<JsonValue>(storage, {
		campaignRoot: root,
		principalId: principal.id,
		expectedRevision: request.expectedRevision!,
		idempotencyKey: requireIdempotencyKey(request),
		requestFingerprint: fingerprint(request),
		authorize: async (view) => {
			await requireOwnedCampaign(principal, id, new TransactionCampaignOwnership(view));
			slug = await campaignSlug(view, id);
		},
		execute: async (transaction, hasReceipt) => {
			const session = serverSession(campaignStorage(transaction, root), registry);
			if (request.projection === "player" && isPlayerRollLifecycleCommand(request.command)) {
				await requirePlayerRollActionPolicy(session, slug, request.command);
			}
			let checkedDecisionAttempt: "committed" | "uncommitted" | undefined;
			// Never accept a claimed payment or delivery on the strength of GM prose.
			if (request.command.type === "remember") {
				const { resource } = request.command;
				if (resource.kind === "decision" || resource.path?.startsWith("decision/")) {
					if (resource.metadata?.state === "applying") {
						const key = resource.metadata.retryKey;
						if (resource.metadata.expectedRevision !== request.expectedRevision! + 1)
							throw new ProtocolValidationError("Stage the patch for the revision immediately after this save");
						if (!isCampaignRetryKey(key) || key === request.idempotencyKey || (await hasReceipt(key)))
							throw new ProtocolValidationError("Use a fresh patch key distinct from this save");
					}
					if (resource.path) {
						const campaign = await session.loadCampaign(slug);
						const prior = (await campaign.readResource(resource.path))?.resource.metadata;
						// Archive requests are validated by core, which permits only incomplete legacy records.
						if (prior?.state === "applying" && resource.metadata?.state !== "archived") {
							const patch = parseCommandRequest({
								version: request.version,
								command: { type: "sheet.patchStatus", campaignId, character: prior.character, status: prior.patch },
							});
							if (!isCampaignRetryKey(prior.retryKey) || typeof prior.expectedRevision !== "number") throw new ProtocolValidationError("Invalid saved attempt");
							const committed = await hasReceipt(prior.retryKey, prior.expectedRevision, fingerprint(patch));
							if (resource.metadata?.recoveryReason !== undefined) {
								if (committed || request.expectedRevision! <= prior.expectedRevision)
									throw new ProtocolValidationError("Only a stale uncommitted attempt can be recovered");
							} else if (!committed) throw new ProtocolValidationError("Missing matching sheet receipt. Ask for clarification before continuing");
							checkedDecisionAttempt = committed ? "committed" : "uncommitted";
						}
					}
				}
			}
			const executionRequest =
				request.projection === undefined
					? request
					: {
							version: request.version,
							command: request.command,
							...(request.expectedRevision === undefined ? {} : { expectedRevision: request.expectedRevision }),
							...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
						};
			return (await executeCommand(session, executionRequest, { campaignIdentity: identityMap(id, slug), checkedDecisionAttempt })) as unknown as JsonValue;
		},
	});
	let result = receipt.result as CommandResult;
	if (request.projection === "player") {
		if (result.type === "empty") {
			// Empty mutation results contain no resource-derived data.
		} else if (request.command.type === "campaign.roll.resolve" && result.type === "roll") {
			const requestId = request.command.requestId;
			result = await storage.transaction(async (transaction) => {
				await requireOwnedCampaign(principal, id, new TransactionCampaignOwnership(transaction));
				const currentSlug = await campaignSlug(transaction, id);
				const campaign = await serverSession(campaignStorage(transaction, root, true), registry).loadCampaign(currentSlug);
				const action = await campaign.readRollAction(requestId);
				if (action?.audience !== "player" || (action.status !== "completed" && action.status !== "acknowledged") || action.result === undefined) {
					return { type: "redacted" };
				}
				const safeResult = projectPlayerRollResult(result);
				return safeResult === undefined ? { type: "redacted" } : { type: "roll", ...safeResult };
			});
		} else {
			result = { type: "redacted" };
		}
	}
	return { result, revision: receipt.revision };
}

async function executeAuthenticatedCommand(
	storage: SqliteStorage,
	principal: Principal,
	request: CommandRequest,
	registry?: ContentRegistry,
): Promise<ServerCommandOutcome> {
	const command = request.command;
	if (command.type === "campaign.create") {
		const created = await createCampaign(storage, principal, request, registry);
		return request.projection === "player" ? { ...created, result: { type: "redacted" } } : created;
	}
	if (command.type === "campaign.list") {
		validateMetadata(request, "read");
		return request.projection === "player" ? { result: { type: "redacted" } } : listCampaigns(storage, principal, registry);
	}
	if ("campaignId" in command && command.campaignId !== undefined) {
		return campaignMutation(command)
			? executeCampaignMutation(storage, principal, request, command.campaignId, registry)
			: executeCampaignRead(storage, principal, request, command.campaignId, registry);
	}
	validateMetadata(request, "read");
	if (request.projection === "player") return { result: { type: "redacted" } };
	const session = serverSession(new MemoryStorage(), registry);
	return { result: await executeCommand(session, request) };
}

export interface FederatedProvidersByResource {
	readonly api?: readonly FederatedIdentityProvider[];
	readonly mcp?: readonly FederatedIdentityProvider[];
}
export interface CommandApplicationOptions {
	readonly registry?: ContentRegistry;
	readonly federatedProviders?: FederatedProvidersByResource;
}
export interface CommandApplication {
	authenticate(authorization: string | null | undefined, resource: "api" | "mcp"): Promise<Principal>;
	execute(principal: Principal, input: unknown): Promise<CommandResponse>;
}
export function createCommandApplication(storage: SqliteStorage, options: CommandApplicationOptions = {}): CommandApplication {
	const credentials = new LocalCredentialProvider(storage);
	const registry = options.registry ?? createRegistry(commonContent);
	return {
		authenticate: (authorization, resource) => authenticateBearer(authorization, credentials, options.federatedProviders?.[resource] ?? []),
		execute: async (principal, input) => {
			let request: CommandRequest | undefined;
			try {
				request = parseCommandRequest(input);
				enforceCommandBounds(request);
				const outcome = await executeAuthenticatedCommand(storage, principal, request, registry);
				return {
					version: PROTOCOL_VERSION,
					result: outcome.result,
					...(outcome.revision === undefined ? {} : { revision: outcome.revision }),
				};
			} catch (error) {
				if (request && (request.projection === "player" || request.command.type === "campaign.playerView")) {
					return { version: PROTOCOL_VERSION, error: { code: "NOT_FOUND", message: "The requested resource is unavailable" } };
				}
				return { version: PROTOCOL_VERSION, error: protocolFailure(error).error };
			}
		},
	};
}

export function protocolErrorStatus(code: ProtocolError["code"]): 400 | 401 | 403 | 404 | 409 | 500 | 503 {
	switch (code) {
		case "UNAUTHENTICATED":
			return 401;
		case "UNAUTHORIZED":
			return 403;
		case "NOT_FOUND":
			return 404;
		case "STALE_REVISION":
		case "IDEMPOTENCY_CONFLICT":
			return 409;
		case "STORAGE_FAILURE":
		case "INTERNAL_ERROR":
			return 500;
		case "SERVER_BUSY":
			return 503;
		default:
			return 400;
	}
}

export function protocolFailure(error: unknown): { readonly error: ProtocolError; readonly status: 400 | 401 | 403 | 404 | 409 | 500 | 503 } {
	if (error instanceof UnauthenticatedError) return { error: { code: "UNAUTHENTICATED", message: "Authentication is required" }, status: 401 };
	if (error instanceof ResourceUnavailableError) return { error: { code: "NOT_FOUND", message: "The requested resource is unavailable" }, status: 404 };
	if (error instanceof StaleCampaignRevisionError) return { error: { code: "STALE_REVISION", message: error.message }, status: 409 };
	if (error instanceof IdempotencyConflictError) return { error: { code: "IDEMPOTENCY_CONFLICT", message: error.message }, status: 409 };
	if (error instanceof SyntaxError) return { error: { code: "INVALID_INPUT", message: "Request body must be valid JSON" }, status: 400 };
	const protocolError = normalizeProtocolError(error);
	const status = protocolErrorStatus(protocolError.code);
	return {
		error: {
			code: protocolError.code,
			message: protocolError.message,
			...(protocolError.details ? { details: protocolError.details } : {}),
		},
		status,
	};
}
