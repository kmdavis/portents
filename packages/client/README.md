# @portents/client

Browser-safe command protocol and transport clients for Portents. The package depends on browser-safe core validation but not on the local execution engine, server, content, guidance, identity, or native runtime.

## Typed command client

`createCommandClient(transport)` validates requests and versioned responses while leaving HTTP encoding and authentication to the transport binding. Unsupported versions, malformed results, and remote protocol errors fail explicitly.

```ts
import { createHttpCommandClient } from "@portents/client";

const client = createHttpCommandClient({
  endpoint: "http://127.0.0.1:7331",
  credential: process.env.PORTENTS_CREDENTIAL!,
});
const result = await client.executeWithRevision(
  { type: "campaign.create", name: "Greywater", system: "5e" },
  { idempotencyKey: crypto.randomUUID() },
);
```

Use HTTPS outside loopback. Credentials are sent in an Authorization header, never in the endpoint URL. For persistent mutations, retain the returned server revision and reuse the original idempotency key and exact request on retry.

## Wire protocol

Import wire types, version, validation helpers, and request parsing/serialization directly from `@portents/client/protocol`. Protocol version 2 is an explicit compatibility boundary: mismatched versions fail safely, and a client must not retry with a guessed schema. Client response validation checks result kind, cardinality, canonical ledger IDs, and roll correlation without depending on session execution types.

The shared error sanitizer maps typed lookup failures to `NOT_FOUND`, `InvalidKeyError` to `INVALID_INPUT`, and storage failures to sanitized protocol errors. Dice parsing and resource validation use shared core budgets; over-budget requests retain the stable `details.reason: "DICE_BUDGET_EXCEEDED"` discriminator.
