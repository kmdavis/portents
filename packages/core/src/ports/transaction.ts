import { assertValidKey, isValidKey, StorageError, type Storage, type StorageKey } from "./storage.ts";

/** Storage view whose reads and writes belong to one atomic transaction. */
export type StorageTransaction = Storage;

/**
 * Atomic persistence for commands spanning multiple campaign records.
 *
 * Implementations must provide serializable transactions: all reads in the
 * callback observe one consistent state, writes are visible together only on
 * successful completion, and a thrown/rejected callback commits nothing. The
 * transaction must include campaign documents, append-only ledger entries,
 * piles/counters, pending state, revisions, and replay records. Do not nest
 * transactions or perform external side effects while one is open.
 *
 * Campaign roots use the non-overlapping `campaigns/<opaque-id>` layout and
 * are immutable, server-assigned identities that must never be reused. Active
 * roots retain replay receipts indefinitely. Deletion atomically removes
 * campaign data and transaction metadata while preserving a permanent
 * non-reuse tombstone or identity allocator. Backups include both consistently.
 * Portable exports omit principal-scoped replay metadata; imports use a new
 * root and start at revision zero.
 */
export interface TransactionalStorage {
	transaction<T>(operation: (transaction: StorageTransaction) => Promise<T>): Promise<T>;
}

export class StaleCampaignRevisionError extends Error {
	readonly expectedRevision: number;
	readonly actualRevision: number;
	constructor(expectedRevision: number, actualRevision: number) {
		super(`Campaign revision is ${actualRevision}, expected ${expectedRevision}`);
		this.name = "StaleCampaignRevisionError";
		this.expectedRevision = expectedRevision;
		this.actualRevision = actualRevision;
	}
}

export class IdempotencyConflictError extends Error {
	readonly idempotencyKey: string;
	constructor(idempotencyKey: string) {
		super("Idempotency key was already used for a different request");
		this.name = "IdempotencyConflictError";
		this.idempotencyKey = idempotencyKey;
	}
}

export type JsonValue = null | boolean | number | string | JsonValue[] | { readonly [key: string]: JsonValue };
export type CampaignAuthorizationView = Pick<Storage, "read" | "exists" | "list">;

export interface CampaignCommandReceipt<T extends JsonValue> {
	readonly revision: number;
	readonly result: T;
	/** True when the original committed result was returned without executing the action. */
	readonly replayed: boolean;
}

export interface ExecuteCampaignCommand<T extends JsonValue> {
	/** Server-owned `campaigns/<opaque-id>` root; fixed depth prevents overlapping scopes. */
	readonly campaignRoot: StorageKey;
	readonly principalId: string;
	readonly expectedRevision: number;
	readonly idempotencyKey: string;
	/**
	 * Trusted server-generated fingerprint of the validated semantic request.
	 * Include command type, protocol version, normalized arguments and defaults
	 * policy. This helper separately binds the key to `expectedRevision`.
	 */
	readonly requestFingerprint: string;
	/** Re-check mutable resource authorization inside the transaction, before replay lookup. */
	readonly authorize: (transaction: CampaignAuthorizationView) => Promise<void>;
	/** Performs effects using only campaign-root keys exposed by this scoped view. */
	readonly execute: (
		transaction: StorageTransaction,
		hasReceipt: (key: string, expectedRevision?: number, fingerprint?: string) => Promise<boolean>,
	) => Promise<T>;
}

interface StoredCommandReceipt {
	readonly version: 1;
	readonly requestFingerprint: string;
	readonly expectedRevision: number;
	readonly revision: number;
	readonly result: unknown;
}

