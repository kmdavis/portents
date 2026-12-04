import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { commonContent } from "@portents/content";
import { createRegistry } from "@portents/core";
import { MemoryStorage } from "@portents/core/memory";
import { executeCommand, PROTOCOL_VERSION, WebSession } from "@portents/web";
import type { Command, CommandResult } from "@portents/web";

import { portentsTools } from "./tools.ts";
import type { CampaignCommandSession } from "./server-session.ts";

function memorySession(seed?: string, onExecute?: () => void): CampaignCommandSession {
	const local = new WebSession({ storage: new MemoryStorage(), ...(seed === undefined ? {} : { seed }) });
	return {
		registry: createRegistry(commonContent),
		campaign: undefined,
		execute(command: Command): Promise<CommandResult> {
			onExecute?.();
			return executeCommand(local, { version: PROTOCOL_VERSION, command });
		},
	};
}

function actionValues(toolName: "portents_campaign" | "portents_sheet"): string[] {
	const tools = portentsTools(memorySession(), () => {});
	const schema = tools[toolName].inputSchema as unknown as {
		jsonSchema: { properties: { action: { enum: string[] } } };
	};
	return schema.jsonSchema.properties.action.enum;
}

describe("deck tool", () => {
	it("renders a deck-state draw response with the cards and remaining count", async () => {
		const tools = portentsTools(memorySession(), () => {});
		const deckTool = tools.portents_deck as unknown as {
			execute: (input: { readonly deck: string; readonly count: number }) => Promise<unknown>;
		};
		const result = String(await deckTool.execute({ deck: "crit-hits", count: 1 }));
		assert.match(result, /1\./);
		assert.match(result, /Remaining: \d+ of \d+/);
	});
});

describe("roll tool", () => {
	it("renders every repeated result from the shared command response", async () => {
		const traces: { name: string; summary: string; secret: boolean; detail?: string }[] = [];
		const tools = portentsTools(memorySession("site-repeated-roll"), (entry) => traces.push(entry));
		const rollTool = tools.portents_roll as unknown as {
			execute: (input: { readonly expression: string }) => Promise<unknown>;
		};

		const result = String(await rollTool.execute({ expression: "2#1d6" }));

		assert.equal(result.split("\n").length, 2);
		assert.equal(traces[0]?.detail, result);
	});
});
describe("turn-scoped tool execution", () => {
	it("does not execute a tool after its campaign turn is stale", async () => {
		let commandCount = 0;
		const tools = portentsTools(
			memorySession(undefined, () => commandCount++),
			() => {},
			() => false,
		);
		const rollTool = tools.portents_roll as unknown as {
			execute: (input: { readonly expression: string }) => Promise<unknown>;
		};

		await assert.rejects(rollTool.execute({ expression: "1d6" }), /campaign changed before this tool could run/i);
		assert.equal(commandCount, 0);
	});
});

describe("tool action parity", () => {
	it("exposes every campaign action the shared guidance names", () => {
		const actions = actionValues("portents_campaign");
		for (const action of ["load", "world", "setting", "system"]) assert.ok(actions.includes(action), action);
		assert.ok(actions.includes("open"), "the site's existing name disappeared during the alias transition");
	});

	it("registers the two resource tools", () => {
		const tools = portentsTools(memorySession(), () => {});
		assert.ok(tools.portents_recall);
		assert.ok(tools.portents_remember);
	});

	it("exposes both ordinary sheet section writes", () => {
		const actions = actionValues("portents_sheet");
		assert.ok(actions.includes("set_section"));
		assert.ok(actions.includes("append_section"));
		assert.ok(actions.includes("set_main"));
	});
});
