# Slice 12F — four-hop View page transport fallback

## Decision and ownership

At the start of this owner slice, `@hh/priority-transport` accepted only
`cancel`, native Draft commands, `pause` and `send` as trusted methods.
Prime subsequently extended that independent library to include `view_page`
P3, but its newly supported union does **not** automatically compose the
Gateway journal routing/dispatch adapter or authorize a separate endpoint.
Disguising View paging as `send` would steal scheduling semantics and is unsafe.

Implement **separate** `@hh/harness-gateway/view-command` as the explicitly
permitted independent adapter. It composes the same public
`@hh/sequence-journal`/`@hh/sequence-replay` libraries already used by
`openGatewayTransport`. It requires an **authenticated immutable**
`GatewayRoute` with `priorityLane:'start'` (P3), and allocates four separate
device-bound streams. It NEVER operates in the Stop P0, Intervention P1, or
Pause P2 lanes. The Server MUST NOT expose this unscheduled transport as a
separate production endpoint that could bypass P0 Stop. The method is already
recognized as P3 by `@hh/priority-transport`; a dedicated follow-up owner must
compose it into the shared scheduler BEFORE production routing is enabled.

## Contract

```ts
openViewCommandTransport({ dbFile, viewPage })
viewPage({userId,clientId,backendId,conversationId,viewId,
          requestId:string,pageRequestId:number,direction:'older'|'newer'})
  -> Promise<{status:'applied',viewId,pageRequestId,direction}>

publishClientPage(route,clientMessageId,
                  {method:'view_page',conversationId,viewId,pageRequestId,direction})
receiveClientPage(route,appToGatewayPacket)
receiveBackendPage(route,gatewayToBackendPacket)
publishVerifiedPageReceipt(route,forwardedRequestId)
receiveBackendReceipt(route,backendToGatewayPacket)
receiveClientReceipt(route,gatewayToAppPacket,applyReadOnlyReceipt)
replayOutgoing(route,hop,afterSequence,limit?)
outgoingReceipt(route,hop,messageId)
incomingReceipt(route,hop,messageId)
incomingCursor(route,hop)
acknowledge(route,hop,receiverId,cursor)
acknowledged(route,hop,receiverId)
close()
```

- The Client body cannot contain Backend `clientId`/`backendId`/`userId`, lane,
  or forwarded request ID. The authenticated `route.clientId` is inserted
  into the Gateway→Backend body and verified again at dispatch. The forwarded
  command also carries the original immutable `clientMessageId`; the Backend
  operation is rejected unless the corresponding App→Gateway incoming record
  is applied and exactly matches the existing Gateway→Backend outbox.
- The injected `viewPage` callback belongs to the Server. It **must** verify
  the persisted View owner and call the durable View ledger `beginPage`
  before its Native request, check exact Native batch/request/direction/edge
  response, call `finishPage` ONLY on verified success, then return the
  exact receipt. Throws/ambiguous outcomes leave the sequence journal
  `processing`; after restart the Gateway never invokes Native again.
- Backend→Gateway carries a **derived transport-only** `view_page_receipt`.
  It is generated exclusively from an existing `applied` Gateway→Backend
  receipt. It is NOT a Native `render` event and may not alter render state.
  Gateway→App is emitted ONLY to the original device-specific route.
- All four hops are journaled with immutable message IDs, canonical body
  SHA-256, sequence numbers and durable incoming receipts. Replay APIs
  are read-only and ACK cursors do not imply Native processing success.

## Acceptance

Test all four hops; wrong user/conversation/backend/client/epoch/lane,
corrupted hash and unexpected body fields, repeated message ID with changed
page content, lost ACK with no Native replay over SQLite reopen, 128 distinct
concurrent Page requests and isolated per-device ACKs, and preservation of
existing Gateway/priority suites. Confirm source-boundary zero.

## Scope restrictions

Modify only `package/harness-gateway/` and its tests. No `lib/`, Server,
Backend, Gateway service, Hosts or native session changes.

## Verification — 2026-11-20

- Implemented the isolated adapter, package export and **11 dedicated tests**.
- Final sequential full Gateway suite: **90/90 PASS**, including
  128 concurrent device-local four-hop receipts, lost ACK+reopen, wrong
  owner/device/lane, a forged backend outbox before App acceptance and strict
  envelope/body/result corruption checks.
- New README documents the Server callback boundary and explicitly says
  **not scheduled, not production wired**. All work scoped to
  `package/harness-gateway/` only.
