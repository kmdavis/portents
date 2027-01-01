import type { ResourceRecord } from "../resources/resource.ts";

import { confirmedCorrection } from "./corrections.ts";
const MAX_VISITS = 32;
const MAX_EXCERPTS = 8;

function classification(record: ResourceRecord) {
	const { kind, metadata, supersedes } = record.resource;
	if (confirmedCorrection(record.resource)) return "confirmed correction";
	if (!supersedes) return "original account";
	if (kind === "goal") return "goal, not evidence";
	switch (metadata?.certainty) {
		case "confirmed":
			return "confirmed";
		case "rumor":
			return "rumor";
		case "possibility":
			return "possibility";
		default:
			return "unclassified";
	}
}

function compare(a: ResourceRecord, b: ResourceRecord) {
	const priority = (r: ResourceRecord) => (confirmedCorrection(r.resource) ? -1 : classification(r) === "confirmed" ? 0 : 1);
	return priority(a) - priority(b) || (a.resource.id < b.resource.id ? -1 : a.resource.id > b.resource.id ? 1 : 0);
}

/** GM only. Follow explicit updates in both directions, never ordinary resource links. */
export function developments(matches: readonly ResourceRecord[], records: readonly ResourceRecord[], updateOffset?: number): string {
	const byId = new Map(records.map((record) => [record.resource.id, record]));
	const children = new Map<string, ResourceRecord[]>();
	for (const record of records) {
		const parent = record.resource.supersedes;
		if (!parent || record.origin !== "campaign") continue;
		const updates = children.get(parent) ?? [];
		updates.push(record);
		children.set(parent, updates);
	}
	for (const updates of children.values()) updates.sort(compare);
	const seen = new Set<string>();
	const related: ResourceRecord[] = [];
	const warnings = new Set<string>();
	// Exact reads reserve the first excerpts for the requested branch. Later
	// pages contain only direct updates so siblings never displace a correction.
	const exact = updateOffset === undefined ? undefined : matches[0];
	const direct = exact ? (children.get(exact.resource.id) ?? []) : [];
	const offset = updateOffset ?? 0;
	const page = direct.slice(offset, offset + MAX_EXCERPTS);
	if (offset > 0 && !page.length) return "\nNo more direct updates.\n";
	if (offset + page.length < direct.length) warnings.add(`Direct updates truncated. Read the same ID with updateOffset: ${offset + page.length}.`);
	const directOnly = offset > 0 || page.length === MAX_EXCERPTS;
	if (directOnly) related.push(...page);
	for (const match of directOnly ? [] : matches) {
		const id = match.resource.id;
		if (seen.has(id) || (!children.has(id) && !match.resource.supersedes)) continue;
		// Each record has one parent. Ascend first so a name hit on a rumor also finds its siblings.
		let root = match;
		const path = new Set<string>();
		while (root.resource.supersedes) {
			if (path.has(root.resource.id)) {
				warnings.add("Cycle in update references. Verify the source.");
				break;
			}
			if (path.size >= MAX_VISITS) {
				warnings.add("Update chain truncated.");
				break;
			}
			path.add(root.resource.id);
			const parent = byId.get(root.resource.supersedes);
			if (!parent) {
				warnings.add(`Missing source: ${root.resource.supersedes.slice(0, 160)}`);
				break;
			}
			root = parent;
		}
		const queue = [...page, root];
		for (let i = 0; i < queue.length; i++) {
			const record = queue[i]!;
			const key = record.resource.id;
			if (seen.has(key)) continue;
			if (seen.size >= MAX_VISITS) {
				warnings.add("More updates exist. Narrow the search.");
				break;
			}
			seen.add(key);
			related.push(record);
			const updates = children.get(key) ?? [];
			const available = MAX_VISITS - queue.length;
			if (updates.length > available) warnings.add("More updates exist. Narrow the search.");
			queue.push(...updates.slice(0, available));
		}
		if (seen.size >= MAX_VISITS) break;
	}
	if (!related.length) return "";
	const confirmedParents = related.flatMap((r) =>
		(classification(r) === "confirmed" || confirmedCorrection(r.resource)) && r.resource.supersedes ? [r.resource.supersedes] : [],
	);
	if (new Set(confirmedParents).size < confirmedParents.length)
		warnings.add("Multiple confirmed accounts. Check the cited sources for unresolved contradictions before deciding what still holds.");
	if (related.length > MAX_EXCERPTS) warnings.add("Excerpts truncated. Read related IDs directly.");
	const lines = ["## Campaign developments", "Only confirmed events establish changes. Rumors and possibilities do not override facts."];
	const excerpts = [...page, ...related.slice(page.length).sort(compare)].slice(0, MAX_EXCERPTS);
	for (const record of excerpts) {
		const { id, body, supersedes } = record.resource;
		const reason = confirmedCorrection(record.resource) ? ` (reason: ${String(record.resource.metadata?.reason).slice(0, 160)})` : "";
		const source = record.origin === "pack" ? `pack ${record.packId}` : "campaign";
		const excerpt = body.trim().replace(/\s+/g, " ");
		lines.push(
			`- ${classification(record)} (${source.slice(0, 120)}) ${id.slice(0, 200)}${supersedes ? ` updates ${supersedes.slice(0, 200)}` : ""}${reason} — ${excerpt.slice(0, 240)}${excerpt.length > 240 ? "…" : ""}`,
		);
	}
	return "\n" + [...lines, ...warnings].join("\n") + "\n";
}
