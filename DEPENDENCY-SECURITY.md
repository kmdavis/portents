# Dependency security

## Automated checks and updates

- [`pnpm check:security`](package.json) runs `pnpm audit --audit-level=high` against the frozen workspace lockfile. It scans the resolved direct and transitive npm dependency graph across runtime and development scopes; high and critical findings fail. The scheduled [weekly advisory scan](.github/workflows/dependency-advisory-scan.yml) runs on Monday and can also be dispatched manually.
- [Dependency Review](.github/workflows/dependency-review.yml) compares dependencies introduced or changed by pull requests targeting `main`. High and critical findings fail for runtime, development, and unknown scopes. Lower severities remain visible for triage without blocking this check. Its license check is disabled; dependency licensing remains owned by [#50](https://github.com/kmdavis/portents/issues/50).
- [Dependabot configuration](.github/dependabot.yml) checks npm workspace packages, GitHub Actions, and the server Docker base image weekly. npm runtime and development minor/patch version updates are grouped separately; compatible minor/patch security updates have separate production and development groups and are triggered independently of the weekly routine schedule. Major updates, including major security fixes, remain individual and require prompt review. Updates are assigned to `@kmdavis`, the current repository maintainer, and require ordinary review and CI; no auto-merge is configured.
- The frozen install validates lockfile consistency. The advisory scan does not modify manifests or the lockfile.

## Triage and ownership

Repository maintainers own dependency alert and Dependabot PR triage; the current assigned maintainer is `@kmdavis`. Review critical and high findings promptly and independently of routine update batches. Do not merge a security update without the normal regression and CI review. Track moderate and low findings through GitHub's alert list and routine updates, prioritizing reachable runtime exposure and available fixes.

An accepted advisory exception must be recorded in a linked GitHub issue or PR with the advisory ID, package/version and dependency path, severity, runtime/development exposure, available fix, reason for acceptance, mitigation, responsible maintainer, approval date, and explicit expiry or review date. Exceptions are not blanket ignores and must be renewed with a fresh review; no exception is granted by this policy or the [dated baseline](DEPENDENCY-SECURITY-BASELINE.md).

## Maintained security resolutions

The root `package.json` keeps two pnpm overrides while `@earendil-works/pi-coding-agent@0.84.3` pins vulnerable dependencies to exact versions: `cross-spawn@7.0.6` is overridden to `7.1.0` for the critical GHSA-ghv9-86vm-4v8m fix, and `undici@8.9.0` to `8.13.1` for high-severity fixes (patched from `8.12.2`). Both remain within the dependency's major version. Remove each override after upgrading the parent to a release that resolves a patched version; rerun the full frozen install, regression tests, and advisory scan before removal.

`site` and `packages/pi` declare `zod@4.6.6` as direct providers for their AI SDK peer dependencies (production and development scope, respectively). This is the patched version for GHSA-mrhx-c7xc-m3w5 and matches the SDKs' declared peer requirement. Keep these providers while consumers require the peer; update them only to a compatible patched release.

Dependabot version and security update settings are repository-level controls, not represented by `dependabot.yml`. On 2026-11-30, the repository API showed vulnerability alerts and automated security updates disabled; both were enabled for this implementation. Keep both enabled. GitHub account/watch notification preferences determine email delivery. Dependabot update PRs are assigned to the maintainer; scheduled scan results and failures are available in Actions.

The `main` branch had no branch-protection rule when inspected for this issue. Therefore the Dependency Review workflow runs and reports results, but a failed check is not by itself a merge block. A maintainer must require its status check in branch protection or a ruleset if merge blocking is intended.

## Coverage limits

`pnpm audit` relies on the package registry's advisory data and the committed pnpm lockfile; it does not prove exploitability, inspect application source, or scan container operating-system packages. Dependency Review evaluates only the dependency diff in a pull request, not the complete unchanged graph. Dependabot's Docker entry updates the declared image reference but is not an image vulnerability scanner. The separate site demo and private workspace packages are represented in the workspace dependency audit; this does not imply that every dependency is bundled or reachable in production.

GitHub's dependency graph returned an SBOM containing 306 packages during this baseline. The Dependabot alerts API returned no open records immediately after alerts were enabled, but a later query showed 48 open alerts: 16 high, 21 medium, and 11 low, matching the pnpm full-scan counts (GitHub labels moderate as medium). This confirms delayed alert ingestion rather than a clean baseline; continue using both systems.
