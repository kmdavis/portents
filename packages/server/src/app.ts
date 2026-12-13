import { createHash, randomUUID } from "node:crypto";
import { createRequestAdmission, type RequestScope } from "./request-admission.ts";
import {
	defaultRandomSource,
	assertValidKey,
	assertRollBudget,
	createRegistry,
	deckSize,
	IdempotencyConflictError,
	isRollEventKind,
	parse,
	parseDocument,
	pileMatchesDeck,
	type Pile,
	readCampaignRevision,
	sheetProblems,
	splitRepeat,
	StorageError,
	type Storage,
	type ContentRegistry,
} from "@portents/core";
import { requireOwnedCampaign, ResourceUnavailableError, type Principal } from "@portents/identity";
import { commonContent } from "@portents/content";
import { Hono, type Context } from "hono";
import { GameSession } from "@portents/engine";
import { PROTOCOL_VERSION, ProtocolValidationError, type CommandResponse } from "@portents/client/protocol";
import {
	CampaignArchiveError,
	exportCampaignArchive,
	importCampaignArchive,
	MAX_ARCHIVE_BYTES,
	parseCampaignArchive,
	contentPackVersion,
	type CampaignArchive,
} from "./archive.ts";
import { SqliteStorage } from "./sqlite-storage.ts";
import {
	campaignMetadata,
	ownerIndexPrefix,
	requireOpaqueSegment,
	campaignRoot,
	campaignStorage,
	TransactionCampaignOwnership,
	campaignSlug,
} from "./campaign-access.ts";
import { createMcpRoute, type McpEndpointOptions } from "./mcp.ts";
import { createCommandApplication, protocolErrorStatus, protocolFailure, type CommandApplicationOptions } from "./command-application.ts";

function serverSession(storage: Storage, registry?: ContentRegistry): GameSession {
	return new GameSession({ storage, random: defaultRandomSource(), ...(registry ? { registry } : {}) });
}

function archiveVersionsForRegistry(registry: ContentRegistry): readonly { readonly id: string; readonly version: string }[] {
	if (typeof registry.packs !== "function") {
		throw new TypeError("Server content registry must expose its pack provenance for campaign archives");
	}
	return registry
		.packs()
		.map((pack, index) => {
			const contentVersion = contentPackVersion(pack);
			const orderedVersion = createHash("sha256")
				.update(JSON.stringify([index, contentVersion.version]), "utf8")
				.digest("hex");
			return { id: contentVersion.id, version: `sha256:${orderedVersion}` };
		})
		.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}
function legacyArchiveVersionsForRegistry(registry: ContentRegistry): readonly { readonly id: string; readonly version: string }[] {
	if (typeof registry.packs !== "function") throw new TypeError("Server content registry must expose its pack provenance for campaign archives");
	const packs = registry.packs();
	const installedIds = packs.map(({ id }) => id).sort();
	const defaultIds = commonContent.map(({ id }) => id).sort();
	if (installedIds.length !== defaultIds.length || installedIds.some((id, index) => id !== defaultIds[index])) return [];
	return packs.map(contentPackVersion).sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

const MAX_REQUEST_BYTES = 1024 * 1024;
class PayloadTooLargeError extends Error {}

async function readRequestBody(request: Request, maxBytes = MAX_REQUEST_BYTES, scope?: RequestScope): Promise<unknown> {
	const declaredLength = request.headers.get("content-length");
	if (declaredLength !== null && Number(declaredLength) > maxBytes) throw new PayloadTooLargeError();
	if (!request.body) throw new ProtocolValidationError("Request body must be valid JSON");
	const reader = request.body.getReader();
	const abortReader = () => {
		void reader.cancel(scope?.signal.reason);
	};
	if (scope?.signal.aborted) abortReader();
	else scope?.signal.addEventListener("abort", abortReader, { once: true });
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > maxBytes) {
				await reader.cancel();
				throw new PayloadTooLargeError();
			}
			chunks.push(value);
		}
	} finally {
		scope?.signal.removeEventListener("abort", abortReader);
		reader.releaseLock();
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return JSON.parse(new TextDecoder().decode(bytes));
}

function requireArchiveIdempotencyKey(value: string | undefined): string {
	if (!value || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
		throw new ProtocolValidationError("Campaign archive imports require a valid Idempotency-Key header");
	}
	return value;
}

