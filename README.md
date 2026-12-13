# Portents

A solo tabletop RPG engine. Dice, oracles, decks, random tables and map tiles,
built so that an AI game master can run a game without inventing the dice.

Nothing here calls a language model. It is all deterministic generation that an
agent — or an app, or a person at a terminal — *uses*. That is the point: a roll
that came from a tool can be logged, cited and audited, and a roll that did not
can be spotted.

> **Status: the authenticated server/client foundation is implemented.** The
> #6–13 work and package-boundary work #87–89 are in `main`. The local and
> self-hosted server, CLI/Pi clients, and server-backed website campaign path
> exist. Optional authenticated MCP access is documented in the
> [server guide](packages/server/README.md); rich MCP Apps, hosted identity, and
> managed hosting remain separate work.
## Packages

| Package | Directory | What it is |
| --- | --- | --- |
| `@portents/core` | [`packages/core/`](packages/core) | Host-neutral mechanics, campaign formats, content contracts, ports, and renderers. |
| `@portents/client` | [`packages/client/`](packages/client) | Browser-safe command protocol and transports; Node configuration is an explicit subpath. |
| `@portents/engine` | [`packages/engine/`](packages/engine) | Session and command execution over caller-supplied storage. |
| `@portents/server` | [`packages/server/`](packages/server) | Authenticated local/self-hosted Node server with transactional SQLite storage. |
| `@portents/identity` | [`packages/identity/`](packages/identity) | Server-side identity and ownership contracts; not hosted account registration. |
| `@portents/cli` | [`packages/cli/`](packages/cli) | Stateless mechanics and server-backed campaign commands. |
| `@portents/pi` | [`packages/pi/`](packages/pi) | pi extension; keeps host lifecycle and uses the authenticated server for campaigns. |
| `@portents/guidance` | [`packages/guidance/`](packages/guidance) | Harness-neutral GM guidance. |
| `@portents/content` | [`packages/content/`](packages/content) | Batteries-included bundle of the generic, system, and setting packs. |
| `@portents/content-generic` | [`packages/content-generic/`](packages/content-generic) | System-neutral fallback content. |
| `@portents/content-dnd` | [`packages/content-dnd/`](packages/content-dnd) | D&D content pack. |
| `@portents/content-pf` | [`packages/content-pf/`](packages/content-pf) | Pathfinder-style content packs. |
| `@portents/setting-greywater` | [`packages/setting-greywater/`](packages/setting-greywater) | Original setting demonstrating Markdown resources and raster maps with pins. |
| `@portents/room` | [`packages/room/`](packages/room) | Experimental in-process response coordination, not a multiplayer server. |
| `@portents/site` | [`site/`](site) | Private workspace website and browser demo; not a published package. |

Content packs are data-only. `@portents/content` is a convenience bundle;
callers can build an explicit registry or add packs to a local `GameSession`.
See the [engine integration guide](packages/engine/README.md) and
[core content/storage guide](packages/core/README.md).

## Project status

- **Implemented:** deterministic core, authenticated local/self-hosted server,
  versioned campaign archives, CLI/Pi server clients, and the package boundaries
  from Decision B. See [the roadmap](ROADMAP.md) and
  [architecture record](design/002-unified-server-and-client-architecture.md).
- **Website:** durable campaigns use the authenticated server; offline mode is
  mechanics-only. Issue #16 remains open in the tracker, but migration of legacy
  browser-local campaigns was explicitly waived. The site does not silently
  delete or upload that browser data.
- **Experimental:** `@portents/room` is single-process coordination only.
  OMP/Tern support remains a capability spike, not a supported rich UI.
