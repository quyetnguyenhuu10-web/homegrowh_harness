# @hh/chat-client

Headless application-layer client SDK extracted from Chat Workspace. No runtime
or peer dependencies, React, DOM, Electron, Session engine or database access.
Ships ordinary ESM and declarations; consumers do not need Bun or a TS runtime.
Currently private; distribute locally with `npm pack`, not an npm registry release.

## Build, test, install

```sh
npm ci
npm run build
npm run typecheck
npm test
npm pack
```

Install the resulting `hh-chat-client-0.1.1.tgz` in a consumer with `npm install`.
Runtime imports use `@hh/chat-client`; declaration-only ports are also available
from `@hh/chat-client/types`. Source imports are unsupported. `npm test` includes
an offline real-tarball consumer and a TypeScript consumer with **no DOM types**.

## Public operations and ownership

- `createChatClientState(options)`: one caller-owned bounded viewport, optimistic
  Send/Cancel, authoritative row reconciliation and conversation-scoped usage/
  persistence projection. Supply `createRenderBuffer`, `navigation`, `activity`,
  `contextUsage`, `isRow`, `maxRenderRows` and optionally `now`/`error`.
  Buffer append/prepend/batch must reconcile stable IDs, retain positions and
  avoid duplicate IDs; update must never insert an absent row. The factory must
  return a fresh empty buffer each time (one visible buffer plus short-lived
  snapshot assembly). The SDK returns the supplied concrete buffer/port types.
  Authoritative terminal activity (`conversationId` + `sendId`) removes only the
  matching rows' `activeSessionId` locally. No transcript replay is required;
  late render/resync rows cannot resurrect a settled Session marker. Content,
  tool lifecycle and unconfirmed-Send ownership are unchanged.
- `createChatSendOwner(storage, onRecover, options?)`: durable unsettled-Send
  ledger and explicit dispatch through caller request callbacks. Storage is a
  synchronous `getItem`/`setItem` port, never an implicit browser global.
- `createResyncController(options)`: explicit catch-up, live-event tracking,
  coalescing of concurrent requests and stale-view/disposal guards. Call `resync`
  on focus/reconnection; no implicit focus listeners, reconnect loop or timer.
  `dispose` disables delivery; it does **not** cancel a backend Session. The
  caller owns the stream subscription and disposes it separately.
- `createHistoryReadiness`, `composerAvailability`: view-correlated history
  handshake and presentation availability independent of Session restoration.
- `attachMcpReferences`: serialize explicit MCP references into a user turn.
- `createVerifiedClientEventReplay`: a bounded, authenticated delivery reader.
  Supply `read`, `ack`, the real SHA-256 implementation over original `bodyJson`
  bytes, the existing application event decoder and `apply` (normally
  `createChatClientState.receive`). It checks every event in a page before
  applying anything, rejects nested/foreign View identifiers and permits an
  ACK only after its UI application completes.
  A lost ACK or ambiguous UI application freezes the reader, not the Backend
  Session. `close()` prevents subsequent rendering and ACKs after the View is
  released; a previously dispatched ACK cannot be recalled.
  Persist the returned `state()` checkpoint **together** after proven ACKs:
  `cursor`, `streamEpoch`, `sourceEpoch` and `sourceSequence`. Resuming with
  `after` greater than zero requires both epochs and the source sequence,
  otherwise a replaced Backend source could silently become a new baseline.
- `createClientViewRpc`: binds one Server-issued View identity and delegates
  `open/page/resync/release` to an injected authorized port. It reuses the
  caller's existing render buffer and resync path. Unknown Native Page or
  open outcomes are never retried; a Page ambiguity freezes subsequent paging.
  Release revokes local View rights before the HTTP operation. Neither of
  these SDK components owns HTTP authorization or a new Native pager.

```js
import { createChatSendOwner } from "@hh/chat-client"

const entries = new Map() // Replace with your durable storage adapter.
const storage = {
  getItem: key => entries.get(key) ?? null,
  setItem: (key, value) => { entries.set(key, value) },
}
const sends = createChatSendOwner(storage, draft => {
  // Restore this owner's composer; never automatically resend it.
})
sends.begin({ type: "send", id: "input-1", conversationId: "chat-1",
  text: "Hello", items: {} })
// HTTP accepted is NOT terminal proof; do not clear the backup here.
// Only pass an authoritative backend terminal event:
sends.terminal("chat-1", "input-1", "completed")
```

## Contracts

The structural types are client-facing views, **not** a replacement wire protocol
or on-disk schema. `ResyncChanges` and `SendDispatch` live with the other ports in
the declaration-only `types.ts` contract; Public implementations consume that
contract rather than importing types from one another. Their root package exports
remain unchanged. The application validates/converts its wire data and normalizes
external storage/transport exceptions using its error contract. Existing failures
are forwarded unchanged; generated validation errors use the six-field envelope.
`SendDispatch.request` must unwrap failure Results and reject with the original
error; an HTTP receipt is not a native terminal outcome. The caller supplies
active Send IDs, access-write barriers, terminal proof and user-facing reporting.

The default ledger key is `hh.chat_client.unsettled_sends.v1`; set `storageKey` to
preserve an application's existing ledger. `callingStatus` controls the submission
status text. A failed pre-request Send retains its recovery backup; failure after
native request proof keeps the user turn and follows the existing terminal rules.
Storage writes must be atomic or throw; dispatch does not send if backup fails.

HTTP/SSE, uploads, model catalog cache, clipboard/repository selection and all Host
integration remain application adapters in this release. The SDK never decides
permissions, schedules tools, retries provider requests or owns native processes.
See `package/chat-workspace/src/ui/state.ts`, `send_owner.ts`, `host_adapter.ts`
and `transport.ts` for the production integration.
