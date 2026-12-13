# @portents/server

Local and self-hosted Node server for Portents. The same authenticated HTTP command API and SQLite storage are used in both modes. The HTTP layer uses Hono with its Node adapter; SQLite uses better-sqlite3. The server has no interactive signup, anonymous API, or hosted dependency.

## Requirements

- Node.js 22.6 or newer
- pnpm 10.28.0 for a source checkout

## Install and run locally

From the repository root:
```sh
pnpm install --frozen-lockfile
pnpm -r build
pnpm --filter @portents/server start -- install
pnpm --filter @portents/server start -- start
```

`install` creates `~/.portents/portents.sqlite` (or `PORTENTS_DATA_DIR`), seeds one local principal, and prints its random bearer credential once. The database stores only a credential digest. Store the credential securely; if lost, rotate it with local filesystem access using the CLI command below. There is no signup or anonymous recovery endpoint.

The server binds to `127.0.0.1:7331` by default. Stop it with Ctrl-C or SIGTERM; it closes the listener and database cleanly. Configure `PORTENTS_DATA_DIR`, `PORTENTS_HOST`, and `PORTENTS_PORT` or pass `--data-dir`, `--host`, and `--port` to the CLI. The default host remains loopback; bind a non-loopback address only behind a TLS-terminating reverse proxy.

The static browser demo uses bearer authentication and cannot bypass browser
cross-origin checks. Set `PORTENTS_WEB_ORIGINS` to a comma-separated list of
exact origins (scheme, host, and optional port; no paths or wildcard) before
starting the server. For example, a page served from `https://play.example`
requires `PORTENTS_WEB_ORIGINS=https://play.example`. Local development must
allow the actual page origin, such as `http://localhost:5173`; `localhost` and
`127.0.0.1` are different origins. An unconfigured or unlisted origin receives
no CORS permission. Never expose the bearer to a page you do not trust.

SQLite connections are serialized within one Node process; opening another connection to the same file while local work is queued or active is rejected. SQLite's 5-second busy timeout still applies across processes. Run one server process per database file; do not run a multi-process server cluster against the same file.

Campaign, resource and sheet misses use typed not-found errors. The shared
protocol sanitizer maps `InvalidKeyError` to `INVALID_INPUT` and `StorageError`
failures to `STORAGE_FAILURE`; only a `StorageUnavailableError`'s stable
operation is exposed. Storage keys, causes, and backend messages are never
returned to HTTP clients.

Dice parsing, rolls, and odds share deterministic core computation budgets.
Over-budget authenticated commands return `INVALID_INPUT` with
`details.reason: "DICE_BUDGET_EXCEEDED"` and HTTP 400 for compatibility with
existing protocol clients.

`backup` uses SQLite's online backup API and includes campaign data, credentials, ownership records, and idempotency receipts. It refuses to overwrite an existing destination. On POSIX, the destination is created as mode `0600` from creation. Protect backups like the live database.

```sh
pnpm --filter @portents/server start -- backup --destination ./portents-backup.sqlite
```

To restore, stop the server and restore into a clean data directory. Restore refuses an existing database or WAL/SHM sidecar, then validates the backup's installation metadata before copying it.

```sh
pnpm --filter @portents/server start -- restore --source ./portents-backup.sqlite --data-dir ./restored-portents
pnpm --filter @portents/server start -- start --data-dir ./restored-portents
```

To rotate a lost or exposed local credential, run this on the machine/filesystem that owns the data directory and securely capture the printed replacement:

```sh
pnpm --filter @portents/server start -- credential-rotate --data-dir ./restored-portents
```

Credential recovery/rotation is a local administrative operation; no anonymous HTTP recovery endpoint exists.

## HTTP client

Every command request requires the seeded bearer credential. There is one endpoint, `POST /api/commands`; there is no anonymous health or signup route. The response may include the campaign revision. Persistent mutations require an expected revision and a unique idempotency key:

