# Conversation Store

`@hh/conversation-store` is the standalone TypeScript/SQLite library for durable
conversation events, normalized history, terminal streams, delivery receipts and
display-cache persistence. It lives under `lib/conversation-store` and imports
neither a sibling library nor Session, Plugin Loader or Chat Workspace.

## Public API

`src/index.ts` exports `createConversationStore()`, `ConversationStore`,
`StoreOperation` and `STORE_OPERATIONS`. Build to `dist/index.js` and compose
the returned handle directly in the owning package:

```ts
import { createConversationStore } from "@hh/conversation-store";

const store = createConversationStore();
const appended = await store.invoke("append", {
    directory, file: "conversation.db", event,
});
if (appended.error !== null) throw appended.error;
const rows = await store.invoke("read_event_page", {
    directory, file: "conversation.db", limit: 120,
});
```

The 23 operation names and named input objects are unchanged. Every invocation
returns `{ value, error }` with the existing six-field `HHError`. The
`get_error` operation drains diagnostics owned by that particular Store handle.
`protocol.d.ts` declares the data-only public event and operation input types.
There is no plugin manifest, loader or capability registration step.

## Ownership

Each SQLite operation opens its connection and closes it when complete. SQLite
transactions control atomicity and idempotency of delivery receipts and history
updates. The caller owns conversation identity, operation ordering, Session flow,
retry, authorization and resource lifecycle outside the Store. Store never
reconnects or reschedules a failed operation.

Default protocol rules are read from repository `configs/model_protocol.json`
when the caller does not supply `protocol_registry_path`.

Byte-bounded `read_event_page`, `read_display_cache_delta` and
`read_display_cache_page` avoid oversized page responses when callers transport
them to another process. Unbounded `read_all` still returns complete rows.

## Build and tests

```powershell
npm ci --prefix lib/conversation-store --ignore-scripts --no-audit
npm --prefix lib/conversation-store run typecheck
npm --prefix lib/conversation-store test
```

Tests cover persisted SQLite history, normalization, paging, delivery receipts,
PTY frames, errors and the direct library API. Further detail is in
`DELIVERY.md` and `NORMALIZED_HISTORY.md`.
