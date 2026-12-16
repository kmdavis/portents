# Contributing

This document is the contributor-facing engineering contract. The concise package map and engine invariants live in [AGENTS.md](AGENTS.md); architecture details live in accepted/proposed records under [`design/`](design/). Follow package READMEs for subsystem-specific commands. This guidance does not change the project's license.

## Required development checks

Use the Node version supported by the root manifest and the exact pnpm version in `package.json`'s `packageManager` field. Do not update dependencies as part of an unrelated change. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm check
node scripts/build-guidance.mjs --check
pnpm -r build
pnpm check:installed-packages
node packages/server/scripts/docker-smoke.mjs
```

`pnpm check` runs quality and package-boundary checks, the dependency-license and generated legal/site-artifact gates, workspace typechecks and tests, and browser bundles. It does not run guidance freshness, recursive builds, installed-package checks, or Docker smoke; those are listed separately above.

The Linux CI check job runs the frozen install, license inventory, quality and package-boundary checks, generated-guidance check, typecheck, tests, browser bundle, recursive build, installed-package artifact check, site and software legal-artifact checks, and committed legal-output checks. Docker smoke is a separate Linux job. macOS runs license and boundary checks, workspace tests, builds, and installed-package checks. Windows also checks LF checkout with `core.autocrlf=true` and runs quality, boundary, guidance, typecheck, tests, browser bundling, builds, installed-package, site and software legal-artifact checks. Windows tests explicitly skip POSIX file-mode cases and the SQLite symlink-alias test; Docker smoke remains Linux-only.

`pnpm check:quality` runs Biome formatting and focused lint rules over maintained JS/TS/JSON sources. Lint currently rejects unused imports and control characters in regular expressions; the latter has a narrow suppression in a test that asserts such characters do not leak. Keep formatter output deterministic; run `pnpm exec biome check --write <paths>` only on files intentionally changed, then run `pnpm check:quality` before submission. Generated bundles and generated TypeScript are excluded; validate them through their source generators and CI checks instead. A formatter-only reflow may be isolated in its own commit when it is broad enough to obscure behavior changes.

Package dependency integrity is checked by the frozen workspace install: manifests must agree with the committed lockfile, and native build scripts remain on the explicit `pnpm-workspace.yaml` allowlist. `pnpm check:boundaries` enforces the allowed package edges in manifests and maintained-source imports; the current dependency categories are recorded in [AGENTS.md](AGENTS.md). New package splits or dependency frameworks require an explicit architecture decision; the #87–89 package boundaries are implemented, not waiting for the #16 website work.

Always report the exact checks run, result, and any unavailable or skipped checks. Distinguish static inspection from executed evidence. Add focused regression tests for changed behavior, including failure/retry/concurrency paths where relevant; tests should assert meaningful outcomes, not implementation details. Do not add wall-clock performance thresholds to CI. Use deterministic resource-budget assertions; performance claims require reproducible workload, input sizes, repetitions, environment, and measured results.

For #53 audit coverage, `pnpm test:coverage` invokes the existing `pnpm test` under c8 without changing workspace package test commands or native test-result reporting. c8 remaps V8 ranges through Istanbul source maps: a source line is covered when at least one mapped statement runs; function and branch counts use Istanbul counters. These metrics are not directly comparable with Node's native reporter, and no coverage threshold is enforced. `pnpm bench:baseline --describe` prints the fixed census; `pnpm bench:smoke` runs all bounded configurations once. `pnpm audit:verify audit/53/<measured-source-sha>` verifies the committed evidence bundle without requiring the current checkout or expiring coverage artifacts; see [FOUNDATION-AUDIT-EVIDENCE.md](FOUNDATION-AUDIT-EVIDENCE.md).
The permanent offline component gallery is served at `/gallery/` by the site build. For iterative review run `pnpm --filter @portents/site dev` and open `http://localhost:8000/gallery/`; editing a shared production primitive or token rebuilds the gallery bundle, and a browser reload is sufficient. Focus a component and scenario with a URL such as `gallery/#buttons/normal?theme=dark&viewport=320`. Theme presets are `system|light|dark|contrast`; viewport presets are `fluid|320|768|1280`. Both controls update the shareable URL. Reload restores the selected scenario and presets. Scenario switching creates a fresh synthetic fixture while retaining review presets. Build the gallery alone with `node site/gallery/build.mjs --outdir <directory>`; this creates/updates gallery files only and does not remove unrelated destination files. Browser checks run with `pnpm --filter @portents/site test:gallery`.

## Architecture and data rules

