# Foundation audit executable evidence (#53)

This is the durable reproduction and methodology entry point for the first measured audit baseline. Detailed canonical evidence is in [`audit/53/cbd41eaf3d3a819429987a60a4edf5f0efa78de1/`](audit/53/cbd41eaf3d3a819429987a60a4edf5f0efa78de1/README.md). It includes the retained raw benchmark samples/snapshots, coverage inventory and per-file counts, selection/attempt records, artifact digests, command results and verifier output. The earlier `audit/53/44e2dddb33d4047dbf118c3c3cacf59b28c133e0/` remains historical and superseded; its Windows totals must not be treated as canonical.

## Source and provenance

Final branch source SHA: `cbd41eaf3d3a819429987a60a4edf5f0efa78de1`. Canonical benchmark run ID `2026-12-07T16-48-28-711Z-2435`, workflow 47870876314, artifact 16083496531; canonical Linux coverage workflow 47870669995, artifact 16083250772. Artifact digests are recorded in the bundle `artifact-digests.json`.

Hosted coverage executed GitHub merge commit `eeb2b93855063588cb3c864b419dd6fe1ba9aae1`, not the branch source SHA. Its tree `a8fc179cf1b84ddee316cfc69ad506a5446d7d5c` and lockfile SHA-256 `9a6125b188ae499d7aff210968f4e2ccf1c04d5912ef37261c9e0d4e996e846d` equal the canonical benchmark's production tree and lock. Do not label the merge SHA as branch SHA.

Canonical benchmark ran Node v26.14.0 / V8 14.6.202.34-node.58, pnpm 10.28.0, Linux x64 Ubuntu 24, Intel Xeon 6975P-C, 4 logical CPUs, image `ubuntu24/20261129.29.1`. Coverage ran Node v26.14.0 / same V8 and pnpm, Linux x64, AMD EPYC 9V45, 4 logical CPUs. These are hosted shared runners, not dedicated hardware. Production source, workload, methodology and harness fingerprints are retained separately in raw artifacts; do not collapse them into one comparison hash.

## Reproduction and verification

From repository root with the pinned Node/pnpm toolchain and native SQLite build prerequisites:

```sh
pnpm install --frozen-lockfile
pnpm test:coverage
pnpm bench:baseline --describe
pnpm bench:smoke
pnpm bench:baseline
pnpm audit:verify audit/53/cbd41eaf3d3a819429987a60a4edf5f0efa78de1
```

The described baseline matrix has 48 configurations, 144 sequential fresh workers, 4,320 measured samples and 33,480 timed operations; each worker uses 5 warmups and 30 measured samples. Fast dice cases batch operations and report batch-average ms/op. Worker-level summaries and pooled min/max, p25/p75, median, p95 and IQR are retained and shown in `benchmark-summary.md`; raw durations, memory and storage snapshots remain in the three raw JSONs. Smoke runs the full matrix once without being represented as a performance baseline. Do not rerun the entire canonical matrix just to reproduce evidence; it is pinned to the immutable selected SHA and is not a fastest-run selection.

Recorded final-source checks: `pnpm check:quality`, `pnpm check:boundaries`, `pnpm bench:baseline --describe`, `pnpm bench:smoke`, and local `pnpm test:coverage` passed. Hosted CI and Audit evidence workflows passed on final source SHA. Windows/macOS are functional CI evidence only; Linux c8 is the aggregate coverage run. Exact command/platform records are in bundle `command-results.json`.

## Coverage scope and semantics

Coverage includes 158 eligible maintained source files, with exact inventory and per-file counts in `coverage-summary.json`. c8 11.0.0 remaps V8 precise coverage through source maps to Istanbul. A line counts as covered when at least one mapped statement on it executed; functions and branches use Istanbul counters. This is not cross-engine comparable and is not proof that every semantic execution path was tested. No coverage percentage threshold is enforced.

There were 1,880 test outcomes: 1,879 passed, 0 failed, 0 cancelled, 1 skipped and 0 TODO. Sole skip: root `scripts/audit/audit-tools.test.mjs` / `c8-coverage-feasibility`, reason `run the c8 feasibility gate separately from aggregate coverage`.

