import type { CommandResponse } from "@portents/client/protocol";

export interface ResultRenderingDescriptor {
	readonly name: string;
	readonly exposure: "gm" | "player" | "neutral";
}

export const GM_RESULT_WARNING = "SPOILERS: GM-facing data is visible to the host model, platform, and potentially the user. This is not a secrecy boundary.";
export const PENDING_ROLL_MESSAGE =
	"Roll request saved; awaiting explicit resolution. Disconnecting does not decline or roll it. Without an MCP App, continue in an existing native client connected to this server and campaign, then refresh portents_player_view.";

/** Render an already-validated canonical envelope without changing its safe structured data. */
export function renderToolResult(descriptor: ResultRenderingDescriptor, response: CommandResponse) {
	const prefix: string[] = [];
	if (descriptor.exposure === "gm") prefix.push(GM_RESULT_WARNING);
	if (!response.error && descriptor.name === "portents_ask_roll") prefix.push(PENDING_ROLL_MESSAGE);
	prefix.push(JSON.stringify(response));
	return {
		content: [{ type: "text" as const, text: prefix.join("\n") }],
		structuredContent: response,
		...(response.error ? { isError: true } : {}),
	};
}
