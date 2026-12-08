# Dependency license inventory and gate

This is a reproducible metadata inventory, not legal approval or a guarantee of compliance. It records exact resolved package versions, the license expression declared by each installed package, workspace usage scopes, and SHA-256 hashes of root-level `LICENSE`, `LICENCE`, `COPYING`, and `NOTICE` files when present. It covers the pnpm workspace dependency graph, including runtime, development, optional, peer, direct, and transitive usages. Internal `@portents/*` package licenses and content provenance are documented separately in [content-rights.md](content-rights.md).
The current inventory contains 338 external package identities across 14 exact license expressions: 24 are direct workspace dependencies and 314 are transitive-only. Sixty-four entries have no recognized root license/notice file; their `licenseFiles: []` records are explicit, not clearance.

## Gate

- `pnpm check:licenses` runs the gate in local checks and CI on Linux, macOS, and Windows.
- `pnpm licenses:update` refreshes the dependency inventory and website dependency notices. Run it only after review and the all-architecture install below; updating metadata is not permission to distribute.
- The gate compares the full pnpm-lock package-key set against the inventory, including optional variants absent from the current platform. Installed platform subsets are separately checked for license expression, notice-file hashes, and dependency scope; unreviewed lockfile-only identities fail.
- Expressions absent from [dependency-policy.json](dependency-policy.json), including unknown and unlicensed values, fail unless an exact package/version/scope has a recorded qualified exception. See [distribution-review.json](distribution-review.json).

To refresh the complete optional-package set, temporarily add this top-level block to `pnpm-workspace.yaml`, run the frozen install and update command, then remove the block. Do not commit the temporary setting:

```yaml
supportedArchitectures:
  os: [win32, darwin, linux, android, freebsd, openbsd, netbsd, sunos, aix, openharmony, haiku]
  cpu: [x64, arm64, arm, ia32, riscv64, loong64, mips64el, ppc64, s390x, ppc, ia64]
  libc: [glibc, musl]
```

```sh
pnpm install --frozen-lockfile
pnpm licenses:update
```

The updater refuses to write unless every unique external identity in `pnpm-lock.yaml` is installed and reviewed; this catches optional variants pnpm does not report as absent on the current platform.

## Current review items

The expression catalog is not approval. [distribution-review.json](distribution-review.json) records reviewed dispositions, temporary exceptions, and qualified exceptions. [grandfathered-dependency-review.json](grandfathered-dependency-review.json) separately pins the exact identities, versions, licenses, and scopes allowed to remain unresolved from the initial baseline. The gate never infers grandfathering from the candidate inventory. New human-review identities require a reviewed disposition or tracked temporary exception. Unknown or unlicensed declarations fail without an exact package/version/scope qualified exception; that exception remains release-blocked and is not distribution clearance.

- `@resvg/resvg-js@2.6.2` and its platform binaries declare `MPL-2.0`; the CLI lists the renderer as an optional runtime dependency. The base package has a `LICENSE`, but the twelve platform binary package directories have no separate root license/notice file. Review redistribution and notice obligations before shipping; if unacceptable, remove/restrict the optional renderer or evaluate a permissively licensed replacement and its full dependency tree.
- `dompurify@3.5.1` declares `(MPL-2.0 OR Apache-2.0)`. The maintainer selected Apache-2.0 for 3.5.1, continuing the selection previously recorded for 3.4.17 and 3.5.0; the current exact package/version/scope disposition is recorded in [distribution-review.json](distribution-review.json). Both 3.5.1 license-file texts match 3.5.0. Retain the package's Apache `LICENSE` text and applicable copyright/NOTICE material; the package includes no separate `NOTICE` file.
- `expand-template@2.0.3` declares `(MIT OR WTFPL)`; review and record the selected alternative, with MIT preferred if suitable.
- `json-schema@0.4.0` declares `(AFL-2.1 OR BSD-3-Clause)`; review and record the selected alternative, with BSD-3-Clause preferred if suitable.
- The maintainer decision recorded in PR #76 classifies `BlueOak-1.0.0` as permissive without mandatory per-version review for dependencies declaring that exact expression, including `minimatch` and `lru-cache` and future versions retaining it. Preserve each package's full license text and provenance; the Blue Oak Model License Notices section requires recipients to receive the license text or its canonical link. Different expressions or materially changed terms require renewed review.
- `fast-sha256@1.3.0` declares `Unlicense`; the maintainer accepted this expression as a permissive dedication in PR #76. Its public-domain effect varies by jurisdiction and it provides no explicit patent grant. Preserve the package-provided `LICENSE` text and provenance. This policy applies to exact `Unlicense`, not `UNLICENSED` or unknown/missing metadata.
- Sixty-four package identities have no root `LICENSE`/`LICENCE`/`COPYING`/`NOTICE` file. The inventory records empty `licenseFiles`; do not treat package metadata alone as notice fulfillment.
- `@ai-sdk/provider-utils@5.0.88` is the website runtime case: package metadata declares Apache-2.0, but no root license/notice file was found. The generated site notice records the expression and links to SPDX; verify package-specific notice obligations before distribution.

