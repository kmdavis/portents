# @portents/cli

Dice, oracles, decks, random tables and dungeon maps at the command line.

```sh
portents roll 2d20kh1+5 --dc 15
portents roll 6#4d6kh3
portents odds 4d6kh3 --dc 15
portents map --rooms 9 --seed grimhold --svg map.svg --png map.png
portents table encounters-dungeon --count 3
portents oracle "is the gate still guarded?" --likelihood unlikely
portents deck crit-hits --json
```

Campaigns and recorded rolls use the authenticated shared server. Existing
stateless dice, odds, map, table, deck, and oracle commands remain direct core
library operations, preserving `--seed`, JSON output, and local PNG rendering.

## Server-backed campaigns

Campaign commands use the authenticated shared server. Set both
`PORTENTS_ENDPOINT` and `PORTENTS_CREDENTIAL` for a remote server; the HTTP
client requires HTTPS except for loopback endpoints. Run `portents config save`
to persist that remote profile. Environment variables override saved profiles.

With neither variable set, the CLI initializes a local authenticated server in
`~/.portents`, stores its credential in a private local config, and starts it
for each campaign command on an OS-assigned ephemeral loopback port. This local
mode ignores `PORTENTS_HOST` and `PORTENTS_PORT`; it never exposes its listener
on a network interface. `PORTENTS_DATA_DIR` selects a different local data
directory.

To recover a manually installed, restored, or existing local database without
its CLI credential file, point `PORTENTS_DATA_DIR` at that installation if
needed, unset `PORTENTS_ENDPOINT`, set `PORTENTS_CREDENTIAL` to its existing
credential, and run `portents config save --local`. This validates the
credential against the selected installation through a trusted ephemeral
loopback listener, then saves local mode; future commands start that installation
automatically. Unset `PORTENTS_CREDENTIAL` after saving so the saved profile is
used. This does not rotate credentials.

If the credential itself was lost, explicitly run
`portents-server credential-rotate` with `PORTENTS_DATA_DIR` set to that
installation. Rotation revokes the previous token. Set `PORTENTS_CREDENTIAL`
to the replacement, unset `PORTENTS_ENDPOINT`, and run
`portents config save --local`.

For remote configuration, set both `PORTENTS_ENDPOINT` and
`PORTENTS_CREDENTIAL`, then run `portents config save`. This stores remote mode;
unset both variables afterward to use the saved profile.

```sh
portents config save
portents config save --local
```

```sh
portents campaign create "Greywater" --system dnd5e --json
portents campaign list
portents campaign roll <campaign-id> "2d20kh1+5" --dc 15
```

`campaign roll` is server-random and recorded atomically; `--seed` remains
available for stateless commands. Mutations retry once with the exact same
idempotency key after an ambiguous failure. If no valid response is received,
the CLI prints replay instructions with the original key and, for a roll, the
original `--expected-revision`. Use both values to retry a roll; supplying a
key without its original revision is rejected because it could target a newer
campaign state. JSON output includes the committed revision.

**`--seed`.** Stateless commands are reproducible locally. Campaign rolls use
server-owned randomness and ledger identity.

**`--json`.** A dice roller is exactly the sort of thing people script against,
so every command has a machine-readable form:

```sh
$ portents roll 2d6+3 --seed j --dc 5 --json
{
  "expression": "2d6+3",
  "seed": "j",
  "results": [{ "total": 9, "dice": [{ "die": "2d6", "rolls": [4, 2], "kept": [4, 2] }], "outcome": "success" }]
}
```

**`--seed`.** Same seed, same result, forever. A bug report can carry the seed
that caused it, and a dungeon regenerates exactly from the one printed beneath it.

## Exit codes

A script needs to tell "I called it wrong" from "it could not do that":

| Code | Means |
|---|---|
| `0` | Fine |
| `1` | It ran and failed -- a dice expression that will not parse, a file it could not write |
| `2` | You called it wrong -- unknown command, unknown flag, missing argument, out-of-range value |

An unknown flag is an **error, not an ignored token**. A typo'd `--seed` would
otherwise silently produce a different result and look like the tool misbehaving.

## Maps

`portents map` builds a rooms-and-corridors dungeon from 7×7 tiles, carved as a
spanning tree first so the result is **connected by construction** rather than by
luck. Three outputs, all of the same dungeon:

- `--out map.txt` -- the ASCII grid, which is also what it prints
- `--svg map.svg` -- the library's vector renderer
- `--png map.png` -- the same vector, rasterised

The vector is the library's own renderer, not a picture of the characters. The
tile suite already proves the ASCII and SVG projections describe the same tile, so
the image cannot drift from the text printed beside it.

`--png` needs `@resvg/resvg-js`, an **optional** dependency because it ships a
native binary. Without it, `--png` says what to install rather than failing with
an unresolved module. A text-only install does not pay for a compiler.

## Colour

Colour when a terminal is attached, plain when the output is piped, and never
when `NO_COLOR` is set. Nothing writes escape codes into a stream another program
is reading.

