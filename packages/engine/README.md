# @portents/engine

Browser-safe local session and command execution for Portents. This package contains no UI or transport binding and does not own authentication, authorization, or server transactions.

## Explicit storage

Every `GameSession` receives a caller-selected `Storage` adapter. Durable browser applications should use the remote server; library consumers can explicitly choose an adapter such as `BrowserStorage` or `MemoryStorage`.

```ts
import { GameSession, executeCommand } from "@portents/engine";
import { MemoryStorage } from "@portents/core/memory";
import { PROTOCOL_VERSION } from "@portents/client/protocol";

const session = new GameSession({ storage: new MemoryStorage(), seed: "example" });
const result = await executeCommand(session, {
  version: PROTOCOL_VERSION,
  command: { type: "dice.roll", expression: "2d20kh1+5" },
});
```

`SessionOptions.storage` is required. There is no implicit IndexedDB construction or `database` session option. To use IndexedDB as a library consumer, construct the adapter explicitly:

```ts
import { BrowserStorage } from "@portents/core/browser";
import { GameSession } from "@portents/engine";

const session = new GameSession({ storage: new BrowserStorage({ database: "my-campaign" }) });
```

`seed` and `random` are mutually exclusive session options; supply at most one.

For a Node application, opt into filesystem-backed storage explicitly:

```ts
import { NodeStorage } from "@portents/core/node";
import { GameSession } from "@portents/engine";

const storage = new NodeStorage({ root: "~/portents" });
const session = new GameSession({ storage });
```

The engine executes against the supplied storage and does not replace the server's authenticated ownership checks, transaction-scoped storage, revisions, or replay guarantees. Hosts composing local execution remain responsible for their own access policy.

## Content packs and registries

Sessions include the bundled content from `@portents/content`. Add data-only packs with `extraPacks`, or pass a fully constructed registry with `registry`; these options are mutually exclusive. `createRegistry` applies packs in order. When a later pack intentionally replaces an earlier entry, declare that ID in the later pack's `overrides`; undeclared collisions fail rather than silently replacing content.

```ts
import { createRegistry } from "@portents/core";
import type { ContentPack } from "@portents/core";
import { genericContent } from "@portents/content";
import { GameSession } from "@portents/engine";
import { MemoryStorage } from "@portents/core/memory";

const houseRules = {
  id: "house-rules",
  name: "House rules",
  tables: [{
    id: "omens",
    name: "Omens",
    description: "A brief sign for the road ahead.",
    dice: "1d2",
    entries: [
      { range: [1, 1], text: "A clear sky." },
      { range: [2, 2], text: "A distant bell." },
    ],
  }],
} satisfies ContentPack;

const registry = createRegistry([genericContent, houseRules]);
const session = new GameSession({
  storage: new MemoryStorage(),
  registry,
});
console.log(session.registry.requireTable("omens"));
```

For a one-off appended pack, `new GameSession({ storage, extraPacks: [houseRules] })` uses the same bundled content plus the supplied pack. Use `registry` when you need exact control over the complete set (for example, `createRegistry([houseRules])`); that does not implicitly include bundled packs.

## Storage adapters

`Storage` is the core port used by the session. An adapter provides asynchronous `read`, `write`, `append`, `exists`, `list`, and `remove` operations over validated relative keys. `MemoryStorage` is useful for isolated examples and tests; its contents do not survive process exit. `BrowserStorage` explicitly opts into IndexedDB for library use in browser contexts:

```ts
import { BrowserStorage } from "@portents/core/browser";
import { GameSession } from "@portents/engine";

const storage = new BrowserStorage({ database: "my-app" });
const session = new GameSession({ storage });
```

The database name identifies the adapter's IndexedDB database, not a campaign. Browser storage is a low-level library option; the Portents website uses the remote server for durable campaign commands and does not retain campaigns in browser storage. The engine itself does not provide an implicit default adapter.

Custom adapters can run the published contract cases with their test runner:

```ts
import { describe, it } from "node:test";
import { storageConformanceCases } from "@portents/core/testing";

describe("MyStorage", () => {
  for (const testCase of storageConformanceCases(() => new MyStorage())) {
    it(testCase.name, () => testCase.run());
  }
});
```

The factory must return a fresh, empty adapter for every case. The suite checks the `Storage` contract, not server transaction or authorization guarantees. If an adapter implements the separate transactional port, `@portents/core/testing` also exports `transactionalStorageConformanceCases` for that contract.