function requireCompatibleArchivePacks(
	archive: CampaignArchive,
	packVersions: readonly { readonly id: string; readonly version: string }[],
	legacyPackVersions: readonly { readonly id: string; readonly version: string }[],
): void {
	const currentMatches =
		archive.packVersions.length === packVersions.length &&
		archive.packVersions.every((required, index) => required.id === packVersions[index]?.id && required.version === packVersions[index]?.version);
	const legacyMatches =
		archive.packVersions.length === legacyPackVersions.length &&
		archive.packVersions.every((required, index) => required.id === legacyPackVersions[index]?.id && required.version === legacyPackVersions[index]?.version);
	if (!currentMatches && !legacyMatches) throw new ProtocolValidationError("Campaign archive requires unavailable or incompatible content packs");
}

function parseArchiveImportReplay(value: string): { readonly version: 1; readonly fingerprint: string; readonly campaignId: string } {
	let replay: unknown;
	try {
		replay = JSON.parse(value);
	} catch {
		throw new StorageError("Campaign archive import replay is corrupt", assertValidKey("server/archive-imports"));
	}
	if (
		typeof replay !== "object" ||
		replay === null ||
		!("version" in replay) ||
		replay.version !== 1 ||
		!("fingerprint" in replay) ||
		typeof replay.fingerprint !== "string" ||
		!("campaignId" in replay) ||
		typeof replay.campaignId !== "string"
	) {
		throw new StorageError("Campaign archive import replay is corrupt", assertValidKey("server/archive-imports"));
	}
	return {
		version: 1,
		fingerprint: replay.fingerprint,
		campaignId: requireOpaqueSegment(replay.campaignId, "Campaign ID"),
	};
}

function archiveRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidCampaignArchiveData(): never {
	throw new ProtocolValidationError("Campaign archive contains invalid campaign data");
}

function validateArchiveRollExpression(expression: string) {
	const repeated = splitRepeat(expression);
	assertRollBudget(parse(repeated.expression), repeated.times);
	return repeated;
}

