import type { ResourceDocument } from "../resources/resource.ts";
import type { Frontmatter, Scalar } from "../sheets/frontmatter.ts";

const origins = ["commitment", "aspiration", "plan"] as const;
export const GOAL_STATES = ["active", "paused", "resolved", "abandoned"] as const;

interface Goal extends Frontmatter {
	origin: (typeof origins)[number];
	state: (typeof GOAL_STATES)[number];
	progress: string;
	nextQuestion: string;
}

function text(value: unknown): value is string {
	return typeof value === "string" && !!value.trim() && value.length <= 500;
}

export function isGoal(data: Frontmatter | undefined): data is Goal {
	if (!data) return false;
	return (
		origins.some((v) => v === data.origin) &&
		GOAL_STATES.some((v) => v === data.state) &&
		text(data.progress) &&
		text(data.nextQuestion) &&
		(data.targetLevel === undefined || (typeof data.targetLevel === "number" && Number.isSafeInteger(data.targetLevel) && data.targetLevel > 0)) &&
		(data.milestone === undefined || text(data.milestone)) &&
		(data.journalId === undefined || (typeof data.journalId === "string" && /^j-[1-9]\d*$/.test(data.journalId)))
	);
}

// No averaging, and no assumption that the selected sheet represents the party.
export function partyLevel(statuses: readonly Record<string, Scalar>[]): number | undefined {
	let level: number | undefined;
	for (const status of statuses) {
		const keys = Object.keys(status).filter((k) => k.toLowerCase() === "level");
		if (keys.length !== 1) return undefined;
		const raw = status[keys[0]!];
		if (!/^[1-9]\d*$/.test(String(raw)) || !Number.isSafeInteger(Number(raw))) return undefined;
		if (level !== undefined && level !== Number(raw)) return undefined;
		level = Number(raw);
	}
	return level;
}

export function activeGoals(resources: readonly ResourceDocument[], level: number | undefined): string {
	const active = resources.flatMap(({ id, name, kind, metadata }) =>
		kind === "goal" && isGoal(metadata) && metadata.state === "active" ? [{ id, name, data: metadata }] : [],
	);
	if (!active.length) return "";
	function urgency(goal: Goal) {
		if (level === undefined || typeof goal.targetLevel !== "number") return 1;
		return goal.targetLevel <= level + 1 ? 0 : 2;
	}
	active.sort(
		(a, b) =>
			origins.indexOf(a.data.origin) - origins.indexOf(b.data.origin) ||
			urgency(a.data) - urgency(b.data) ||
			(level === undefined ? 0 : Math.abs(Number(a.data.targetLevel ?? level) - level) - Math.abs(Number(b.data.targetLevel ?? level) - level)) ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	);
	const lines = ["## Active goals"];
	if (active.some(({ data }) => data.targetLevel !== undefined))
		lines.push(level === undefined ? "Party level unclear. Confirm before judging timing." : `Party level ${level}`);
	const visible = active.slice(0, 3);
	const opportunity = active.find(({ data }) => data.origin === "aspiration" && urgency(data) === 0);
	if (opportunity && !visible.includes(opportunity)) visible[2] = opportunity;
	for (const { id, name, data } of visible) {
		const label =
			data.origin === "plan"
				? "tentative GM plan, unconfirmed"
				: data.origin === "aspiration" && urgency(data) === 0
					? "aspiration, opportunity only"
					: data.origin;
		const target = [data.targetLevel ? `level ${data.targetLevel}` : "", data.milestone].filter(Boolean).join(", ");
		lines.push(
			`- ${label} — ${name}${target ? ` (${target.slice(0, 100)})` : ""} [${id}] — ${data.progress.slice(0, 100)} · ${data.nextQuestion.slice(0, 100)}`,
		);
	}
	if (active.length > 3)
		lines.push(`+${active.length - 3} more active. Recall kind "goal" with goalState "active". Follow nextOffset using offset until the list ends.`);
	return lines.join("\n");
}
