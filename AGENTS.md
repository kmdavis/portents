# Portents development guide

Portents is a host-neutral tabletop RPG engine for AI-assisted play. The engine supplies mechanics and durable state; the host supplies the GM, model and UI. Read the root README, relevant package READMEs and accepted decisions under `design/` before changing a subsystem. Check source and tests when documentation is stale. See `ROADMAP.md` for current product direction, not development conventions.

## Workspace and conventions

- TypeScript ESM monorepo; Node >=22.6 and pnpm 10.28.0 (see root package.json). Use pnpm, workspace dependencies and the committed lockfile.
- Follow local formatting and strict tsconfig.base.json. Use explicit .ts relative imports and type-only imports where appropriate. Node runs source via type stripping: no enums, namespaces, parameter properties, decorators or other syntax requiring transformation.
- Keep changes focused. Reuse existing abstractions and public exports; avoid unnecessary dependencies, duplicated logic and speculative frameworks. Preserve unrelated user changes.
- When addressing PR review feedback, update the existing PR on its existing branch; open a separate PR only when the user explicitly instructs otherwise.
- Remove agent-created worktrees and temporary branches when no longer needed; when a PR is merged or closed, remove its worktree promptly. Preserve user-owned and other sessions' worktrees and uncommitted changes.
- Place tests alongside implementation as *.test.ts, using node:test and the existing assertion conventions. Use package scripts to preserve development export conditions.
- Update relevant READMEs and design records when behavior or contracts change. Record intentional breaking changes and migration implications.

## Package boundaries

- packages/core: mechanics, campaign contracts and ports. Keep it free of model SDKs and platform-specific APIs outside explicit adapters. Randomness, clocks and storage are injectable; persistence is asynchronous.
- packages/content-generic, content-dnd, content-pf, setting-greywater: data-only packs, not executable plugins. packages/content assembles the default bundle. Maintain provenance, licensing and explicit registry override behavior.
- packages/guidance: harness-neutral GM guidance and on-demand topics. System guidance belongs in the appropriate content pack and must not reference harness-specific tool names.
- `@portents/core` is the base; `@portents/client` may depend on core only, and `@portents/engine` may depend on client/core/content/guidance but never server. `@portents/server` composes client, engine, core, content, guidance and identity. The site uses client/core/content/engine/guidance; CLI and Pi use client (including its Node-only configuration subpath) and keep server integration test-only. Content packs depend only on core and their explicit content-bundle relationships; guidance, identity and core remain leaves.
- Keep workspace manifest edges in the matching dependency category: production imports need `dependencies` or `peerDependencies`; test-only imports may additionally use `devDependencies`. Static imports/re-exports, literal `import()` and literal `require()` are all package edges. Tests do not create production cycles; runtime source edges do. `@portents/client/node` is an explicit Node-only subpath available to CLI and Pi; all other client exports and the root remain browser-safe.
- Explicit native entries remain isolated: `@portents/core/node` is for Node hosts; the only production Node-builtin exceptions in browser-oriented packages are `core/src/adapters/node` and the separately exported `client/src/node.ts`. `@portents/client/node` is for CLI/Pi; other browser-facing client files must not reach it by package, self, or relative import. `@portents/identity` is server-side (it uses `node:crypto`), not browser-safe. Node imports in tests remain test-only. CLI/Pi may declare the server package only as a test-only `devDependency`; neither may have server or native runtime dependencies.
- Manifest placement is intentional: CLI runtime dependencies are client/content/core and its server edge is test-only dev; Pi runtime dependencies are client/guidance, core/content are peer+dev, and server is test-only dev. Server and site use client/core/content/engine/guidance as runtime dependencies (server additionally identity). Client and engine shared libraries keep their listed workspace peers duplicated in devDependencies. The content bundle uses runtime pack dependencies and core peer+dev; individual packs use core peer+dev with only their documented pack-to-generic dev edge. Room and Greywater use core peer+dev.
- packages/room: experimental transport-neutral coordination, not a hosted multiplayer server.
- manual: visual checks; site/public and site/src are website sources, docs is generated deployment output.

## Engineering standards

- Keep dependency direction one-way: host presentation/transport → application actions → core mechanics and ports. Core stays host-neutral and inference-free; hosts do not reimplement mechanics or mutate server-authoritative state.
- Treat the authenticated server as authority for durable campaigns. Enforce ownership before reading or replaying private data; authorization is not the same as player-safe projection. Check confidentiality before serialization, not only in UI.
- Server mutations must keep related state, ledger, piles/counters, pending-action state, revision and idempotency result within the transaction boundary. Check expected revisions, authorize before replay, and make retries return the committed result. A server commit does not prove a host durably delivered or displayed that result.
- Validate untrusted input at runtime boundaries and preserve typed errors through protocol adapters. Version public protocol independently; incompatible wire changes require an explicit protocol version change. Archive schemas need documented compatibility and explicit, non-destructive migration; never silently rewrite campaign data.
- Bound CPU, memory, input, output and I/O for untrusted or growing workloads. Prefer deterministic limit tests over wall-clock CI thresholds. Make performance claims only from reproducible, representative measurements; do not optimize speculatively.
- Keep failures explicit and logs/errors sanitized. Never replace a failed operation with plausible gameplay output or expose credentials, private campaign content, raw storage errors or internal stacks.
- Test consumer-visible behavior, negative and failure paths, restart/retry/concurrency where relevant, and shared adapter conformance/parity. A test command that exits successfully without executing relevant tests is not evidence.
- Preserve strict TypeScript, explicit package dependencies, frozen lockfile installs, and cross-platform behavior. Generated outputs must be regenerated from their source and checked; do not hand-edit generated files.
- Keep changes cohesive and readable; choose clear names, explicit contracts and useful documentation. Avoid arbitrary file-size, function-length, complexity or coverage thresholds.
- Dependency and content provenance is required. Do not add dependencies, RPG content or bundled assets with uncertain or restrictive rights without explicit review. See [CONTRIBUTING.md](CONTRIBUTING.md) for the licensing policy.

