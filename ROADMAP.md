# Portents roadmap

## Direction

Portents is the open-source engine and client/server ecosystem for persistent AI-assisted tabletop RPGs. The repository supports local and self-hosted authenticated servers, durable server-backed campaigns, CLI and Pi clients, and a website whose offline playground is mechanics-only.

The approved hosted identity is **The Omenverse, powered by Portents**, with `omenver.se` as the intended public domain, subject to registration and trademark clearance (#56). The brand direction is selected; the hosted service is not implemented or publicly available. Deployment, capacity, operating costs, operations and public-launch approval remain work in progress (#24–28). Model inference and credentials remain with the consuming host.

This document describes direction and unresolved future work. The root README and package guides describe current behavior; GitHub issues track implementation, and accepted records under `design/` define technical contracts. A roadmap item is not evidence of implementation or production readiness.

## Product decisions

- Keep one host-neutral engine and one shared authenticated server implementation. Local and self-hosted use is implemented. The initial hosted deployment targets the same Node/Docker server and SQLite adapter on Fly.io with a persistent volume (#4, #24); Cloudflare is a deferred possible pivot, not the initial provider. This is selected direction, not evidence of a deployed service.
- Every server operation has an authenticated identity. A local installer provisions a user and secure credentials automatically; it must not bypass authorization. Local servers bind to loopback by default.
- Campaigns are server-authoritative, independent of conversation history. Support versioned, lossless export/import of campaign-owned state, including ledger, resources, sheets, maps, deck piles and pending actions. Preserve stable references to required content packs; never export credentials or redistribute restricted assets. No live synchronization in this phase.
- Preserve transactional commands, revisions and idempotency to prevent stale writes and duplicate rolls; keep campaign state and replay outcomes within server transaction guarantees.
- CLI and Pi use `@portents/client` at runtime; `@portents/server` is a dev-only integration-test dependency, not a production dependency, and these packages do not install or start the server. The website uses the authenticated server for durable campaigns; its offline playground is in-memory, campaignless mechanics only, with no campaign persistence or command-network path. Do not describe it as an independent browser campaign server.
- OMP/Tern integrations are host-specific and are not packages shipped by this repository; do not infer support parity from the host list. MCP/interactive platform integrations remain future work (#18–23). The `@portents/guidance` package exists, but platform delivery remains open.
- Keep local and self-hosted use free and first-class. The hosted service targets free access with optional donations on an independent site, subject to measured costs and platform rules (#4, #28). Hosted persistence and ownership require account registration (#25). These are approved product goals, not current hosted capabilities.
- No billing, paid restrictions or marketplace are in launch scope. Fly.io is the initial provider target; Cloudflare remains deferred. Operating costs, capacity, reliability and the public-launch gate remain unfinished.
- Multiplayer, live synchronization and hosted LLM inference are outside current scope; inference remains with the consuming host.

## Epics

| Epic | Deliverable | Child issues |
| --- | --- | --- |
| [#1](https://github.com/kmdavis/portents/issues/1) | Unified authenticated server and portable campaigns | #5–#11 |
| [#2](https://github.com/kmdavis/portents/issues/2) | Native CLI, pi, OMP/Tern and web clients | #12–#16 |
| [#3](https://github.com/kmdavis/portents/issues/3) | MCP and interactive ChatGPT/Claude plugins | #17–#23 |
| [#4](https://github.com/kmdavis/portents/issues/4) | The Omenverse, powered by Portents: managed hosting (initial target Fly.io; not yet deployed) | #24–#28 |

## Historical initial sequence (pre-implementation)

1. [#5](https://github.com/kmdavis/portents/issues/5): document the unified server architecture.
2. [#17](https://github.com/kmdavis/portents/issues/17) and [#14](https://github.com/kmdavis/portents/issues/14): validate ChatGPT/Claude and OMP/Tern capabilities before locking down interfaces.
3. [#6](https://github.com/kmdavis/portents/issues/6), [#7](https://github.com/kmdavis/portents/issues/7), [#8](https://github.com/kmdavis/portents/issues/8): shared actions, identity and transactional storage.
4. [#9](https://github.com/kmdavis/portents/issues/9) through [#11](https://github.com/kmdavis/portents/issues/11): prove the local server, portability and interaction lifecycle.
5. Complete native clients, MCP integrations and the then-proposed Omens deployment according to actual dependencies and feasibility findings.

This records the original planning order and pre-#56 working name, not current instructions or a schedule. The approved hosted identity and deployment/access direction are stated above; check GitHub issue status for implementation progress.

## Future managed-service release bar (not current readiness)

A future Omenverse launch targets authenticated campaigns with persistence requiring account registration, free access and optional donations subject to measured cost and platform rules, initially deployed on Fly.io with a persistent volume and independent backups. This is a target, not a claim of current availability or readiness. Public launch still requires the brand/domain clearance, account and operational work, measured costs, recovery evidence, and the architecture/security review tracked in #24–28 and #56.