async function validateCampaignArchiveData(storage: Storage, slug: string, registry?: ContentRegistry): Promise<void> {
	try {
		const overviewText = await storage.read(`campaigns/${slug}/campaign.md`);
		if (overviewText === undefined) invalidCampaignArchiveData();
		const overview = parseDocument(overviewText);
		const session = serverSession(storage, registry);
		const campaign = await session.loadCampaign(slug);
		if (
			typeof overview.data.name !== "string" ||
			!overview.data.name.trim() ||
			overview.data.slug !== slug ||
			typeof overview.data.system !== "string" ||
			!overview.data.system.trim()
		) {
			invalidCampaignArchiveData();
		}
		const counters = overview.data.counters;
		if (
			!archiveRecord(counters) ||
			!["sessions", "rolls", "draws"].every((key) => {
				const value = counters[key];
				return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
			})
		)
			invalidCampaignArchiveData();
		const pending = overview.data.pendingRoll;
		if (pending !== undefined) {
			if (!archiveRecord(pending)) invalidCampaignArchiveData();
			const fields = Object.keys(pending);
			if (
				fields.length > 0 &&
				(typeof pending.expression !== "string" ||
					!pending.expression.trim() ||
					typeof pending.reason !== "string" ||
					typeof pending.requestedAt !== "string" ||
					Number.isNaN(Date.parse(pending.requestedAt)) ||
					(pending.id !== undefined && (typeof pending.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(pending.id))) ||
					(pending.kind !== undefined && (typeof pending.kind !== "string" || !isRollEventKind(pending.kind))) ||
					(pending.dc !== undefined && (typeof pending.dc !== "number" || !Number.isFinite(pending.dc))))
			)
				invalidCampaignArchiveData();
			if (fields.length > 0) validateArchiveRollExpression(pending.expression as string);
		}
		const pendingRecord = archiveRecord(pending) ? pending : undefined;
		const pendingId = pendingRecord?.id;
		const actionPrefix = `${campaign.keys.dir}/actions/`;
		let pendingActionId: string | undefined;
		const referencedLedgerIds = new Set<string>();
		const ledgerEntries = campaign.ledger.entries;
		const ledgerById = new Map(ledgerEntries.map((entry) => [entry.id, entry]));
		if (ledgerById.size !== ledgerEntries.length) invalidCampaignArchiveData();
		for (const key of await storage.list(actionPrefix)) {
			const match = /^([A-Za-z0-9_-]{1,128})\.json$/.exec(key.slice(actionPrefix.length));
			if (!match) invalidCampaignArchiveData();
			const actionId = match[1]!;
			const action = await campaign.readRollAction(actionId);
			if (!action || action.id !== actionId) invalidCampaignArchiveData();
			const repeated = validateArchiveRollExpression(action.expression);
			if (action.status === "pending") {
				if (
					pendingActionId !== undefined ||
					typeof pendingId !== "string" ||
					pendingId !== actionId ||
					action.expression !== pendingRecord?.expression ||
					action.reason !== pendingRecord?.reason ||
					action.dc !== pendingRecord?.dc ||
					action.kind !== pendingRecord?.kind ||
					action.actor !== pendingRecord?.actor
				)
					invalidCampaignArchiveData();
				pendingActionId = actionId;
			}
			if ((action.status === "completed" || action.status === "acknowledged") && pendingId === actionId) {
				if (
					pendingActionId !== undefined ||
					action.expression !== pendingRecord?.expression ||
					action.reason !== pendingRecord?.reason ||
					action.dc !== pendingRecord?.dc ||
					action.kind !== pendingRecord?.kind ||
					action.actor !== pendingRecord?.actor
				)
					invalidCampaignArchiveData();
				pendingActionId = actionId;
			}
			if (action.status === "completed" || action.status === "acknowledged") {
				const refs = action.result!.ledger;
				if (
					refs.length === 0 ||
					refs.length !== repeated.times ||
					refs.length !== action.result!.totals.length ||
					refs.length !== action.result!.lines.length
				) {
					invalidCampaignArchiveData();
				}
				for (let index = 0; index < refs.length; index++) {
					const reference = refs[index]!;
					const entry = ledgerById.get(reference.id);
					const total = action.result!.totals[index]!;
					const line = action.result!.lines[index]!;
					const expectedOutcome = action.dc === undefined ? undefined : total >= action.dc ? "success" : "failure";
					if (
						!entry ||
						referencedLedgerIds.has(reference.id) ||
						reference.kind !== (action.kind ?? "roll") ||
						entry.kind !== reference.kind ||
						entry.request !== repeated.expression ||
						entry.total !== total ||
						(entry.reason ?? "") !== action.reason ||
						(entry.actor ?? "") !== (action.actor ?? "") ||
						entry.dc !== action.dc ||
						entry.outcome !== expectedOutcome ||
						line !== `${entry.id}  ${entry.result}${expectedOutcome === undefined ? "" : ` — ${expectedOutcome}`}`
					) {
						invalidCampaignArchiveData();
					}
					referencedLedgerIds.add(reference.id);
				}
			}
		}
		if (typeof pendingId === "string" && pendingActionId !== pendingId) invalidCampaignArchiveData();

		if (!(await session.listCampaigns()).some((summary) => summary.slug === slug)) invalidCampaignArchiveData();
		if (campaign.ledger.problems().length > 0) invalidCampaignArchiveData();
		void campaign.clocks;
		if (campaign.settingId && !session.registry.setting(campaign.settingId)) invalidCampaignArchiveData();

		for (const name of await campaign.listCharacters()) {
			const sheet = await campaign.readCharacter(name);
			if (
				!sheet ||
				typeof sheet.data.name !== "string" ||
				campaign.keys.character(sheet.data.name) !== campaign.keys.character(name) ||
				sheetProblems(sheet).length > 0
			)
				invalidCampaignArchiveData();
		}
		if (campaign.activeCharacter && !(await campaign.readCharacter(campaign.activeCharacter))) invalidCampaignArchiveData();
		for (const record of await campaign.listResources()) {
			const kind = record.path.split("/")[0];
			if (record.resource.kind !== kind || record.resource.settingId !== undefined || !record.resource.id.startsWith(`campaign/${slug}/`))
				invalidCampaignArchiveData();
		}

		const pilesText = await storage.read(campaign.keys.piles);
		if (pilesText !== undefined) {
			const piles: unknown = JSON.parse(pilesText);
			if (!archiveRecord(piles)) invalidCampaignArchiveData();
			for (const [deckId, value] of Object.entries(piles)) {
				if (
					!archiveRecord(value) ||
					!Array.isArray(value.draw) ||
					!Array.isArray(value.discard) ||
					(value.shuffledAt !== undefined && typeof value.shuffledAt !== "string")
				)
					invalidCampaignArchiveData();
				const deck = session.registry.deck(deckId);
				if (!deck) invalidCampaignArchiveData();
				const pile = value as unknown as Pile;
				const size = deckSize(deck);
				const indices = [...pile.draw, ...pile.discard];
				if (
					!pileMatchesDeck(deck, pile) ||
					indices.some((index) => !Number.isSafeInteger(index) || index < 0 || index >= size) ||
					new Set(indices).size !== size
				)
					invalidCampaignArchiveData();
			}
		}
	} catch (error) {
		if (error instanceof ProtocolValidationError || error instanceof StorageError) throw error;
		invalidCampaignArchiveData();
	}
}

