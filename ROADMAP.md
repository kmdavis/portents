# Portents roadmap

## Direction

Portents is the open-source engine and client/server ecosystem for persistent AI-assisted tabletop RPGs. The repository supports local and self-hosted authenticated servers, durable server-backed campaigns, CLI and Pi clients, and a website whose offline playground is mechanics-only.

A managed hosted service is a possible future convenience, not an available product or approved launch plan. Earlier drafts used “Omens” as a working name; no hosted-service brand is selected (#56), and account, deployment, cost and operations decisions remain open under #24–28. Inference and model credentials stay with the consuming host.

This document describes direction and unresolved future work. The root README and package guides describe current behavior; GitHub issues track implementation, and accepted records under `design/` define technical contracts. A roadmap item is not evidence of implementation or production readiness.

## Product decisions

- One host-neutral engine and one shared authenticated server implementation. Local and self-hosted deployments use this implementation; a managed deployment remains a possible future option, not a shipped service. Deployment-specific storage, identity and runtime concerns belong behind adapters.
- Every server operation has an authenticated identity. A local installer provisions a user and secure credentials automatically; it must not bypass authorization. Local servers bind to loopback by default.
- Campaigns are server-authoritative, independent of conversation history. Support versioned, lossless export/import of campaign-owned state, including ledger, resources, sheets, maps, deck piles and pending actions. Preserve stable references to required content packs; never export credentials or redistribute restricted assets. No live synchronization in this phase.
- Preserve transactional commands, revisions and idempotency to prevent stale writes and duplicate rolls; keep campaign state and replay outcomes within server transaction guarantees.
- CLI and Pi use `@portents/client` at runtime; `@portents/server` is a dev-only integration-test dependency, not a production dependency, and these packages do not install or start the server. The website uses the authenticated server for durable campaigns; its offline playground is in-memory, campaignless mechanics only, with no campaign persistence or command-network path. Do not describe it as an independent browser campaign server.
- OMP/Tern integrations are host-specific and are not packages shipped by this repository; do not infer support parity from the host list. MCP/interactive platform integrations remain future work (#18–23). The `@portents/guidance` package exists, but platform delivery remains open.
- Keep open-source local and self-hosted functionality first-class. If managed hosting is approved, it may add convenience but must not gate or degrade those paths. Hosted identity, accounts, pricing/donations, provider, capacity and launch readiness remain undecided (#24–28, #56).
- Billing, paid restrictions and a marketplace are not implemented. Earlier Fly.io and Cloudflare deployment ideas are historical proposals, not selected providers or current requirements.
- Multiplayer, live synchronization and hosted LLM inference are outside current scope; inference remains with the consuming host.

## Epics

| Epic | Deliverable | Child issues |
| --- | --- | --- |
| [#1](https://github.com/kmdavis/portents/issues/1) | Unified authenticated server and portable campaigns | #5–#11 |
| [#2](https://github.com/kmdavis/portents/issues/2) | Native CLI, pi, OMP/Tern and web clients | #12–#16 |
| [#3](https://github.com/kmdavis/portents/issues/3) | MCP and interactive ChatGPT/Claude plugins | #17–#23 |
| [#4](https://github.com/kmdavis/portents/issues/4) | Managed hosting and operations strategy (name and availability undecided) | #24–#28 |

## Historical initial sequence (pre-implementation)

1. [#5](https://github.com/kmdavis/portents/issues/5): document the unified server architecture.
2. [#17](https://github.com/kmdavis/portents/issues/17) and [#14](https://github.com/kmdavis/portents/issues/14): validate ChatGPT/Claude and OMP/Tern capabilities before locking down interfaces.
3. [#6](https://github.com/kmdavis/portents/issues/6), [#7](https://github.com/kmdavis/portents/issues/7), [#8](https://github.com/kmdavis/portents/issues/8): shared actions, identity and transactional storage.
4. [#9](https://github.com/kmdavis/portents/issues/9) through [#11](https://github.com/kmdavis/portents/issues/11): prove the local server, portability and interaction lifecycle.
5. Complete native clients, MCP integrations and Omens deployment according to actual dependencies and feasibility findings.

This records the original planning order, not current instructions or a schedule. Check GitHub issue status and the current package guides for progress; historical sequencing does not imply that host-specific deployment ideas were approved.

## Future managed-service release bar (not current readiness)

A player can create a campaign on one supported server, play through an authenticated client with auditable rolls and persistent state, resume in a new session, export the campaign and import it into another deployment without losing campaign-owned state. If a managed service is later approved, its accounts must be isolated, operational costs measured and controlled, and supported plugins documented. This is a future target, not a claim that hosted service or production readiness exists.
