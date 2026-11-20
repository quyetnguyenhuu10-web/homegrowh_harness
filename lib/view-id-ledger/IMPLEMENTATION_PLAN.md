# Slice 12A — durable immutable View-ID lease ledger

## Owner and public contract

Implement an independent Node 24 TypeScript library `@hh/view-id-ledger`
inside `lib/view-id-ledger/`. It imports only Node built-in modules.
The Server owns Bearer authentication, device authorisation, creation of
random View IDs, Native open/page/resync/release orchestration, and source
verification. The library owns only durable identity and lifecycle facts.

`openViewIdLedger(dbFile)` exposes seven synchronous operations:

```ts
claim({backendId,conversationId,viewId,userId,clientId})
lookup({backendId,viewId})
markOpened({backendId,viewId,conversationId,userId,clientId})
beginPage({backendId,viewId,conversationId,userId,clientId,
           requestId:number,direction:'older'|'newer'})
finishPage(same exact fields)
markReleased({backendId,viewId,conversationId,userId,clientId})
close()
```

`claim` creates a permanent key `[backendId,viewId]` with immutable
conversation/user/client ownership; exact replays return `status:'existing'`
without asserting any Native open took place. `lookup` returns owner identity
and current lifecycle without secrets, or `null` if the View ID is absent.
`markOpened` may change `claimed→opened` only when the caller independently
verified the exact Backend open receipt. `markReleased` changes
`claimed→released` or `opened→released` to *irreversibly revoke server-side
view rights before* attempting side-effectful Backend `release_view`.
`released` records the fence/intent, not Native cleanup success; disconnect
or crash after the fence may leave Native cleanup unresolved.
`released` is terminal: neither claim nor markOpened can reopen it. Duplicate
markOpened/markReleased on current matching state report `existing`.

## Added page crash fence — critical integration finding

Native `page` mutates each View's history/paging window. Replaying the call
after losing its HTTP ACK can skip history. Therefore `beginPage` requires an
`opened` View and a new positive safe integer request ID plus exact direction.
In **one** `BEGIN IMMEDIATE` transaction it inserts the immutable request ID
and direction into `view_page_claims(state='pending')` and sets the View
`lifecycle='paging'`. The DB unique pending-index makes a second active page
impossible, even across SQLite handles/processes.

`beginPage` during `paging` rejects **all** requests, including an exact
retry. Reusing a completed page request ID also rejects; no retry path,
settlement or synthetic result can arise from an `existing` claim. Only the
trusted exact Native result authorizes `finishPage`, which atomically marks
the same request/direction `finished` and changes `paging→opened`. If the
result is lost or unknown, `paging` remains durably unresolved over restart
and resync; no automatic unlock.

`markReleased` can change `paging→released` before Native release cleanup,
permanently revoking client rights. Any incomplete page record is retained
as pending diagnostic evidence; releasing never reopens the View. There is
no per-page TTL, release or rebind. Request IDs are stored permanently;
the ledger retains up to 1,000,000 page entries and 200,000 View claims.

## Data/storage guarantees

- WAL, synchronous FULL and one `BEGIN IMMEDIATE` transaction per claim and
  lifecycle/page transition. SQLite PRIMARY KEY `(backend_id,view_id)` serializes
  independent connections/processes. The persistent row is never deleted.
- Strict exact plain-object shape; reject unknown/symbol/accessor fields,
  missing values, NUL and unpaired UTF-16. View ID: 1–256 UTF-8 bytes; backend,
  conversation, user and client IDs: 1–1024 UTF-8 bytes. Empty/whitespace-only
  identifiers are rejected. No normalization, trimming or secret data storage.
- Maximum 200,000 permanent claims, 1,000,000 page identities and bounded
  SQLite pages; on capacity or
  schema inconsistency fail closed, never evict/release a claimed ID for reuse.
- Database path must be absolute, valid UTF-16, NUL-free, at most 4096 UTF-16
  code units. Version/format marker and schema integrity checked on reopen;
  old/incompatible/corrupt DBs do not get silently reset or repaired.
- SQLite native causes retained in `ViewIdLedgerFault` with the repository's
  six-field `source`, `operation`, `type`, `message`, `data`, `causes` contract.

## Required test matrix

