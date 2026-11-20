# Slice 13 — View command sequence + verified thin-client replay

2026-11-20. Follows `VIEW_HISTORY_PAGING_PLAN.md`; do not change
root Backend paging or Desktop Host. Split isolated sub-slices with
independent contract tests before any server cutover.

## Observed source contracts

- Server View API currently mutates Native `open/page/release_view`
  over private HTTP. `lib/view-id-ledger` persists immutable client
  owner and page in-flight state. A lost Native ACK can mean the
  page was already applied; no blind retry.
- `@hh/harness-gateway` priority runtime has four physical
  `app_to_gateway/gateway_to_backend/backend_to_gateway/
  gateway_to_app` directions for existing Session and intervention
  commands. `ClientCommand` is closed and does not contain View
  commands. The Backend event relay is separately source-verified
  and per-device, not the same request command journal.
- `@hh/chat-client` already owns keyed render buffers, History
  readiness and resync merging. Do not duplicate those algorithms.

## 13A — SDK read projection and View intent controller

New independent public `@hh/chat-client` capabilities use injected
HTTP/transport and cryptographic digest callbacks, not an invented
Backend viewport:

- Verified Gateway→App delivery reader: strict exact sequence
  continuity, stable stream epoch, exact SHA256 of original JSON
  bytes (caller-supplied verified digest implementation), limited
  events/bytes, per-conversation and per-view scope validation.
  Apply via existing `createChatClientState.receive` / the caller's
  decoder. ACK each event only *after* actual apply resolves; do
  not synthesize successful render or settlement. An ambiguous
  apply/ACK leaves a frozen cursor; fresh resync required.
- View controller binds one server-issued `viewId` and delegates
  Native page/resync to an injected HTTP port. A failed/ambiguous
  open/page cannot be retried. A native page result is usable only
  when `type=batch`, requestId/direction/edges match exactly.
  On page uncertainty freeze further page calls; release revokes
  the local view once, with no implicit release retry.
- No TLS/OAuth or direct connection to private Server listener
  is invented by the SDK; the Host/network adapter owns auth and
  transport. Browser/Node crypto adapter must be explicit.

## 13B — Four-hop View command transport

Extend the **existing** `@hh/harness-gateway` journal, route,
priority scheduler and receipt logic rather than cloning a
second Session or pager. `view_page` is a state-changing,
device-owned request; its immutable request ID cannot be
replayed after lost ACK even if a new outer ID arrives.
The Server's durable `beginPage/finishPage` remains the
exact Native side-effect fence. `open` also requires a
server-issued ID committed before dispatch; `resync` is
read-only; `release` is a single terminal revoke before
Native cleanup.

Priority assignment must not starve P0 Stop, P1 Intervention
or P2 Pause. Transport must never publish a synthetic
`backend_to_gateway` render or Session event just because
HTTP returned 200; Native source events remain separately
verified SHA/sequence/epoch via event relay. The final
Gateway→App hop must carry an actual bounded receipt,
not fake execution proof.

## 13C — Server routing/integration

Server composes View ledger, authenticated device route
and Gateway View dispatch without accepting caller
`backendId/userId/clientId/priorityLane`. Preserves old
`/v1/views` API until a verified new path replaces it;
no two independent mutable delivery routes for one page
request. Crash/timeout simulation must prove all ACK
losses leave a terminal/fenced state. 2-device isolation,
512+ event replay and native viewport parity required.

## Hard non-goals

No Host Desktop changes; no multiuser Backend DB claim,
rich Composer or remote TLS/OAuth. No Browser-to-private
loopback exposure. Do not label partial SDK client/4-hop
prototype as full Server cutover. 

## Status

13A and 13B remain independently owned. 13C has a verified Server
callback/authorization **integration slice**, but no production command
cutover. The common priority admission prerequisite is still open.

### 13C.1 — Verified narrow Server bridge (2026-11-20)

- `openServerApp.viewRoute(principal, conversationId)` resolves the
  trusted configured user, device, conversation, Backend, stream epoch
  and fixed `priorityLane:'start'` (P3). Unknown/foreign scopes fail
  before any View command is assembled.
