import { PROTOCOL_VERSION, parseCommandRequest, parseCommandResponseForRequest } from "@portents/client";
import type { Command, CommandRequest, CommandResponse } from "@portents/client";
import type { PendingUiAttempt, UiBridge } from "./contracts.ts";

const playerMutationTypes: Readonly<Record<string, true>> = {
	"campaign.roll.resolve": true,
	"campaign.roll.decline": true,
	"campaign.roll.acknowledge": true,
};

export type InteractionState =
	| { readonly kind: "idle"; readonly campaignId: string; readonly revision?: number }
	| {
			readonly kind: "sending" | "recovering" | "abandoning" | "unconfirmed" | "unresolved";
			readonly campaignId: string;
			readonly revision?: number;
			readonly attempt: PendingUiAttempt;
			readonly message?: string;
	  }
	| {
			readonly kind: "abandoned";
			readonly campaignId: string;
			readonly revision?: number;
			readonly attempt: PendingUiAttempt;
			readonly message: string;
			readonly reconciled: boolean;
	  }
	| { readonly kind: "invalid-attempt"; readonly campaignId: string; readonly revision?: number; readonly message: string }
	| { readonly kind: "reconciliation-required"; readonly campaignId: string; readonly revision?: number; readonly message: string }
	| { readonly kind: "unavailable"; readonly campaignId: string; readonly revision?: number; readonly message: string };
export interface PlayerInteractionSessionOptions {
	readonly bridge: UiBridge;
	readonly onState?: (state: InteractionState) => void;
	/** Resolve only after fetching and validating the current authorized player view; return its safe nonnegative revision. */
	readonly onRefresh?: (campaignId: string) => Promise<number>;
	readonly createKey?: () => string;
}

function freezeDeep<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) freezeDeep(child);
	}
	return value;
}

/** Serializes explicit player mutations and keeps the original envelope for recovery. */
export class PlayerInteractionSession {
	readonly #bridge: UiBridge;
	readonly #onState: (state: InteractionState) => void;
	readonly #onRefresh?: (campaignId: string) => Promise<number>;
	readonly #createKey: () => string;
	#state: InteractionState;
	#generation = 0;
	#inFlight?: Promise<CommandResponse>;
	#starting?: Promise<CommandResponse>;
	#checkpointSupported?: boolean;
	#restoring = false;

