import type { InteractionState } from "../../../packages/ui/src/interaction.ts";

export type RendererId = "portents-react-dom" | "openai-apps-sdk-ui" | "neutral-react";
export type ThemePreset = "system" | "light" | "dark" | "contrast";

export type ViewportPreset = "fluid" | "320" | "768" | "1280";

export interface SyntheticCampaignState {
	campaignId: string;
	revision: number;
	status: Record<string, string>;
	roll: { readonly requestId: string; readonly expression: string; readonly reason: string; readonly dc?: number };
	readonly history: Array<{ expression: string; total: number }>;
}

export interface RollPanelModel {
	readonly renderer: RendererId;
	readonly theme: ThemePreset;
	readonly viewport: ViewportPreset;
	readonly campaignId: string;
	readonly revision: number;
	readonly roll: SyntheticCampaignState["roll"];
	readonly rollOutcome: "pending" | "resolved" | "declined" | "acknowledged";
	readonly status: Readonly<Record<string, string>>;
	readonly statusDraft: Readonly<Record<string, string>>;
	readonly statusErrors: Readonly<Record<string, string>>;
	readonly rollState: InteractionState;
	readonly checkpointSupported?: boolean;
	readonly history: readonly { expression: string; total: number }[];
	readonly notice?: string;
}

export function createSyntheticCampaignState(): SyntheticCampaignState {
	return {
		campaignId: "synthetic-campaign-1",
		revision: 7,
		status: { HP: "12", Stress: "2" },
		roll: { requestId: "roll_request_1", expression: "1d20+3", reason: "Test the renderer recovery flow", dc: 14 },
		history: [],
	};
}

export function validateStatusDraft(draft: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
	const errors: Record<string, string> = {};
	for (const [key, value] of Object.entries(draft)) {
		if (!key.trim()) errors[key] = "Enter a status name.";
		else if (key.trim().length > 40) errors[key] = "Status names must be 40 characters or fewer.";
		else if (!value.trim()) errors[key] = "Enter a status value.";
		else if (value.trim().length > 80) errors[key] = "Status values must be 80 characters or fewer.";
	}
	return errors;
}