- `openServerViewRuntime.pageFromGateway(ViewPageBackendRequest)` is
  the injected `@hh/harness-gateway/view-command` callback. Its
  verified-transport caller supplies the immutable forwarded request
  ID. The Server revalidates the exact shape, forwarded-ID format,
  device owner, conversation and persisted Backend binding. Both
  this callback and the legacy HTTP Page entry call **one**
  `performPage` implementation: `beginPage` commits before Native
  I/O, only a canonical correlated batch calls `finishPage`, and
  ambiguous outcomes remain permanently fenced in SQLite.
- Focused integration runs real managed HTTP Native View calls and
  actual `publishClientPage -> receiveClientPage -> receiveBackendPage
  -> publishVerifiedPageReceipt -> receiveBackendReceipt ->
  receiveClientReceipt`; cross-device/backend/ID forgery and losing
  Native ACK across two journal reopen cycles are covered. No
  duplicate Native Page is performed. A read-only transport receipt
  does not stand in for a Backend render event.
- No server HTTP handler or automatic dispatch was added for the
  independent View transport; existing `/v1/views` endpoints remain
  as before. Test-only manual orchestration proves the callback
  contract without granting a second unscheduled production path.
- Verification (Node 24.19.0, Windows): `npm --prefix server run build`
  PASS, focused View tests **9/9**, full `npm --prefix server test`
  **105/105 PASS**, strict `check:source` **0 violations** in 1,706
  authored production files / 5,654 edges. A pre-existing CLI Stop
  test had asserted receipt `applied` immediately after the backend
  observed an incoming Cancel; it now waits boundedly for the actual
  applied receipt while the Edit remains blocked.
- Repository `verify:quick` is currently failing in unrelated owner
  paths: four new lint findings in conversation-store/verification
  scripts, plus four guardrail tests referencing relocated Backend
  source paths. The Server integration does not edit those files.

### 13C.2 — Mandatory next scheduling and cutover work

1. In the Gateway/priority-transport owner's slice, compose the View
   journal into the **same** authenticated scheduler and dispatch queue.
   `@hh/priority-transport` already declares `view_page` P3 and
   `view_page_receipt`; adding another method to its union is not the
   blocker. The existing `openPriorityGatewayRuntime` operates on the Session
   transport's cursor; the independent View transport has distinct
   per-device journal streams and no `dispatchOne`. Merely placing a
   second worker/timer or passing a View stream to the Session cursor
   would let Page bypass pending P0 Stop / P1 intervention / P2 Pause.
   Introduce one priority arbiter for both ingress and downstream
   scheduling: P0 > P1 > P2 > P3, with active-Session preference as
   already specified. Stop must retain a reserved dispatch slot.
   Persist the chosen message identity and proof for every handoff;
   ambiguous dispatch cannot trigger an automatic retry.
2. In the Server owner, compose `viewRoute` and `pageFromGateway` with
   that verified scheduler. Add an authenticated strict View command
   ingress only after the unified arbiter is available. Never accept
   principal, Backend, lane or forwarded request ID from HTTP JSON;
   reconstruct the route from the Bearer principal + conversation.
   The HTTP result can admit a request; it cannot infer a Native ACK
   or render event from success alone.
3. Enforce an exclusive Page path per View during transition: keep
   existing private `/v1/views/:id/page` for legacy Views, and enable
   the new path only when it is the sole mutable delivery path for
   that View (or atomically cut over all new View leases). A persisted
   per-View path mode/atomic feature gate must withstand restarts.
   Do not enable both transports concurrently just because both
   implementations share the `beginPage` ledger.
4. Before activation, test priority competition across **both
   directions** (including Stop while Page is queued and while a
   Backend RPC stalls), all four lost ACK boundaries and server
   restart, 2-device isolation, 512+ ordered source events, and
   byte-for-byte parity with canonical Native History/viewport.
   Re-run Server, Gateway, SDK regressions and strict source gate.

### Verified slice-13 results (2026-11-20)

- `@hh/chat-client` verified event replay and View RPC:
  **43/43 PASS**, including 520 source events, persistent
  source epoch, lost ACK/apply and View release.
