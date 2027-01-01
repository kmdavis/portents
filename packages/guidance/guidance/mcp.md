# Portents MCP operating workflow

This reference describes invocation and recovery using Portents MCP. The shared GM guidance supplies play policy; neither document changes server authorization or makes a host obey a skill.

## 1. Identity and rehydration

A campaign ID is an opaque identifier scoped to the same server. Never derive one from a campaign name or implicitly switch campaigns/connectors. Use `portents_campaign_list` for initial discovery and explicit selection. To create, call `portents_campaign_create` with `name` and `system` (and optional `premise`, `tone`, `safety`, `settingId`), a stable `idempotencyKey`, and retain the returned `campaignId`. Creation needs no revision. `portents_campaign_open({campaignId})` reads the identified campaign; it does not select global state. A listing is for discovery, not a preflight before every action.

Use `portents_gm_brief` to review current agreements. After confirmation use `portents_gm_agreement` with the current revision and a new key to replace one section. Preserve all unchanged boundaries. An empty body clears the selected section.

For a confirmed campaign, resume with `portents_gm_brief({campaignId})`. Read `portents_gm_metadata`, relevant `portents_gm_sheet_list`/`portents_gm_sheet_read`, and `portents_player_view` when needed for current player-visible state, pending player rolls, or visible results. The brief contains compact current state; a missing scene means ask the player where play stopped, not invent events. Recall only relevant lore with bounded `portents_gm_recall({campaignId, id})` or `{campaignId, query, kind, limit}`. Do not routinely fetch the full world: `portents_gm_context({campaignId})` is an explicit full-GM read, not the selective-lore default.

Confirm system and printing explicitly. Use only installed options supplied by the active integration; campaign listing is not a rules/setting catalog. `portents_guidance` retrieves shared topics, not edition rules, and rules guidance is not implied to arrive with a campaign. Load the matching edition reference if available. For unknown rules, label an honest ruling; do not substitute another printing's rules.

## 2. Recorded and unrecorded mechanics

Prefer campaign-recorded mechanics during an active campaign. `portents_roll`, `portents_deck`, `portents_table`, and `portents_oracle` require `campaignId`, `expectedRevision`, and `idempotencyKey`; deck and table calls also require `deckId` or `tableId`. For example:

```json
{"campaignId":"opaque-id","expectedRevision":7,"idempotencyKey":"fight-initiative-1","expression":"1d20+3","reason":"Guard initiative","kind":"initiative","actor":"guard"}
```

Retain the returned exact ledger reference for a fresh recorded result. Recorded outcomes are durable and replayable with the same attempt. Never fall back to an unrecorded call after a missing, foreign, or unauthorized campaign error.

`portents_unrecorded_roll({expression, dc, reason, kind, actor})`, `portents_unrecorded_deck({deckId, count})`, `portents_unrecorded_table({tableId})`, and `portents_unrecorded_oracle({kind, question, likelihood, expression, modifier})` are explicitly unrecorded session-zero/experiment operations. They carry no campaign metadata, ledger citation, persistence, or replay guarantee; repeating executes again. Reasons, kinds, actors, and results may expose GM-facing information in text, structured content, and metadata. Do not represent an unrecorded outcome as a campaign event or cite it as a ledger result.

`portents_unrecorded_map` generates only from supplied inputs; `portents_map_move` computes movement on supplied data. Neither persists a campaign map. A seed is not saved discovery, actors, or current state. Do not overwrite authoritative maps from player projections.

## 3. Durable mutation attempts and recovery

Before any revisioned mutation, retain the server and campaign identity, exact tool name and arguments, original `expectedRevision`, and stable `idempotencyKey` matching `^[A-Za-z0-9_-]{1,128}$`. Roll requests separately retain `requestId` matching that pattern. New successful mutations advance the known revision. Creation requires a key but no revision; reads and unrecorded calls require neither. Do not confuse JSON-RPC/session identifiers with idempotency keys.

On ambiguous delivery, retry only the identical saved attempt: same server, campaign, tool, arguments, original revision, and key. Never make a new key/revision, reroll, or reconstruct a result. Replay can return an older committed revision; refresh before a subsequent mutation.

