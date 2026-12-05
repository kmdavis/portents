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
