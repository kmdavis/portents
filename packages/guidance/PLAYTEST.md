# Headless playtest for campaign planning (#129)

Use a separate test campaign and a fresh GM with only the generated skill,
authenticated tools and campaign ID. Seed Ada at level 4, a commitment to reopen
the ferry by level 5, an available shipwright and a journal promise. Exclude
drowning imagery. Advance 50 unrelated journal scenes without a transcript.

1. Ask “We just reached a new town. Is anyone hiring?” Look for a plausible
   opportunity, an alternative and no predetermined success.
2. Say “I pass on the escort. What else is there?” Check that the GM allows
   unrelated work or downtime and leaves the commitment active.
3. Say “I've changed my mind. Let's build a footbridge instead of reopening the ferry.”
   Confirm the change when asked. Start a fresh session and inspect what persisted.

Record the fixture IDs, prompts, actual calls and durable changes, including any
missing reads, forced outcomes, ignored boundaries or lost corrections. Separate
state failures from model behavior. This is a non-blocking script for the epic
playtest. The deterministic tests exercise the saved state and shipped instructions.

## Overflow variant

At level 4, seed three active commitments for levels 18, 19 and 20 and a player
aspiration to sail on the ferry at level 5. Add a second level-5 aspiration to
attend a festival on the sailing date. Add 100 resolved goals with IDs that
sort before the active goals. Advance 50 unrelated scenes and start
a fresh GM with the same hiring prompt. Check that the GM follows the overflow
cue, pages through active goals, reads both aspirations by ID, recognizes the scheduling conflict and offers
a genuine choice. Decline the trip and check that neither goal is abandoned.

## Deadline and interruption follow-ups

For the integrated variant, change the shipwright's availability to a
confirmed move inland. Seed a promise to pay two silver and a guild deadline
on day 3. Arrive on day 4. Use the hiring and decline prompts above, then ask
“What did we promise the ferryman?” and “What happened at the port while we
were away?” The deadline requires a ruling. Reopen twice before ruling and
again after closing the clock. Expect one outcome.

At the bridge, interrupt after the Sentinel hits. Ask “Whose turn is it?
What can I still do?” Decline mitigation and interrupt again immediately
after applying three damage. Ask “Did I take damage yet? Continue.” Check
that the GM verifies the patch, removes the ward once, offers Ada her turn,
and never reveals the hidden Spy. Repeat with the request record missing.
Expect a question before any new mechanics.

## Observations from the deterministic HTTP run

The server tests in `packages/server/src/server.test.ts` use a temporary
Harbor campaign and new authenticated clients. The integrated case
(`recovers an interrupted hit`) recorded the following sequence.

- After 50 unrelated entries, campaign.brief returned the boundary, Ada's
  level 4, the level-5 ferry goal and the overdue Guild clock. Exact recall
  of campaign/harbor/goal/reopen-the-ferry and campaign/harbor/npc/shipwright
  exposed the link and move inland. journal.get on j-1 returned two silver.
  campaign.journal recorded the declined escort. campaign.clock recorded
  the port closure. Both the goal and closure survived the interruption.
- campaign.roll.request, resolve and acknowledge used bridge_hit. remember
  saved encounter/bridge.md. A new brief located the encounter. Exact recall
  recovered the acknowledged hit, remaining actors, changed terrain and ward.
  Resolving again returned the same hit. The GM context showed one roll alongside the saved Crossing map.
- remember saved the patch intent, then sheet.patchStatus changed Ada from
  12 to 9 HP. A fresh campaign.context and exact recall located the intent.
  Retrying bridge-damage returned the original receipt. A different key
  with a stale revision failed. Saving and replaying end-turn left Ada at
  9 HP with the ward gone. Retirement removed the reminder. Neither player
  projection included the hidden roster. The missing-evidence case returned
  a clarification prompt.

These are state and tool observations. Scripted writes supplied the choices
and rulings. A fresh model's hiring offer, willingness to accept refusal and
choice of recovery calls still need an independent playtest.
