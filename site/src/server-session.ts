import { createRegistry, type ContentRegistry } from "@portents/core";
import { commonContent } from "@portents/content";
import { createHttpCommandClient, ProtocolCommandError } from "@portents/client";
import {
	ProtocolValidationError,
	type Command,
	type CommandResult,
	type CommandRequest,
	type PlayerViewResult,
	type RedactedResult,
	PROTOCOL_VERSION,
	parseCommandRequest,
} from "@portents/client/protocol";

const PENDING_KEY = "portents.demo.pending-command";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void } {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

export interface RemoteCampaign {
	readonly id: string;
	readonly name: string;
	readonly system: string;
	readonly systemLine: string;
	readonly settingId?: string;
	readonly activeCharacter?: string;
}

export type CampaignContext = Extract<CommandResult, { readonly type: "context" }>;
export interface CampaignCommandSession {
	readonly registry: ContentRegistry;
	readonly campaign: RemoteCampaign | undefined;
	execute(command: Command): Promise<CommandResult>;
}

interface PendingCommand {
	readonly command: Command;
	readonly expectedRevision?: number;
	readonly idempotencyKey: string;
}

interface RevisionedCommandClient {
	executeWithRevision(
		command: { readonly type: "campaign.playerView"; readonly campaignId: string },
		options: { readonly projection: "player" },
	): Promise<{ readonly result: PlayerViewResult | RedactedResult; readonly revision?: number }>;
	executeWithRevision(
		command: Command,
		options?: { readonly expectedRevision?: number; readonly idempotencyKey?: string },
	): Promise<{ readonly result: CommandResult; readonly revision?: number }>;
}

const mutating = (command: Command): boolean => {
	switch (command.type) {
		case "campaign.create":
		case "campaign.journal":
		case "campaign.scene":
		case "campaign.setting":
		case "campaign.system":
		case "campaign.clock":
		case "campaign.roll.request":
		case "campaign.roll.resolve":
		case "campaign.roll.decline":
		case "campaign.roll.acknowledge":
		case "sheet.create":
		case "sheet.setMain":
		case "sheet.patchStatus":
		case "sheet.setSection":
		case "sheet.appendSection":
		case "campaign.map.save":
		case "remember":
			return true;
		case "campaign.world":
			return command.body !== undefined;
		case "dice.roll":
		case "deck.draw":
		case "table.roll":
		case "oracle.answer":
			return command.campaignId !== undefined;
		case "deck.pile":
			return command.operation !== "recent";
		default:
			return false;
	}
};

function requestFor(pending: PendingCommand): CommandRequest {
	return {
		version: PROTOCOL_VERSION,
		command: pending.command,
		...(pending.expectedRevision === undefined ? {} : { expectedRevision: pending.expectedRevision }),
		idempotencyKey: pending.idempotencyKey,
	};
}

export class ServerSession implements CampaignCommandSession {
	readonly registry = createRegistry(commonContent);
	campaign: RemoteCampaign | undefined;
	context: CampaignContext | undefined;
	private revision: number | undefined;
	private tail: Promise<void> = Promise.resolve();
	private readonly client: RevisionedCommandClient;
	private readonly pendingKey: string;
	private readonly pendingStore: Pick<Storage, "getItem" | "setItem" | "removeItem">;

	static async connect(
		endpoint: string,
		credential: string,
		pendingStore: Pick<Storage, "getItem" | "setItem" | "removeItem"> = sessionStorage,
		fetchImpl: typeof globalThis.fetch = globalThis.fetch,
	): Promise<ServerSession> {
		const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(credential));
		const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
		return new ServerSession(endpoint, credential, fingerprint, pendingStore, fetchImpl);
	}

	private constructor(
		endpoint: string,
		credential: string,
		credentialFingerprint: string,
		pendingStore: Pick<Storage, "getItem" | "setItem" | "removeItem">,
		fetchImpl: typeof globalThis.fetch,
	) {
		this.pendingStore = pendingStore;
		this.client = createHttpCommandClient({ endpoint, credential, fetch: fetchImpl });
		const url = new URL(endpoint);
		this.pendingKey = `${PENDING_KEY}:${url.origin}${url.pathname.replace(/\/+$/, "")}:${credentialFingerprint}`;
	}

	get hasPendingCommand(): boolean {
		return this.pending() !== undefined;
	}

	private async serial<T>(work: () => Promise<T>): Promise<T> {
		const previous = this.tail;
		const gate = deferred<void>();
		this.tail = gate.promise;
		await previous;
		try {
			return await work();
		} finally {
			gate.resolve();
		}
	}

	private pending(): PendingCommand | undefined {
		const raw = this.pendingStore.getItem(this.pendingKey);
		if (!raw) return undefined;
		try {
			const value = JSON.parse(raw) as unknown;
			const request = parseCommandRequest(value);
			if (!request.idempotencyKey) throw new Error("missing key");
			return {
				command: request.command,
				idempotencyKey: request.idempotencyKey,
				...(request.expectedRevision === undefined ? {} : { expectedRevision: request.expectedRevision }),
			};
		} catch {
			this.pendingStore.removeItem(this.pendingKey);
			throw new ProtocolValidationError("A pending server command could not be recovered; it was discarded");
		}
	}

	private clearPending(pending: PendingCommand): void {
		if (mutating(pending.command) && this.pending()?.idempotencyKey === pending.idempotencyKey) {
			this.pendingStore.removeItem(this.pendingKey);
		}
	}

	private async send(pending: PendingCommand): Promise<CommandResult> {
		try {
			const { result, revision } = await this.client.executeWithRevision(
				pending.command,
				mutating(pending.command)
					? {
							...(pending.expectedRevision === undefined ? {} : { expectedRevision: pending.expectedRevision }),
							idempotencyKey: pending.idempotencyKey,
						}
					: undefined,
			);
			if (revision !== undefined) this.revision = revision;
			this.clearPending(pending);
			return result;
		} catch (error) {
			if (error instanceof ProtocolCommandError && error.code !== "INTERNAL_ERROR") {
				this.clearPending(pending);
				const campaignId = this.campaign?.id ?? ("campaignId" in pending.command ? pending.command.campaignId : undefined);
				if (error.code === "STALE_REVISION" && campaignId) await this.refreshContextInner(campaignId);
			}
			throw error;
		}
	}

	async execute(command: Command): Promise<CommandResult> {
		const result = await this.serial(async () => {
			if (this.pending()) throw new Error("A previous command may have reached the server. Retry that exact command before continuing.");
			const isMutation = mutating(command);
			const pending: PendingCommand = {
				command,
				idempotencyKey: isMutation ? crypto.randomUUID() : "",
				...(isMutation && command.type !== "campaign.create" && this.revision !== undefined ? { expectedRevision: this.revision } : {}),
			};
			if (isMutation) this.pendingStore.setItem(this.pendingKey, JSON.stringify(requestFor(pending)));
			const response = await this.send(pending);
			if (command.type === "campaign.close") {
				this.campaign = undefined;
				this.context = undefined;
				this.revision = undefined;
			}
			return response;
		});
		if (command.type === "campaign.create" && result.type === "campaigns") {
			const created = result.campaigns[0];
			if (created) await this.select(created.id);
		}
		if (command.type === "campaign.open" || command.type === "campaign.load") await this.select(command.campaignId);
		return result;
	}

	async retryPending(): Promise<CommandResult | undefined> {
		const recovered = await this.serial(async () => {
			const pending = this.pending();
			if (!pending) return undefined;
			return { pending, result: await this.send(pending) };
		});
		if (!recovered) return undefined;
		const { command } = recovered.pending;
		if (command.type === "campaign.close") {
			this.campaign = undefined;
			this.context = undefined;
			this.revision = undefined;
		} else if (command.type === "campaign.create" && recovered.result.type === "campaigns") {
			const created = recovered.result.campaigns[0];
			if (created) await this.select(created.id);
		} else if (command.type === "campaign.open" || command.type === "campaign.load") {
			await this.select(command.campaignId);
		} else if ("campaignId" in command && command.campaignId && this.campaign?.id !== command.campaignId) {
			await this.select(command.campaignId);
		}
		return recovered.result;
	}

	private async refreshContextInner(id: string): Promise<CampaignContext> {
		const response = await this.client.executeWithRevision({ type: "campaign.context", campaignId: id, audience: "gm" });
		if (response.result.type !== "context") throw new Error("Campaign context returned an unexpected result");
		this.revision = response.revision;
		this.context = response.result;
		const { campaign } = response.result;
		this.campaign = {
			id,
			name: campaign.name,
			system: campaign.system,
			systemLine: campaign.systemLine,
			...(campaign.settingId === undefined ? {} : { settingId: campaign.settingId }),
			...(campaign.activeCharacter === undefined ? {} : { activeCharacter: campaign.activeCharacter }),
		};
		return response.result;
	}

	async select(id: string): Promise<CampaignContext> {
		return this.serial(() => this.refreshContextInner(id));
	}

	async refreshPlayerView(): Promise<PlayerViewResult | undefined> {
		const campaign = this.campaign;
		if (!campaign) return undefined;
		return this.serial(async () => {
			const response = await this.client.executeWithRevision({ type: "campaign.playerView", campaignId: campaign.id }, { projection: "player" });
			if (response.revision !== undefined) this.revision = response.revision;
			if (response.result.type === "redacted") return undefined;
			if (response.result.type !== "player-view") throw new Error("Campaign player view returned an unexpected result");
			return response.result;
		});
	}

	async refreshContext(_audience: "gm" = "gm"): Promise<CampaignContext | undefined> {
		const campaign = this.campaign;
		if (!campaign) return undefined;
		return this.serial(() => this.refreshContextInner(campaign.id));
	}
}
