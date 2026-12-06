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

The engine executes against the supplied storage and does not replace the server's authenticated ownership checks, transaction-scoped storage, revisions, or replay guarantees. Hosts composing local execution remain responsible for their own access policy.
