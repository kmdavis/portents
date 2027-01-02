import { parseCommandRequest, parseCommandResponseForRequest, PROTOCOL_VERSION } from "@portents/client";
import type { CommandRequest } from "@portents/client";
import type { PendingUiAttempt, UiBridge } from "@portents/ui";

type ToolCall = (name: string, args: Record<string, unknown>) => Promise<{ structuredContent?: unknown }>;

const mutationTools = {
	"campaign.roll.resolve": "portents_player_roll_resolve",
	"campaign.roll.decline": "portents_player_roll_decline",
	"campaign.roll.acknowledge": "portents_player_roll_acknowledge",
} as const;

export function validCampaignId(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function mutation(request: CommandRequest) {
	const { command, expectedRevision, idempotencyKey } = request;
	switch (command.type) {
		case "campaign.roll.resolve":
		case "campaign.roll.decline":
		case "campaign.roll.acknowledge":
			if (expectedRevision === undefined || !idempotencyKey || !/^[A-Za-z0-9_-]{1,128}$/.test(idempotencyKey)) break;
			return { name: mutationTools[command.type], args: { campaignId: command.campaignId, requestId: command.requestId, expectedRevision, idempotencyKey } };
	}
	throw new Error("Unsupported player attempt");
}

export function createAppBridge(resourceId: string, callTool: ToolCall, storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">): UiBridge {
	const memory = new Map<string, string>();
	const key = (campaignId: string) => JSON.stringify(["portents.app.attempt.v1", resourceId, campaignId]);
	const validate = (value: PendingUiAttempt, campaignId: string): PendingUiAttempt => {
		if (value?.version !== 1 || value.resourceId !== resourceId || value.campaignId !== campaignId || !validCampaignId(campaignId))
			throw new Error("Checkpoint scope mismatch");
		const { callbackId, recovery } = value;
		if (recovery !== "active" && recovery !== "abandoned") throw new Error("Invalid recovery state");
		if (callbackId !== undefined && !(typeof callbackId === "string" && callbackId.length <= 128) && !Number.isSafeInteger(callbackId))
			throw new Error("Invalid callback ID");
		const request = parseCommandRequest(value.request);
		if (
			request.version !== PROTOCOL_VERSION ||
			request.projection !== "player" ||
			!("campaignId" in request.command) ||
			request.command.campaignId !== campaignId
		)
			throw new Error("Invalid checkpoint request");
		mutation(request);
		return { version: 1, resourceId, campaignId, request, recovery, ...(callbackId === undefined ? {} : { callbackId }) };
	};
	const decode = (raw: string | null | undefined, campaignId: string) => {
		if (raw === undefined || raw === null) return;
		if (raw.length > 4096) throw new Error("Invalid checkpoint");
		return validate(JSON.parse(raw), campaignId);
	};
	return {
		resourceId,
		async execute(input) {
			const request = parseCommandRequest(input);
			const { command } = request;
			if (request.version !== PROTOCOL_VERSION || request.projection !== "player" || !("campaignId" in command) || !validCampaignId(command.campaignId))
				throw new Error("Unsupported App request");
			const call = command.type === "campaign.playerView" ? { name: "portents_player_view", args: { campaignId: command.campaignId } } : mutation(request);
			const response = await callTool(call.name, call.args);
			return parseCommandResponseForRequest(request, response.structuredContent);
		},
		async loadAttempt(campaignId) {
			const slot = key(campaignId);
			return decode(memory.get(slot) ?? storage?.getItem(slot), campaignId);
		},
		async saveAttempt(attempt, mode) {
			const safe = validate(attempt, attempt.campaignId);
			const slot = key(safe.campaignId);
			const raw = JSON.stringify(safe);
			try {
				if (storage) {
					const saved = decode(storage.getItem(slot), safe.campaignId);
					if (saved && (saved.request.idempotencyKey !== safe.request.idempotencyKey || (saved.recovery === "abandoned" && safe.recovery === "active"))) {
						memory.delete(slot);
						return "conflict";
					}
					if (mode === "retry") {
						if (saved) return true;
					} else {
						if (!saved && safe.recovery === "abandoned") return false;
						storage.setItem(slot, raw);
						memory.delete(slot);
						return true;
					}
				}
			} catch {
				// A failed durable write still permits active recovery in this view.
			}
			if (mode === "retry") {
				// The cache holds only attempts that were never saved to storage.
				return decode(memory.get(slot), safe.campaignId)?.request.idempotencyKey === safe.request.idempotencyKey ? false : "conflict";
			}
			if (safe.recovery === "active") memory.set(slot, raw);
			return false;
		},
		async clearAttempt(campaignId, idempotencyKey) {
			// Explicit discard of an invalid checkpoint must also work.
			const slot = key(campaignId);
			if (idempotencyKey === undefined || decode(memory.get(slot), campaignId)?.request.idempotencyKey === idempotencyKey) memory.delete(slot);
			if (storage && (idempotencyKey === undefined || decode(storage.getItem(slot), campaignId)?.request.idempotencyKey === idempotencyKey)) {
				storage.removeItem(slot);
			}
		},
	};
}
