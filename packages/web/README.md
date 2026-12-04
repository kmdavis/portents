# @portents/web

Browser and edge integration for Portents: a session facade over the engine.

**No UI, and no agent.** This is the seam a UI sits on. It imports no UI, renders
nothing, and holds no opinion about how anything looks.

```ts
import { WebSession } from "@portents/web";

const session = new WebSession();                 // IndexedDB, no arguments

await session.roll("2d20kh1+5", { dc: 15 });      // ledger ids when a campaign is open
await session.oracle("yes_no", "is the gate still guarded?");
session.map({ rooms: 9, seed: "grimhold" });      // { ascii, svg, seed }
```

## Shared typed commands

The versioned command protocol is the shared boundary for host adapters. Requests
and results are plain serializable data; campaign-scoped commands carry an
explicit public campaign ID. The local executor defaults to identity mapping
between IDs and storage slugs; hosted compositions can provide both directions,
so IDs returned by list/create remain valid inputs. Authentication and ownership
authorization belong to the composing server, not this local executor:

```ts
import { executeCommand, PROTOCOL_VERSION, WebSession } from "@portents/web";

const session = new WebSession();
const result = await executeCommand(session, {
  version: PROTOCOL_VERSION,
  command: { type: "dice.roll", expression: "2d20kh1+5" },
});
```

`createCommandClient(transport)` validates requests and versioned responses while
leaving HTTP encoding and authentication to the transport binding. Unsupported
versions, malformed results, and remote protocol errors fail explicitly.

Protocol version 2 is an explicit compatibility boundary: version 1 clients are
rejected with `UNSUPPORTED_VERSION` before command execution, so an old client
cannot mutate state and then reject a changed v2 result shape. Upgrade clients
and servers together; clients should treat a mismatched response version as
unsupported and never retry the command with a guessed schema. Existing v1
idempotency receipts are retained, but their versioned fingerprints do not match
v2 requests; reuse of such a key fails safely as an idempotency conflict rather
than re-executing the operation. Campaign archives remain independently versioned
as v1.

The client infers the result type from the command and rejects a well-formed
response whose result belongs to a different command.

The shared sanitizer maps typed lookup failures to `NOT_FOUND`, `InvalidKeyError`
to `INVALID_INPUT`, and `StorageError` failures to `STORAGE_FAILURE`. A
`StorageUnavailableError` exposes only its stable operation; storage keys, causes,
and backend messages never cross the protocol. The web executor and server use
the same mapping for failures inside or outside command execution. Unexpected
errors become a sanitized `INTERNAL_ERROR`.

Dice parsing, rolls, and odds use shared deterministic core budgets;
over-budget requests use `INVALID_INPUT` with the stable
`details.reason: "DICE_BUDGET_EXCEEDED"` discriminator for compatibility with
existing protocol clients.

Remote clients can pass `{ expectedRevision, idempotencyKey }` to `execute` for a
persistent mutation. `executeWithRevision` returns both the typed result and the
server revision; use a fresh idempotency key for each distinct request and reuse
the original key and revision on retry. `createHttpCommandClient` provides the
HTTP binding and sends the bearer credential in an Authorization header:

## Durable roll requests and resumed context

For a player-facing roll, commit `campaign.roll.request` with a caller-generated
stable `requestId`, frozen expression/reason/DC, `audience: "player"`, expected
revision and idempotency key before displaying confirmation. Requests without an
audience marker default to GM-only and are never returned by player context.
`campaign.roll.resolve` and `campaign.roll.decline` accept only that request ID;
resolution cannot replace the expression. The server commits terminal action
state, roll ledger entry and counter in one campaign transaction. A completed
request retains its frozen result and ledger citation after acknowledgement;
`campaign.roll.resolve` remains a request-ID lookup and returns that same result
without rolling again. Pi writes the campaign ID, request ID and result to its
session transcript before acknowledging, so it can rehydrate delivery after a
restart even if the acknowledgement committed before output was delivered.
Disconnects leave requests pending; they are never resolved automatically.
`campaign.context` exposes the explicitly player-visible request status/result
for pending, completed and acknowledged actions, while GM-only actions remain
absent from player context. These mechanisms recover the committed result; they
do not guarantee exactly-once delivery across an HTTP or transcript boundary.