- Keep mechanics in host-neutral core/shared actions; keep model inference and presentation in hosts. Transport adapters validate and translate typed data; they do not become a second gameplay implementation.
- Server-backed durable campaigns are authoritative on the server. A client must not silently fall back to local mutation when authentication or transport fails. The website's persistent campaign path is server-backed; legacy browser-local campaign migration/upload was waived, so do not imply automatic migration or create a competing browser-local transaction architecture.
- For server mutations, authorize before accessing private data or replay receipts. Keep state, ledger, piles/counters, pending action transitions, revision and idempotency outcome in the same transaction. Check expected revisions; define retries and conflicts explicitly. Commit success and host delivery are separate facts; preserve recovery on ambiguous delivery and never reroll to mask it.
- Validate all untrusted input at runtime boundaries, even when TypeScript types exist. Preserve typed error meanings across HTTP/client/host adapters; sanitize external errors and logs. Never expose private campaign material, credentials, storage keys or implementation stacks.
- Authorization and player-safe projection are separate controls. Enforce both before serialization across queries, exact reads, context, ledger, maps and assets; UI hiding is not a security boundary.
- Bound resource use for untrusted work: input size, parse depth, CPU/work, memory, output and I/O. Reject over-budget work with a stable error before expensive execution; never fall back to unbounded computation. Dice parsing, rolls and odds share the core budgets documented in `packages/core/README.md`; adapters must preserve the typed budget error.
- Keep the public protocol version independent from stored campaign/resource/archive schemas. Incompatible wire contracts require an explicit protocol version change and migration/compatibility documentation. Archive imports must validate before publication, preserve stable IDs/references, avoid overwrites and never silently migrate or rewrite source data.
- Preserve the pinned lockfile, strict TypeScript, explicit package dependencies, browser compatibility, generated-source workflows and public behavior. Generated artifacts are changed only by their generator. Keep functions cohesive and naming explicit; size and complexity are review signals, not numeric gates.

## Dependencies, content and contributor rights

Portents-owned software is licensed under Apache-2.0; see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

By submitting a contribution intended for inclusion in Portents software, you grant the project and recipients the rights provided by Apache-2.0 unless you explicitly identify different terms. Contributions with different terms require maintainer approval before inclusion. Contributors retain copyright, must have authority to submit their work, and must identify third-party provenance.

No CLA or DCO is required; adopting either requires explicit maintainer approval. Changes to the project license or contribution policy require maintainer approval. The software license does not replace separate terms for third-party dependencies, RPG content, or assets. Apache-2.0 does not grant rights to Portents or Omenverse trademarks; see [#56](https://github.com/kmdavis/portents/issues/56) for brand policy.

Before adding a dependency, content pack, image, font, dataset or other third-party asset:

1. Identify its source, exact version/revision, author or publisher, and license or actual permission terms. Preserve required notices, attribution and source metadata in distributed outputs.
2. Evaluate software code, third-party RPG content, bundled assets/data and contributor-authored Portents code separately; their obligations differ. Generated output inherits relevant source obligations.
3. Permissive software licenses are normally acceptable only after obligations and transitive/runtime distribution are checked. Copyleft, source-available, noncommercial, custom, unknown or ambiguous terms require explicit maintainer review before adoption. Do not assume hosted use is exempt from terms.
4. Do not import proprietary rules or setting text without permission. Contributors must have authority to submit their work and identify third-party provenance. Flag uncertain rights rather than silently accepting or redistributing material.

Previous versions and copies already granted under MIT remain available under those terms. A future project-license change must assess each included contribution's existing grants; do not infer blanket relicensing permission from this policy.

This is a review policy, not a legal opinion. `pnpm check:licenses` enforces the dependency license inventory and metadata gate (#50). `pnpm check:package-license-artifacts` verifies root LICENSE/NOTICE copies in the website output and seven publishable software package archives, plus the generated D&D `NOTICE.md` in its content archive; `pnpm check:site-artifacts` checks production site hashes and source-map policy. CI fails if generated `docs/` output is not committed. These checks do not clear the content/asset release blockers in [`licenses/content-rights.md`](licenses/content-rights.md) or certify every distribution surface. Dependency-security automation, triage and its dated baseline are documented in [`DEPENDENCY-SECURITY.md`](DEPENDENCY-SECURITY.md) and [`DEPENDENCY-SECURITY-BASELINE.md`](DEPENDENCY-SECURITY-BASELINE.md); urgent updates remain separate from routine batches.

## Tooling and gate status

**Configured:** pinned pnpm via `packageManager`; frozen lockfile in CI; Biome quality check; package-boundary enforcement; dependency license inventory; package LICENSE/NOTICE, site, and installed-package artifact checks; strict typechecks; tests; browser bundles; generated-guidance freshness; package builds; Docker smoke; Linux/macOS/Windows CI; weekly advisory scan and pull-request Dependency Review. The active repository ruleset `Main branch protection` requires `Review dependency changes`, `check`, `check-macos`, `check-windows`, and `docker-smoke`. Windows CI verifies LF checkout under `core.autocrlf=true`; POSIX-only skips are reported explicitly.

**Not enforced as thresholds:** c8 coverage is generated in Linux CI without a percentage threshold; the selected canonical performance run is evidence, not a speed-based pass/fail comparison. Content/asset rights blockers and comprehensive distribution review remain documented in [`licenses/content-rights.md`](licenses/content-rights.md). Cost, full workload, crash/recovery and comprehensive architecture/security assessments remain assigned to #24, #26 and #28. These are explicit follow-ups, not current guarantees.
