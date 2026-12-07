# Linux aggregate coverage summary

Source tree `a8fc179cf1b84ddee316cfc69ad506a5446d7d5c`, lock SHA-256 `9a6125b188ae499d7aff210968f4e2ccf1c04d5912ef37261c9e0d4e996e846d`; actual GitHub merge SHA `eeb2b93855063588cb3c864b419dd6fe1ba9aae1`. Coverage run 47870669995, artifact 16083250772; artifact digest is in `artifact-digests.json`. c8 11.0.0; 158 eligible source files. Exact inventory, per-file counts and aggregates are in `coverage-summary.json`.

Native test totals: **1,880** (1,879 passed; 0 failed; 0 cancelled; 1 skipped; 0 TODO). The one skipped test is root `scripts/audit/audit-tools.test.mjs`, name `c8-coverage-feasibility`, reason `run the c8 feasibility gate separately from aggregate coverage`.

c8 remaps V8 precise coverage to Istanbul via source maps. A line is covered if any mapped statement on that line executed; function and branch counts use Istanbul counters. These percentages are not cross-engine comparable and are not semantic path proof. Type-only/blank/comment source line treatment and other reported limitations are documented in the machine-readable summary.

| Workspace | Line covered / total | Function covered / total | Branch covered / total |
|---|---:|---:|---:|
| portents-workspace | 1,481 / 3,454 | 62 / 111 | 511 / 695 |
| manual | 0 / 81 | 0 / 2 | 0 / 2 |
| @portents/cli | 684 / 695 | 23 / 23 | 178 / 226 |
| @portents/client | 1,450 / 1,527 | 56 / 57 | 568 / 664 |
| @portents/content | 63 / 63 | 0 / 0 | 1 / 1 |
| @portents/content-dnd | 280 / 311 | 0 / 1 | 8 / 9 |
| @portents/content-generic | 3,423 / 3,423 | 0 / 0 | 35 / 35 |
| @portents/content-pf | 213 / 213 | 0 / 0 | 6 / 6 |
| @portents/core | 11,015 / 11,427 | 569 / 597 | 2,879 / 3,159 |
| @portents/engine | 848 / 876 | 26 / 28 | 327 / 364 |
| @portents/guidance | 44 / 44 | 2 / 2 | 3 / 3 |
| @portents/identity | 190 / 190 | 18 / 18 | 51 / 54 |
| @portents/pi | 1,662 / 2,054 | 50 / 56 | 418 / 567 |
| @portents/room | 518 / 576 | 25 / 28 | 161 / 200 |
| @portents/server | 1,810 / 2,649 | 128 / 135 | 602 / 760 |
| @portents/setting-greywater | 47 / 111 | 0 / 1 | 1 / 2 |
| @portents/site | 1,885 / 3,449 | 75 / 93 | 305 / 395 |

| Critical path group (groups may overlap) | Line covered / total | Function covered / total | Branch covered / total |
|---|---:|---:|---:|
| Core dice/limits | 1,068 / 1,153 | 51 / 52 | 381 / 454 |
| Campaign/ledger/transactions | 2,113 / 2,147 | 142 / 147 | 664 / 733 |
| Storage atomicity/rollback | 1,848 / 2,020 | 146 / 160 | 393 / 459 |
| Core adapters | 562 / 676 | 57 / 67 | 123 / 146 |
| Maps/projections/resources | 2,898 / 2,925 | 123 / 126 | 775 / 811 |
| Shared execution | 839 / 867 | 26 / 28 | 326 / 363 |
| Client validation/transport/config | 1,450 / 1,527 | 56 / 57 | 568 / 664 |
| Auth/ownership | 1,029 / 1,083 | 68 / 69 | 346 / 424 |
| Server transaction/admission/replay | 1,157 / 1,245 | 89 / 92 | 398 / 495 |
| Archives/runtime | 632 / 769 | 39 / 41 | 203 / 262 |
| Host delivery/config/recovery | 4,231 / 5,916 | 148 / 170 | 901 / 1,186 |

Meaningful gaps for disposition are specific rather than a threshold: `packages/core/src/map/generate.ts:175-177` all-cells-carved fallback has a concrete targeted `gapChance: 1` unit-test disposition; dice token cap lines 231-232, unknown-function branch 270-271 and modulo line 315 merit narrow follow-up tests; `firstPresent` lines 304-305 is unreachable after its invariant. Archive validation is covered. Crash recovery belongs to #24; host delivery/security/SLO concerns remain scoped to #24/#26/#28.
