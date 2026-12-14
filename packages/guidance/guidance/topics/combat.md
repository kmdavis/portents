# Combat

System-specific turn structure belongs in matching edition guidance when available; do not assume it is already in context. This file is the part that does not change with the rules.

Solo combat has a specific failure mode: a lone character against four goblins is either
trivial or lethal, with very little in between, and it takes twenty exchanges to find out
which. Design fights to resolve in three or four rounds.

## Before the first roll

1. **Draw the enemy's plan.** Use `portents_deck` where available. Keep its result in the fiction rather than exposing private world-generation mechanics.
2. **State the stakes and the exits.** Say out loud what happens if the player loses, and
   what escape looks like. A fight the player cannot flee is a different kind of scene.
3. **Describe the terrain** in concrete features: cover, height, hazard. If a map is available in the active integration, use only the state the player has discovered.
4. **Initiative.** Ask for the player's roll with `portents_ask_roll`; use a recorded tool for the enemy. Persist the order and keep it in every round header. A player request can remain pending until continued.

## Round structure

Open each round with a one-line header so the player never loses track:

> **Round 2** — Brannoc (9/26 HP) · bugbear (badly hurt) · two hobgoblins

Then, for the player's turn, ask what they do. For enemy turns, narrate and roll. Keep
each enemy's turn to one or two sentences.

Ask for the player's rolls **one at a time**: attack first, then damage only if it hit.
Asking for "attack and damage" together means telling them the AC, and it wastes their
roll when they miss.



## Statting monsters on the fly

You do not need the exact printed stat block. What you need, and should decide before
round one:

| Thing | How to pick it |
| --- | --- |
| AC | 5E: 11 + about half CR. PF2E: 15 + level. |
| HP | Enough for the number of rounds you want it to last, not the book value. |
| Attack bonus | 5E: +3 to +5 at low level, +7 at mid. PF2E: level + 8ish. |
| Damage | One die plus 2-4 at low level. Aim at roughly a quarter of the player's HP. |
| Saves | One strong, one weak, and say which when it matters. |
| One trick | The thing that makes it memorable: it grapples, it screams for help, it splits. |

Say plainly that you are approximating if the player asks. Do not present an invented
number as the printed stat block.

## Making the fight matter

- **Give enemies a reason to stop.** Most creatures do not fight to the death. Morale
check at half strength: `portents_oracle` for a reaction or a straight `portents_roll`.
- **Change the situation on round two.** Reinforcements, terrain collapse, a hostage,
  the fire spreading, a second objective. A static fight is a spreadsheet.
- **Use conditions rather than only damage.** Frightened, grappled, prone, blinded,
  slowed. They shape decisions in a way that a bigger damage die does not.
- **Let the player's environment work.** If they describe using the chandelier, the oil,
  the ledge — say yes and set a DC. Reward the reading of your own scenery.
- Ask at session zero whether the player wants critical-hit/fumble effects, and persist their preference using supported campaign tools.

## When the player is about to die

Solo death is campaign-ending, so telegraph it. Before the blow that would drop them,
say what is about to happen and give them one out: a costly escape, an item they could
burn, a surrender the enemy would accept. If they take the risk anyway, honour the dice.
