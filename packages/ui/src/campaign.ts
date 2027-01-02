import type { PlayerViewResult } from "@portents/client/protocol";

export interface CampaignChoice {
	readonly id: string;
	readonly name: string;
	readonly system?: string;
}

export type CampaignPickerState = { readonly kind: "loading" | "empty" | "error" } | { readonly kind: "ready"; readonly choices: readonly CampaignChoice[] };

export interface CampaignOverviewModel {
	readonly name: string;
	readonly system: string;
	readonly scene?: { readonly summary: string; readonly location?: string };
	readonly resources: readonly { readonly id: string; readonly kind: string; readonly name: string }[];
}

/** Views consume the server's projection. Resource summaries carry no references to fetch. */
export function campaignOverviewModel(view: PlayerViewResult): CampaignOverviewModel {
	return {
		name: view.campaign.name,
		system: view.campaign.system,
		...(view.scene ? { scene: { summary: view.scene.summary, ...(view.scene.location ? { location: view.scene.location } : {}) } } : {}),
		resources: view.resources.map(({ id, kind, name }) => ({ id, kind, name })),
	};
}

export function campaignChoiceLabel(choice: CampaignChoice, choices: readonly CampaignChoice[]): string {
	const label = [choice.name, choice.system].filter(Boolean).join(" · ");
	return choices.some((peer) => peer.id !== choice.id && peer.name === choice.name && (peer.system ?? "") === (choice.system ?? ""))
		? `${label} · ${choice.id}`
		: label;
}
