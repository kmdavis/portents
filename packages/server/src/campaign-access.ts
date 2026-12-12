import {
	assertValidKey,
	type Storage,
	type StorageKey,
	type StorageTransaction,
} from "@portents/core";
import { ResourceUnavailableError, type CampaignOwnership } from "@portents/identity";
import type { CampaignIdentityMap } from "@portents/engine";
import { ProtocolValidationError } from "@portents/client/protocol";

export const campaignMetadata = (id: string, field: "owner" | "slug") => assertValidKey(`server/campaigns/${id}/${field}`);
export const ownerIndexPrefix = (principalId: string) => `server/owners/${principalId}/`;

export function requireOpaqueSegment(value: string, label: string): string {
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
		throw new ProtocolValidationError(`${label} is invalid`, "INVALID_INPUT");
	}
	return value;
}

export function campaignRoot(campaignId: string): StorageKey {
	return assertValidKey(`campaigns/${requireOpaqueSegment(campaignId, "Campaign ID")}`);
}

export function campaignStorage(storage: Storage, root: StorageKey, readOnly = false): Storage {
	const keyFor = (key: StorageKey): StorageKey => {
		if (!key.startsWith("campaigns/") || key === "campaigns/") throw new TypeError("Campaign storage view cannot access a key outside campaigns/");
		return assertValidKey(`${root}/${key}`);
	};
	const prefixFor = (prefix: string): string => {
		if (!prefix.startsWith("campaigns/")) throw new TypeError("Campaign storage view cannot list outside campaigns/");
		return `${root}/${prefix}`;
	};
	return {
		read: (key) => storage.read(keyFor(key)),
		write: async (key, contents) => {
			if (readOnly) throw new TypeError("Read-only campaign view cannot write");
			await storage.write(keyFor(key), contents);
		},
		append: async (key, contents) => {
			if (readOnly) throw new TypeError("Read-only campaign view cannot append");
			await storage.append(keyFor(key), contents);
		},
		exists: (key) => storage.exists(keyFor(key)),
		list: async (prefix) => {
			const rootPrefix = `${root}/`;
			return (await storage.list(prefixFor(prefix))).map((key) => key.slice(rootPrefix.length) as StorageKey);
		},
		remove: async (key) => {
			if (readOnly) throw new TypeError("Read-only campaign view cannot remove");
			await storage.remove(keyFor(key));
		},
	};
}

export class TransactionCampaignOwnership implements CampaignOwnership {
	readonly #transaction: Pick<StorageTransaction, "read" | "list">;
	constructor(transaction: Pick<StorageTransaction, "read" | "list">) { this.#transaction = transaction; }
	async listOwnedCampaignIds(principalId: string): Promise<readonly string[]> {
		const prefix = ownerIndexPrefix(requireOpaqueSegment(principalId, "Principal ID"));
		return (await this.#transaction.list(prefix)).map((key) => key.slice(prefix.length));
	}
	async findCampaignOwner(campaignId: string): Promise<string | null> {
		const value = await this.#transaction.read(campaignMetadata(requireOpaqueSegment(campaignId, "Campaign ID"), "owner"));
		return value ?? null;
	}
}

export async function campaignSlug(transaction: Pick<StorageTransaction, "read">, campaignId: string): Promise<string> {
	const slug = await transaction.read(campaignMetadata(campaignId, "slug"));
	if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new ResourceUnavailableError();
	return slug;
}

export function identityMap(campaignId: string, slug: string): CampaignIdentityMap {
	return {
		toSlug: (id) => {
			if (id !== campaignId) throw new ResourceUnavailableError();
			return slug;
		},
		toId: () => campaignId,
	};
}
