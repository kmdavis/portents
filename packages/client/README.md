# @portents/client

The root and `protocol` exports are browser-safe command protocol and transport clients. The explicit `@portents/client/node` subpath provides Node-only configuration helpers; neither export set depends on the local execution engine, server, content, guidance, identity, or native server runtime.

## Node-only configuration

Use `@portents/client/node` for native configuration helpers. They read and securely save `cli-credentials.json` under `PORTENTS_DATA_DIR` (default `~/.portents`), support paired endpoint/credential environment variables and saved remote profiles, and validate configuration with an authenticated command. Legacy local profiles without an endpoint are not used until explicitly reconfigured, so their credentials are never sent automatically; verify the default loopback endpoint before `portents config save --local`, or set both variables and run `portents config save` for a custom endpoint. The helpers never install, start, stop, or manage `@portents/server`; install and start it independently.
The `@portents/client` root and `@portents/client/protocol` are browser-safe entry points. The root exports the command client and HTTP transport factory; `/protocol` exports wire types, versioning, parsing, serialization, and validation helpers. Neither entry point performs network I/O unless you call a supplied transport/client.

The separate `@portents/client/node` subpath contains Node-only configuration helpers for applications that need saved local or remote server settings. It is not part of the browser-safe root API and does not install, launch, or manage the server. Install and operate `@portents/server` independently; native clients do not own its lifecycle.

For durable, authenticated gameplay, use the server-backed client shown above. Direct `GameSession` execution from `@portents/engine` is local library execution, not a substitute for server ownership checks, revisions, replay protection, or transaction-scoped storage.

## Typed command client

`createCommandClient(transport)` validates requests and versioned responses while leaving HTTP encoding and authentication to the transport binding. Unsupported versions, malformed results, and remote protocol errors fail explicitly.

```ts
import { createHttpCommandClient } from "@portents/client";

const client = createHttpCommandClient({
  endpoint: "http://127.0.0.1:7331",
  credential: process.env.PORTENTS_CREDENTIAL!,
});
const result = await client.executeWithRevision(
  { type: "campaign.create", name: "Greywater", system: "5e" },
  { idempotencyKey: crypto.randomUUID() },
);
```

Use HTTPS outside loopback. Credentials are sent in an Authorization header, never in the endpoint URL. For persistent mutations, retain the returned server revision and reuse the original idempotency key and exact request on retry.

## Wire protocol

Import wire types, version, validation helpers, and request parsing/serialization directly from `@portents/client/protocol`. Protocol version 2 is an explicit compatibility boundary: mismatched versions fail safely, and a client must not retry with a guessed schema. Client response validation checks result kind, cardinality, canonical ledger IDs, and roll correlation without depending on session execution types.

The shared error sanitizer maps typed lookup failures to `NOT_FOUND`, `InvalidKeyError` to `INVALID_INPUT`, and storage failures to sanitized protocol errors. Dice parsing and resource validation use shared core budgets; over-budget requests retain the stable `details.reason: "DICE_BUDGET_EXCEEDED"` discriminator.

## Protocol compatibility and errors

Protocol version 2 is a compatibility boundary. Version 1 clients are rejected with `UNSUPPORTED_VERSION` before command execution, so an old client cannot mutate state and then reject a changed v2 result shape. Upgrade clients and servers together; treat a mismatched response version as unsupported and never retry with a guessed schema. Existing v1 idempotency receipts remain stored, but their versioned fingerprints do not match v2 requests; reusing such a key fails safely as an idempotency conflict rather than re-executing the operation. Campaign archives are independently versioned as v1.

The client infers the result type from the command and rejects a well-formed response whose result belongs to a different command. The shared sanitizer maps typed lookup failures to `NOT_FOUND`, `InvalidKeyError` to `INVALID_INPUT`, and `StorageError` failures to `STORAGE_FAILURE`. A `StorageUnavailableError` exposes only its stable operation; storage keys, causes, and backend messages never cross the protocol. Unexpected errors become a sanitized `INTERNAL_ERROR`.

## Durable roll requests and resumed context

For a player-facing roll, commit `campaign.roll.request` with a caller-generated stable `requestId`, frozen expression/reason/DC, `audience: "player"`, expected revision, and idempotency key before displaying confirmation. Requests without an audience marker default to GM-only and are never returned by player context. `campaign.roll.resolve` and `campaign.roll.decline` accept only that request ID; resolution cannot replace the expression.

The server commits terminal action state, roll ledger entry, and counter in one campaign transaction. A completed request retains its frozen result and ledger citation after acknowledgement; `campaign.roll.resolve` remains a request-ID lookup and returns that same result without rolling again. Hosts should write the campaign ID, request ID, and result to their session transcript before acknowledging, so delivery can be rehydrated after a restart even if acknowledgement committed before output was delivered. Disconnects leave requests pending; they are never resolved automatically. `campaign.context` exposes explicitly player-visible request status/results for pending, completed, and acknowledged actions, while GM-only actions remain absent from player context. These mechanisms recover the committed result; they do not guarantee exactly-once delivery across an HTTP or transcript boundary.

