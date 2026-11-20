# Slice 13D — one shared priority arbiter for View + Session

## Ownership and contract

- Owner: `package/harness-gateway/`; no `server/`, `lib/`, `backend/`, Host or
  Native modifications. Node 24, no Bun invocation or production fallback.
- `openPriorityGatewayRuntime` optionally accepts the public structural
  `ViewCommandTransportPort` returned by `openViewCommandTransport`. Both
  journal adapters share **one** `@hh/priority-transport` instance, not a
  second scheduler. Existing callers without View are unchanged.
- App request: `submitClientViewPage(route,clientMessageId,{method:'view_page',
  conversationId,viewId,pageRequestId,direction},{ready?:boolean})` returns a
  `GatewayPriorityReference` with priority P3.
- One `dispatchOne(direction?)` dispatches all four View/Session hops.
  `applyClientViewReceipt(route,receipt)` is a mandatory informational consumer
  when the optional View port is supplied; no `render` event is generated.
- Recovery: `resumeAppliedViewReceipt(route,forwardedRequestId)` schedules only
  the as-yet-undelivered P3 receipt from a persisted **applied** Native callback
  result, or returns `null` if the device receipt already applied.
- Explicit View inspections: `replayViewOutgoing`, `viewOutgoingReceipt`,
  `viewIncomingReceipt`, `viewIncomingCursor`, `acknowledgeView`,
  `acknowledgedView`. Existing Session APIs retain their original journal.
  View cursors are always per-device on all four directions.

## Execution and causality

1. Validate authenticated immutable route and P3 View operation in the View
   journal, then admit its original App→Gateway packet on the shared scheduler.
2. Only an applied App ingress produces a durable Gateway→Backend outbox;
   the scheduler requires the exact source lane settlement as dependency.
3. Native `viewPage` is invoked only through Gateway→Backend claim. Its
   applied receipt is checked against the original request ID, direction and
   View ID by the View transport and the Server-owned View ledger callback.
   Unknown outcomes remain durable `processing`, never auto retried.
4. Backend→Gateway carries exclusively an authenticated
   `view_page_receipt`, scheduled at P3 after Native proof. Gateway→App is
   deferred until Backend→Gateway applied and reaches only the original device.
5. All View directions share one device-specific scheduler owner identity and
   persist independent per-device sequence/ACK. Session events remain bound
   to their existing Session owner, recipient fan-out and priority correlation.
6. The same shared scheduler reserves P0 Stop capacity even while P3 Page is
   blocked or its queue is full, in both request and return directions.

## Regression acceptance

New `tests/priority-view-shared.test.mjs` verifies:

- P0 Stop → P1 Draft → P2 Pause → P3 View ordering on App→Gateway and
  Gateway→Backend, including blocked Native P3 with concurrent P0 dispatch.
- P0 authoritative Session finalization before View P3 transport receipt on
  Backend→Gateway and Gateway→App. View callback cannot fabricate render state.
- Two clients have different stream IDs/request identities, separate cursors
  and ACK; cross-device resume is rejected.
- A lost Native ACK remains `processing` after SQLite reopen and never reruns
  Page; successful Native receipt resumes P3 transport-only return hops after
  reopen without rerunning Page, including a partially delivered return.
- Duplicate message ID after applied ACK, or across reopen, stays read-only.
  Changed body under same ID fails; different outer request IDs for the same
  Page identity remain the Server View ledger's responsibility.
- P3 queue saturation preserves scheduler slots for P0 Stop.
- An applied View receipt remains in the deferred durable outbox while
  shared P0/P1 backlog occupies all P3 capacity, then safely flushes when
  space returns without another Native call.
- Prior Gateway/Session/View suites continue passing; source boundaries zero.

## Verification — 2026-11-20

- Node 24.19.0 `npm run build` and `npm run typecheck`: PASS.
- Eight new Slice 13D focused regression tests: **8/8 PASS**.
- Full package suite, preserving all pre-existing Gateway/Session/View tests:
  `npm test` **99/99 PASS** (includes TypeScript build) after final hardening.
- `npx --no-install oxlint src tests`: **0 warnings, 0 errors**.
- Production TS source-boundary audit: **0 violations**. The initial
  Public→Public type-only edge was removed by defining a structural port
  contract local to the owning Public runtime.

## Remaining integration obligation

Server must authenticate the route, enforce its durable View owner and
`beginPage`/`finishPage` ledger around Native calls, and expose only the
shared runtime `submitClientViewPage`/`dispatchOne` path. A raw separate
View HTTP endpoint would bypass the shared priority arbiter. Device receipt
delivery is not a Native history render, and Session controls remain
authoritatively event driven.