- `@hh/priority-transport` View P3 method and correlated receipt:
  **21/21 PASS**, including 5,120-message stress
  and P0>P1>P2>P3 in every direction.
- `@hh/harness-gateway` separate four-hop View journal:
  **90/90 PASS**, including 11 View-specific tests,
  128 device scopes and SQLite restart/ACK loss.
  **Not scheduled** into existing Session queue.
- `server/` Native View bridge and actual HTTP→relay→SDK:
  **105/105 PASS** in serial test execution
  (`node --test --test-concurrency=1 tests/*.test.mjs`
  from Server folder).
  An earlier heavily parallel full run had one
  intermittent one-second timing assertion in
  `tests/app.test.mjs`; focused test **6/6 PASS**,
  serial full suite **105/105 PASS**.
- Backend/Server/Runner/Gateway/SDK/Priority
  TypeScript PASS, scoped lint PASS, strict
  source-boundary ZERO violations.

**Historical 13C checkpoint:** the View four-hop proof was not yet
behind the shared scheduler at this point. Slice 13D below now
provides that composition. No new HTTP View command endpoint has
been enabled, so the private legacy read-plane remains protected.

## 13D — Unified scheduler Server adoption gate (2026-11-20)

The Gateway owner implemented an **additive View adapter to the existing
`openPriorityGatewayRuntime`**. The Server constructs exactly ONE
runtime and use its original `dispatchOne` pump for Session and View
messages; no separate timer, View worker, direct View dispatch in a
private HTTP handler, or second `createPriorityTransport` is permitted.
The existing `@hh/priority-transport` union already includes P3 View;
that alone does not couple separate four-hop journals.

### Implementation and remaining activation steps

1. **Implemented.** `openServerApp` binds one trusted `viewTransport` using
   `@hh/harness-gateway/view-command` and its `viewPage` callback to
   `openServerViewRuntime.pageFromGateway`. The Server owns the immutable
   `viewRoute(principal, conversationId)` and passes a P3 route into the
   same Gateway scheduler. Keep the Session transport's P0/P1/P2 paths
   and its reserved Stop slot on that scheduler. Do not deserialize
   caller owner/Backend/client/lane/forwarded ID into any route.
2. **Implemented.** The Server persists an exclusive Page delivery
   mode in `server_view_delivery_modes`, inside the very same
   `.view-ids.sqlite` file as `view_claims`, with a View foreign key.
   Legacy `open()` issues `view-<UUIDv4>`; trusted `openForGateway()`
   issues `view-<UUIDv8>`, preserving the existing client ID regex
   and UUID variant. The Gateway mode row commits after the immutable
   View claim but **before** Native open. The first Page requires the
   matching mode; a missing UUIDv8 mode, an unknown UUID version,
   or the wrong Page path fails closed. Existing UUIDv4 leases without
   a mode row remain legacy. A crash between claim and mode commit
   leaves a non-opened, unretriable claim. `authorizeGatewayPage`
   checks owner/device/mode/lifecycle before Server scheduler admission.
3. **Implemented in trusted in-process composition.** Route all four View
   command hops via the shared `dispatchOne`; check
   the actual Gateway journal `applied` receipt before publishing a
   transport-only read receipt. Continue to relay actual Backend
   `render` through the existing source-verified event relay. On lost
   ACK, leave the relevant command and View ledger unresolved; no
   native re-execution, no synthetic render and no session finalization.
4. **Still disabled.** Only after a separate network admission design
   and client ACK/delivery contract are approved, add authenticated strict HTTP View
   command admission endpoint. Until then, the command remains hidden
   and legacy private `POST /v1/views/:viewId/page` retains its exact
   authorization and durable fence. Do not expose a temporary endpoint
   that independently dispatches Page.

### 13D acceptance cases (Server-owned integration tests)

- **Ingress:** enqueue View P3 before Stop P0 on the same conversation
  and a second device. One shared `dispatchOne('app_to_gateway')`
  must claim Stop first; replaying a historical Page envelope must
  never re-enter Native. Each device's durable cursor remains separate.