- Original owner identity, exact claim duplicate, wrong user/client/backend/
  conversation, distinct backends and view IDs; never reuse released ID.
- Claimed/opened/released transitions including double-open/double-release,
  release revocation before Native cleanup, release after claimed, and closed
  resource guards.
- Unknown Native outcome remains `claimed` until explicit trusted result;
  the API contains no method to execute/retry Native open.
- Fresh database races with 3 independent Node processes and two handles,
  1,250 leases across SQLite reconnect, invalid UTF-8 byte bounds and UTF-16,
  unsupported old database schema and missing/tampered schema metadata.
- 1,250 sequential page fences and replay rejection on reopen, eight fresh
  legacy v1 database migrations each raced by three independent processes,
  wrong request/direction/owner and a release from ambiguous paging.
- Build, TypeScript strict check, oxlint, strict root source-boundary ZERO.

## State and handoff — 2026-11-20

Implemented independently under `lib/view-id-ledger/`:

- Public `src/ledger.public.ts` and compiled TypeScript declaration export.
- Strict immutable claim, read-only lookup, and monotonic lifecycle transitions.
  `markReleased` is explicitly a pre-Backend revocation fence, not proof Native
  cleanup. `markOpened` needs independently trusted Native acceptance.
- DB bootstrap and concurrent WAL initialization, immutable schema/format
  guard, count consistency, rejection of old/incompatible/corrupt databases.
- Migrates legacy v1 View ledger to v2 transactionally, preserving original
  rows while adding lifecycle `paging` and a permanently retained page journal.
- Tests of 3-process race, wrong owner, ID bounds, schema/version, 1,250 leases,
  and close/reopen.

Validation on Windows / Node 24.19.0:

- `npm run typecheck`: **PASS**.
- `npm run lint`: **PASS**, 0 warnings and 0 errors across new source/tests.
- `npm test`: **14/14 PASS**. Includes eight independent three-process races
  against fresh databases, two parallel SQLite handles, 1,250 durable leases,
  reopen and owner/lifecycle readback, malformed identities, tampered and old DB.
- Root `node scripts/architecture/check_source_boundaries.mjs`: **0 violations**
  (1,702 source files, 5,637 edges, one existing approved plugin exception).
- Root `npm run verify:quick`: **14/16 checks PASS**. Two checks fail outside
  this library: existing type-aware lint findings under `lib/conversation-store`
  and `scripts/verification`, and regression tests referencing the old
  `package/chat-workspace/src/backend/` paths after Backend migration. No
  diagnostic points to `lib/view-id-ledger/`.

## Page crash-fence verification — 2026-11-20

- `beginPage`/`finishPage` public synchronous API and v1→v2 schema migration
  implemented. WAL/FULL `BEGIN IMMEDIATE` atomically binds permanent numeric
  request IDs/directions and the View phase. `markReleased` now revokes from
  unresolved `paging` without fabricating Native page completion.
- `npm run typecheck`: **PASS**.
- `npm run lint`: **0 warnings, 0 errors**.
- `npm test`: **25/25 PASS**, including 1,250 page requests serialized across
  two SQLite handles with permanent anti-replay after reopen, 8 × 3-process
  races against actual v1→v2 migration, bad directions and request IDs,
  wrong owner, ambiguous ACK, release-while-paging and corrupt v1/v2 schema.
- Root strict `scripts/architecture/check_source_boundaries.mjs`: **0**
  violations, 1,703 source files, 5,641 edges, one preapproved plugin import.
- Root `npm run verify:quick` rerun: **14/16**. The two remaining failures are
  unrelated existing type-aware lint findings in `lib/conversation-store` and
  `scripts/verification`, plus guardrail tests still pointing at the migrated
  old Chat Workspace Backend paths. No finding concerns this library.
- `server/`, Gateway, Backend, Host and all other libs remain untouched by
  this worker. The Server must call `beginPage` *before* the native mutation,
  `finishPage` *only* for an exact trusted Native page result, and never
  recover unknown paging automatically via resync or restart.

`server/`, Gateway, Backend, Host and other `lib/` remain outside this worker's
scope. The Server is responsible for Native inclusion/cleanup decisions and
must retain unknown outcomes without automatic replay.