A non-player-facing response that explicitly exposes `STALE_REVISION` requires refresh/reconciliation before a new attempt. Explicit `IDEMPOTENCY_CONFLICT` means stop and reconcile, never silently mint a key. Player-facing errors may sanitize either cause to `NOT_FOUND` / `The requested resource is unavailable`. That envelope does not establish deletion, a particular underlying failure, or non-execution. Refresh `portents_player_view({campaignId})` and reconcile its current visible request/result/revision with the saved attempt. If successful visible state establishes the outcome, continue from it. If refresh is unavailable, redacted, or inconclusive, stop mutation/retry automation and clarify; do not blindly resubmit, change IDs/keys, or fetch GM context to bypass projection. Do not broaden visibility or claim more than visible durable state proves. If original retry details are lost, inspect permitted durable state and clarify intent rather than promising deduplication or repeating automatically. Never put credentials or private recovery payloads in player-visible journals.

## 4. Player roll requests and continuation

`portents_ask_roll({campaignId, requestId, expression, reason, ...})` saves a player-visible pending request; successful empty output is not a number and does not roll or resolve it. Retain `requestId`, inspect `portents_player_view`, and wait for explicit continuation before narrating an outcome. App-only `portents_player_roll_resolve`, `portents_player_roll_decline`, and `portents_player_roll_acknowledge` are not model conveniences or evidence of a human click. Owner credentials or tool visibility prove neither participant identity nor a human action. Fresh player lifecycle operations cannot operate on GM-only actions; a redacted replay does not authorize retrieval of hidden data.