`campaign.context` rehydrates structured campaign state. Its `audience` is
explicit: GM context includes private campaign material, while player context
omits unclassified scene/clock/journal/ledger data, includes characters whose
frontmatter has `audience: all` with their markdown sheet bodies, resources
whose audience includes `"all"`, and pending rolls explicitly requested with
`audience: "player"`. The command
protocol does not currently offer a sheet audience field on `sheet.create`;
new sheets are unclassified and stay out of player context unless their
frontmatter audience is explicitly set to `all`. The UI is not an authorization
boundary; server authentication and ownership checks still apply.

Example public resource marker:

```ts
{ type: "remember", campaignId, resource: {
  kind: "npc", name: "Guide", body: "A public guide.", audience: ["all"],
} }
```

Durable action JSON files are part of campaign archives, preserving pending,
completed and declined requests and their canonical ledger references across export/import.
Legacy campaigns with an id-less `pendingRoll` remain readable, but can be bound
to a request ID only by re-requesting the exact stored expression, reason and DC.

```ts
import { createHttpCommandClient } from "@portents/web";

const client = createHttpCommandClient({
  endpoint: "http://127.0.0.1:7331",
  credential: process.env.PORTENTS_CREDENTIAL!,
});
const result = await client.executeWithRevision(
  { type: "campaign.create", name: "Greywater", system: "5e" },
  { idempotencyKey: crypto.randomUUID() },
);
```

Use HTTPS outside loopback. The credential is never placed in the endpoint URL.

Map movement is a stateless transition over a caller-supplied tile and actor
snapshot. `map.moveActor` returns the updated actor positions and visibility
sets; the caller owns persistence and player/GM projection. The command does
not grant access to a hidden map or make UI hiding a security boundary.

## Storage defaults to IndexedDB, and can be replaced

A browser gets the right thing with no ceremony, because that is what this package
is for. Anywhere else supplies its own adapter and the session cannot tell:

```ts
new WebSession();                                  // IndexedDB, database "portents"
new WebSession({ database: "my-campaign" });       // IndexedDB, named
new WebSession({ storage: new MyKeyValueStore() }); // anything else
```

For deterministic tests, use `seed`. Hosts may inject `random` (a `RandomSource` from `@portents/core`) instead; the two options are mutually exclusive. Node hosts can use `defaultRandomSource()` for cryptographic entropy.

| Host | Adapter |
|---|---|
| A browser | the default — IndexedDB |
| A hosted page with a key-value service | your own adapter over that service |
| Node, a worker, a test | `NodeStorage`, `MemoryStorage` |

The only requirement is the `Storage` contract, and the **published conformance
suite** lets any adapter prove it satisfies the same contract the bundled ones do:

```ts
import { storageConformanceCases } from "@portents/core/testing";

for (const c of storageConformanceCases(() => new MyStorage())) it(c.name, c.run);
```

Write the adapter, run the suite, pass it to `WebSession`. Nothing else changes.

## Additional content and settings

Append data-only packs to the batteries-included registry:

```ts
import { greywaterSetting } from "@my-table/portents-greywater";

const session = new WebSession({ extraPacks: [greywaterSetting] });
```

Or pass an exact prebuilt registry when the defaults are not wanted:

```ts
const session = new WebSession({ registry: createRegistry([myPack]) });
```

`registry` and `extraPacks` are mutually exclusive. No plugin code runs; these are the
same plain `ContentPack` values core validates for every other consumer.

## It also closes a gap

`BrowserStorage` typechecked and bundled but had no automated coverage, because
Node has no IndexedDB — the library's README called it unproven. This package
supplies one with `fake-indexeddb` and runs the library's **own** conformance
suite against it: the same 22 cases, not a rewrite. Breaking
`BrowserStorage.append` fails them.

The polyfill is a dev dependency here, not in `@portents/core`, so the library
ships nothing to make its own test possible.

## Still unproven

`svgToPngBlob` needs a canvas, which neither Node nor `fake-indexeddb` provides.
The vector output is exercised; rasterising to PNG in a browser is not. The CLI's
PNG path goes through `@resvg/resvg-js` and is tested.
