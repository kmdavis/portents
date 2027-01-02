import type { PlayerViewResult } from "@portents/client/protocol";

export interface CampaignScopeSession {
	readonly campaign: { readonly id: string } | undefined;
}
export class CampaignSelectionLock {
	#locked = false;

	get locked(): boolean {
		return this.#locked;
	}

	acquire(): boolean {
		if (this.#locked) return false;
		this.#locked = true;
		return true;
	}

	release(): void {
		this.#locked = false;
	}
}

export function isCurrentCampaignScope<Session extends CampaignScopeSession>(
	currentSession: Session | undefined,
	activeSession: Session,
	currentGeneration: number,
	generation: number,
	campaignId: string | undefined,
): boolean {
	return currentSession === activeSession && currentGeneration === generation && activeSession.campaign?.id === campaignId;
}

/** Publish a projection only while the read still belongs to the current campaign. */
export async function refreshPlayerProjection(
	read: () => Promise<PlayerViewResult | undefined>,
	isCurrent: () => boolean,
	render: (view?: PlayerViewResult) => void,
): Promise<PlayerViewResult | undefined> {
	let view: PlayerViewResult | undefined;
	try {
		view = await read();
	} catch {
		// Both a denied projection and a failed read clear the current view.
	}
	if (!isCurrent()) return;
	render(view);
	return view;
}
