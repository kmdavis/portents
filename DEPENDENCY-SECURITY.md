# Dependency security

## Automated checks and updates

- [`pnpm check:security`](package.json) runs `pnpm audit --audit-level=high` against the frozen workspace lockfile. It scans the resolved direct and transitive npm dependency graph across runtime and development scopes; high and critical findings fail. The scheduled [weekly advisory scan](.github/workflows/dependency-advisory-scan.yml) runs on Monday and can also be dispatched manually.
- [Dependency Review](.github/workflows/dependency-review.yml) compares dependencies introduced or changed by pull requests targeting `main`. High and critical findings fail for runtime, development, and unknown scopes. Lower severities remain visible for triage without blocking this check. Its license check is disabled; dependency licensing remains owned by [#50](https://github.com/kmdavis/portents/issues/50).
- [Dependabot configuration](.github/dependabot.yml) checks npm workspace packages, GitHub Actions, and the server Docker base image weekly. npm runtime and development minor/patch version updates are grouped separately. The `pi-ecosystem` version-update group deliberately includes every `@earendil-works/pi-*` semver level, including majors, so related Pi packages move together; security updates do not join that group and remain independent of weekly batching. Compatible minor/patch security updates have separate production and development groups; major updates, including major security fixes, remain individual and require prompt review. Updates are assigned to `@kmdavis`, the current repository maintainer, and require ordinary review and CI; no auto-merge is configured.
- The frozen install validates lockfile consistency. The advisory scan does not modify manifests or the lockfile.

## Triage and ownership

Repository maintainers own dependency alert and Dependabot PR triage; the current assigned maintainer is `@kmdavis`. Review critical and high findings promptly and independently of routine update batches. Do not merge a security update without the normal regression and CI review. Track moderate and low findings through GitHub's alert list and routine updates, prioritizing reachable runtime exposure and available fixes.

An accepted advisory exception must be recorded in a linked GitHub issue or PR with the advisory ID, package/version and dependency path, severity, runtime/development exposure, available fix, reason for acceptance, mitigation, responsible maintainer, approval date, and explicit expiry or review date. Exceptions are not blanket ignores and must be renewed with a fresh review; no exception is granted by this policy or the [dated baseline](DEPENDENCY-SECURITY-BASELINE.md).

## Maintained security resolutions

The root `package.json` retains scoped pnpm overrides for `cross-spawn@7.0.6` from `@earendil-works/pi-coding-agent@1.7.0` and `@earendil-works/pi-mcp@1.7.0`, pinning both paths to `7.1.1` for GHSA-ghv9-86vm-4v8m. It also pins `@earendil-works/pi-coding-agent`'s `minimatch@11.0.3` dependency to `11.0.8`, fixing GHSA-cf2h-pxjq-68xw, GHSA-c859-jr93-m5j4, and GHSA-hqmv-qgp3-jx75. The prior `undici@8.13.1` override is removed: Pi coding agent 1.7.0 declares `undici@8.12.4`, above the patched `8.12.2` floor. Verify exact resolutions in the lockfile and advisory scan when updating this family.

`c8@11.0.0` is root development-only. Its `test-exclude@8.0.0` graph is pinned by root overrides to `glob@14.0.6` and `minimatch@11.0.10` (including glob's minimatch edge), removing four c8-path advisories in the current registry scan. In this lockfile, the overrides resolve only in the c8 coverage-tool graph; no production workspace dependency changed.

The full lockfile audit on 2026-12-07 still reports one moderate and one low advisory outside c8: `@stablelib/ed25519@1.0.3` (`GHSA-x3ff-w252-2g7j`, signature malleability; `@portents/pi` → `@earendil-works/pi-ai` → Anthropic SDK → `standardwebhooks`) and `minimatch@11.0.8` (`GHSA-3924-r96c-gp9w`; `@portents/pi` → `@earendil-works/pi-coding-agent`). The registry reports no patched version for the former and `11.0.10` as the fix for the latter. These are existing production dependency paths, not accepted exceptions; production updates are outside this change's scope. Maintainer triage is recorded in issue #42. `pnpm check:security` passes because it fails only on high/critical findings; it is not a zero-advisory result.

`site` and `packages/pi` declare `zod@4.6.7` as direct providers for their AI SDK peer dependencies (production and development scope, respectively). This is the patched version for GHSA-mrhx-c7xc-m3w5 and matches the SDKs' declared peer requirement. Keep these providers while consumers require the peer; update them only to a compatible patched release.

Dependabot version and security update settings are repository-level controls, not represented by `dependabot.yml`. On 2026-11-30, the repository API showed vulnerability alerts and automated security updates disabled; both were enabled for this implementation. Keep both enabled. GitHub account/watch notification preferences determine email delivery. Dependabot update PRs are assigned to the maintainer; scheduled scan results and failures are available in Actions.

The active repository ruleset `Main branch protection` targets the default branch and requires `Review dependency changes`, `check`, `check-macos`, `check-windows`, and `docker-smoke` to pass before merging. A failed required check blocks merging.

## Coverage limits

`pnpm audit` relies on the package registry's advisory data and the committed pnpm lockfile; it does not prove exploitability, inspect application source, or scan container operating-system packages. Dependency Review evaluates only the dependency diff in a pull request, not the complete unchanged graph. Dependabot's Docker entry updates the declared image reference but is not an image vulnerability scanner. The separate site demo and private workspace packages are represented in the workspace dependency audit; this does not imply that every dependency is bundled or reachable in production.

GitHub's dependency graph returned an SBOM containing 306 packages during this baseline. The Dependabot alerts API returned no open records immediately after alerts were enabled, but a later query showed 48 open alerts: 16 high, 21 medium, and 11 low, matching the pnpm full-scan counts (GitHub labels moderate as medium). This confirms delayed alert ingestion rather than a clean baseline; continue using both systems.