`campaign.context` rehydrates structured campaign state. Its `audience` is explicit: GM context includes private campaign material, while player context omits unclassified scene/clock/journal/ledger data, includes characters whose frontmatter has `audience: all` with their markdown sheet bodies, resources whose audience includes `"all"`, and pending rolls explicitly requested with `audience: "player"`. The protocol does not currently offer a sheet audience field on `sheet.create`; new sheets are unclassified and stay out of player context unless their frontmatter audience is explicitly set to `all`. This projection is a disclosure policy, not an authorization boundary; server authentication and ownership checks still apply.

Example public resource marker:

```ts
{ type: "remember", campaignId, resource: {
  kind: "npc", name: "Guide", body: "A public guide.", audience: ["all"],
} }
```

Durable action JSON files are part of campaign archives, preserving pending, completed, and declined requests and their canonical ledger references across export/import. Legacy campaigns with an id-less `pendingRoll` remain readable, but can be bound to a request ID only by re-requesting the exact stored expression, reason, and DC.

## Stateless map movement

Map movement is a stateless transition over a caller-supplied tile and actor snapshot. `map.moveActor` returns updated actor positions and visibility sets; the caller owns persistence and player/GM projection. The command does not grant access to a hidden map or make UI hiding a security boundary.

## Citing an earlier scene

When a promise or ruling is missing from recent GM context, search for a name or phrase.
Read the original before quoting it and check newer matches for corrections.

```ts
const search = { type: "journal.search", campaignId, query: "ferryman", heading: "Dock", limit: 5 } as const;
const page = await client.execute(search);
for (const match of page.matches) {
  console.log(match.id, match.heading, match.snippet);
}
if (page.nextBefore) {
  const older = await client.execute({ ...search, before: page.nextBefore });
  console.log(older.matches);
}
const first = page.matches[0];
if (first) {
  const entry = await client.execute({ type: "journal.get", campaignId, id: first.id });
  console.log(entry.heading, entry.body, entry.audience);
}
```

Both commands are GM reads. Player projections return only a redaction, even for missing IDs.
Use `campaign.playerView` for the public journal. MCP exposes `portents_gm_journal_search`
and `portents_gm_journal_get`. Pi exposes `portents_journal_search` and `portents_journal_get`
for the active campaign.

Search uses a case-insensitive literal substring of the heading or body. The optional
`heading` filter narrows results to matching scene headings. Each term accepts 1–256
characters. Results run newest first, 10 per page by default (1–20), with up to 120
characters of heading and 240 of body. Reuse the same filters with the exclusive
`before` cursor. Later appends do not shift older pages. The server scans the stored
journal on each request. Only exact lookup returns the full selected entry.

Cite the campaign and the entry ID together. IDs count entries from `j-1` in append order.
Duplicate headings and corrections each get their own ID. Legacy Markdown follows
the existing GM-only `## ` section parser. Indexed entries retain their original
boundaries even when the body contains headings. Lossless archive transfer preserves
the IDs under the receiving campaign. Reordering or deleting history outside Portents
can invalidate references.

## Table agreements

Review the GM brief or the GM context's `agreements` before play. Replace a single
overview section with `campaign.agreement` using the current revision and an
idempotency key. Choose `Table agreements` for boundaries, `Premise`, `Tone`,
`Preferences` or `House rules`. Send the entire section as `body` (up to 2,000
characters without level-two headings), or an empty string to clear it. Pi exposes
`portents_agreement` and MCP exposes `portents_gm_agreement`. Existing overview
prose stays in place. Only GM reads include these sections.

Campaign creation nests level-two headings in premise, tone and safety under
their own sections. If a legacy brief warns about unexpected or duplicate
headings, review the original campaign.md with the table before relying on the
summary. The warning does not rewrite the source.

## Campaign goals

Use `remember` with a campaign resource like this one. MCP uses `portents_remember`
with the nested resource. Pi uses the resource fields directly.

```json
{
  "kind": "goal", "name": "Reopen the ferry", "audience": ["gm"],
  "links": ["campaign/harbor/npc/captain"],
  "metadata": {
    "origin": "commitment", "state": "active", "targetLevel": 5,
    "progress": "Met the captain", "journalId": "j-1",
    "nextQuestion": "Who will sponsor us?"
  }
}
```

