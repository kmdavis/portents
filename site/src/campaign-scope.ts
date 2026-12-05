export interface CampaignScopeSession {
	readonly campaign: { readonly id: string } | undefined;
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