export function isCampaignRetryKey(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function requireSingleKeySegment(value: string, label: string): string {
	if (value.includes("/") || !isValidKey(value)) {
		throw new TypeError(`${label} must be one valid storage-key segment`);
	}
	return value;
}

function encodeCampaignRoot(campaignRoot: StorageKey): string {
	const encoded: string[] = [];
	let segment = "";
	for (let index = 0; index < campaignRoot.length; index++) {
		segment += campaignRoot.charCodeAt(index).toString(16).padStart(2, "0");
		if (segment.length === 200) {
			encoded.push(segment);
			segment = "";
		}
	}
	if (segment) encoded.push(segment);
	return `${encoded.join("/")}/end`;
}

function validateCampaignRoot(campaignRoot: StorageKey): StorageKey {
	const root = assertValidKey(campaignRoot);
	const segments = root.split("/");
	if (segments.length !== 2 || segments[0] !== "campaigns") {
		throw new TypeError("Campaign root must use the non-overlapping campaigns/<opaque-id> layout");
	}
	return root;
}

function transactionMetadataRoot(campaignRoot: StorageKey): string {
	return `.transactions/roots/${encodeCampaignRoot(campaignRoot)}`;
}

function authorizationView(transaction: StorageTransaction): CampaignAuthorizationView {
	return {
		read: (key) => transaction.read(key),
		exists: (key) => transaction.exists(key),
		list: (prefix) => transaction.list(prefix),
	};
}

function requireCampaignKey(campaignRoot: StorageKey, key: StorageKey): StorageKey {
	const validKey = assertValidKey(key);
	if (validKey !== campaignRoot && !validKey.startsWith(`${campaignRoot}/`)) {
		throw new TypeError("Campaign transaction cannot access a key outside its campaign root");
	}
	return validKey;
}

function scopedCampaignTransaction(transaction: StorageTransaction, campaignRoot: StorageKey): StorageTransaction {
	return {
		read: (key) => transaction.read(requireCampaignKey(campaignRoot, key)),
		write: (key, contents) => transaction.write(requireCampaignKey(campaignRoot, key), contents),
		append: (key, contents) => transaction.append(requireCampaignKey(campaignRoot, key), contents),
		exists: (key) => transaction.exists(requireCampaignKey(campaignRoot, key)),
		list: (prefix) => {
			const scopedPrefix = prefix === campaignRoot ? `${campaignRoot}/` : prefix;
			if (!scopedPrefix.startsWith(`${campaignRoot}/`)) {
				throw new TypeError("Campaign transaction cannot list keys outside its campaign root");
			}
			return transaction.list(scopedPrefix);
		},
		remove: (key) => transaction.remove(requireCampaignKey(campaignRoot, key)),
	};
}

function assertJsonValue(value: unknown, ancestors = new Set<object>()): asserts value is JsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean") return;
	if (typeof value === "number") {
		if (Number.isFinite(value) && !Object.is(value, -0)) return;
		throw new TypeError("Command result must contain only JSON-compatible data");
	}
	if (typeof value !== "object") throw new TypeError("Command result must contain only JSON-compatible data");

	if (ancestors.has(value)) throw new TypeError("Command result must not contain cycles");
	ancestors.add(value);

	if (Array.isArray(value)) {
		if (Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) {
			throw new TypeError("Command result must contain only JSON-compatible data");
		}
		for (let index = 0; index < value.length; index++) {
			const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
			if (!descriptor?.enumerable || !("value" in descriptor)) {
				throw new TypeError("Command result must contain only JSON-compatible data");
			}
			assertJsonValue(descriptor.value, ancestors);
		}
	} else {
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) {
			throw new TypeError("Command result must contain only JSON-compatible data");
		}
		for (const key of Reflect.ownKeys(value)) {
			if (typeof key !== "string") throw new TypeError("Command result must contain only JSON-compatible data");
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (!descriptor?.enumerable || !("value" in descriptor)) {
				throw new TypeError("Command result must contain only JSON-compatible data");
			}
			assertJsonValue(descriptor.value, ancestors);
		}
	}
	ancestors.delete(value);
}

function parseRevision(value: string | undefined, key: StorageKey): number {
	if (value === undefined) return 0;
	if (!/^(0|[1-9]\d*)$/.test(value)) throw new StorageError("Invalid campaign revision record", key);
	const revision = Number(value);
	if (!Number.isSafeInteger(revision)) throw new StorageError("Invalid campaign revision record", key);
	return revision;
}