## Quality gates and exceptions

- Required on every change: pinned package manager, frozen install, formatting/lint, strict typecheck, relevant tests, browser boundary checks, generated-content checks, package builds and Docker smoke. Use the root scripts and CI workflow; report exactly what ran and what did not.
- Linux, macOS and Windows CI run; report only platform results observed for the relevant workflow.
- `pnpm check:licenses` validates the dependency inventory and `pnpm check:package-license-artifacts` checks packaged legal files. Passing checks are not a legal-clearance claim. `pnpm check:security` runs the high-severity advisory audit; scheduled scans and dependency updates are maintained separately.
- Coverage and canonical performance evidence belong to [#53](https://github.com/kmdavis/portents/issues/53). `pnpm test:coverage` retains the native `pnpm test` result reporter and uses c8/Istanbul-remapped V8 coverage; line coverage counts a source line hit when any mapped statement is hit, while function and branch counts follow Istanbul counters. These metrics are not interchangeable with Node's native coverage; no threshold is enforced. `pnpm bench:baseline --describe` reports the census; `pnpm bench:smoke` runs the bounded smoke matrix; canonical runs are selected by immutable source SHA, never measured speed. Verify permanent evidence with `pnpm audit:verify audit/53/<measured-source-sha>`; see [FOUNDATION-AUDIT-EVIDENCE.md](FOUNDATION-AUDIT-EVIDENCE.md).
- The persistent website demo uses authenticated server authority; do not add a parallel browser-local campaign transaction architecture. Enforce the extracted package boundaries with explicit manifest and source-graph policy for every workspace package.

## Invariants

- Honest dice: all mechanical random results come from engine tools. Preserve seed reproducibility, randomness consumption order, exact roll formatting where contracted, and append-only campaign ledger identity. Never fabricate or recycle ledger results.
- Separate GM-only mechanics from player-facing information. Do not expose undiscovered terrain, hidden actors or private resources through player projections. Do not claim UI hiding is a security boundary.
- Maps have one canonical grid for ASCII and SVG. Derive exits from art; standard tiles are 7x7 with centered connectors. Generate connectivity before choosing tiles. Preserve opacity/passability distinction and fog-of-war semantics: terrain is remembered, creatures are not.
- Campaign and character frontmatter is canonical; generated prose must not silently diverge. Preserve stable resource IDs, versioned schemas, explicit validation, human-readable exports and legacy read compatibility. Do not silently rewrite existing campaigns.
- Content remains portable and data-only. Respect original licensing and attribution; do not import proprietary rules or setting material without permission.
- New storage adapters must pass the published storage conformance suite. Respect existing single-writer assumptions; do not claim multiwriter safety without atomic coordination.

## Commands and verification

From the repository root:

- `pnpm install --frozen-lockfile` (use normal install when intentionally updating dependencies).
- `pnpm --filter @portents/core test` (substitute the relevant package).
- `pnpm check` includes package-boundary validation, typecheck, tests, licenses, artifacts and browser bundle checks.
- `pnpm check:boundaries` checks workspace manifest/source edges and cycles.
- `pnpm -r build` builds packages; after a production build, `pnpm check:installed-packages` verifies packed, isolated package installs.
- `pnpm manual` builds the manual visual-check page; open manual/index.html for renderer and browser PNG checks.
- `pnpm --filter @portents/site dev` serves the browser demo for interactive verification.

Regenerate guidance with `pnpm build:guidance` after editing source Markdown. Regenerate Greywater resources with `pnpm --filter @portents/setting-greywater build:resources`. Do not hand-edit generated modules; use the appropriate generator, including for licensing notices. Rebuild site output when changing published site sources.

Core's isomorphism tests and browser bundling without polyfills are architectural checks, not optional cleanup. Storage behavior must work on case-sensitive and case-insensitive filesystems. For pi parity changes, read packages/pi/PARITY.md; committed fixtures run without the external prototype. Do not recapture fixtures merely to hide regressions.

Run focused checks during development and relevant full checks before delivery. Report actual results, failures, and checks not run. Never claim runtime verification from source inspection alone. Keep credentials, private campaigns and local machine-specific data out of commits and logs.
