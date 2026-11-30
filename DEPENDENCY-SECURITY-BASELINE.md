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