async function importArchiveForPrincipal(
	storage: SqliteStorage,
	principal: Principal,
	archive: CampaignArchive,
	idempotencyKey: string,
	registry: ContentRegistry | undefined,
	signal: AbortSignal,
): Promise<{ readonly campaignId: string; readonly replayed: boolean }> {
	const principalId = requireOpaqueSegment(principal.id, "Principal ID");
	const replayKey = assertValidKey(`server/archive-imports/${principalId}/${idempotencyKey}`);
	if (signal.aborted) throw new Error("Request aborted");
	return storage.transaction(async (transaction) => {
		const stored = await transaction.read(replayKey);
		if (stored !== undefined) {
			const replay = parseArchiveImportReplay(stored);
			if (replay.fingerprint !== archive.sha256) throw new IdempotencyConflictError(idempotencyKey);
			if ((await transaction.read(campaignMetadata(replay.campaignId, "owner"))) !== principalId) {
				throw new ResourceUnavailableError();
			}
			return { campaignId: replay.campaignId, replayed: true };
		}

		const campaignId = randomUUID();
		const root = campaignRoot(campaignId);
		if (
			(await transaction.exists(campaignMetadata(campaignId, "owner"))) ||
			(await transaction.exists(campaignMetadata(campaignId, "slug"))) ||
			(await transaction.list(`${root}/`)).length > 0 ||
			(await readCampaignRevision(transaction, root)) !== 0
		) {
			throw new StorageError("Campaign archive identity collision", root);
		}

		await importCampaignArchive(archive, campaignStorage(transaction, root));
		await validateCampaignArchiveData(campaignStorage(transaction, root, true), archive.campaignSlug, registry);
		await transaction.write(campaignMetadata(campaignId, "owner"), principalId);
		await transaction.write(campaignMetadata(campaignId, "slug"), archive.campaignSlug);
		await transaction.write(assertValidKey(`${ownerIndexPrefix(principalId)}${campaignId}`), "1");
		await transaction.write(
			replayKey,
			JSON.stringify({
				version: 1,
				fingerprint: archive.sha256,
				campaignId,
			}),
		);
		return { campaignId, replayed: false };
	});
}

export type ServerApp = Hono & { close(): Promise<void> };

/** Create the authenticated HTTP API shared by local and self-hosted Node servers. */
export interface ServerAppOptions extends CommandApplicationOptions {
	readonly mcp?: McpEndpointOptions;
}