function parseReceipt(value: string, key: StorageKey): StoredCommandReceipt {
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		throw new StorageError("Invalid idempotency replay record", key);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new StorageError("Invalid idempotency replay record", key);
	}
	const record = parsed as Record<string, unknown>;
	if (
		record.version !== 1 ||
		typeof record.requestFingerprint !== "string" ||
		!Number.isSafeInteger(record.expectedRevision) ||
		(record.expectedRevision as number) < 0 ||
		!Number.isSafeInteger(record.revision) ||
		(record.revision as number) < 1 ||
		!Object.hasOwn(record, "result")
	) {
		throw new StorageError("Invalid idempotency replay record", key);
	}
	return record as unknown as StoredCommandReceipt;
}

/**
 * Read a campaign's revision in the caller's transaction snapshot. Read the
 * campaign documents in that same transaction when returning a state snapshot.
 */
export async function readCampaignRevision(transaction: StorageTransaction, campaignRoot: StorageKey): Promise<number> {
	const root = validateCampaignRoot(campaignRoot);
	const revisionKey = assertValidKey(`${transactionMetadataRoot(root)}/revision`);
	return parseRevision(await transaction.read(revisionKey), revisionKey);
}

/**
 * Execute a campaign command atomically. Authentication is established by the
 * server first; `authorize` re-checks mutable campaign access inside the
 * transaction, before replay lookup. A committed retry must use its original
 * expected revision and fingerprint.
 */
export async function executeCampaignCommand<T extends JsonValue>(
	storage: TransactionalStorage,
	input: ExecuteCampaignCommand<T>,
): Promise<CampaignCommandReceipt<T>> {
	const campaignRoot = validateCampaignRoot(input.campaignRoot);
	const principalId = requireSingleKeySegment(input.principalId, "Principal ID");
	const idempotencyKey = requireSingleKeySegment(input.idempotencyKey, "Idempotency key");
	if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
		throw new TypeError("Expected revision must be a non-negative safe integer");
	}
	if (!input.requestFingerprint) throw new TypeError("Request fingerprint is required");
	const metadataRoot = transactionMetadataRoot(campaignRoot);
	const replayKey = assertValidKey(`${metadataRoot}/replays/${principalId}/${idempotencyKey}`);

	return storage.transaction(async (transaction) => {
		await input.authorize(authorizationView(transaction));
		const replayText = await transaction.read(replayKey);
		if (replayText !== undefined) {
			const replay = parseReceipt(replayText, replayKey);
			if (replay.requestFingerprint !== input.requestFingerprint || replay.expectedRevision !== input.expectedRevision) {
				throw new IdempotencyConflictError(idempotencyKey);
			}
			return { revision: replay.revision, result: replay.result as T, replayed: true };
		}

		const actualRevision = await readCampaignRevision(transaction, campaignRoot);
		if (actualRevision !== input.expectedRevision) {
			throw new StaleCampaignRevisionError(input.expectedRevision, actualRevision);
		}
		if (actualRevision === Number.MAX_SAFE_INTEGER) {
			throw new StorageError("Campaign revision is exhausted", assertValidKey(`${metadataRoot}/revision`));
		}

		const revision = actualRevision + 1;
		const result = await input.execute(scopedCampaignTransaction(transaction, campaignRoot), async (key, expectedRevision, fingerprint) => {
			// Only compare receipts for this authorized principal and campaign. Never expose stored results.
			const attempt = requireSingleKeySegment(key, "Idempotency key");
			const path = assertValidKey(`${metadataRoot}/replays/${principalId}/${attempt}`);
			const raw = await transaction.read(path);
			if (raw === undefined) return false;
			const record = parseReceipt(raw, path);
			return expectedRevision === undefined || (record.expectedRevision === expectedRevision && record.requestFingerprint === fingerprint);
		});
		assertJsonValue(result);
		const serialized = JSON.stringify({
			version: 1,
			requestFingerprint: input.requestFingerprint,
			expectedRevision: input.expectedRevision,
			revision,
			result,
		});
		if (serialized === undefined) throw new TypeError("Command result must be JSON-serializable");
		const receipt = parseReceipt(serialized, replayKey);
		await transaction.write(assertValidKey(`${metadataRoot}/revision`), String(revision));
		await transaction.write(replayKey, serialized);
		return { revision, result: receipt.result as T, replayed: false };
	});
}
