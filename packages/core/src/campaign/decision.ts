import type { ResourceDocument } from "../resources/resource.ts";
import type { Frontmatter } from "../sheets/frontmatter.ts";

import { isCampaignRetryKey } from "../ports/transaction.ts";

const transitions = {
	awaiting: ["awaiting", "agreed", "declined"],
	agreed: ["agreed", "applying", "completed"],
	applying: ["agreed", "completed"],
	completed: [],
	declined: [],
	archived: [],
} as const;

interface Decision extends Frontmatter {
	state: keyof typeof transitions;
	terms: string;
}

function text(value: unknown): value is string {
	return typeof value === "string" && !!value.trim() && value.length <= 500;
}

export function isDecision(data: Frontmatter | undefined): data is Decision {
	if (!data || typeof data.state !== "string" || !Object.hasOwn(transitions, data.state) || !text(data.terms)) return false;
	if (data.state === "completed" || data.state === "declined" || data.state === "archived") {
		if (!text(data.outcome)) return false;
	} else if (!text(data.next)) return false;
	if (data.state !== "awaiting" && data.state !== "declined" && data.state !== "archived" && !text(data.consent)) return false;
	if (data.state !== "applying") return data.retryKey === undefined && data.expectedRevision === undefined && data.patch === undefined;
	return (
		isCampaignRetryKey(data.retryKey) &&
		typeof data.expectedRevision === "number" &&
		Number.isSafeInteger(data.expectedRevision) &&
		data.expectedRevision >= 0 &&
		text(data.character) &&
		text(data.before) &&
		!!data.patch &&
		typeof data.patch === "object" &&
		!Array.isArray(data.patch) &&
		Object.keys(data.patch).length > 0 &&
		Object.values(data.patch).every(text)
	);
}

export function decisionProblem(prior: ResourceDocument | undefined, resource: ResourceDocument): string | undefined {
	const m = resource.metadata;
	if (!isDecision(m)) return "Supply decision terms, state, next choice or outcome, consent for accepted terms and exact patch evidence when applying";
	if (!prior)
		return m.state === "awaiting" && m.receipt === undefined && m.recoveryReason === undefined
			? undefined
			: "Start with an unanswered decision without a receipt";
	if (m.state === "archived")
		return !isDecision(prior.metadata) && m.receipt === undefined && m.consent === undefined ? undefined : "Archive only incomplete legacy decisions";
	const old = prior.metadata;
	if (!isDecision(old) || !transitions[old.state].some((state) => state === m.state)) return "Invalid decision transition. Clarify before proceeding";
	if (old.terms !== m.terms || (old.state !== "awaiting" && old.consent !== m.consent))
		return "Preserve agreed terms and consent. Use a new decision for a different offer";
	if (m.recoveryReason !== undefined) {
		if (old.state !== "applying" || m.state !== "agreed" || !text(m.recoveryReason) || /[\r\n]/.test(m.recoveryReason) || m.receipt !== old.receipt)
			return "Recover only an uncommitted attempt with a single-line reason";
	} else if (m.receipt !== (old.state === "applying" ? old.retryKey : old.receipt))
		return "Preserve verified receipts and confirm the original attempt before moving on";
	return undefined;
}