Choose `aspiration` for a player's wish, `commitment` for an agreement or `plan`
for a private possibility. Plans must stay GM-only. Use an optional fictional
`milestone` with or without a numeric `targetLevel`. Both targets and `journalId`
are optional. To review overflow, call `recall` with `kind: "goal"` and
`goalState: "active"`. Filtering precedes the page limit (default 20, maximum
100). Repeat with the same filters and the returned `nextOffset` as `offset`
until no next offset appears. Restart if records change. Omit the state filter
for history. Read relevant entries by exact ID without list options. To revise, pass
the returned path and complete updated metadata. Keep the ID and set state to
`active`, `paused`, `resolved` or `abandoned`. Record consequential changes in
the journal before replacing current progress.

The GM brief, `activeGoals` context and Pi show three active goals, prioritizing
commitments, then aspirations, then possibilities. Within each group, current
or next-level targets take priority when all sheets have one matching positive
level. When three commitments would hide a due or next-level aspiration, the
nearest such aspiration gets the third slot as an opportunity. Confirm pacing
with the player when levels are unclear. The summary never resolves
a goal automatically.

## Changes to setting lore

Write a new campaign resource for each development. Point `supersedes` at the
stable ID of the account it updates and set `metadata.certainty` to `confirmed`,
`rumor` or `possibility`. Keep possibilities GM-only. Omitted certainty stays
unclassified. Record the source in the body. Never overwrite an old account
just to add a new one.

GM recall by ID, name or alias follows explicit updates across kinds, including
siblings that refer to the same original. It shows up to eight excerpts of 240
characters from at most 32 visited records. Confirmed accounts sort first, then
stable IDs break ties. Display order does not establish chronology. Check the
journal when accounts conflict. Ordinary links do not propagate visibility.

Exact GM reads put direct updates of the requested ID ahead of sibling
accounts. If there are more than eight, repeat the same exact `recall` with the
returned `updateOffset` in the client, MCP or Pi. Later pages list only direct
updates alongside the original. Restart from the first page if the set of
updates changes. Private possibilities stay hidden even if an older document
marks them public.

### Fictional time

Optional campaign.scene day is a nondecreasing integer from day zero, independent
of real timestamps and sessions. Omission preserves it. campaign.clock accepts
dueDay on that scale. Pass clearDeadline: true to remove a deadline. Omit filled to preserve progress or pass zero to reset.
Close an existing clock with close ("resolved" or "retired") and outcome
(1–500 characters). The name remains reserved. GM context timeline and the
brief flag deadlines and full clocks and show three recent outcomes. The
campaign archive retains all outcomes. Publish any player news separately.

### Encounter checkpoints

Use remember and exact recall with the GM-only kind `encounter`. See the
[combat workflow](../guidance/guidance/topics/combat.md) for fields and retries.
GM brief and context.encounters prioritize three unfinished records. Page
recall by kind for additional records. A sheet patch and a resource save are
separate transactions. The GM must reconcile the original receipt before
advancing a turn. Portents does not adjudicate combat or infer damage.

This reserves the previously free-form kind encounter. Older documents remain
on disk and readable by the GM. They are excluded from player projections.
Review incomplete checkpoints and supply complete metadata by path before play.

### Unfinished decisions

The GM-only resource kind `decision` uses the [decision workflow](../guidance/guidance/core.md#unfinished-decisions-outside-combat).
GM context.decisions and the brief list three open choices. Page recall by
kind for more. Exact recall includes terms, consent, current intent and outcome.
Unstructured legacy decisions stay private and require manual clarification.
An applying decision stays pending until the authenticated server checks the original sheet attempt. The check
binds campaign, principal, key, revision and exact patch. A missing receipt
cannot be inferred from the current balance. Keep the original campaign
available for retries, since archives do not carry server replay receipts.

Keep the latest verified receipt when staging another step. The decision
retains prior receipts and recovery events. To recover a stale attempt that
never committed, save `agreed` with a `recoveryReason` at the current revision.
The server verifies the original patch is stale and has no matching receipt.
After clarifying an incomplete legacy record, save `archived` with terms
and an outcome explaining the clarification. Exact recall preserves the
original body and metadata.

### Corrections and dependency review

See the [correction workflow](../guidance/guidance/core.md#correcting-the-record).
Two new GM-only, append-only resource kinds reserve correction and correction-review.
Use a new path for each. Neither kind changes the original or publishes a
replacement to players. Older records with those kinds become GM-only.

campaign.clock accepts an optional sourceId and clearSource: true to remove it. When a correction is recorded,
Portents snapshots campaign resources whose links include the mistaken ID and
active clocks with that sourceId. The scan is one hop, so cycles terminate.
It cannot infer dependencies from unlinked prose, inverse links or later
additions. Unknown source IDs are rejected on correction creation. When
a snapshotted resource goes missing, its review still shows the original ID.

GM context.corrections and the brief show three outstanding corrections and
up to three pending targets each. Page recall by kind correction for overflow.
Exact recall shows eight targets per page including previous verdicts. Pass
reviewOffset for more targets, independently of updateOffset for developments.
A verdict covers one target for one correction only. To fix a mistake again
record a new correction against the original source.
