import { PlayerInteractionSession } from "../../../packages/ui/src/interaction.ts";
import type { InteractionState } from "../../../packages/ui/src/interaction.ts";
import type { UiBridge } from "../../../packages/ui/src/contracts.ts";
import type { CommandResponse } from "../../../packages/client/src/protocol.ts";
import { createSyntheticCampaignState, validateStatusDraft } from "./model.ts";
import type { RendererId, RollPanelModel, SyntheticCampaignState, ThemePreset, ViewportPreset } from "./model.ts";

export interface RendererExperimentControllerOptions {
	readonly bridge: UiBridge;
	readonly campaignId?: string;
	readonly revision?: number;
}

/** Owns the synthetic scenario; renderer changes only alter presentation. */
export class RendererExperimentController {
	readonly #bridge: UiBridge;
	readonly #listeners = new Set<(model: RollPanelModel) => void>();
	#campaign = createSyntheticCampaignState();
	#scenarioGeneration = 0;
	#renderer: RendererId = "portents-react-dom";
	#theme: ThemePreset = "system";
	#viewport: ViewportPreset = "fluid";
	#draft: Record<string, string> = {};
	#errors: Record<string, string> = {};
	#rollOutcome: "pending" | "resolved" | "declined" | "acknowledged" = "pending";
	#rollState: InteractionState;
	#session: PlayerInteractionSession;
	#notice?: string;
	#rollAction?: { readonly type: string; readonly promise: Promise<CommandResponse | undefined> };
	#recovering?: Promise<void>;
	#disposed = false;
	#model: RollPanelModel;

