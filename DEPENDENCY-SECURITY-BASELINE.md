# Dependency advisory baseline — 2026-11-30

**Pinned baseline:** `73fa2661f209b91009cf91ed077175f74c7fa300` (current `main`, including merged #63). **Environment:** Windows 10 x64, Node 24.7.0, pnpm 10.28.0. **Lockfile:** pnpm lockfile v9.0. `pnpm install --frozen-lockfile` completed; Windows emitted workspace-bin creation warnings for `@portents/server` before its build and reported two ignored dependency build scripts. No manifests or lockfile were changed for this scan.

## Results

The full `pnpm audit --json` scan reported 296 dependencies with 0 critical, 16 high, 21 moderate, and 11 low vulnerability findings. These are affected package/advisory instances, not unique CVE counts. Separate `pnpm audit --prod --json` and `pnpm audit --dev --json` scans reported:

| Scope | High | Moderate | Low |
| --- | ---: | ---: | ---: |
| Runtime dependencies (`--prod`) | 7 | 10 | 8 |
| Development dependencies (`--dev`) | 15 | 20 | 6 |
| Complete workspace (`--json`) | 16 | 21 | 11 |

Scope counts overlap where the same vulnerable package version is used by runtime and development paths; do not add the first two rows. Critical/high results require prompt review. There are no accepted risk exceptions in this baseline.

### High findings and available fixes

| Scope and dependency path | Affected package | High advisories | Patched version reported by the audit |
| --- | --- | --- | --- |
| Runtime: `site` → `@ai-sdk/anthropic` → `@ai-sdk/provider-utils` | `undici` 7.29.0 | [GHSA-rfgv-xxqx-mfg5](https://github.com/advisories/GHSA-rfgv-xxqx-mfg5), [GHSA-w293-vg96-wgc3](https://github.com/advisories/GHSA-w293-vg96-wgc3), [GHSA-xjj6-f33q-929c](https://github.com/advisories/GHSA-xjj6-f33q-929c), [GHSA-4w7w-5xrc-9h26](https://github.com/advisories/GHSA-4w7w-5xrc-9h26), [GHSA-2m5v-pch6-74hx](https://github.com/advisories/GHSA-2m5v-pch6-74hx), [GHSA-qrxm-fqhp-jwvm](https://github.com/advisories/GHSA-qrxm-fqhp-jwvm) | 7.30.1 or later |
| Runtime: `site` → `@ai-sdk/anthropic`; the complete audit also reports the same version through Pi's development path `@portents/pi` → `@earendil-works/pi-ai` → `@anthropic-ai/sdk` | `zod` 4.4.3 | [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) | 4.6.6 or later |
| Development: `@portents/pi` → `@earendil-works/pi-coding-agent` | `undici` 8.9.0 | The six `undici` advisories listed above | 8.12.2 or later |
| Development: `site` → `jsdom` | `undici` 7.29.0 | The six `undici` advisories listed above | 7.30.1 or later |
| Development: `@portents/pi` → `@earendil-works/pi-coding-agent` → `minimatch` | `brace-expansion` 5.0.9 | [GHSA-qhr7-859c-m2p7](https://github.com/advisories/GHSA-qhr7-859c-m2p7), [GHSA-6j4f-fj2g-mc7p](https://github.com/advisories/GHSA-6j4f-fj2g-mc7p) | 5.0.11 or later |
| Development: `site` → `jsdom` → `@asamuzakjp/dom-selector` → `css-tree` | `source-map-js` 1.2.1 | [GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q) | 1.2.2 or later |

The full scan has 16 high findings across these paths, including repeated `undici` advisories on multiple dependency paths. Fixes were available in the audit metadata. This issue adds detection and reporting; it does not silently apply upgrades or accept these risks. The high findings remain unaccepted and need prompt, reviewed remediation; the new scheduled high-severity scan will fail until they are resolved. Moderate and low findings remain visible through the full baseline and GitHub advisory monitoring for proportionate triage.

## Evidence and limitations

Commands executed from the isolated worktree at the pinned commit:

```text
pnpm install --frozen-lockfile
pnpm audit --json
pnpm audit --prod --json
pnpm audit --dev --json
```

The npm registry audit API returned advisory metadata during the scan. These results are point-in-time; advisory data and available fixes change. They do not establish reachability, exploitation, or whether a package is bundled into a deployed artifact. The site package's runtime classification is a package-manifest scope, not a claim that the affected code is reachable in every deployment.

The GitHub dependency graph SBOM endpoint returned 306 package records. The Dependabot alerts endpoint was empty immediately after alerts were enabled; a later query returned 48 open alerts (16 high, 21 medium, and 11 low), matching the full pnpm scan (GitHub labels moderate as medium). This confirms delayed ingestion, not a clean bill of health. The `main` branch had no protection rule, so requiring the new Dependency Review check also remains a maintainer action.

## Current-main and issue #78 follow-up — 2026-12-01

The 2026-11-30 record above remains unchanged. This follow-up adds the later `main` baseline and issue #78 candidate results. Both scans used Windows 10 x64, Node 24.7.0, pnpm 10.28.0, and a frozen install. The main baseline is `436bfa961c39607a44e9616b8b82f660d6137c51` (including merged #66); the candidate scan is commit `a03cb3dce3daa7aa365a6c1c8a6cbc0297501b3d`.

### Pre-change main scan

The clean frozen install emitted expected Windows workspace-bin warnings because `@portents/server` had not yet been built, and reported ignored build scripts for `@google/genai` and `protobufjs`. It completed successfully. The audit counts are affected package/advisory instances, not unique CVE counts:

| Scope | Dependencies | Critical | High | Moderate | Low |
| --- | ---: | ---: | ---: | ---: | ---: |
| Runtime (`--prod`) | 84 | 0 | 7 | 10 | 8 |
| Development (`--dev`) | 184 | 1 | 15 | 20 | 6 |
| Complete workspace | 296 | 1 | 16 | 21 | 11 |

The additional critical finding was `cross-spawn@7.0.6`, `@portents/pi` → `@earendil-works/pi-coding-agent` → `cross-spawn`, [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), patched in `7.1.0`. At review time, the GitHub alerts API still reported 48 open alerts (16 high, 21 medium, 11 low) and did not include this critical advisory. Treat the registry/GitHub discrepancy as delayed or incomplete alert ingestion, not as evidence that the finding is absent.

### Candidate scan after issue #78 changes

The frozen install and all three audits ran against candidate commit `a03cb3dce3daa7aa365a6c1c8a6cbc0297501b3d`:

| Scope | Dependencies | Critical | High | Moderate | Low |
| --- | ---: | ---: | ---: | ---: | ---: |
| Runtime (`--prod`) | 84 | 0 | 0 | 1 | 5 |
| Development (`--dev`) | 185 | 0 | 0 | 1 | 0 |
| Complete workspace | 296 | 0 | 0 | 2 | 5 |

The critical and all 16 high findings are cleared. The compatible lockfile updates resolve `undici@7.29.0` → `7.30.2`, `brace-expansion@5.0.9` → `5.1.2`, and `source-map-js@1.2.1` → `1.3.0`. Scoped overrides resolve the exact vulnerable pins `cross-spawn@7.0.6` → `7.1.0` and `undici@8.9.0` → `8.13.1`; their rationale and removal conditions are in [DEPENDENCY-SECURITY.md](DEPENDENCY-SECURITY.md). `site` and `packages/pi` now provide `zod@4.6.6` directly for their AI SDK peer dependencies. All these versions retain their existing permissive license expressions; the refreshed inventory records the changed versions and scopes without adding reviewed dispositions or exceptions.

Two moderate findings remain. Production `@hono/node-server@1.19.19` is affected by [GHSA-rmxm-3fg6-px4f](https://github.com/advisories/GHSA-rmxm-3fg6-px4f), patched from `2.1.3`; Dependabot PRs #65 and #74 propose major upgrades to `2.1.6` and `2.1.11`, respectively. Development `minimatch@10.2.5` is affected by [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249), patched in `11.0.1` (a major upgrade); the current `BlueOak-1.0.0` identity is also explicitly marked for human license review. No exception or unreviewed upgrade was introduced. Both findings require maintainer review before accepting risk or making the breaking upgrades.

Five low DOMPurify advisories remain in production. Open PR #64 proposes `3.4.17`; routine group PR #71 proposes `3.5.0`. They were not duplicated or closed. PR #74 is the newer Hono proposal and supersedes #65 only if it is accepted and merged; neither was closed. PR #73's major jsdom update also changes undici resolutions but does not fix `source-map-js`; the compatible undici fixes are independently present here, so #73 remains a separate major-upgrade review. PR #76's major pi-ai update does not change the vulnerable Pi undici/Zod pins or cross-spawn. Other open PRs (#67–#70 and #75) are unrelated major toolchain/runtime changes; #72 is a development routine group. No Dependabot PR was closed or merged as part of this work.

Commands for the candidate scan:

```text
corepack pnpm install --frozen-lockfile
corepack pnpm audit --json
corepack pnpm audit --prod --json
corepack pnpm audit --dev --json
```

Audit data is registry- and time-dependent. A zero critical/high result is not a reachability or exploitability assessment; the two moderate findings and the five low DOMPurify advisories remain visible for proportionate review. The website and OS-image limitations described above still apply.