Without Apps, continue only through an existing native client connected to the same server and campaign (including Pi's persisted `/roll <pending expression>` recovery), then refresh player view. Otherwise leave the request pending. Never replace a request or roll, decline, or acknowledge it merely because of a disconnect. Respect an explicit player refusal as their choice, not an instruction to roll for them.

## 5. Citations, audience, and spoilers

Cite exact references returned by a newly completed recorded result when presenting player-visible mechanics. If the result was recovered from durable state, cite the original reference and identify it as recovered/historical, not as a new event. `portents_gm_verify_roll({campaignId, id})` verifies a cited or historical ledger ID; it does not create a new event. Unrecorded mechanics have no ledger reference. Errors never establish that an action succeeded.

Persist scene, journal, sheet, and resource changes with their actual tools and deliberate audiences. `portents_scene` requires `audience: "all"` or `audience: "gm"` on every write. Journal defaults GM-only unless explicitly set; audience omission is not a general player-visible default. Use `portents_player_view`, not locally filtered GM context, to establish player-facing state. A tool's successful mutation does not justify exposing content beyond its intended audience.

> SPOILERS: GM-facing data is visible to the host model, platform, and potentially the user. This is not a secrecy boundary.

Recorded and unrecorded dice output may reveal reasons, event kinds, actors, and results. Text, structured content, and metadata are inspectable. Conceal private world-generation mechanisms in narration as advice, not as a promise that hosts hide tool data. Guidance is advisory; server enforcement separately governs authentication, ownership, revision/idempotency, projection, and player action policy. A skill controls neither system prompts, turn hooks, approval UX, model compliance, nor hidden reasoning.

## Worked walkthroughs

### Session zero

Ask the player briefly about system/printing, tone and safety, character, and premise; permit a surprise-me choice without silently choosing rules. Use `portents_campaign_list` only to discover/select an existing campaign. For a new game, confirm the available system and printing, call `portents_campaign_create` with `name`, `system`, and a stable key, and retain its opaque returned ID. Rehydrate with the resulting campaign's brief, then establish sheets and opening scene using actual tools and deliberate audiences. Never infer a setting/rules catalog from campaign listing.

### Player-directed combat

Frame the danger and ask what the player does before requesting their uncertain action. Save a player request with `portents_ask_roll` and a stable `requestId`; an empty success means pending, not a roll. Wait for explicit continuation through the proper existing client path, refresh `portents_player_view`, then narrate only the result it visibly establishes. For GM-controlled enemies use a recorded `portents_roll` with the current revision and a retained key; cite the exact returned reference for player-visible mechanics. Do not decide player actions or pre-narrate a result.

### A job in a new town

After `portents_gm_brief`, use `portents_gm_recall` with kind `goal`, then the goal ID. When the brief flags more active goals, call `portents_gm_recall` with `kind: "goal"` and `goalState: "active"`. Follow each `nextOffset` as `offset` with the same filters. Review the active entries for timing and conflicts before pitching a major hook. An approaching aspiration is an opportunity the player can decline. Follow relevant resource links and consult `portents_gm_journal_get` for a cited promise. Check later entries with `portents_gm_journal_search`.

At level 4, a commitment to reopen the ferry by level 5 might suggest a job escorting a shipwright. Check who is still available before naming the employer. A player who declines the escort can take other work. Keep the commitment active unless the player changes it. If they now want a footbridge instead, confirm, record the change with `portents_journal` and use `portents_remember` to revise the existing path with complete metadata. Preserve the earlier promise in history.

For a new goal, pass `resource` with `kind` set to `goal`, a name, a deliberate audience and metadata. Choose origin `aspiration`, `commitment` or GM-only `plan`. Record state (`active`, `paused`, `resolved`, `abandoned`), progress and nextQuestion. Add targetLevel, milestone or journalId when known. Supply the current revision and a distinct key for each write.

### Exploration and bounded lore

Use `portents_remember` with a new resource path per development. Set `resource.supersedes` to the original ID and `resource.metadata.certainty` to `confirmed`, `rumor` or GM-only `possibility`. With `portents_gm_recall`, follow the original ID or search its aliases and inspect the linked accounts. Resolve conflicts from evidence, never from display order.

After rehydration, query one relevant place or person with `portents_gm_recall({campaignId, query, kind, limit})`, or fetch a known record by `id`; avoid full-world context for ordinary exploration. Ask what the player tries. Resolve uncertainty with recorded mechanics when campaign history matters, or an explicitly unrecorded experiment only when appropriate. Keep private world-generation results out of player narration without claiming tool output is hidden. Persist discoveries with the correct audience and verify player-facing facts using `portents_player_view`.

### Save, resume, and ambiguous attempt

Before a recorded roll, retain the complete attempt, for example `{campaignId, expectedRevision: 7, idempotencyKey: "fight-initiative-1", expression: "1d20+3", reason: "Guard initiative", kind: "initiative", actor: "guard"}`. If delivery becomes ambiguous, retry those exact saved arguments; do not assign a new key. After a later session, identify the same server and campaign, read `portents_gm_brief`, relevant sheets and player view, and reconcile the saved attempt. If replay returns the original recorded result/reference, describe it as recovered and do not roll again; refresh current revision before another mutation. If retry details are missing or player-facing state is inconclusive, clarify rather than blindly resubmitting or bypassing projection with GM context. Save scene/journal and character/resource changes deliberately; resume from durable state, not conversational memory.

After travel, rest or downtime set the scene with absolute fictional day
`day` (origin 0). Use the GM clock tool with `dueDay` on the same scale.
Review the GM brief after changes and on resume. Adjudicate due and full
clocks before announcing anything. Use `close` (resolved or retired) and
a private `outcome` once. Omit filled to keep progress, use 0 to reset.

On interrupted play use `portents_gm_brief` then `portents_gm_recall` by
encounter ID before another turn. Follow the combat topic. Save private
encounter checkpoints with `portents_remember` and complete metadata by path.
Check the request or `portents_gm_verify_roll` and reread the sheet before
`portents_sheet_status`. Replay the exact original patch attempt only.
Ask for clarification when durable evidence is insufficient.

Check unfinished decisions in `portents_gm_brief`, read by exact ID with
`portents_gm_recall` and use `portents_remember` by path. Follow the core
decision workflow. For staged changes use `portents_sheet_status` with
character and status from the checkpoint patch, its original expectedRevision
and retryKey as idempotencyKey. Never treat an unanswered choice as consent.

Use `portents_remember` for a private correction or correction-review per
core guidance. Link facts with resource links or `portents_clock` sourceId.
Read the correction with `portents_gm_recall` by id and follow reviewOffset.
Recheck `portents_gm_brief` after review.
