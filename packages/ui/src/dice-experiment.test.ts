import assert from "node:assert/strict";
import { test } from "node:test";
import { DiceExperiment } from "./dice-experiment.ts";

test("invalid dice expressions and concurrent submissions send no extra experiment", async () => {
	let deliver!: (response: unknown) => void;
	const reply = new Promise<unknown>((resolve) => {
		deliver = resolve;
	});
	const calls: string[] = [];
	const session = new DiceExperiment(
		(expression) => {
			calls.push(expression);
			return reply;
		},
		() => {},
	);
	await session.roll();
	assert.equal(session.state.kind, "invalid");
	assert.deepEqual(calls, []);
	session.setExpression(" 1d6 ");
	const inFlight = session.roll();
	await session.roll();
	session.setExpression("1d20");
	assert.deepEqual(calls, ["1d6"]);
	deliver({ version: 2, result: { type: "roll", lines: ["1d6 = 4"], totals: [4], ledger: [] } });
	await inFlight;
	assert.deepEqual(session.state, { kind: "result", expression: "1d6", rolledExpression: "1d6", lines: ["1d6 = 4"] });
});

test("an unrecorded result must omit ledger references and campaign revision", async () => {
	for (const response of [
		{ version: 2, revision: 4, result: { type: "roll", lines: ["1d6 = 4"], totals: [4], ledger: [] } },
		{ version: 2, result: { type: "roll", lines: ["1d6 = 4"], totals: [4], ledger: [{ id: "r-1", kind: "roll" }] } },
	]) {
		const session = new DiceExperiment(
			async () => response,
			() => {},
		);
		session.setExpression("1d6");
		await session.roll();
		assert.deepEqual(session.state, { kind: "unknown", expression: "1d6" });
	}
});