	constructor(options: PlayerInteractionSessionOptions, campaignId: string, revision?: number) {
		this.#bridge = options.bridge;
		this.#onState = options.onState ?? (() => undefined);
		this.#onRefresh = options.onRefresh;
		this.#createKey = options.createKey ?? (() => globalThis.crypto.randomUUID());
		this.#state = {
			kind: "idle",
			campaignId,
			...(revision !== undefined && Number.isSafeInteger(revision) && revision >= 0 ? { revision } : {}),
		};
	}
	get state(): InteractionState {
		return this.#state;
	}
	get checkpointSupported(): boolean | undefined {
		return this.#checkpointSupported;
	}

	#publish(state: InteractionState): InteractionState {
		this.#state = state;
		this.#onState(state);
		return state;
	}
	setCampaign(campaignId: string, revision?: number): void {
		if (campaignId === this.#state.campaignId) {
			if (revision !== undefined && (this.#state.revision === undefined || revision > this.#state.revision)) this.#publish({ ...this.#state, revision });
			return;
		}
		this.#generation++;
		this.#inFlight = undefined;
		this.#starting = undefined;
		this.#publish({ kind: "idle", campaignId, revision });
	}
	setRevision(revision: number): void {
		if (!Number.isSafeInteger(revision) || revision < 0) return;
		const current = this.#state;
		if (current.revision === undefined || revision > current.revision) this.#publish({ ...current, revision });
	}

	async restore(): Promise<PendingUiAttempt | undefined> {
		if (this.#inFlight || this.#starting || this.#restoring) throw new Error("Cannot restore while another session operation is in progress.");
		const current = this.#state;
		if (current.kind !== "idle" && current.kind !== "unavailable")
			throw new Error("Restore is available only before an attempt has been selected or after checkpoint loading fails.");
		const retryingUnavailable = current.kind === "unavailable";
		this.#restoring = true;
		const campaignId = current.campaignId;
		const generation = this.#generation;
		try {
			const stored = await this.#bridge.loadAttempt(campaignId);
			if (generation !== this.#generation || campaignId !== this.#state.campaignId) return;
			if (!stored) {
				if (retryingUnavailable) {
					this.#publish({
						kind: "reconciliation-required",
						campaignId,
						revision: this.#state.revision,
						message: "Checkpoint loading recovered without a saved action. Refresh the player view before making another change.",
					});
					await this.reconcile();
				}
				return;
			}
			const safe = this.#validateAttempt(stored, campaignId);
			if (!safe) {
				this.#publish({
					kind: "invalid-attempt",
					campaignId,
					revision: this.#state.revision,
					message: "Saved action is invalid or out of scope. It was not sent; discard it or refresh the player view.",
				});
				return;
			}
			this.#publish(
				safe.recovery === "active"
					? { kind: "unconfirmed", campaignId, revision: this.#state.revision, attempt: safe }
					: {
							kind: "abandoned",
							campaignId,
							revision: this.#state.revision,
							attempt: safe,
							reconciled: false,
							message: "This action may already have committed. Stopping recovery does not undo it or prove it failed.",
						},
			);
			return safe;
		} catch {
			if (generation === this.#generation && campaignId === this.#state.campaignId)
				this.#publish({ kind: "unavailable", campaignId, message: "Saved action recovery is unavailable." });
		} finally {
			this.#restoring = false;
		}
	}

	async submit(command: Command, callbackId?: string | number): Promise<CommandResponse> {
		if (this.#restoring) throw new Error("Wait for saved action restoration before submitting a new action.");
		if (this.#inFlight) return this.#inFlight;
		if (this.#starting) return this.#starting;
		const current = this.#state;
		const isAbandonedIntent = current.kind === "abandoned" && current.reconciled;
		if (current.kind !== "idle" && !isAbandonedIntent) throw new Error("Refresh and reconcile the current action before starting another.");
		const generation = this.#generation;
		const operation = (async (): Promise<CommandResponse> => {
			const revision = current.revision ?? (await this.#refreshRevision(current.campaignId));
			if (!this.#isCurrent(generation, current.campaignId)) throw new Error("Campaign changed before the action could be sent.");
			if (revision === undefined) throw new Error("Refresh the player view before starting an action; its current revision is unavailable.");
			this.setRevision(revision);
			const request = this.#makeRequest(command, current.campaignId, revision);
			const attempt = freezeDeep<PendingUiAttempt>({
				version: 1,
				resourceId: this.#bridge.resourceId,
				campaignId: current.campaignId,
				request,
				...(callbackId === undefined ? {} : { callbackId }),
				recovery: "active",
			});
			return this.#dispatch(attempt, generation);
		})();
		this.#starting = operation;
		try {
			return await operation;
		} finally {
			if (this.#starting === operation) this.#starting = undefined;
		}
	}

	async recover(): Promise<CommandResponse> {
		if (this.#inFlight) return this.#inFlight;
		if (this.#starting) return this.#starting;
		const current = this.#state;
		if (current.kind !== "unconfirmed") throw new Error("Only an unconfirmed action can be recovered.");
		const generation = this.#generation;
		const attempt = current.attempt;
		const operation = (async (): Promise<CommandResponse> => {
			const revision = await this.#refreshRevision(current.campaignId);
			if (!this.#isCurrent(generation, current.campaignId) || this.#state.kind !== "unconfirmed" || this.#state.attempt !== attempt) {
				throw new Error("Campaign or recovery state changed before the action could be recovered.");
			}
			this.setRevision(revision);
			this.#publish({
				kind: "recovering",
				campaignId: current.campaignId,
				revision: this.#state.revision,
				attempt,
				message: "Refreshing the exact pending action before recovery.",
			});
			return this.#dispatch(attempt, generation, "recovering", true);
		})();
		this.#starting = operation;
		try {
			return await operation;
		} finally {
			if (this.#starting === operation) this.#starting = undefined;
		}
	}

	async abandon(): Promise<void> {
		const current = this.#state;
		if (current.kind !== "unconfirmed" && current.kind !== "unresolved") throw new Error("There is no unresolved action to abandon.");
		const generation = this.#generation;
		const abandoned = freezeDeep<PendingUiAttempt>({ ...current.attempt, recovery: "abandoned" });
		this.#publish({
			kind: "abandoning",
			campaignId: current.campaignId,
			revision: current.revision,
			attempt: current.attempt,
			message: "Saving abandonment before recovery can continue.",
		});
		let saved = false;
		try {
			saved = (await this.#bridge.saveAttempt(abandoned)) === true;
		} catch {
			// A storage error leaves the original attempt unresolved.
		}
		if (!this.#isCurrent(generation, current.campaignId) || !this.#isAbandoning(current.attempt)) return;
		const currentRevision = this.#state.revision;
		if (!saved) {
			this.#publish({
				...current,
				revision: currentRevision,
				message: "Stopping recovery could not be saved. The action remains unresolved and may reappear when you reopen this view.",
			});
			return;
		}
		this.#publish({
			kind: "abandoned",
			campaignId: current.campaignId,
			revision: currentRevision,
			attempt: abandoned,
			reconciled: false,
			message: "This action may already have committed. Stopping recovery does not undo it or prove it failed.",
		});
		try {
			const revision = await this.#refreshRevision(current.campaignId);
			const state = this.#abandonedState(abandoned);
			if (!this.#isCurrent(generation, current.campaignId) || !state) return;
			this.setRevision(revision);
			const refreshedState = this.#abandonedState(abandoned);
			if (!refreshedState) return;
			this.#publish({ ...refreshedState, reconciled: true });
		} catch {
			/* Keep writes blocked until an explicit reconciliation succeeds. */
		}
	}

	async discard(): Promise<void> {
		const current = this.#state;
		if (current.kind !== "abandoned" && current.kind !== "invalid-attempt") throw new Error("There is no discarded action to clear.");
		const generation = this.#generation;
		const campaignId = current.campaignId;
		const revision = current.revision;
		const attempt = current.kind === "abandoned" ? current.attempt : undefined;
		await this.#bridge.clearAttempt(campaignId, attempt?.request.idempotencyKey);
		if (!this.#isCurrent(generation, campaignId) || this.#state !== current) return;
		this.#publish({
			kind: "reconciliation-required",
			campaignId,
			revision,
			message: "Checkpoint discarded. Refresh the player view before making another change.",
		});
		await this.reconcile();
	}

	async reconcile(): Promise<void> {
		const current = this.#state;
		if (current.kind !== "reconciliation-required" && current.kind !== "abandoned") throw new Error("There is no pending reconciliation.");
		const generation = this.#generation;
		const campaignId = current.campaignId;
		try {
			const revision = await this.#refreshRevision(campaignId);
			if (!this.#isCurrent(generation, campaignId) || this.#state !== current) return;
			if (current.kind === "abandoned") {
				this.setRevision(revision);
				const refreshedState = this.#abandonedState(current.attempt);
				if (!refreshedState) return;
				this.#publish({ ...refreshedState, reconciled: true });
			} else {
				this.#publish({ kind: "idle", campaignId, revision: Math.max(current.revision ?? 0, revision) });
			}
		} catch {
			if (this.#isCurrent(generation, campaignId) && this.#state === current)
				this.#publish({
					kind: "reconciliation-required",
					campaignId,
					revision: current.revision,
					message: "Player view refresh failed. Writes remain disabled until reconciliation succeeds.",
				});
		}
	}

	async #dispatch(attempt: PendingUiAttempt, generation: number, expectedKind?: "recovering", preserveOnCancel = false): Promise<CommandResponse> {
		if (this.#inFlight) return this.#inFlight;
		const operation = (async (): Promise<CommandResponse> => {
			if (!this.#isCurrent(generation, attempt.campaignId)) throw new Error("Campaign changed before the action could be sent.");
			const valid = this.#validateAttempt(attempt, attempt.campaignId);
			if (!valid) throw new Error("Action envelope is invalid or belongs to another resource.");
			if (expectedKind && (this.#state.kind !== expectedKind || this.#state.attempt !== attempt))
				throw new Error("Recovery state changed before checkpointing.");
			let saved: Awaited<ReturnType<UiBridge["saveAttempt"]>> = false;
			try {
				saved = await this.#bridge.saveAttempt(valid, expectedKind === "recovering" ? "retry" : undefined);
			} catch {
				// An unavailable checkpoint can still be recovered in memory.
			}
			const stateMatches = expectedKind
				? this.#state.kind === expectedKind && this.#state.attempt === attempt
				: this.#state.kind === "idle" || (this.#state.kind === "abandoned" && this.#state.reconciled);
			if (saved === "conflict") {
				const message = "The saved action changed or could not be verified. Reopen this view to check its recovery status.";
				if (this.#isCurrent(generation, valid.campaignId) && stateMatches)
					this.#publish({ kind: "unavailable", campaignId: valid.campaignId, revision: this.#state.revision, message });
				throw new Error(message);
			}
			this.#checkpointSupported = saved;
			if (!this.#isCurrent(generation, valid.campaignId) || !stateMatches) {
				if (!preserveOnCancel) {
					try {
						await this.#bridge.clearAttempt(valid.campaignId, valid.request.idempotencyKey);
					} catch {
						/* This new action was never dispatched. */
					}
				}
				throw new Error("Campaign or recovery state changed before the action could be sent.");
			}
			this.#publish({ kind: "sending", campaignId: valid.campaignId, revision: this.#state.revision, attempt: valid });
			try {
				const response = parseCommandResponseForRequest(valid.request, await this.#bridge.execute(valid.request));
				if (!this.#isCurrent(generation, valid.campaignId)) {
					if (!response.error)
						try {
							await this.#bridge.clearAttempt(valid.campaignId, valid.request.idempotencyKey);
						} catch {
							/* Confirmed receipt remains safe to replay. */
						}
					return response;
				}
				if (response.error) {
					this.#publish({
						kind: "unresolved",
						campaignId: valid.campaignId,
						revision: this.#state.revision,
						attempt: valid,
						message: "The action could not be confirmed. Refresh the player view and reconcile before another change.",
					});
					try {
						const revision = await this.#refreshRevision(valid.campaignId);
						if (this.#isCurrent(generation, valid.campaignId) && this.#state.kind === "unresolved" && this.#state.attempt === valid) this.setRevision(revision);
					} catch {
						/* Keep the action unresolved until an explicit refresh succeeds. */
					}
					return response;
				}
				try {
					await this.#bridge.clearAttempt(valid.campaignId, valid.request.idempotencyKey);
				} catch {
					/* The confirmed receipt remains authoritative for this mount. */
				}
				if (!this.#isCurrent(generation, valid.campaignId)) return response;
				if (response.revision !== undefined) this.setRevision(response.revision);
				if (!this.#isCurrent(generation, valid.campaignId)) return response;
				try {
					const revision = await this.#refreshRevision(valid.campaignId);
					if (this.#isCurrent(generation, valid.campaignId) && this.#state.kind === "sending" && this.#state.attempt === valid) {
						const knownRevision = this.#state.revision;
						const receiptRevision = response.revision;
						const nextRevision = Math.max(knownRevision ?? 0, receiptRevision ?? 0, revision);
						this.#publish({ kind: "idle", campaignId: valid.campaignId, revision: nextRevision });
					}
				} catch {
					if (this.#isCurrent(generation, valid.campaignId))
						this.#publish({
							kind: "reconciliation-required",
							campaignId: valid.campaignId,
							revision: this.#state.revision,
							message: "Action confirmed, but refreshing the player view failed. Writes remain disabled until reconciliation succeeds.",
						});
				}
				return response;
			} catch (error) {
				if (this.#isCurrent(generation, valid.campaignId))
					this.#publish({
						kind: "unconfirmed",
						campaignId: valid.campaignId,
						revision: this.#state.revision,
						attempt: valid,
						message: "Delivery is unconfirmed. Recover only by resending this exact action.",
					});
				throw error;
			}
		})();
		this.#inFlight = operation;
		try {
			return await operation;
		} finally {
			if (this.#inFlight === operation) this.#inFlight = undefined;
		}
	}

	#refreshRevision(campaignId: string): Promise<number> {
		if (!this.#onRefresh) throw new Error("Player-view refresh is required before retrying or enabling writes.");
		return this.#onRefresh(campaignId).then((revision) => {
			if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Player-view refresh did not return a valid current revision.");
			const knownRevision = this.#state.revision;
			if (knownRevision !== undefined && revision < knownRevision) throw new Error("Player-view refresh returned an older revision.");
			return revision;
		});
	}
	#makeRequest(command: Command, campaignId: string, revision: number): CommandRequest {
		if (!playerMutationTypes[command.type] || !("campaignId" in command) || command.campaignId !== campaignId)
			throw new Error("This operation is not available in the player interaction session.");
		const request = parseCommandRequest({
			version: PROTOCOL_VERSION,
			command: structuredClone(command),
			projection: "player",
			expectedRevision: revision,
			idempotencyKey: this.#createKey(),
		});
		return freezeDeep(request);
	}
	#validateAttempt(value: PendingUiAttempt, campaignId: string): PendingUiAttempt | undefined {
		try {
			if (
				!value ||
				value.version !== 1 ||
				value.resourceId !== this.#bridge.resourceId ||
				value.campaignId !== campaignId ||
				(value.recovery !== "active" && value.recovery !== "abandoned")
			)
				return;
			if (
				value.callbackId !== undefined &&
				typeof value.callbackId !== "string" &&
				!(typeof value.callbackId === "number" && Number.isSafeInteger(value.callbackId))
			)
				return;
			const request = parseCommandRequest(value.request);
			if (
				request.version !== PROTOCOL_VERSION ||
				request.projection !== "player" ||
				!request.idempotencyKey ||
				!Number.isSafeInteger(request.expectedRevision) ||
				(request.expectedRevision ?? -1) < 0
			)
				return;
			if (!playerMutationTypes[request.command.type] || !("campaignId" in request.command) || request.command.campaignId !== campaignId) return;
			return freezeDeep({ ...value, request: freezeDeep(structuredClone(request)) });
		} catch {
			return;
		}
	}
	#isAbandoning(attempt: PendingUiAttempt): boolean {
		const state: InteractionState = this.#state;
		return state.kind === "abandoning" && state.attempt === attempt;
	}
	#abandonedState(attempt: PendingUiAttempt): Extract<InteractionState, { readonly kind: "abandoned" }> | undefined {
		const state: InteractionState = this.#state;
		return state.kind === "abandoned" && state.attempt === attempt ? state : undefined;
	}
	#isCurrent(generation: number, campaignId: string): boolean {
		return generation === this.#generation && this.#state.campaignId === campaignId;
	}
}
