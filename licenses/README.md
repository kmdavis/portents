# Dependency license inventory and gate

This is a reproducible metadata inventory, not legal approval or a guarantee of compliance. It records exact resolved package versions, the license expression declared by each installed package, workspace usage scopes, and SHA-256 hashes of root-level `LICENSE`, `LICENCE`, `COPYING`, and `NOTICE` files when present. It covers the pnpm workspace dependency graph, including runtime, development, optional, peer, direct, and transitive usages. Internal `@portents/*` package licenses and content provenance are documented separately in [content-rights.md](content-rights.md).
The baseline contains 281 external package identities across 15 exact license expressions: 20 are direct workspace dependencies and 261 are transitive-only. Seventy-two entries have no recognized root license/notice file; their `licenseFiles: []` records are explicit, not clearance.

## Gate

- `pnpm check:licenses` runs the gate in local checks and CI on Linux, macOS, and Windows.
- `pnpm licenses:update` refreshes `dependency-inventory.json` and the website's `third-party-notices.txt`. Update only after reviewing the package metadata, actual license/notice files, scope changes, and the relevant expression policy below. A successful refresh is not approval to distribute or monetize.
- The check rejects a new or changed `name@version`, SPDX expression, license/notice file hash, or dependency scope unless the inventory is intentionally updated. Expressions absent from [dependency-policy.json](dependency-policy.json), including unknown/`UNLICENSED` values, fail rather than being silently accepted.
- CI compares packages present on each runner to the all-platform inventory. Platform-specific optional entries absent on one runner remain in the inventory and are checked on applicable OS jobs. Architectures not exercised by CI remain a documented limit.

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

The updater refuses to write a partial inventory when pnpm reports optional/peer package variants whose manifests are not installed. The committed lockfile remains the version source; no hand-maintained version ranges or machine-specific paths are stored.

## Current review items

`dependency-policy.json` classifies only exact expressions observed in the baseline. Its `humanReviewRequired` flag is a triage marker, not an approval. All package-level declarations and license texts still require obligation review before distribution.

- `@resvg/resvg-js@2.6.2` and its platform binaries declare `MPL-2.0`; the CLI lists the renderer as an optional runtime dependency. The base package has a `LICENSE`, but the twelve platform binary package directories have no separate root license/notice file. Review redistribution and notice obligations before shipping; if unacceptable, remove/restrict the optional renderer or evaluate a permissively licensed replacement and its full dependency tree.
- `dompurify@3.4.14` declares `(MPL-2.0 OR Apache-2.0)`. Review and record the selected alternative; Apache-2.0 is the permissive preference if suitable.
- `expand-template@2.0.3` declares `(MIT OR WTFPL)`; review and record the selected alternative, with MIT preferred if suitable.
- `json-schema@0.4.0` declares `(AFL-2.1 OR BSD-3-Clause)`; review and record the selected alternative, with BSD-3-Clause preferred if suitable.
- `lru-cache@11.5.2` and `minimatch@10.2.5` declare BlueOak-1.0.0. Review the exact license text and implications; do not treat an SPDX identifier as approval.
- Seventy-two package identities have no root `LICENSE`/`LICENCE`/`COPYING`/`NOTICE` file. The inventory records empty `licenseFiles`; do not treat package metadata alone as notice fulfillment.
- `@ai-sdk/provider-utils@5.0.28` is the website runtime case: package metadata declares Apache-2.0, but no root license/notice file was found. The generated site notice records the expression and links to SPDX; verify package-specific notice obligations before distribution.

The current tree also has content-specific review items: the generic playing-card source is undocumented, Greywater map generation/CC0 basis is not independently verified, D&D SRD attribution must remain intact, and contributor rights do not include a documented blanket relicensing grant. See [content-rights.md](content-rights.md). No project license change or CLA is proposed.

## Distribution surfaces and limits

- **Website:** `site/build.mjs` bundles `site/src/demo.ts` for browsers. The generated `third-party-notices.txt` covers the site's declared runtime dependency closure (conservative; some entries may be tree-shaken), carries available package license texts, and is copied into the published `docs/` output. The root MIT license is copied with the site output. No local font or image was found in `site/public`; review any new remote asset or data source separately.
- **Server/Docker:** the Dockerfile uses `node:24-bookworm-slim`, installs `python3`, `make`, and `g++`, installs the full workspace, and copies `/app` wholesale into the runtime image. That image therefore contains more than the server's runtime dependency closure, including workspace and development material. The npm inventory covers JavaScript package declarations, but not the base-image digest, Debian package versions/licenses, or apt dependency notices; the image tag is not digest-pinned. Resolve those OS-image details before publishing an image.
- **CLI and other packages:** the inventory uses each workspace's manifest dependency graph, including the CLI's optional `@resvg/resvg-js` dependency. This issue's check does not independently validate every `npm pack` tarball or all generated client artifacts. Package-level `files` and license metadata are not proof that every required text is included in a published archive; verify package artifacts before publishing.
- **RPG packs and assets:** see [content-rights.md](content-rights.md) and package provenance files. D&D `NOTICE.md` is generated and included by its package manifest; keep it synchronized with the SRD declarations. Greywater's WebP is an asset, not a dependency license.

## Tooling and baseline

The gate uses the repository-pinned pnpm 10.28.0 recursive dependency listing plus Node built-ins. It adds no runtime or development dependency. License expressions come from installed package `package.json` metadata; the inventory hashes available root-level license/notice text so changes are reviewable without copying 300 third-party files into the repository. Missing metadata or unknown expressions are not treated as permissive. Package metadata and hashes do not verify that declarations are correct, that a distribution contains every required notice, or that contributor rights permit relicensing.

The first audit is based on the frozen `pnpm-lock.yaml` on the issue #50 branch. No vulnerability scan, legal opinion, exact Debian image inventory, or package-tarball audit is claimed here. Complete the human reviews and artifact checks before distributing or monetizing Portents; refer material legal uncertainty to qualified counsel.
