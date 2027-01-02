import type { PlayerViewResult } from "@portents/client/protocol";
import { campaignOverviewModel, type CampaignPickerState } from "@portents/ui";
import { CampaignOverview, CampaignPicker } from "@portents/ui/react";
import { createElement } from "react";
import { createRoot } from "react-dom/client";

export function mountCampaignPicker(element: HTMLElement, onChoose: (id: string) => void, onRetry: () => void) {
	const root = createRoot(element);
	return (state: CampaignPickerState, selectedId: string | undefined, disabled: boolean) => {
		root.render(createElement(CampaignPicker, { state, ...(selectedId ? { selectedId } : {}), disabled, onChoose, onRetry }));
	};
}

/** The demo supplies its current authorized projection, or clears the overview. */
export function mountPlayerOverview(element: HTMLElement): (view?: PlayerViewResult) => void {
	const root = createRoot(element);
	return (view) => root.render(view ? createElement(CampaignOverview, { model: campaignOverviewModel(view) }) : createElement("h2", null, "No campaign"));
}
