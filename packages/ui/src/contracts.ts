import type { CommandRequest, CommandResponse } from "@portents/client";

export interface MountedComponent<T> {
	update(model: T): void;
	destroy(): void;
}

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
	saveAttempt(attempt: PendingUiAttempt): Promise<boolean>;
	clearAttempt(campaignId: string, idempotencyKey?: string): Promise<void>;
}