Content, asset, and contributor release blockers are listed with their current disposition and required evidence in [content-rights.md](content-rights.md). No project license change or CLA is proposed.

## Distribution surfaces and limits

- **Website:** `site/build.mjs` bundles `site/src/demo.ts` for browsers. The generated `third-party-notices.txt` covers the site's declared runtime dependency closure (conservative; some entries may be tree-shaken), carries available package license texts, and is copied into the published `docs/` output. The root Apache-2.0 `LICENSE` and project `NOTICE` are copied to `docs/`; `pnpm check:package-license-artifacts` verifies those copies match the root. `pnpm check:site-artifacts` checks production asset hashes and rejects source maps; CI rebuilds the site and fails if generated `docs/` output is not committed. Generated D&D [`NOTICE.md`](../packages/content-dnd/NOTICE.md) attribution is published separately. No local font or image was found in `site/public`; review any new remote asset or data source separately.
- **Server/Docker:** the Dockerfile uses `node:26-bookworm-slim`, installs `python3`, `make`, and `g++`, installs the pinned `pnpm` workspace, and copies `/app` wholesale into the runtime image. That image therefore contains more than the server's runtime dependency closure, including workspace and development material. The npm inventory covers JavaScript package declarations, but not the base-image digest, Debian package versions/licenses, or apt dependency notices; the image tag is not digest-pinned. Resolve those OS-image details before publishing an image.
- **CLI and other packages:** the inventory uses each workspace's manifest dependency graph, including the CLI's optional `@resvg/resvg-js` dependency. `node scripts/build-package-license-artifacts.mjs --write` synchronizes root `LICENSE` and `NOTICE` into the seven publishable Portents software packages. `pnpm check:package-license-artifacts` verifies those copies appear in actual `npm pack --dry-run` archives. This does not audit OS-image packages, third-party notice completeness, content/asset rights, or every generated client artifact.
- **RPG packs and assets:** see [content-rights.md](content-rights.md) and package provenance files. The D&D `NOTICE.md` remains generated and included by its package manifest; `pnpm check:package-license-artifacts` verifies it appears in the packed content archive. This does not change the pack's CC-BY/CC0 declarations. Greywater's WebP is an asset, not a dependency license.

## Tooling and baseline

The gate uses the repository-pinned pnpm 10.28.0 dependency graph, the lightweight `yaml` parser for the lockfile, and Node built-ins. `yaml` is a development-only dependency used to read the lockfile structurally. License expressions come from installed package metadata; the inventory hashes available root-level license/notice text so changes are reviewable without copying third-party files into the repository. Missing metadata or unknown expressions are not treated as permissive. Package metadata and hashes do not verify declarations, distribution completeness, or contributor rights.

`c8@11.0.0` (ISC; `LICENSE.txt` recorded) is an exact root development-only dependency; it adds no production workspace or website-runtime dependency. Its direct locked dependencies are `@bcoe/v8-coverage@1.0.2` (MIT), `@istanbuljs/schema@0.1.6` (MIT), `find-up@5.0.0` (MIT), `foreground-child@3.3.1` (ISC), `istanbul-lib-coverage@3.2.2`, `istanbul-lib-report@3.0.1`, and `istanbul-reports@3.2.0` (BSD-3-Clause), `test-exclude@8.0.0`, `v8-to-istanbul@9.3.0`, and `yargs-parser@21.1.1` (ISC), plus `yargs@17.7.3` (MIT). The lock-resolved transitive closure contains only MIT, ISC, BSD-3-Clause, and BlueOak-1.0.0 expressions; BlueOak was previously accepted in PR #76. Every identity and available license-file hash is recorded in the inventory, with no missing root license file in this closure and no new license expression.

The original dependency and distribution audit remains based on the frozen `pnpm-lock.yaml` on the issue #50 branch. Package artifact checks cover the seven published software packages and the D&D attribution notice, but not the base image's Debian packages, third-party notice completeness, or other content/asset provenance. A full-lockfile `pnpm audit` review of the c8-updated lockfile ran on 2026-12-07; its remaining non-c8 findings and high/critical-only gate semantics are recorded in [DEPENDENCY-SECURITY.md](../DEPENDENCY-SECURITY.md). This is not legal advice or distribution clearance; resolve applicable human reviews before distribution or monetization.
