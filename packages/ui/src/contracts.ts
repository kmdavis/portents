import type { CommandRequest, CommandResponse } from "@portents/client";

export interface PendingUiAttempt {
	readonly version: 1;
	readonly resourceId: string;
	readonly campaignId: string;
	readonly request: CommandRequest;
	readonly callbackId?: string | number;
	readonly recovery: "active" | "abandoned";
}

export interface UiBridge {
	readonly resourceId: string;
	execute(request: CommandRequest): Promise<CommandResponse>;
	loadAttempt(campaignId: string): Promise<PendingUiAttempt | undefined>;
	/** Returns true for a durable save, false for memory-only recovery, or "conflict" when the saved attempt makes this write stale. */
	saveAttempt(attempt: PendingUiAttempt): Promise<boolean | "conflict">;
	clearAttempt(campaignId: string, idempotencyKey?: string): Promise<void>;
}