- **Downstream:** after verified upstream commands, make P3
  `gateway_to_backend`, `backend_to_gateway` and `gateway_to_app`
  packets ready while P0 is queued for the same direction; P0 must
  be claimed first. The P3 receipt must only reach the immutable
  originating device. Never treat the receipt as a native render.
- **Ambiguity:** interrupt Native Page after it mutates but before
  acknowledging; restart Server/Gateway SQLite. A repeat with the
  original or new outer ID must execute zero additional Native Page
  calls and may not synthesize a downstream proof.
- **Cutover:** legacy Page against a Gateway-only View, Gateway Page
  against a legacy View, unknown principal/client/backend and forged
  lane all fail **before** any Native mutation. Existing legacy View
  creation/resync/page/release tests must remain green.

### Scoped preliminary evidence

- `server/tests/private-http.test.mjs` now proves that `view_page`
  with or without forged owner/lane fields cannot enter the existing
  `/v1/commands` path, and a separate guessed View command path is
  absent. This prevents a P3 priority bypass while the shared
  scheduler API and per-View mutation mode are unverified.
- Node 24 `server npm run build` and focused
  `node --test tests/private-http.test.mjs tests/view-runtime.test.mjs`:
  **28/28 PASS**. This is a deliberate pre-cutover test, not proof of
  mixed Session/View scheduler priority. The 13D priority competition
  tests above remain mandatory before activation.

### Completed 13D Server composition and proofs

- `server/runner` initializes the authenticated View runtime and one
  durable `view-command` transport before composing `openServerApp`.
  The View transport is injected into **the existing**
  `openPriorityGatewayRuntime`; `app.dispatchOne` is the only
  command dispatcher. There is no new thread, timer or View HTTP handler.
  The priority runtime owns transport close after successful composition;
  failed startup closes an untransferred View transport explicitly.
- `app.submitViewPage` is a **trusted in-process** admission API only.
  It reconstructs owner/backend/device from configuration, obtains an
  immutable Gateway-only View lease attestation, checks the original
  device-specific journal outbox for duplicates BEFORE any enqueue,
  and admits fresh requests only for opened leases. Changed payloads
  with the same outer request ID are rejected. Once Native Page ACK
  is lost, the old ID returns its existing read-only journal status,
  while a new ID cannot open another Page.
- One ServerApp integration test admits **two View P3 requests first**,
  then a Stop P0. Both `app_to_gateway` and `gateway_to_backend`
  dispatch Stop first. Each View receipt travels through both return
  hops to its immutable original device. A separate Server integration
  test uses the verified Stop native result to queue a P0 Session
  source event alongside a P3 View receipt; both
  `backend_to_gateway` and `gateway_to_app` dispatch P0 first.
- Lost-ACK tests cover the same ServerApp submission and dispatch API,
  SQLite reopening and attempts with both original and changed IDs.
  Cross-device access, legacy/Gateway wrong-path use, two device
  leases on one conversation, missing mode record, and lost Native
  `open` ACK all fail without exposing a second Native effect.
- The production private HTTP contract remains unchanged:
  `/v1/commands` refuses `view_page`; all legacy `/v1/views` handlers
  still enforce Bearer principal/immutable View owner. Gateway-only
  View opens are currently accessible only through trusted Server code.

**Verified 13D result (Node 24, 2026-11-20):** `npm --prefix server test`
**113/113 PASS**, including 16 focused View tests, two real shared-scheduler
request/return-hop priority tests and same-ServerApp lost-ACK/reopen
proof. Server and Runner TypeScript build PASS. Repository strict
`npm run check:source` **0 violations** across 1,706 production files
and 5,656 dependency edges. Gateway shared scheduler was validated by
its owner at **99/99 PASS**; tests there are independently owned.

**Current activation boundary:** a shared P0–P3 arbiter and exclusive
durable View Page mode now exist. The only enabled HTTP mutation path for
legacy Views remains `/v1/views/:viewId/page`. Gateway View admission
is trusted in-process only; the user-facing HTTP contract for opening
Gateway-mode Views, admitting `view_page`, and delivering ACKs to thin
clients has not been enabled or claimed complete. Backend render events
continue on their separately verified source relay.
