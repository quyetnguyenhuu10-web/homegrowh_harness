# Slice 12 — Authenticated View leases + canonical History/Paging

Follow `skill/implention/SKILL.md`. Root `backend/` owns canonical
Session and paging code; `server/` owns Backend spawn, authentication and
device scope. Hosts remain clients; no fork of paging implementation.

## Existing native API

- `open({conversationId,viewId,secondary?:boolean})` creates a paging
  window and may emit a view-scoped render event.
- `page({conversationId,viewId,page:ChatPageRequest})` returns a canonical
  native `ChatRenderBufferChange | false`.
- `resync({conversationId,viewId})` returns bounded view state or null.
- `release_view({conversationId,viewId})` cleans presentation only.

## Security and crash constraints

Bearer principal resolves `(userId,clientId)` and Server validates the
conversation/backend owner. Never trust caller-provided `viewId` for ACL.
Server generates a random internal View ID and stores immutable binding
`(backendId,conversationId,viewId,userId,clientId)` in SQLite before
Backend `open`. Each client owns its own view, even on same conversation;
cross-device IDs never reach Backend. No rebinding or reuse on release.

Server-managed `open` ALWAYS uses `secondary:true` to avoid stealing
Host primary selection. Native view state is RAM; lost HTTP ACK means
unknown: never blindly repeat a state-changing `open` after restart.
Only trusted exact Backend receipt marks opened. Release also needs
fencing; not proof of Session/Send termination.

## 12A — Independent durable View ledger

Add `lib/view-id-ledger/`, Node24 TypeScript `node:sqlite` WAL/FULL,
no dependency on other lib. Public:
`openViewIdLedger(dbFile)` → `claim({backendId,conversationId,viewId,
userId,clientId})`, `lookup({backendId,viewId})`,
`markOpened({backendId,viewId,userId,clientId,conversationId})`,
`markReleased(...)`, `close()`. Strict input, immutable claims,
no TTL/reassignment; closed view cannot be reopened.
The same claim returning `existing` does not grant a native retry.
Concurrency, reopen and 1,000+ claims stress required.

**12A.2 (critical discovered during integration):** Native `page`
mutates the window. Add immutable `beginPage`/`finishPage` with a
per-View pending state and permanent requestId+direction record.
`beginPage` commits before Backend POST, blocks any other page
after lost reply, including another numeric request ID and across
SQLite reopen. `finishPage` requires exact Native
`type:"batch"`/`direction`/`response.requestId`/edge flags;
failure keeps pending state. The user may `resync` read-only,
then release this View and create a new one; no automatic paging
reconciliation. Release rights are revoked before native cleanup.

## 12B — Native HTTP view adapter

`package/harness-gateway/` gets `createChatWorkspaceViewPort`:
`open`, `page`, `resync`, `release` using native DesktopRequest and
server-owned Backend owner token, not a new pager. Server supplies
viewId, open always secondary:true. Strict outbound input/response,
no network retry, unknown on disconnect/ambiguous HTTP result.
Page types match DesktopProtocol. No fabricated render mutations.

## 12C — Server authenticated view lifecycle

`POST /v1/views` creates server-owned view after owner validation,
commits claim before Backend open.
`GET /v1/views/:viewId/resync`,
`POST /v1/views/:viewId/page`,
`DELETE /v1/views/:viewId` require the same Bearer owner.
Use exact Native History/Paging state, not copied algorithm.
Ambiguous operations remain unknown and are never blindly retried.

Backend source `render` events targeted at a view are currently
excluded from relay. Do not expose them until the relay can verify a
persisted device-owned View binding, preserve original source bytes
and correctly project recipient on catch-up/replay.

## Acceptance

- Two clients of same conversation own distinct views; one cannot
  page/resync/release the other's view.
- Native secondary open cannot disturb legacy Desktop primary view.
- No lost-ACK replay, no invented paging state, no fabricated event.
- View-specific render reaches only the authorized device; existing
  non-view events and per-client ACK cursor stay intact.
- 512+ source events, SQLite reopen/races, page bounds and strict
  owner/field validation tested; source boundary ZERO.

## Limitations

Native view pagination RAM is not durable; Backend Session DB and event
journal are not atomic. No rich Composer, OAuth, dynamic client-roster
migration, Host cutover or V1 public deployment in this slice.

## Status

**12A implemented.** Independent `@hh/view-id-ledger` with
SQLite WAL/FULL, immutable bindings and `claimed→opened→paging
→opened/released` state machine, permanent Page ID/direction
records and serialized write transactions. Ledger schema v1→v2
upgrades inside one transaction, preserving existing claims.
Concurrent process race and 1,250 lifecycle/page operations
tested. Distinct devices cannot claim or resume another view.

**12B implemented.** `createChatWorkspaceViewPort` is an
isolated managed HTTP adapter with an exact existing Native
`DesktopRequest`. All managed `open` requests set
`secondary:true`; `page`, `resync` and `release_view` keep
the canonical Backend implementation. Lost replies remain
`unknown_outcome` and never trigger transport retries.

**12C implemented (restricted private read plane).** Server
assigns `view-<UUID>` and commits the View lease before
the native `open`. It authorizes each request with Bearer
principal and persisted per-device ownership. Endpoints:
`POST /v1/views`, `GET /v1/views/:viewId/resync?conversationId=...`,
`POST /v1/views/:viewId/page`, `DELETE /v1/views/:viewId`.
The last three require the exact View owner. Mutating
`page` uses durable `beginPage` before Native and
`finishPage` only after native-correlated receipt.
Native cleanup is best-effort after permanently revoking
the View; cleanup HTTP ambiguity cannot restore rights.
Only server-managed Backend children with owner tokens
enable this API; legacy migration URL has no View endpoints.

**12D implemented.** The existing Backend event relay
recognizes strict top-level `render` events with `viewId`
and verifies immutable Server View claim. Only the owner
device receives original source event, SHA/epoch/sequence
and independent ACK stream. Unknown or forged nested view
data is skipped while the upstream source cursor advances.
522-source-event tests crossed the 512-page boundary and
verified per-device delivery/ACK/reopen.

**12E tests — PASS (20/11/2026):** Gateway View adapter
plus prior suite **75/75 PASS**; Server full regression
**102/102 PASS** with seven focused View/Page tests **7/7**.
New `@hh/view-id-ledger` **25/25 PASS**, including
**1,250** sequential permanently fenced page requests,
**1,250** View claims/reopen and **8 × 3-process**
SQLite v1→v2 migration races. Backend/Server/Runner/Gateway
TypeScript PASS; scoped oxlint **0 warnings, 0 errors**;
strict source-boundary **0 violations across 1,703
production files and 5,641 edges**.

**Explicit remaining risk:** Native View windows still live
in Backend RAM. A Backend restart cannot reconstruct the
exact old per-View cursor just from the Server claim. An
uncertain Page is frozen rather than automatically retried,
and lost `open` ACK may leave orphan RAM View until Backend
shutdown. This read-plane HTTP RPC uses Server authorization
and immutable local ledger, but does **not yet** run through
the four-hop priority command scheduler/journal; final client
SDK/gateway ACK parity and full rich Composer/History
cutover remain future work. Do not claim distributed
exactly-once, multi-user production or full Host cutover.
