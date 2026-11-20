# @hh/chat-presentation-core

Framework-free TypeScript presentation state. No runtime/peer dependencies, React,
DOM, OpenTUI, Session, filesystem, transport, timers or implicit clock.

## Public API

- `createChatRenderBuffer<R>(initial?, options?)`: append/prepend/update/trim/batch,
  ID reconciliation and row identity retention. Rows are caller-owned immutable,
  JSON-like presentation values. Default equality compares their enumerable data;
  supply `equals` for a different row domain. Snapshot arrays are copied by default;
  row objects are not cloned. Producers must not mutate published rows in place.
- `createChatActivityBuffer`, `createChatContextUsageBuffer`: observable values.
- `createConversationActivityState`: local pending intent is separate from Host
  running events. Terminal sends cannot be revived by delayed starts. Caller owns
  authoritative event correlation and calls `forget` when discarding an owner.
- `createRetryHandle`: display only; monotonic attempts, stable `retry:` identity.
  `settle(status, finishedAtMs)` requires an explicit timestamp from the caller.
  It never executes/retries work or infers completion.
- `createImageGenerationHandle`: one caller-correlated row, append once then
  updates; only completed rows own assets. Caller alone supplies real transitions.

```ts
import {createChatRenderBuffer} from '@hh/chat-presentation-core'
const rows = createChatRenderBuffer([{id:'r',type:'reply',content:'Hello'}])
rows.append([{id:'r',type:'reply',content:'Hello'}]) // no duplicate or notification
```

## Explicit compatibility policy

Default `{reconcile:true,snapshot:'copy'}` preserves Desktop behavior. The TUI
adapter explicitly selects `{reconcile:false,snapshot:'live'}` to retain its
append-only/no-dedup behavior and live array contract. Update/no-op notification
behavior follows that policy. No automatic environment detection.

`error_banner` is an out-of-band notification, not a transcript row. Observer
exceptions are forwarded unchanged, after the state mutation; they never prove a
native task finished. Notifications are synchronous. The caller owns subscribers
and must call the returned unsubscribe on disposal.

This is NOT a history/timeline store, native lifecycle authority or retry engine.
Validation failures use `source, operation, type, message, data[], causes[]`.

## Independent lifecycle

```powershell
npm ci
npm run typecheck
npm test
npm pack --pack-destination .test-artifacts
```

Tests cover both compatibility modes and real offline tarball consumers. Fixtures
stay in `.test-artifacts/`; Node permissions deny reads of repository source.
Declarations compile with ES2022 only, NodeNext and Bundler resolution, no DOM or
framework types. Consumers import only the package root; private paths are blocked.
