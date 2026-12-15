import type { CommandRequest, CommandResponse } from "../../../packages/client/src/protocol.ts";
import type { PendingUiAttempt, UiBridge } from "../../../packages/ui/src/contracts.ts";

export type DeliveryMode = "normal" | "precommit-loss" | "lost-reply-after-commit" | "delayed-response";
export class SyntheticBridge implements UiBridge {
	readonly resourceId = "synthetic://renderer-feasibility/web";
	mode: DeliveryMode = "normal";
	revision = 7;
	readonly attempts = new Map<string, PendingUiAttempt>();
	readonly receipts = new Map<string, CommandResponse>();
	readonly sentRequests: CommandRequest[] = [];
	#releaseDelayed?: () => void;
	#delayedResponse = Promise.withResolvers<void>();
	releaseDelayedResponse(): void { this.#releaseDelayed?.(); this.#releaseDelayed = undefined; }
	async execute(request: CommandRequest): Promise<CommandResponse> {
		this.sentRequests.push(structuredClone(request));
		const key = request.idempotencyKey!;
		const prior = this.receipts.get(key);
		if (prior) return structuredClone(prior);
		const mode = this.mode;
		this.mode = "normal";
		if (mode === "precommit-loss") throw new Error("Synthetic transport lost before commit.");
		if (mode === "delayed-response") {
			this.#delayedResponse = Promise.withResolvers<void>();
			this.#releaseDelayed = this.#delayedResponse.resolve;
			await this.#delayedResponse.promise;
		}
		const command = request.command;
		if (command.type !== "campaign.roll.resolve" && command.type !== "campaign.roll.decline" && command.type !== "campaign.roll.acknowledge")
			return { version: request.version, error: { code: "INVALID_INPUT", message: "Unsupported synthetic action." } };
		const receipt: CommandResponse = {
			version: request.version,
			result: command.type === "campaign.roll.resolve"
					? { type: "roll", lines: ["Synthetic d20 result: 17 + 3 = 20"], totals: [20], ledger: [{ id: "r-1", kind: "roll" }] }
				: { type: "empty" },
			revision: ++this.revision,
		};
		this.receipts.set(key, receipt);
		if (mode === "lost-reply-after-commit") throw new Error("Synthetic response lost after commit.");
		return structuredClone(receipt);
	}
	async loadAttempt(campaignId: string): Promise<PendingUiAttempt | undefined> {
		const attempt = this.attempts.get(campaignId);
		return attempt ? structuredClone(attempt) : undefined;
	}
	async saveAttempt(attempt: PendingUiAttempt): Promise<boolean> { this.attempts.set(attempt.campaignId, structuredClone(attempt)); return true; }
	async clearAttempt(campaignId: string, idempotencyKey?: string): Promise<void> {
		const current = this.attempts.get(campaignId);
		if (current && (!idempotencyKey || current.request.idempotencyKey === idempotencyKey)) this.attempts.delete(campaignId);
	}
}
