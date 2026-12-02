# Contributing

This document is the contributor-facing engineering contract. The concise package map and engine invariants live in [AGENTS.md](AGENTS.md); architecture details live in accepted/proposed records under [`design/`](design/). Follow package READMEs for subsystem-specific commands. This guidance does not change the project's license.

## Required development checks

Use the Node version supported by the root manifest and the exact pnpm version in `package.json`'s `packageManager` field. Do not update dependencies as part of an unrelated change. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm check:quality
pnpm typecheck
pnpm test
pnpm check:browser
node scripts/build-guidance.mjs --check
pnpm -r build
node packages/server/scripts/docker-smoke.mjs
```

The Linux CI workflow runs the frozen install, generated-guidance check, typecheck, tests, browser bundle check, package builds and Docker smoke. macOS CI runs workspace tests. Windows CI sets `core.autocrlf=true` before checkout, asserts tracked text remains LF, and runs quality, generated-guidance, typecheck, workspace tests, browser bundling and builds. Windows tests explicitly skip POSIX file-mode cases and the SQLite symlink-alias test because Windows permission/symlink behavior is not equivalent or may require elevated privileges; Docker smoke remains Linux-only. `pnpm check` is a local convenience for quality, typecheck, tests and browser checks; it does not replace the generated-content, build or Docker checks.

`pnpm check:quality` runs Biome formatting and focused lint rules over maintained JS/TS/JSON sources. Lint currently rejects unused imports and control characters in regular expressions; the latter has a narrow suppression in a test that asserts such characters do not leak. Keep formatter output deterministic; run `pnpm exec biome check --write <paths>` only on files intentionally changed, then run `pnpm check:quality` before submission. Generated bundles and generated TypeScript are excluded; validate them through their source generators and CI checks instead. A formatter-only reflow may be isolated in its own commit when it is broad enough to obscure behavior changes.

Package dependency integrity is checked by the frozen workspace install: manifests must agree with the committed lockfile, and native build scripts remain on the explicit `pnpm-workspace.yaml` allowlist. Workspace typechecks/builds and browser bundling check package entry points and platform boundaries. Do not treat these as a complete source-import architecture checker; do not add package splits or speculative dependency frameworks before the website migration in [#16](https://github.com/kmdavis/portents/issues/16).

Always report the exact checks run, result, and any unavailable or skipped checks. Distinguish static inspection from executed evidence. Add focused regression tests for changed behavior, including failure/retry/concurrency paths where relevant; tests should assert meaningful outcomes, not implementation details. Do not add wall-clock performance thresholds to CI. Use deterministic resource-budget assertions; performance claims require reproducible workload, input sizes, repetitions, environment, and measured results. Coverage reporting is planned by [#53](https://github.com/kmdavis/portents/issues/53), with no initial percentage minimum.

## Architecture and data rules

- Keep mechanics in host-neutral core/shared actions; keep model inference and presentation in hosts. Transport adapters validate and translate typed data; they do not become a second gameplay implementation.
- Server-backed durable campaigns are authoritative on the server. A client must not silently fall back to local mutation when authentication or transport fails. The website's persistent demo migration is owned by #16; do not create a competing browser-local transaction architecture.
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

This is a review policy, not a legal opinion. The dependency license inventory and metadata gate are enforced by `pnpm check:licenses` (#50); this issue checks matching root LICENSE/NOTICE copies in the website output and six publishable software package archives, the generated D&D `NOTICE.md` in its content archive, and production site hashes/source-map policy. CI fails if generated `docs/` output is not committed. These checks do not clear the content/asset release blockers in [`licenses/content-rights.md`](licenses/content-rights.md) or certify every distribution surface. Dependency-security automation, triage and its dated baseline are documented in [`DEPENDENCY-SECURITY.md`](DEPENDENCY-SECURITY.md) and [`DEPENDENCY-SECURITY-BASELINE.md`](DEPENDENCY-SECURITY-BASELINE.md); urgent updates remain separate from routine batches.

## Tooling and gate status

**Configured:** pinned pnpm via `packageManager`; frozen lockfile in CI; Biome format/lint quality check; dependency license metadata, package LICENSE/NOTICE artifacts, and production site hash/source-map checks; strict typechecks; tests; browser bundle checks; generated-guidance freshness; package builds; Docker smoke; Linux/macOS/Windows CI; weekly advisory scan and pull-request Dependency Review. The active repository ruleset `Main branch protection` targets the default branch and requires `Review dependency changes`, `check`, `check-macos`, `check-windows`, and `docker-smoke`; failed required checks block merging. Windows CI verifies LF checkout under `core.autocrlf=true`; POSIX-only skips are reported explicitly.

**Not yet enforced:** coverage reporting without an initial percentage threshold and a measured performance baseline belong to #53. Content/asset rights blockers and comprehensive distribution review remain documented in [`licenses/content-rights.md`](licenses/content-rights.md). Cost, full workload, crash/recovery and comprehensive architecture/security assessments remain assigned to #24, #26 and #28. These are explicit follow-ups, not current guarantees.
