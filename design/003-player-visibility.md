# Shared player visibility

Player disclosure is a projection of authorized campaign state, not an authorization role. The server authenticates a principal and authorizes campaign ownership before reading campaign data or looking up a replay receipt. The optional request-level `projection: "player"` selects an output policy only; it never grants access, selects a participant, or changes resource policy. `campaign.playerView` is the first-class shared projection. Web, CLI, Pi/OMP, and MCP consumers must render that result rather than inventing host-specific disclosure rules.

## Audience composition

- A resource or sheet with no audience classification is GM-only. Legacy scenes and clocks without an audience, and legacy journal text without a validated journal index, are also GM-only.
- `all` is the only audience currently usable by a player projection. `participant/<id>` remains private because the identity model has no trusted campaign membership. A caller-supplied ID is never a viewer identity.
- Visibility composes by intersection: a child must be visible under both its parent policy and its own policy. A missing child policy inherits the parent; a missing root policy defaults to GM-only. A child cannot widen a private parent. Unknown or malformed values fail closed.
- The player result is assembled from explicit field allowlists. Resource links, arbitrary metadata, campaign counters, GM summaries, and ledger listings are omitted. A resource body or entire character sheet is atomic: it is included only when its root resource is explicitly `all`. Unknown structured fields are not projected. Resource references and links are omitted rather than followed or resolved.
- `campaign.context` retains its existing strict behavior and shape. It is not expanded to supply the player view.

## Player projection

`campaign.playerView` returns only campaign name/system, explicitly public character sheets, public scene and clocks, public journal entries and resources, player-audience durable rolls, and public maps. It does not accept a participant ID. Player roll results retain only lines, totals, and ledger event ID/kind references; unknown nested fields are excluded. Unsupported command results requested with `projection: "player"` are returned as the content-free `redacted` result; empty mutation results remain empty.

Map state has distinct layers. Persisted terrain discovery is stored as cell indexes in existing map-resource metadata; remembered terrain is discovered terrain that is not currently visible; current visibility is recomputed only from saved player-character and ally positions, never from enemy visibility settings. Live non-party actors are emitted only when currently visible; party actors are always present. Returned terrain art masks cells that are neither discovered nor visible. Map feature disclosure inherits the public map audience and intersects the feature policy: an omitted audience inherits; GM-only, participant-specific, unknown, malformed, or out-of-bounds features remain hidden. Every feature also requires current visibility. SVG, seed, resource metadata, links, and hidden features are omitted. If terrain art changes, stale discovery and actor/feature state is discarded unless supplied again.

## Mutation retries and replay

The server checks current ownership inside the mutation transaction before replay lookup. The idempotency fingerprint covers the semantic command, not the output projection. Mutation effects and the original response are committed once. `campaign.roll.visibility` may change an action's audience after execution; for a player-projected durable-roll response, the server opens a fresh authorized read transaction and checks the action's current audience/status before returning the stored receipt result. A visibility change can therefore redact an old result or permit its stored result later; the action is never rerun to reconstruct a response. Projected errors use the same content-free unavailable response so private identifiers and values are not reflected in error details.

## Compatibility and export

Visibility annotations use existing campaign and resource files: resource frontmatter, sheet frontmatter, campaign frontmatter, map-resource metadata, durable-roll action files, and the versioned `journal-index.json` entry metadata. Index ranges are UTF-16 offsets into `journal.md`; archives v2 validate the index structure, audiences, ranges, and matching journal text. Archives v1 remain importable without an index, preserving conservative legacy journal visibility; exports use v2 when the index file is present and v1 otherwise. Full campaign archive export stays an explicitly authorized owner operation.
