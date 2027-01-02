import { parseCommandRequest, parseCommandResponseForRequest, PROTOCOL_VERSION } from "@portents/client";

export type DiceExperimentState = { readonly expression: string } & (
	| { readonly kind: "ready" | "invalid" | "rolling" | "unknown" }
	| { readonly kind: "result"; readonly rolledExpression: string; readonly lines: readonly string[] }
);

/** Campaign-free rolls have no saved attempt. A second submission is a new experiment. */
export class DiceExperiment {
	readonly #execute: (expression: string) => Promise<unknown>;
	readonly #onState: (state: DiceExperimentState) => void;
	#state: DiceExperimentState = { kind: "ready", expression: "" };

	constructor(execute: (expression: string) => Promise<unknown>, onState: (state: DiceExperimentState) => void) {
		this.#execute = execute;
		this.#onState = onState;
	}

	get state(): DiceExperimentState {
		return this.#state;
	}

	#publish(state: DiceExperimentState): void {
		this.#state = state;
		this.#onState(state);
	}

	setExpression(expression: string): void {
		if (this.#state.kind === "rolling") return;
		this.#publish(this.#state.kind === "invalid" ? { kind: "ready", expression } : { ...this.#state, expression });
	}

	async roll(): Promise<void> {
		if (this.#state.kind === "rolling") return;
		const expression = this.#state.expression.trim();
		const request = { version: PROTOCOL_VERSION, command: { type: "dice.roll", expression } } as const;
		try {
			parseCommandRequest(request);
		} catch {
			this.#publish({ kind: "invalid", expression });
			return;
		}
		this.#publish({ kind: "rolling", expression });
		try {
			const response = parseCommandResponseForRequest(request, await this.#execute(expression));
			if (response.result?.type !== "roll" || response.revision !== undefined) throw new Error("Unexpected unrecorded result");
			this.#publish({ kind: "result", expression, rolledExpression: expression, lines: response.result.lines });
		} catch {
			this.#publish({ kind: "unknown", expression });
		}
	}
}
