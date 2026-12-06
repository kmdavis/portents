import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { commonContent } from "@portents/content";
import { getSection, createRegistry } from "@portents/core";
import { MemoryStorage } from "@portents/core/memory";
import { executeCommand, GameSession } from "@portents/engine";
import { PROTOCOL_VERSION, type Command, type CommandResult } from "@portents/client/protocol";

import { campaignAction, recallAction, rememberAction, sheetAction } from "./actions.ts";
import type { CampaignCommandSession, RemoteCampaign } from "./server-session.ts";

const opaqueId = "opaque-test-id";

function memorySession(): CampaignCommandSession & { readonly local: GameSession } {
	const local = new GameSession({ storage: new MemoryStorage() });
	let campaign: RemoteCampaign | undefined;
	const session: CampaignCommandSession & { readonly local: GameSession } = {
		local,
		registry: createRegistry(commonContent),
		get campaign() {
			return campaign;
		},
		set campaign(value) {
			campaign = value;
		},
		async execute(command: Command): Promise<CommandResult> {
			const result = await executeCommand(
				local,
				{ version: PROTOCOL_VERSION, command },
				{
					campaignIdentity: {
						toSlug: (id) => {
							if (id !== opaqueId || !local.campaign) throw new Error(`Unknown opaque campaign id: ${id}`);
							return local.campaign.slug;
						},
						toId: (slug) => {
							if (!local.campaign || slug !== local.campaign.slug) throw new Error(`Unknown local campaign slug: ${slug}`);
							return opaqueId;
						},
					},
				},
			);
			const active = local.campaign;
			campaign = active
				? {
						id: opaqueId,
						name: active.name,
						system: active.system,
						systemLine: active.systemLine,
						settingId: active.settingId,
						activeCharacter: active.activeCharacter,
					}
				: undefined;
			return result;
		},
	};
	return session;
}

async function sessionWithCampaign(name = "Parity") {
	const session = memorySession();
	await campaignAction(session, {
		action: "create",
		name,
		system: "generic",
		premise: "A missing bell.",
		tone: "Gothic mystery.",
		safety: "Veil harm to children.",
	});
	return session;
}

async function sessionWithSetting(name: string) {
	const session = memorySession();
	await campaignAction(session, { action: "create", name, system: "generic", setting: "portents/greywater" });
	return session;
}
describe("browser campaign action parity", () => {
	it("keeps the setup fields the shared guidance tells the GM to write", async () => {
		const session = await sessionWithCampaign();
		assert.match((await session.local.campaign!.overviewSection("Premise")) ?? "", /missing bell/);
		assert.match((await session.local.campaign!.overviewSection("Tone")) ?? "", /Gothic mystery/);
		assert.match((await session.local.campaign!.overviewSection("Table agreements")) ?? "", /Veil harm/);
	});

	it("accepts both open and load with the opaque server campaign id", async () => {
		const session = await sessionWithCampaign("Open Alias");
		for (const action of ["open", "load"]) {
			const result = await campaignAction(session, { action, name: opaqueId });
			assert.match(result, /# Open Alias/);
			assert.equal(session.campaign?.id, opaqueId);
		}
	});

	it("writes and reads legacy world sections", async () => {
		const session = await sessionWithCampaign();
		await campaignAction(session, { action: "world", section: "NPCs", body: "**Nesta.** Keeps the shrine." });
		assert.match(await campaignAction(session, { action: "world", section: "NPCs" }), /Nesta/);
		assert.match(await campaignAction(session, { action: "world" }), /## NPCs[\s\S]*Nesta/);
	});

	it("records system, scene time, and scene tension", async () => {
		const session = await sessionWithCampaign();
		await campaignAction(session, { action: "system", system: "5e (2014)" });
		await campaignAction(session, {
			action: "scene",
			summary: "At the shrine.",
			location: "Greywater",
			time: "dusk",
			tension: "tense",
		});
		assert.equal(session.campaign?.systemLine, "5e (2014)");
		assert.deepEqual(session.local.campaign?.scene, {
			summary: "At the shrine.",
			location: "Greywater",
			time: "dusk",
			tension: "tense",
		});
	});
});

describe("browser setting resources", () => {
	it("lists loaded settings and records one at campaign creation", async () => {
		const session = memorySession();
		assert.match(await campaignAction(session, { action: "list" }), /Greywater.*portents\/greywater/);
		await campaignAction(session, { action: "create", name: "Setting Test", system: "generic", setting: "portents/greywater" });
		assert.equal(session.campaign?.settingId, "portents/greywater");
	});

	it("remembers, queries, and exactly reads one campaign topic", async () => {
		const session = await sessionWithSetting("Memory Test");
		const remembered = await rememberAction(session, {
			kind: "npc",
			name: "Nesta",
			aliases: ["shrine keeper"],
			links: ["portents/greywater/place/riverside-shrine"],
			body: "Nesta guards a forged river token.",
		});
		assert.match(remembered, /npc\/nesta\.md/);
		const listed = await recallAction(session, { query: "river" });
		assert.match(listed, /Old Riverside Shrine/);
		assert.match(listed, /Nesta/);
		const read = await recallAction(session, { id: "campaign/memory-test/npc/nesta" });
		assert.match(read, /forged river token/);
		assert.equal(
			await recallAction(session, { id: "campaign/memory-test/npc/missing" }),
			'No resource or setting map with id "campaign/memory-test/npc/missing".',
		);
		const map = await recallAction(session, { id: "portents/greywater/map/region" });
		assert.match(map, /greywater-region\.webp/);
		assert.match(map, /Old Riverside Shrine/);
	});

	it("updates an existing path without changing its stable id", async () => {
		const session = await sessionWithCampaign("Update Memory");
		await rememberAction(session, { kind: "npc", name: "Nesta", body: "First state." });
		await rememberAction(session, { path: "npc/nesta.md", body: "Second state." });
		const record = await session.local.campaign!.readResource("npc/nesta.md");
		assert.equal(record?.resource.id, "campaign/update-memory/npc/nesta");
		assert.match(record?.resource.body ?? "", /Second state/);
	});
});

describe("browser sheet action parity", () => {
	it("sets and appends ordinary sheet sections", async () => {
		const session = await sessionWithCampaign();
		await sheetAction(session, { action: "create", character: "Nesta" });
		await sheetAction(session, { action: "set_section", character: "Nesta", section: "Notes", body: "First." });
		await sheetAction(session, { action: "append_section", character: "Nesta", section: "Notes", body: "Second." });
		const sheet = (await session.local.campaign!.readCharacter("Nesta"))!;
		assert.equal(getSection(sheet, "Notes"), "First.\nSecond.");
	});

	it("can deliberately change the main character", async () => {
		const session = await sessionWithCampaign();
		await sheetAction(session, { action: "create", character: "Nesta" });
		await sheetAction(session, { action: "create", character: "Alric" });
		await sheetAction(session, { action: "set_main", character: "Alric" });
		assert.equal(session.campaign?.activeCharacter, "Alric");
	});
});