	constructor(options: RendererExperimentControllerOptions) {
		if (!options.bridge.resourceId.startsWith("synthetic://renderer-feasibility/"))
			throw new Error("Renderer feasibility accepts only its synthetic bridge scope; production command authority is intentionally unavailable.");
		this.#bridge = options.bridge;
		if (options.campaignId) this.#campaign.campaignId = options.campaignId;
		if (options.revision !== undefined) this.#campaign.revision = options.revision;
		this.#rollState = { kind: "idle", campaignId: this.#campaign.campaignId, revision: this.#campaign.revision };
		this.#session = this.#createSession();
		this.#model = this.#snapshot();
	}
	get model(): RollPanelModel { return this.#model; }
	subscribe(listener: (model: RollPanelModel) => void): () => void {
		if (this.#disposed) throw new Error("Controller has been disposed.");
		this.#listeners.add(listener);
		listener(this.#model);
		return () => this.#listeners.delete(listener);
	}
	setRenderer(renderer: RendererId): void { this.#renderer = renderer; this.#publish(); }
	setTheme(theme: ThemePreset): void { this.#theme = theme; this.#publish(); }
	setViewport(viewport: ViewportPreset): void { this.#viewport = viewport; this.#publish(); }
	setStatusDraft(field: string, value: string): void {
		if (!(field in this.#campaign.status)) return;
		this.#draft[field] = value;
		delete this.#errors[field];
		this.#publish();
	}
	async submitStatusEdit(): Promise<void> {
		const errors = validateStatusDraft(this.#draft);
		this.#errors = { ...errors };
		if (Object.keys(errors).length) { this.#notice = "Correct the highlighted status values."; this.#publish(); return; }
		if (!Object.keys(this.#draft).length) { this.#notice = "Change a status value before saving."; this.#publish(); return; }
		Object.assign(this.#campaign.status, this.#draft);
		this.#draft = {};
		this.#campaign.revision++;
		this.#session.setRevision(this.#campaign.revision);
		this.#notice = "Synthetic status edit saved. No campaign authority or server was used.";
		this.#publish();
	}
	async resolveRoll(): Promise<CommandResponse | undefined> {
		return this.#runRollAction("campaign.roll.resolve", "resolved");
	}
	async declineRoll(): Promise<CommandResponse | undefined> {
		return this.#runRollAction("campaign.roll.decline", "declined");
	}
	async acknowledgeRoll(): Promise<CommandResponse | undefined> {
		if (this.#rollOutcome !== "resolved") throw new Error("Only a completed roll can be acknowledged.");
		return this.#runRollAction("campaign.roll.acknowledge", "acknowledged");
	}
	async #runRollAction(type: "campaign.roll.resolve" | "campaign.roll.decline" | "campaign.roll.acknowledge", outcome: "resolved" | "declined" | "acknowledged"): Promise<CommandResponse | undefined> {
		if (this.#rollAction) return this.#rollAction.type === type ? this.#rollAction.promise : undefined;
		if (this.#rollState.kind === "sending" || this.#rollState.kind === "recovering" || this.#rollState.kind === "abandoning") return undefined;
		const generation = this.#scenarioGeneration;
		const operation = this.#performRollAction(type, outcome, generation);
		this.#rollAction = { type, promise: operation };
		try { return await operation; }
		finally { if (this.#rollAction?.promise === operation) this.#rollAction = undefined; }
	}
	async #performRollAction(type: "campaign.roll.resolve" | "campaign.roll.decline" | "campaign.roll.acknowledge", outcome: "resolved" | "declined" | "acknowledged", generation: number): Promise<CommandResponse | undefined> {
		this.#notice = undefined;
		this.#publish();
		try {
			const response = await this.#session.submit({ type, campaignId: this.#campaign.campaignId, requestId: this.#campaign.roll.requestId });
			if (generation !== this.#scenarioGeneration || this.#disposed) return response;
			if (!response.error) {
				this.#rollOutcome = outcome;
				const total = response.result?.type === "roll" ? response.result.totals[0] : undefined;
				if (total !== undefined) this.#campaign.history.push({ expression: this.#campaign.roll.expression, total });
				this.#publish();
			}
			return response;
		} catch (error) {
			if (generation !== this.#scenarioGeneration || this.#disposed) return;
			this.#notice = error instanceof Error ? error.message : "Delivery is unconfirmed.";
			this.#publish();
			return undefined;
		}
	}
	async recover(): Promise<void> {
		if (this.#recovering) return this.#recovering;
		const active = this.#rollAction?.promise;
		const operation = (async () => {
			if (active) { try { await active; } catch { /* The attempt state is published before dispatch unwinds. */ } }
			return this.#recoverRoll();
		})();
		this.#recovering = operation;
		try { await operation; }
		finally { if (this.#recovering === operation) this.#recovering = undefined; }
	}
	async #recoverRoll(): Promise<void> {
		const generation = this.#scenarioGeneration;
		const state = this.#session.state;
		if (state.kind !== "unconfirmed") return;
		const command = state.attempt.request.command;
		try {
			const response = await this.#session.recover();
			if (generation !== this.#scenarioGeneration || this.#disposed || response.error) return;
			this.#notice = undefined;
			if (command.type === "campaign.roll.resolve") {
				this.#rollOutcome = "resolved";
				const total = response.result?.type === "roll" ? response.result.totals[0] : undefined;
				if (total !== undefined) this.#campaign.history.push({ expression: this.#campaign.roll.expression, total });
			} else if (command.type === "campaign.roll.decline") this.#rollOutcome = "declined";
			else if (command.type === "campaign.roll.acknowledge") this.#rollOutcome = "acknowledged";
			this.#publish();
		} catch (error) {
			if (generation !== this.#scenarioGeneration || this.#disposed) return;
			this.#notice = error instanceof Error ? error.message : "Recovery is unresolved.";
			this.#publish();
		}
	}
	resetScenario(): void {
		const oldCampaignId = this.#campaign.campaignId;
		this.#scenarioGeneration++;
		this.#campaign = createSyntheticCampaignState();
		this.#rollOutcome = "pending";
		this.#campaign.campaignId = `synthetic-campaign-${this.#scenarioGeneration + 1}`;
		void this.#bridge.clearAttempt(oldCampaignId).catch(() => undefined);
		this.#draft = {}; this.#errors = {}; this.#notice = undefined;
		this.#session.setCampaign(this.#campaign.campaignId, this.#campaign.revision);
		this.#publish();
	}
	dispose(): void { this.#disposed = true; this.#listeners.clear(); }

	#createSession(): PlayerInteractionSession {
		return new PlayerInteractionSession({
			bridge: this.#bridge,
			onState: (state) => {
				this.#rollState = state;
				if (state.revision !== undefined && state.revision > this.#campaign.revision) this.#campaign.revision = state.revision;
				this.#publish();
			},
			onRefresh: async () => this.#campaign.revision,
			createKey: () => `experiment_${crypto.randomUUID()}`,
		}, this.#campaign.campaignId, this.#campaign.revision);
	}
	#snapshot(): RollPanelModel {
		return Object.freeze({ renderer: this.#renderer, theme: this.#theme, viewport: this.#viewport,
			campaignId: this.#campaign.campaignId, revision: this.#campaign.revision, roll: this.#campaign.roll,
			rollOutcome: this.#rollOutcome, status: Object.freeze({ ...this.#campaign.status }), statusDraft: Object.freeze({ ...this.#draft }),
			statusErrors: Object.freeze({ ...this.#errors }), rollState: this.#rollState,
			checkpointSupported: this.#session?.checkpointSupported, history: Object.freeze([...this.#campaign.history]), notice: this.#notice });
	}
	#publish(): void {
		if (this.#disposed) return;
		this.#model = this.#snapshot();
		for (const listener of this.#listeners) listener(this.#model);
	}
}

export type { RendererId, RollPanelModel, SyntheticCampaignState, ThemePreset, ViewportPreset };
export type RendererStatusState = InteractionState;
