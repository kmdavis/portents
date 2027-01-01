import { isCampaignRetryKey } from "../ports/transaction.ts";
import type { Frontmatter } from "../sheets/frontmatter.ts";

export interface Encounter extends Frontmatter {
	round: number;
	actor: string;
	initiative: string[];
	phase: "decision" | "rolled" | "applying" | "applied" | "retired";
	next: string;
}

function text(value: unknown): value is string {
	return typeof value === "string" && !!value.trim() && value.length <= 500;
}

/** Rules-neutral checkpoint. A request or ledger ID locates evidence, never a new roll. */
export function isEncounter(data: Frontmatter | undefined): data is Encounter {
	if (!data || typeof data.round !== "number" || !Number.isSafeInteger(data.round) || data.round < 1) return false;
	const order = data.initiative;
	if (
		!Array.isArray(order) ||
		order.length > 100 ||
		!order.every(text) ||
		new Set(order).size !== order.length ||
		!text(data.actor) ||
		!order.includes(data.actor)
	)
		return false;
	return (
		["decision", "rolled", "applying", "applied", "retired"].some((p) => p === data.phase) &&
		[data.next, data.combatants, data.effects, data.terrain].every(text) &&
		(data.requestId === undefined || (text(data.requestId) && /^[A-Za-z0-9_-]{1,128}$/.test(data.requestId))) &&
		(data.ledgerId === undefined || text(data.ledgerId)) &&
		(data.phase !== "rolled" || !!(data.requestId || data.ledgerId)) &&
		(data.phase !== "applying" ||
			(isCampaignRetryKey(data.retryKey) &&
				typeof data.expectedRevision === "number" &&
				Number.isSafeInteger(data.expectedRevision) &&
				data.expectedRevision >= 0 &&
				text(data.change)))
	);
}