The server admits at most 64 in-flight command and archive requests before authentication, bounding credential lookups as well as command work; overload returns HTTP 503 with `SERVER_BUSY`. This process-local cap is not a per-principal quota or distributed rate limit; hosted deployments need per-principal limits and abuse monitoring (#26).

Idempotency fingerprints include the protocol version and validated command exactly as supplied. An omitted optional field and an explicitly supplied default are distinct requests; retries must reuse the same fields and values.

```ts
import { randomUUID } from "node:crypto";
import { createHttpCommandClient } from "@portents/client";

const client = createHttpCommandClient({
  endpoint: process.env.PORTENTS_ENDPOINT!, // e.g. http://127.0.0.1:7331
  credential: process.env.PORTENTS_CREDENTIAL!,
});
const created = await client.executeWithRevision(
  { type: "campaign.create", name: "Greywater", system: "dnd5e" },
  { idempotencyKey: randomUUID() },
);
const campaignId = created.result.campaigns[0]!.id;
await client.execute(
  { type: "campaign.journal", campaignId, heading: "Opening", body: "The rain begins." },
  { expectedRevision: created.revision!, idempotencyKey: randomUUID() },
);
```

Use HTTPS for any network connection beyond loopback. Never place credentials in URLs, logs, source control, or client-visible error messages.

## Optional MCP endpoint

The server can expose its authenticated command application over Streamable
HTTP at `/mcp`. MCP is opt-in; it is not a separate service or authentication
system. Build the workspace, then configure the public URL and any browser
origins when starting:

```sh
pnpm --filter @portents/server start -- start \
  --mcp-url https://game.example/mcp \
  --mcp-origin https://chat.example
```

Repeat `--mcp-origin` for each exact permitted origin. The URL must be the
canonical public `/mcp` URL; configure the reverse proxy to preserve its
authority and terminate TLS. Loopback HTTP is permitted for local use. The MCP
route is absent unless `--mcp-url` is supplied. This CLI configuration does
not configure hosted OAuth; local bearer credentials are used, and federated
MCP identity providers must be composed by a server integrator. There is no
anonymous access or hosted account registration.

Treat every MCP response field—including text, structured content, and
metadata—as visible to the connected host and potentially its model and user.
GM tools are explicitly marked and their text is prefixed with a spoiler
warning, but neither tool visibility nor UI metadata is a secrecy boundary.
Player tools use the server's strict player projection; do not pass secrets or
rely on host presentation rules to enforce authorization. Use HTTPS beyond
loopback, exact trusted origins, and protect bearer credentials as carefully as
the database.

For mutations, retain the original campaign revision and idempotency key when
retrying an operation whose response may have been lost. The key is durable
execution identity, not an MCP request/session ID; a retry must send the same
command and values. Never generate a replacement key or revision to recover an
ambiguous result.

`portents_ask_roll` saves a pending request; it does not roll or wait for a
widget. Without an MCP App, continue in an existing native client connected to
the same server and campaign. For example, the Pi client's persisted pending
roll can be recovered with `/roll <the pending expression>`. Then call
`portents_player_view` again to observe the durable result. If no native client
is available, the request remains pending; disconnecting does not decline or
resolve it. MCP App callbacks are integration seams, not proof of human
presence or a guarantee of host support.

## Campaign archives

`GET /api/campaigns/{campaignId}/archive` exports an authenticated campaign
snapshot. `POST /api/campaigns/import` imports a version-1 JSON archive and
requires an `Idempotency-Key` header. Imports preserve the campaign's internal
slug and references, assign a new server campaign ID to the authenticated owner,
start at revision zero, and never overwrite an existing campaign. Reusing a key
with the same archive returns the original campaign ID; reusing it with different
content conflicts.

Archives are limited to 64 MiB and contain sorted campaign-relative text files,
per-file SHA-256 checksums, an archive checksum, and fingerprints of the bundled
content packs. Import rejects unsupported formats, unsafe or unexpected file
paths, checksum failures, and missing or changed content packs. It also parses
the campaign, ledger, character sheets, resources and piles before publishing
ownership; malformed domain data is rejected without a partial import.

Archive import parses pending and recorded roll expressions under the current
dice computation limits. Completed and acknowledged result cardinality must
match the expression's repeat count. This intentionally provides no
compatibility guarantee for archives predating the #45 limits: archives with
over-limit expressions may be rejected.
Credential, ownership, and idempotency records are outside the campaign
namespace and are never exported. Pack-owned image assets remain references to
the versioned pack; text-only campaign storage has no binary assets to copy.

The server admits one archive transfer concurrently, shared with the 64-request
process-wide cap. Export stops reading as soon as cumulative serialized size
exceeds the limit. Storage still exposes whole-value reads, so one stored file
must be materialized before its size can be measured. The lower-level
`importCampaignArchive` helper requires an empty namespace; callers needing
all-or-nothing writes must pass transaction-scoped storage. Without a
transaction, a failed write may leave a partial import, and the empty-target
check is not atomic against concurrent writers.


## Docker

Build from the repository root so the workspace packages are available:

```sh
docker build -f packages/server/Dockerfile -t portents-server .
docker run --rm -it -v portents-data:/data \
  -e PORTENTS_DATA_DIR=/data portents-server install
docker run --rm -it -v portents-data:/data \
  -e PORTENTS_DATA_DIR=/data -e PORTENTS_HOST=0.0.0.0 \
  -p 127.0.0.1:7331:7331 portents-server start
```

The container volume persists the SQLite database across restarts. The container listens on all its interfaces only because Docker requires that for port forwarding; the published host port is explicitly loopback-bound. For a remote self-hosted deployment, publish only behind TLS and firewall the backend port.
