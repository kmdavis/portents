import type { PlayerViewResult, PlayerViewRoll } from "@portents/client/protocol";

type RollRecoveryOutcome = { kind: "unavailable" } | { kind: "clear" } | { kind: "recovered"; message: string };

export async function checkRollRecovery(options: {
	readonly read: () => Promise<PlayerViewResult | undefined>;
	readonly isCurrent: () => boolean;
	readonly choose: (roll: PlayerViewRoll) => Promise<string>;
	readonly finish: (roll: PlayerViewRoll, rollDice: boolean) => Promise<string>;
}): Promise<RollRecoveryOutcome> {
	const view = await options.read();
	if (!view || !options.isCurrent()) return { kind: "unavailable" };
	const roll = view.rolls.find(({ status }) => status !== "acknowledged");
	if (!roll) return { kind: "clear" };

	const choice = roll.status === "pending" ? await options.choose(roll) : "roll";
	if (choice === "unavailable" || !options.isCurrent()) return { kind: "unavailable" };
	const message = await options.finish(roll, choice === "roll");
	return options.isCurrent() ? { kind: "recovered", message } : { kind: "unavailable" };
}

export function completeCampaignStartup(
	outcome: RollRecoveryOutcome,
	actions: { readonly pause: () => void; readonly showRecovered: (message: string) => void; readonly greet: () => void },
): void {
	switch (outcome.kind) {
		case "unavailable":
			actions.pause();
			break;
		case "recovered":
			actions.showRecovered(outcome.message);
			break;
		case "clear":
			actions.greet();
	}
}