Targeted uncovered paths and dispositions: `packages/core/src/map/generate.ts:175-177` all-cells-carved fallback merits a targeted `gapChance: 1` unit test. Dice token cap lines 231-232, unknown-function branch 270-271, and modulo line 315 are narrow follow-up test candidates. `firstPresent` lines 304-305 is unreachable after its invariant. Archive validation is covered. Crash recovery remains #24; host delivery/security/SLO are outside this evidence and remain scoped to #24/#26/#28. Critical-group totals overlap, are not additive, and must be read as counts, not universal semantic guarantees.

## Feasibility, dependency, and licensing review

The isolated `c8-coverage-feasibility` gate passed on Node v26.14.0 with `c8@11.0.0`, using `--all` and explicit `--include=**/*.ts`. It verified type-stripped TypeScript attribution; coverage of a module loaded only by a subprocess; `--all` inclusion of an unloaded source with zero statement hits; untaken branch counters; one native test summary with the intentional skip identity/reason and no duplicated suite totals; and nonzero exit propagation for a failing child test. Aggregate coverage intentionally skips this separate gate and records its reason above.

`c8@11.0.0` is a root development-only dependency; the lockfile and license inventory are updated, and existing license/security gates remain enabled. c8 is ISC-licensed; the reviewed transitive license set is MIT/ISC/BSD/BlueOak. The workspace license inventory still records 15 existing exceptions and 64 packages without root license/notice metadata; this change does not clear them. No production dependency changed. The repository security review has no high/critical findings; existing findings remain GHSA-x3ff-w252-2g7j (moderate, `@stablelib/ed25519@1.0.3`, no patched registry version found) and GHSA-3924-r96c-gp9w (low, `minimatch@11.0.8`, fixed in 11.0.10). No new c8-specific advisory was identified.

## Benchmark attempts and limitations

The first complete valid dataset for the selected source is canonical, regardless of values. Two complete earlier artifacts are retained as superseded, not discarded: run `2026-12-07T16-30-24-602Z-2439` (workflow 47867172771, artifact 16082335494) completed benchmark work but its aggregate Linux coverage gate failed because suite events were counted as test outcomes; the suite-event accounting fix is included in final source. Run `2026-12-07T15-16-49-934Z-2425` (workflow 47852012017, artifact 16072344976) predates complete storage snapshot instrumentation. Their provenance and exact artifact digests are indexed in `attempt-index.json` and `artifact-digests.json`.

The workload is bounded and synthetic. Benchmarks are not network/TLS/browser/inference load, service SLOs, or significance tests. Memory probes are snapshots rather than transient peak-allocation measurements; hosted hardware is shared. There is no historical equivalent coverage/performance measurement to claim improvement over #42. Archive validation evidence does not establish forced-crash recovery, which belongs to #24. This evidence makes no production-readiness, comprehensive security, hosted cost/abuse or full crash-recovery claim. For related dated dependency/license context, see [#50](https://github.com/kmdavis/portents/issues/50), [license records](licenses/README.md), [#51](https://github.com/kmdavis/portents/issues/51), [dependency security review](DEPENDENCY-SECURITY.md) and [its baseline](DEPENDENCY-SECURITY-BASELINE.md); these are distinct from the measurements recorded here.

## Post-canonical review corrections

The follow-up verifier validates the actual coverage and canonical benchmark Git objects, trees, lockfile hashes and harness blobs; derives the complete source inventory and package/test identities from the measured source; and requires all 11 critical groups, the independently pinned 48-configuration census, exact worker/sample/operation totals, clean-source claims, a pre-start selection record, and exact attempt/run-file reconciliation. Regression tests reject deleted configurations, workers, groups, mismatched source claims and other tampering; superseded historical runs remain readable.

The HTTP benchmark now checks `result.type`, totals and `result.ledger` against durable ledger rows for stateless, recorded and replay rolls. These assertions and storage reads occur after the timed operation. The source/methodology and timed workload are unchanged; `pnpm bench:smoke` passed all 48 configurations after the assertion correction. The existing canonical full run remains pinned to `cbd41eaf3d3a819429987a60a4edf5f0efa78de1`; it was not rerun. Selection timestamps are millisecond-resolution, so equality with the worker start timestamp is accepted; a later selection timestamp fails verification.