/** Create the authenticated HTTP API shared by local and self-hosted Node servers. */
export function createServerApp(storage: SqliteStorage, options: ServerAppOptions = {}): ServerApp {
	const app = new Hono() as ServerApp;
	const registry = options.registry ?? createRegistry(commonContent);
	const commandApplication = createCommandApplication(storage, { ...options, registry });
	const archivePackVersions = archiveVersionsForRegistry(registry);
	const legacyArchivePackVersions = legacyArchiveVersionsForRegistry(registry);
	const admission = createRequestAdmission();
	const mcp = options.mcp ? createMcpRoute(options.mcp, commandApplication, admission, (options.federatedProviders?.mcp?.length ?? 0) > 0) : undefined;
	let closePromise: Promise<void> | undefined;
	app.close = () => {
		if (closePromise) return closePromise;
		const draining = admission.close();
		closePromise = (async () => {
			try {
				await mcp?.close();
			} finally {
				await draining;
			}
		})();
		return closePromise;
	};
	if (mcp) {
		app.all("/mcp", (context) => mcp.fetch(context.req.raw));
		app.all("/.well-known/oauth-protected-resource/mcp", (context) => mcp.fetch(context.req.raw));
	}
	const busy = (context: Context) =>
		context.json(
			{ version: PROTOCOL_VERSION, error: { code: "SERVER_BUSY", message: "The server is at capacity; retry the request" } } satisfies CommandResponse,
			503,
		);
	app.post("/api/commands", async (context) => {
		const scope = admission.admit(context.req.raw);
		if (!scope) return busy(context);
		try {
			if (scope.signal.aborted) throw new Error("Request aborted");
			const principal = await scope.track(commandApplication.authenticate(context.req.header("authorization"), "api"));
			scope.principal = principal;
			if (scope.signal.aborted) throw new Error("Request aborted");
			const contentType = context.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
			if (contentType !== "application/json") throw new ProtocolValidationError("Content-Type must be application/json");
			const input = await scope.track(readRequestBody(context.req.raw, MAX_REQUEST_BYTES, scope));
			if (scope.signal.aborted) throw new Error("Request aborted");
			const response = await scope.track(commandApplication.execute(principal, input));
			return context.json(response, response.error ? protocolErrorStatus(response.error.code) : 200);
		} catch (error) {
			if (error instanceof PayloadTooLargeError) {
				return context.json(
					{ version: PROTOCOL_VERSION, error: { code: "PAYLOAD_TOO_LARGE", message: `Request body exceeds ${MAX_REQUEST_BYTES} bytes` } },
					413,
				);
			}
			const failure = protocolFailure(error);
			return context.json({ version: PROTOCOL_VERSION, error: failure.error } satisfies CommandResponse, failure.status);
		} finally {
			scope.markDispatchDone();
			scope.markDeliveryDone();
		}
	});
	app.get("/api/campaigns/:campaignId/archive", async (context) => {
		const scope = admission.admit(context.req.raw, true);
		if (!scope) return busy(context);
		try {
			if (scope.signal.aborted) throw new Error("Request aborted");
			const principal = await scope.track(commandApplication.authenticate(context.req.header("authorization"), "api"));
			scope.principal = principal;
			if (scope.signal.aborted) throw new Error("Request aborted");
			const campaignId = requireOpaqueSegment(context.req.param("campaignId"), "Campaign ID");
			const archive = await scope.track(
				storage.transaction(async (transaction) => {
					await requireOwnedCampaign(principal, campaignId, new TransactionCampaignOwnership(transaction));
					const slug = await campaignSlug(transaction, campaignId);
					return exportCampaignArchive(campaignStorage(transaction, campaignRoot(campaignId), true), slug, archivePackVersions);
				}),
			);
			return context.json(archive);
		} catch (error) {
			if (error instanceof CampaignArchiveError && error.code === "ARCHIVE_TOO_LARGE") {
				return context.json({ version: PROTOCOL_VERSION, error: { code: "PAYLOAD_TOO_LARGE", message: "Campaign archive exceeds the 64 MiB limit" } }, 413);
			}
			const failure = protocolFailure(error);
			return context.json({ version: PROTOCOL_VERSION, error: failure.error } satisfies CommandResponse, failure.status);
		} finally {
			scope.markDispatchDone();
			scope.markDeliveryDone();
		}
	});
	app.post("/api/campaigns/import", async (context) => {
		const scope = admission.admit(context.req.raw, true);
		if (!scope) return busy(context);
		try {
			if (scope.signal.aborted) throw new Error("Request aborted");
			const principal = await scope.track(commandApplication.authenticate(context.req.header("authorization"), "api"));
			scope.principal = principal;
			if (scope.signal.aborted) throw new Error("Request aborted");
			const contentType = context.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
			if (contentType !== "application/json") throw new ProtocolValidationError("Content-Type must be application/json");
			const idempotencyKey = requireArchiveIdempotencyKey(context.req.header("idempotency-key"));
			let archive: CampaignArchive;
			try {
				archive = parseCampaignArchive(await scope.track(readRequestBody(context.req.raw, MAX_ARCHIVE_BYTES, scope)));
			} catch (error) {
				if (error instanceof CampaignArchiveError) {
					if (error.code === "ARCHIVE_TOO_LARGE") throw error;
					throw new ProtocolValidationError("Campaign archive is invalid");
				}
				throw error;
			}
			requireCompatibleArchivePacks(archive, archivePackVersions, legacyArchivePackVersions);
			if (scope.signal.aborted) throw new Error("Request aborted");
			const imported = await scope.track(importArchiveForPrincipal(storage, principal, archive, idempotencyKey, registry, scope.signal));
			return context.json({ campaignId: imported.campaignId, slug: archive.campaignSlug }, imported.replayed ? 200 : 201);
		} catch (error) {
			if (error instanceof PayloadTooLargeError || (error instanceof CampaignArchiveError && error.code === "ARCHIVE_TOO_LARGE")) {
				return context.json({ version: PROTOCOL_VERSION, error: { code: "PAYLOAD_TOO_LARGE", message: "Campaign archive exceeds the 64 MiB limit" } }, 413);
			}
			const failure = protocolFailure(error);
			return context.json({ version: PROTOCOL_VERSION, error: failure.error } satisfies CommandResponse, failure.status);
		} finally {
			scope.markDispatchDone();
			scope.markDeliveryDone();
		}
	});
	app.onError((error, context) => {
		const failure = protocolFailure(error);
		return context.json({ version: PROTOCOL_VERSION, error: failure.error } satisfies CommandResponse, failure.status);
	});
	return app;
}
