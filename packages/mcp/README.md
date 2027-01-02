# Portents MCP adapter

The SDK server and HTTP handler take a `resourceId` option. Supply the
canonical configured MCP endpoint, for example
`https://portents.example/mcp`. Loopback endpoints also support HTTP.

Authenticated resource listing exposes `ui://portents/bridge.html`. The
resource bundles the React status and recovery view with the standard MCP
Apps SDK. Tool calls travel through the host and use the existing player
projection. The App has no direct network access. Missing host capability
shows an inline fallback to an authorized native client.

The campaign picker and overview recheck access on focus. Fresh host input
replaces the displayed view, and denied reads hide campaign and recovery
details while preserving any saved attempt.

The App scopes exact-attempt checkpoints by endpoint and campaign. It uses
session storage when the sandbox permits it, with in-memory recovery for
the current view otherwise. On remount it refreshes the player view before
offering an action-specific retry with the campaign and roll request IDs.
Retrying may perform the action for the first time and uses the original
revision, key and arguments. If stopping recovery cannot be saved, the App
keeps the action unresolved. Teardown leaves ambiguous attempts available
to the next view. If another view stops, replaces, or clears the checkpoint
while a retry is preparing, the App prompts the player to reopen and sends
no retry.

The Player View App also shows pending saved roll requests and recorded
results from the authorized projection. Roll, Decline roll, and Acknowledge
result send explicit commands for that exact request through the recovery
bridge. Simply opening or refreshing the view sends no roll command.

Regenerate the self-contained resource with `node scripts/build-mcp-app.mjs`.
Add `--check` to verify the committed output. Run the Chromium harness with
`pnpm --filter @portents/site test:gallery mcp-app.spec.ts`. The harness uses
a synthetic host. The campaign picker attaches this resource to a render
tool in #114, and real-host acceptance belongs to #21 and #22.
