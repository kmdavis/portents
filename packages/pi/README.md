# @portents/pi

Portents as a [pi](https://pi.dev) extension: dice, decks, oracles, random
tables, maps and campaign state for solo tabletop play.

Thirteen `portents_*` tools and six native commands, using the shared typed
command client and authenticated Portents server for campaign operations. Pi
retains its native prompt injection, transcript handling, UI and model/provider
credentials; it does not mutate campaign storage directly.

This extension does not automatically import or modify campaign files belonging
to the older prototype. The server supports importing compatible Portents
campaign archive files through its authenticated archive API; that is not a
general-purpose prototype-file converter. No automatic or general legacy
prototype migration is provided. Preserve a separate backup of prototype data;
do not assume it can be imported unless it is already a compatible archive.

## Server connection

The extension connects exclusively to an independently installed and started
Portents server. The default local endpoint is `http://127.0.0.1:7331`. For a
remote server, set both `PORTENTS_ENDPOINT` and `PORTENTS_CREDENTIAL` in Pi's
environment:

```sh
export PORTENTS_ENDPOINT=https://portents.example
export PORTENTS_CREDENTIAL='server-issued-credential'
```

Alternatively, save a configured environment with `portents config save`. For
the default local endpoint, clear `PORTENTS_ENDPOINT`, set
`PORTENTS_CREDENTIAL`, and run `portents config save --local`. Legacy local
profiles without an endpoint require this explicit reconfiguration before
their credential is sent; unset `PORTENTS_ENDPOINT` and
`PORTENTS_CREDENTIAL` after saving if Pi should use the saved profile. The
extension uses the configured server exclusively: a remote connection or
authentication failure is reported and never falls back to local campaign
mutation. Each Pi session remembers its selected server campaign ID in its own
transcript.

## Player roll delivery

Pi keeps a resolved player roll recoverable until its successful tool result or
`/roll` message is present in the persisted session transcript. Player-roll
requests, active-campaign `/roll` mutations, and recovery require an existing
persisted Pi session file; `--no-session` and new sessions before their first
assistant flush refuse those campaign mutations. The request ID, roll kind,
actor, and requested details are recorded with recovery and delivery evidence;
retries reuse the original ledger result and citation. The server roll
acknowledgement and Pi transcript write are separate commits, not atomic. If
delivery is interrupted, retry the original tool call or `/roll` with the
pending expression; the extension reconciles acknowledgement only after
observing the persisted result.

Data-only packs configured for Pi are not installed on the server by the
extension. Configure matching packs on the independently managed server;
content is never sent as commands.

Caves, wilderness hexes and settlements are not available: only the dungeon
generator was ported, and `portents_map` says so rather than describing what it
cannot do.

## Additional content and settings

The default export uses the batteries-included bundle. `createPortentsExtension`
is source-exported for a wrapper in the Portents workspace; the Pi package is
private and has no public package export. For a wrapper module placed in
`packages/pi/`, import the source entrypoint directly. Configure matching
data-only packs on the independently managed server as described above.

```ts
import { createPortentsExtension } from "./src/index.ts";
import { greywaterSetting } from "@my-table/portents-greywater";

export default createPortentsExtension({ extraPacks: [greywaterSetting] });
```

Pass `registry` instead when the wrapper supplies the exact registry. The options
are mutually exclusive. This is configuration, not a plugin loader; packs are
data and cannot execute hooks.

## OMP and Tern

See [OMP-TERN.md](OMP-TERN.md) for the version-specific capability spike,
reproduction steps, and unverified integration boundaries.

## Parity

This replaces a working extension with a live campaign in it, so agreement with
the prototype is measured rather than asserted. See [PARITY.md](PARITY.md) for
what parity covers, the seven things that changed on purpose, and how to read a
failure.

```sh
pnpm capture-parity   # write fixtures by running the prototype
pnpm check-parity     # fail if the prototype changed since capture
pnpm test             # hold this package against the fixtures
```

`pnpm test` needs only the committed fixtures, so CI runs it without the
prototype present. `capture-parity` and `check-parity` need `PROTOTYPE` to point
at a prototype checkout, and default to `~/.pi/agent/extensions/dnd`.

## Development

pi's own packages are ordinary dev dependencies, from npm:

```sh
pnpm install
pnpm typecheck
pnpm test
```

They used to be symlinked out of an installed pi, on the belief that they were not
published anywhere reachable. That belief was wrong -- `@earendil-works/pi-coding-agent`
and `pi-ai` are on the public registry -- and the workaround cost two failure modes
before it was removed: `pnpm install` hit EPERM chmodding pi's read-only bin scripts,
and pnpm pruned the links it did not know about.

The pinned version is what the extension typechecks against. It is not necessarily the
pi you run it in; bump it when pi's extension API moves.
