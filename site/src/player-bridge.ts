import type { PlayerViewResult } from "@portents/client/protocol";
import { campaignOverviewModel } from "@portents/ui";
import { CampaignOverview } from "@portents/ui/react";
import { createElement } from "react";
import { createRoot } from "react-dom/client";

/** The demo supplies its current authorized projection, or clears the overview. */
export function mountPlayerOverview(element: HTMLElement): (view?: PlayerViewResult) => void {
	const root = createRoot(element);
	return (view) => root.render(view ? createElement(CampaignOverview, { model: campaignOverviewModel(view) }) : createElement("h2", null, "No campaign"));
}
