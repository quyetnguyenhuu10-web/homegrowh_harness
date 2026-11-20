# @hh/view-id-ledger

Independent Node 24 TypeScript SQLite View identity ledger. The Server
generates an unpredictable `viewId` after authenticating the user and device,
then commits its claim **before** the first Backend `open` request. This
library does not perform Native operations, allocate View IDs, check Bearer
tokens, or implement History/Paging.

```ts
import { openViewIdLedger } from "@hh/view-id-ledger"

const ledger = openViewIdLedger("D:/data/gateway.sqlite.view-ids.sqlite")
const owner = {
  backendId: "backend-1",
  conversationId: "conversation-1",
  viewId: "server-generated-view-id",
  userId: "user-1",
  clientId: "phone-1",
}
try {
  const claim = ledger.claim(owner) // status 'claimed' or 'existing'
  const saved = ledger.lookup({ backendId: owner.backendId, viewId: owner.viewId })

  // Only after the trusted, exact Backend Native open receipt:
  const opened = ledger.markOpened(owner) // status 'opened' or 'existing'

  // BEFORE the state-changing Native page request:
  const page = { ...owner, requestId: 1, direction: "older" as const }
  const paging = ledger.beginPage(page) // status 'paging' (durably reserved)
  // ONLY after a trusted exact Native page result (not HTTP timeout/unknown):
  const completed = ledger.finishPage(page) // status 'opened'

  // BEFORE invoking Backend release_view, revoke the server-owned lease:
  const revoked = ledger.markReleased(owner) // status 'released' or 'existing'
  void claim
  void saved
  void opened
  void paging
  void completed
  void revoked
} finally {
  ledger.close()
}
```

Public synchronous contract:

- `openViewIdLedger(dbFile: string): ViewIdLedger`
- `claim({backendId,conversationId,viewId,userId,clientId})` returns
  `{status:'claimed'|'existing',backendId,conversationId,viewId,userId,clientId,lifecycle}`.
- `lookup({backendId,viewId})` returns the five immutable identity fields plus
  `lifecycle`, or `null` when unknown.
- `markOpened({backendId,conversationId,viewId,userId,clientId})` returns the
  same metadata and `status:'opened'|'existing'`.
- `beginPage({backendId,viewId,conversationId,userId,clientId,
  requestId:number,direction:'older'|'newer'})` returns the immutable owner
  fields, `lifecycle:'paging'`, exact `requestId`, exact `direction` and
  `status:'paging'`. No `existing` success is possible: **never retry Native
  page from a repeated request**.
- `finishPage(same exact input)` returns owner fields, exact request/direction,
  `lifecycle:'opened'` and `status:'opened'` only when an unambiguous, trusted
  matching Native page result is available. HTTP accepted alone or resync
  cannot prove that the page mutation completed.
- `markReleased({backendId,conversationId,viewId,userId,clientId})` returns
  the same metadata and `status:'released'|'existing'`.
- `close()` is idempotent and closes the SQLite resource.

`lifecycle` always equals `claimed`, `opened`, `paging`, or `released`. The immutable
primary key is `[backendId,viewId]`. Changing `userId`, `clientId`, or
`conversationId` for an existing ID fails closed. Different backends may
independently own the same View ID; different devices sharing a conversation
must use distinct View IDs. All methods validate their input shape, including
hidden, symbol and accessor fields.

State transitions are one-way:

```text
unknown ──claim──> claimed ──markOpened──> opened
                     │                       │ ▲
                     │               beginPage│ │finishPage
                     │                       ▼ │
                     │                     paging
                     │                       │
                     └─────markReleased───────┴────> released
```

The two paths into `released` both **revoke the Server's View capability**.
`markReleased()` also revokes an in-flight `paging` View. It is the durable
*release intent fence*: the Server calls it
before side-effectful Backend `release_view`. It does **not** prove Native
cleanup succeeded. If the process crashes after revocation, native state may
remain allocated/unknown; the View ID can never be reused or returned to
`opened`. Repeating `markReleased()` merely returns `existing`. Calling
`markOpened()` on a released View fails. A duplicate `claim()` returns
`existing` but **never grants permission to retry Native open**. If an open
HTTP receipt is lost, the ledger must remain `claimed`; no synthetic
`markOpened()` or automatic Native retry is allowed.

**Page in-flight fence:** `beginPage()` is one atomic WAL/FULL transaction:
it durably records `(backendId,viewId,requestId,direction,state:'pending')`
and switches `opened→paging` **before** a Native page call. Only one pending
page is permitted per View. Calls from `claimed`, `paging` or `released`
fail closed. Repeating the same request ID, trying a different direction,
or passing a new request ID while paging cannot trigger another Native call.
This holds across restarts, including lost-ACK scenarios; neither resync nor
reopening the DB clears `paging`. `finishPage()` requires the exact original
request ID/direction and owner, atomically marks its journal record `finished`
and returns the View to `opened`. Every completed page ID is retained
permanently, so a later request cannot reuse it after subsequent pages.
A release from `paging` keeps the unresolved page journal row and permanently
revokes the entire View. Native page success, cleanup or recovery is **never
inferred** from SQLite alone.

`requestId` must be a **positive safe integer** (`1` to
`Number.MAX_SAFE_INTEGER` inclusive). `direction` must be exactly `older`
or `newer`. The Server supplies IDs and independently authenticates the
owner; do not treat input as authorization.

Input limits: `viewId` 1–256 UTF-8 bytes; each `backendId`, `conversationId`,
`userId`, and `clientId` 1–1,024 UTF-8 bytes. All IDs reject empty or
whitespace-only values, NUL and malformed UTF-16 (unpaired surrogates).
Input IDs are not normalized or silently trimmed. The database path must be
absolute, at most 4,096 UTF-16 code units, NUL-free and UTF-16-valid.

SQLite uses WAL, `synchronous=FULL`, `BEGIN IMMEDIATE` for each write,
versioned `user_version=2` with `hh-view-id-ledger/v2` marker, immutable
View identity and append-only page request identities (page states may
advance `pending→finished` only after trusted native completion). Opening
an existing v1 database upgrades schema and format in one transaction,
preserving all v1 View claims and owner/lifecycle data unchanged.
The library retains up to 200,000 permanent View claims and 1,000,000
immutable per-View page request IDs, plus a bounded SQLite page limit;
reaching the bound fails closed without eviction.
Opening an incompatible or damaged database fails closed, including unknown
schema versions, wrong format, missing lease/page tables or mismatched counts
and impossible in-flight lifecycle/journal combinations.
It stores and returns only backend/conversation/view/user/client identifiers
and lifecycle; no Bearer tokens, Session history, prompt content or secrets.

Failures throw `ViewIdLedgerFault` with `source`, `operation`, `type`, `message`,
`data`, `causes` and the native SQLite cause when applicable.

For independent validation run `npm run typecheck`, `npm run lint`, and
`npm test` (includes a three-process SQLite race repeated eight times and
1,250 claimed/opened/released leases, 1,250 page requests, eight three-process
v1→v2 migration races, and reopen tests).
