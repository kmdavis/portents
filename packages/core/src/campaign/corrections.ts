import type { ResourceDocument, ResourceRecord } from "../resources/resource.ts";
import type { Scalar } from "../sheets/frontmatter.ts";

function text(value: unknown): value is string {
	return typeof value === "string" && !!value.trim() && value.length <= 500;
}

export function confirmedCorrection(r: ResourceDocument): boolean {
	return r.kind === "correction" && !!r.supersedes && r.metadata?.certainty === "confirmed" && text(r.metadata.reason) && !!r.body.trim();
}

// Capture only direct dependencies at the time of the correction. A later edit
// that unlinks a goal must not silently acknowledge it or erase the audit trail.
export function affectedRecords(source: string, records: readonly ResourceRecord[], clocks: Record<string, Scalar>): string[] {
	const targets = new Set<string>();
	for (const { origin, resource } of records) {
		if (origin !== "campaign" || resource.id === source || resource.kind === "correction-review" || resource.kind === "correction") continue;
		if (resource.links?.includes(source)) targets.add(resource.id);
	}
	for (const [name, link] of Object.entries(clocks)) if (link === source) targets.add("clock:" + name);
	return [...targets].sort();
}

function targets(r: ResourceDocument) {
	const affected = r.metadata?.affected;
	return Array.isArray(affected) ? affected.filter(text) : [];
}

function reviewKey(id: string, target: string) {
	return JSON.stringify([id, target]);
}

function reviews(records: readonly ResourceRecord[]) {
	const reviewed = new Map<string, ResourceDocument>();
	for (const { resource: r, origin } of records) {
		const m = r.metadata;
		if (
			origin === "campaign" &&
			r.kind === "correction-review" &&
			text(m?.correctionId) &&
			text(m?.target) &&
			(m.verdict === "valid" || m.verdict === "revised") &&
			r.body.trim()
		)
			reviewed.set(reviewKey(m.correctionId, m.target), r);
	}
	return reviewed;
}

export function validReview(r: ResourceDocument, records: readonly ResourceRecord[]): boolean {
	const m = r.metadata;
	if (!text(m?.correctionId) || !text(m.target) || !["valid", "revised"].some((v) => v === m.verdict) || !r.body.trim() || r.supersedes) return false;
	const correction = records.find(({ resource }) => resource.id === m.correctionId)?.resource;
	return (
		!!correction && confirmedCorrection(correction) && targets(correction).includes(m.target) && !reviews(records).has(reviewKey(m.correctionId, m.target))
	);
}

export function correctionSummary(records: readonly ResourceRecord[]): string {
	const reviewed = reviews(records);
	const pending: string[] = [];
	for (const { resource: r, origin } of records) {
		if (origin !== "campaign" || !confirmedCorrection(r)) continue;
		const remaining = targets(r).filter((target) => !reviewed.has(reviewKey(r.id, target)));
		if (remaining.length) pending.push(`Recall ${r.id} — ${remaining.length} pending: ${remaining.slice(0, 3).join(", ")}`);
	}
	if (!pending.length) return "";
	return [
		"## Corrections needing review",
		...pending.sort().slice(0, 3),
		...(pending.length > 3 ? ['More corrections. Page recall by kind "correction".'] : []),
	].join("\n");
}

export function reviewPage(r: ResourceDocument, records: readonly ResourceRecord[], offset: number): string {
	if (!confirmedCorrection(r)) return "";
	const reviewed = reviews(records);
	const ids = new Set(records.map(({ resource }) => resource.id));
	const all = targets(r);
	const lines = ["## Linked records for review"];
	for (const target of all.slice(offset, offset + 8)) {
		const review = reviewed.get(reviewKey(r.id, target));
		const missing = !target.startsWith("clock:") && !ids.has(target);
		lines.push(`- ${target}${missing ? " (missing)" : ""} — ${review ? `${review.metadata?.verdict} (${review.id})` : "pending"}`);
	}
	if (offset + 8 < all.length) lines.push(`Read the same correction with reviewOffset: ${offset + 8}`);
	return "\n" + lines.join("\n") + "\n";
}