- **Deliberately deferred:** safe shared `openPriorityGatewayRuntime`
  integration still requires composing the new method into the existing
  unified `GatewayTransportPort`/journal cursor/causal dispatch path. A naive
  wrapper around two independent transport instances would not know which
  persisted stream a generic `incomingCursor(route,direction)` refers to;
  a standalone HTTP P3 endpoint would bypass the existing P0 Stop queue.
  Both are forbidden until a dedicated tested composition slice.
- Final `npm run typecheck`: **PASS**; scoped
  `npx --no-install oxlint src tests`: **0 warnings, 0 errors**.
- Strict root source-boundary gate: **0 violations** across **1,706 files / 5,654 edges**.
- One parallel full-suite run exposed an existing 1-second deadline flake in
  the 128-HTTP-resync stress test; targeted test and the entire **90/90**
  sequential suite passed without weakening that test's timeout or logic.
- Root `npm run verify:quick` at final handoff: **14/16** checks passed. The
  two failing groups are unrelated existing type-aware lint findings in
  `lib/conversation-store` / `scripts/verification` (4 findings) and four
  legacy guardrail tests still referencing the pre-migration
  `package/chat-workspace/src/backend/` location. No Gateway-owned failures
  were reported by this root verification pass.

## Security review and hardening — 2026-11-20

- Confirmed a causality gap with a red regression: after a valid Backend Page
  callback completed, a caller could inject a correctly shaped
  `backend_to_gateway` receipt with valid request ID, body and SHA-256 **without
  a persisted originating outbox**, or with a forged outgoing sequence. The
  prior Native callback proof alone was insufficient to authenticate that hop.
- `verifiedOutbox` now requires the exact saved outgoing `messageId`, `sequence`,
  canonical `bodyJson` and `bodyHash` before staging and while consuming every
  Server-owned hop (`gateway_to_backend`, `backend_to_gateway`, `gateway_to_app`).
  Reconciliation from an applied Backend receipt also verifies its original
  `gateway_to_backend` outgoing packet. Mismatches fail closed before any
  read-only client delivery; no new Native call or synthetic render is added.
- Regression covers the missing outgoing record, forged Backend receipt
  sequence and forged Client receipt sequence. All fail without altering
  incoming cursors. Correct four-hop delivery afterward applies once only.
- The 128-request HTTP resync test previously had a 1,000 ms **test fixture**
  deadline and timed out even in isolation on Windows (~1.3 seconds total).
  Only that stress case uses the existing 10,000 ms production default; Native
  implementation and its no-retry, unknown-outcome semantics were not changed.
- Verified with Node 24.19.0: `npm test` **90/90 PASS** (build/typecheck included),
  including 128 distinct View routes and 128 HTTP resyncs. `npm run
  check:source:ts` **PASS, 0 violations** (1 pre-existing approved exception).
- Repository-wide `npm run verify:quick` finished **14/16 checks**; the failing
  syntax gate reported four findings in `lib/conversation-store` and
  `scripts/verification`, and four guardrail assertions still refer to Backend
  files moved out of `package/chat-workspace/src/backend`. These are outside
  this package's ownership and were left for their respective owners.
- Priority remains **P3 policy only** in this isolated adapter. Live production
  ingress must still be composed into the shared scheduler before exposing
  `view_page`, preserving P0 Stop, P1 Draft and P2 Pause precedence.

## Slice 13D — scheduled composition added (2026-11-20)

The earlier "deferred" section describes the original isolated transport
state. `openPriorityGatewayRuntime` now optionally accepts `viewTransport`
and uses the **same existing** `@hh/priority-transport` instance for Session
P0/P1/P2 and View P3, including both receipt directions. The View journal
remains a distinct per-device source of truth; every queue admission selects
the corresponding View incoming cursor instead of Session's cursor.

Read-only crash recovery is available through `resumeAppliedViewReceipt`.
All eight new priority/Stop/ACK/cross-device/deferred-outbox tests are in
`tests/priority-view-shared.test.mjs`; the detailed API and remaining Server
composition obligation are in `VIEW_COMMAND_README.md` and
`SLICE_13D_SHARED_VIEW_PRIORITY_PLAN.md`. The standalone View transport itself
still does not provide a scheduler and must not become a separate HTTP ingress.
The final Slice 13D Gateway package test run passed **99/99**; the scoped
`oxlint src tests` check reported **0 warnings / 0 errors**.
