# #53 audit evidence — `44e2dddb33d4047dbf118c3c3cacf59b28c133e0`

This evidence measures the immutable implementation commit above. Its Git tree is `c727744503b474a92144c1372d968568183c0238`; the lockfile SHA-256 is `9a6125b188ae499d7aff210968f4e2ccf1c04d5912ef37261c9e0d4e996e846d`. This evidence-only directory is added later and was not part of the measured source.

## Canonical run selection

Canonical run: **GitHub Actions run [#47852012017, attempt 1](https://github.com/kmdavis/portents/actions/runs/47852012017)**; benchmark artifact [16072344976](https://github.com/kmdavis/portents/actions/runs/47852012017/artifacts/16072344976). The immutable selection record is in [`selection.json`](selection.json).

The `audit53:44e2dddb33d4047dbf118c3c3cacf59b28c133e0` selection was recorded before measurement. Its rule is “first complete valid dataset for this selection is canonical.” This was the only audit-evidence run for the selected SHA; it completed all 48 configurations and all 144 worker attempts. The canonical designation is therefore independent of measured values; no best-performing repetition or run was selected.

The run JSON preserves every repetition and worker summary. Per-worker and pooled records include sample count, min/max, median, p25/p75, p95, and IQR; the 30 samples per worker are retained. The metadata has `canonicalEligible: true` and `canonical: false`; the verifier identifies it as a canonical candidate, while this selection record designates the first complete valid dataset as canonical.

## Measurement and verification

- 48 configurations; 3 repetitions/configuration; 30 measured samples and 5 warmups/worker.
- 144 fresh worker processes, 4,320 measured samples, 33,480 measured operations.
- Node `v26.14.0`, V8 `14.6.202.34-node.58`, pnpm `10.28.0`; Linux x64, Ubuntu 24 runner, AMD EPYC 9V74, 4 logical CPUs.
- Workload fingerprint: `7ddb1b54105eed7485b6f3a430ac950086d73238937ce2bbb556de0a85190279`.
- Methodology fingerprint: `9718aeee81c312d8ca0042e0386b9e0535d2e825ce080c915dff42d9220a32cf`.
- `pnpm audit:verify` passed against the exact-commit Windows c8 summary and this hosted Linux benchmark artifact. Its machine-readable result is [`verification.json`](verification.json): 158 eligible sources; 1,878 tests, 1,874 passed, 4 skipped, 0 failed/cancelled/todo; c8 `11.0.0`.

The Linux coverage artifact is [run #47851806380](https://github.com/kmdavis/portents/actions/runs/47851806380), artifact [16073278832](https://github.com/kmdavis/portents/actions/runs/47851806380/artifacts/16073278832). Its coverage summary reports synthetic PR merge SHA `c54087f402d4a77602b91e16c0386ecfda4e0e4d`, so it was not used as the exact-SHA verifier input. Its source-tree and lockfile hashes match the measured commit exactly. The detailed c8 report is retained in that artifact.

Coverage uses c8/Istanbul semantics, not Node's native coverage metric: V8 precise ranges are source-map remapped; line coverage groups statements by source line and counts a line covered if at least one mapped statement ran; function and branch coverage use Istanbul counters. These metrics are not directly comparable to Node's native reporter. No coverage threshold is enforced. Details are also documented in `AGENTS.md` and `CONTRIBUTING.md`.

## CI and dependency review

- [CI run #47851806380](https://github.com/kmdavis/portents/actions/runs/47851806380): Linux check, Windows, macOS, and hosted Docker smoke all passed. Local Docker smoke was unavailable because the workstation Docker daemon was not running.
- [Dependency review run #47851806453](https://github.com/kmdavis/portents/actions/runs/47851806453): passed.
- [Audit-evidence run #47852012017](https://github.com/kmdavis/portents/actions/runs/47852012017): canonical benchmark completed and artifact uploaded.

`c8@11.0.0` is an exact root development-only dependency (ISC); its reviewed transitive license set is MIT/ISC/BSD/BlueOak. License inventory checks pass. This is not a distribution-license clearance: the existing inventory still records 15 exceptions/blockers and 64 dependencies without root license/notice metadata.

Security review found no high/critical advisories and no new production dependency changes. Two existing production-path advisories remain: `@stablelib/ed25519@1.0.3` / GHSA-x3ff-w252-2g7j (moderate; no patched registry version found), and `minimatch@11.0.8` / GHSA-3924-r96c-gp9w (low; fixed in 11.0.10). The latter is in the existing production `@earendil-works/pi-coding-agent` path; c8's development-only minimatch override does not change it.

This is executable baseline evidence, not a production-readiness claim.
