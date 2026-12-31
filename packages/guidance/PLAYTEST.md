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