- **Deferred:** managed hosting, hosted account registration and readiness
  (#24–28), rich MCP App integrations and distribution (#19–23), OMP/Tern rich
  UI (#15), and campaign-owned binary assets (#41). Local/self-hosted support
  is not a hosted production-readiness claim.

## The two ideas

**Honest dice.** Every random result comes from a seeded or crypto-backed source
and can be recorded with an id. A game master that must cite `r-3f9a` for a
number cannot quietly invent one, and an id absent from the ledger is evidence.

**One tile, two projections.** A map tile is authored as ASCII art. That art is
parsed once into a grid, and both the text and the vector renderings read that
same grid — so they cannot describe different tiles. The equivalence is checked,
not promised:

```
###+###          the same tile, rendered as SVG, is verified cell by cell
#.....#          against this text: same coordinates, same kinds, and each
#.O.O.#          cell drawing the symbol its kind is supposed to use
+.....+
#.O.O.#
#.....#
###+###
```

Adding a cell kind is one row in the registry plus one shape. Forgetting the
shape is a compile error, a duplicate glyph throws on import, and exits are
derived from the art so a tile cannot claim a door it does not draw.

**Tiles are 7×7, doors always centred.** One size, one connector position per
edge, enforced by `standardTileProblems`. That is what lets tiles be laid on a
lattice and simply fit, with no edge-matching logic:

```ts
const map = composeTiles([[hall, corridor, room], [corridor, null, stair]]);
renderAscii(map);  // the whole dungeon as text
renderSvg(map);    // the same dungeon as vectors
```

A composed map is itself a `Tile`, so both projections work on a dungeon
unchanged and the equivalence guarantee comes with them. Where one tile has a
door and its neighbour has wall, the seam is sealed — an assembled map never
shows an exit into solid rock.

**Dungeons are generated connectivity-first.** A randomised depth-first walk
carves a spanning tree over the lattice, so every cell is reachable before any
tile is chosen; each cell then has a required shape and a tile is picked to match.
Most tile generators place a tile and then hunt for neighbours that fit, which
paints itself into corners and leaves disconnected fragments.

```ts
const { map, entrances } = generateDungeon(tiles, { cols: 5, rows: 4, seed: "grimhold" });
```

A connection shape is four bits, so there are sixteen. With rotation, one
authored tile per shape class — dead end, straight, bend, T, cross — covers all of
them, so a small hand-written set generates every layout.

**Sight is modelled properly.** Recursive shadowcasting over eight octants, so
you can see past a pillar on both sides but not through it, and from a doorway you
see the room beyond but not along the wall you stand in. Opacity is separate from
passability, because a chasm blocks movement but not sight and a closed door does
the reverse.

```ts
let view = withActors(createView(map, { sightRadius: 8 }), party);
view = moveActor(view, "brannoc", { x: 5, y: 12 });

renderSvg(map, {
  visibility: { visible: view.visible, explored: view.explored },
  tokens: view.actors,
  viewport: { x: 0, y: 0, width: 13, height: 7 },
});
```

Three states: unknown is not drawn at all, so the players' map cannot leak the
shape of a room they have never entered; explored is dimmed; visible is drawn with
tokens. **Terrain is remembered, creatures are not** — a goblin does not stay where
you last saw it.

## Getting started

From a source checkout:

```bash
pnpm install --frozen-lockfile
pnpm check      # quality, boundaries, licenses/artifacts, typecheck, tests, browser bundle
pnpm -r build   # build all workspace packages
pnpm manual     # build the visual-check page; open manual/index.html
```

CI additionally checks generated guidance, installed package artifacts, site
and legal artifacts, and a Docker server smoke test. macOS and Windows jobs
cover portability. See [CONTRIBUTING.md](CONTRIBUTING.md) for the exact gates.

```ts
import { roll, formatRoll, parseTileSet, renderAscii, renderSvg, exitsOf } from "@portents/core";
import { dungeonTiles } from "@portents/content";

formatRoll(roll("2d20kh1+5"));        // advantage
formatRoll(roll("6#4d6kh3"));         // six ability scores in one call
formatRoll(roll("floor((2d6+3)/2)")); // real arithmetic

const [tile] = parseTileSet(dungeonTiles);
renderAscii(tile);  // the text
renderSvg(tile);    // "<svg …>" — the same tile
exitsOf(tile);      // derived from the art, never declared
```

Dice notation follows Foundry VTT: `4d6kh3`, `2d20kl1`, `1d6x`, `4d6r1`,
`1d20min10`, `5d10cs>=7`, `d%`, `4dF`, `floor((2d6+3)/2)*2`, `8d6 # fireball`,
and a leading `6#` to repeat. Full table in [`packages/core/README.md`](packages/core/README.md).

## Playing with it

```ts
import { createRegistry, rollTableById, yesNo, sceneCheck, createPile, drawFromPile } from "@portents/core";
import { genericContent } from "@portents/content";

const registry = createRegistry([genericContent]);

sceneCheck({ registry });                        // as expected, skewed, or interrupted
rollTableById("encounters-dungeon", { registry });
yesNo("Is the portcullis still up?", "unlikely", { registry });

let pile = createPile(registry.requireDeck("crit-hits"));
const { cards, pile: next } = drawFromPile(deck, pile);   // the pile is yours to persist
```

Table entries compose, so one roll can do a lot of work:
`{{table:names-dwarf}}`, `{{roll:2d6}}`, `{{pick:north|south}}`, `{{deck:npc-sparks}}`.

The oracle is the part that makes solo play work. At a table the GM is surprised
too; alone, the temptation is to decide whatever suits the story, and then nobody
is playing. The likelihood ladder and the doubles-mean-a-twist rule are original
arithmetic, not a reproduction of any published solo system.

## The command line

```sh
portents roll 2d20kh1+5 --dc 15
portents map --rooms 9 --seed grimhold --png map.png
portents oracle "is the gate still guarded?" --likelihood unlikely
```

Stateless commands run locally; campaign commands connect to an independently
installed server. `--json` is available for scripting, while `--seed` applies to
stateless mechanics, not server-random campaign rolls. See
[packages/cli/README.md](packages/cli/README.md) for endpoint, credential, and
recovery instructions. The CLI never installs or starts the server.

## Campaign storage, archives, and recovery

For CLI, Pi, and website campaigns, the authenticated server is authoritative.
The local server stores its SQLite database at `~/.portents/portents.sqlite` by
default, or under `PORTENTS_DATA_DIR`. A separately managed server can be
configured on a remote endpoint; use HTTPS outside loopback. Native clients do
not install or start the server and never fall back to local campaign mutation
after a connection or authentication failure. See the
[server setup and recovery guide](packages/server/README.md),
[CLI configuration](packages/cli/README.md), and
[Pi configuration](packages/pi/README.md).

The server supports an online database backup, restore into a clean data
directory, and local credential rotation. Credential recovery requires access
to the server's data directory; there is no anonymous recovery endpoint.
Campaign transfer uses a version-1 archive with validation and content-pack
fingerprints. The archive version is independent of the version-2 command
protocol. Neither path silently rewrites campaign data.

The website's old browser-local campaign persistence is retired. Its offline
playground runs only stateless mechanics in memory. Decision B explicitly waived
migration of legacy browser-local campaigns; the site does not silently delete
or upload that data. Compatible Portents archives can be imported, but the
server does not convert arbitrary prototype files.

Direct library consumers can use `@portents/engine` with an explicitly supplied
`Storage` adapter, including memory, filesystem, or IndexedDB adapters. This is
separate from the authenticated server's transactional storage. See the
[engine integration guide](packages/engine/README.md).

## How the packages stay portable

The dependency direction is deliberate: core mechanics and formats sit below
local execution, protocol clients, and server composition. CLI and Pi use the
browser-safe client plus its explicit Node configuration subpath. Neither has a
production dependency on `@portents/server`; that package remains a dev
dependency for integration tests. The website uses the authenticated client for
durable campaigns and an in-memory engine session only for its mechanics-only
offline playground.

```text
@portents/core          mechanics, formats, content contracts, Storage port
@portents/core/memory   in-memory Storage
@portents/core/node     filesystem Storage (explicit Node-only adapter)
@portents/core/browser  IndexedDB Storage (explicit library use)
@portents/core/testing  published Storage conformance cases
@portents/client        browser-safe protocol, validation, and HTTP client
@portents/client/node   Node-only configuration helpers
@portents/engine        GameSession and command execution; Storage is required
@portents/server        authenticated Node application and transactional store
```

Three checks keep those boundaries enforceable:

1. `packages/core/src/isomorphism.test.ts` scans for Node APIs and DOM globals
   outside explicit platform adapters.
2. `pnpm check:browser` bundles browser-facing entry points without polyfills.
3. Bundled and custom storage adapters can run the published conformance suite;
   browser storage also runs under `fake-indexeddb` in Node tests. See the
   [core storage guide](packages/core/README.md#storage) and
   [engine examples](packages/engine/README.md).

`svgToPngBlob` needs a canvas and is exercised by the manual page rather than
Node tests. The CLI uses the optional `@resvg/resvg-js` rasterizer instead.

## Checking it by eye

Some things a test suite cannot judge. The automated tests prove the SVG and the
ASCII describe the same grid, cell for cell; they cannot tell you whether a door
*looks* like a door.

```bash
pnpm manual        # bundles lib + content, no build of either needed
open manual/index.html
```

Seven sections, each checking something a test cannot judge:

1. **A generated dungeon** as SVG beside fixed-width ASCII, with seed, size, loop
   and gap controls. It re-derives both projections in the browser and reports
   whether they agree.
2. **Fog of war** — **click a cell to move the party there.** This is the best way
   to check the field of view: stand beside a pillar, stand in a doorway, walk
   into a room and back out.
3. **PNG**, rasterised in the browser, which should be indistinguishable from the
   SVG above it.
4. **A range of tiles**, cropped, for handing a player one room at a time.
5. **Every cell kind** with its glyph, shape, and movement/sight properties.
6. **Every tile in the pack** in both projections, with its connection shape.
7. **Dice** formatting.

If a picture and its text ever disagree there, that is a real bug — the test suite
believes they match.

## Content and licensing

Content packs have their own license declarations and provenance; their contents are not all covered by the project code license. See the [content, asset, and contributor-rights inventory](licenses/content-rights.md) for declared terms and unresolved provenance questions.

The D&D and Pathfinder packs describe their respective content scope and sources in their package READMEs. Those declarations are not a legal review or guarantee.

Portents-owned software is licensed under Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). Content packs, assets, and third-party dependencies retain their own terms; see the [content, asset, and contributor-rights inventory](licenses/content-rights.md). Earlier MIT grants are not revoked.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the engineering contract, development checks, and licensing and provenance policy. Package-specific setup and behavior are documented in each package README.
