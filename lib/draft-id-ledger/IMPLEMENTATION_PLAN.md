# Slice 10A + 11B — immutable Draft-ID queue and confirmation claim ledger

## Objective and owner

The independent Node 24 TypeScript `@hh/draft-id-ledger` capability resides in
`lib/draft-id-ledger/`. The
Server owns all admission decisions, Gateway outbox and Backend source proof.
The library owns durable SQLite queue and confirmation reservations per
`[backendId,conversationId,draftId]`. Never import another library from `lib/`.

## Exact public API

`openDraftIdLedger(dbFile: string): DraftIdLedger` requires an absolute SQLite
path, at most 4096 UTF-16 code units, with valid UTF-16 and no NUL; it creates
the parent directory and opens WAL/FULL storage. `DraftIdLedger` exposes only:

```ts
claim({backendId, userId, clientId, conversationId, requestId, draftId,
       draftInput: {id, conversationId, text}}): DraftIdClaimResult
lookup({backendId, conversationId, draftId}): DraftIdClaim | null
claimConfirmation({backendId, conversationId, draftId, userId, clientId,
                   requestId}): DraftIdConfirmationResult
lookupConfirmation({backendId, conversationId, draftId}): DraftIdConfirmation | null
close(): void
```

`claim()` returns `status: 'claimed' | 'existing'` along with immutable
`backendId`, `conversationId`, `draftId`, `userId`, `clientId`, `requestId`,
`fingerprint` (a `sha256:`-prefixed 64-character lowercase hex digest).
`lookup()` returns the same metadata without `status`, or `null` if absent.
`claimConfirmation()` returns `status: 'claimed' | 'existing'` and the six
input identity fields; `lookupConfirmation()` returns those six fields without
`status`, or `null` when no confirmation was committed. The confirmation API
never exposes the original draft text, fingerprint or Native inclusion result.
Methods are synchronous; `close()` is idempotent. Failures throw
`DraftIdLedgerFault` with `source`, `operation`, `type`, `message`, `data`,
`causes` and the native `cause` if one exists.

Limits: `draftId` 1–256 UTF-8 bytes; each other identity
(`backendId`, `userId`, `clientId`, `conversationId`, `requestId`) 1–1024
UTF-8 bytes; `text` 1–65,536 UTF-8 bytes and nonblank after trim. No NUL or
unpaired UTF-16. All object shapes require exact own data properties with
no unexpected fields, including hidden or symbol keys. Maximum retention is
200,000 claims; no eviction is permitted.

Confirmation capacity is separately bounded at 200,000 claims; the persistent
queue claim is a required precondition. Only the same `userId` can confirm
an existing queued Draft. The confirming `clientId` may differ from the
queueing `clientId`: device authentication belongs to the Server. The first
confirmation permanently binds `clientId` and outer `requestId`; identical
replay returns `existing`. A different request/client/user fails closed.
One confirmation `requestId` cannot alias a second Draft under the same
backend/conversation. There is **no release, timeout, retry or settlement**
based on Backend HTTP acceptance. An orphan after the confirmation claim
and before Gateway journaling is unresolved and cannot be retried blindly.

## Design

1. Validate strict exact input keys, matching `draftInput.id` and
   `draftInput.conversationId`, identity bounds and UTF-8 text 1–65536 bytes;
   reject NUL, malformed UTF-16 and whitespace-only content. Compute
   SHA256 over exact ordered JSON fields `{id,conversationId,text}` without
   normalization, implicit defaults, trimming or storing prompt text.
2. Create SQLite WAL/FULL schema with version+format marker, unique
   `(backend_id,conversation_id,draft_id)` and unique outer request identity.
   `claim` acquires `BEGIN IMMEDIATE` before select/insert; two connections or
   processes can never both succeed for mismatched claims.
3. Identical claim returns `existing`; changed request, principal or body
   rejects. Orphan claims remain permanent. Bounded capacity fails closed.
4. `lookup` reads immutable metadata only. `close` is idempotent. There is no
   release, retry, replay, confirm_draft, queue action or evidence fabrication.
5. SQLite schema v1 persists queue claims only. Schema v2 adds an append-only
   `draft_confirmations` table keyed by the same Draft triple, an outer request
   alias fence, and a `ledger_counts.confirmations` counter. `BEGIN IMMEDIATE`
   makes the table creation, format marker upgrade `hh-draft-id-ledger/v1`
   → `hh-draft-id-ledger/v2`, and `PRAGMA user_version=2` atomic. Existing queue
   claims, fingerprints and owner identities remain unchanged. Already-v2
   files missing confirmation state are rejected, not silently repaired.

## Validation criteria

- Normal claim, exact replay, owner/request alias, body mismatch and scope.
- Bad IDs, excess UTF-8 bytes, malformed UTF-16/NUL, empty text, 65536 bytes
  exact upper bound, unknown own fields and accessors.
- Fresh DB with three independent processes racing; one winner and two
  rejections, plus two SQLite connections alternating claims.
- More than 1,000 commits in WAL+FULL with close/reopen and ownership checks.
- TypeScript typecheck/build, oxlint, root source-boundary 0.
- Missing/wrong queue user, different confirming device, same/different outer
  request, malformed confirm identities and outer request ID aliasing.
- Legacy v1→v2 upgrade/reopen; eight fresh v1 databases each opened by three
  racing Node processes where exactly one confirmation wins.
- 1,250 queue+confirmation pairs committed through two handles, restarted
  and verified without releasing or retrying any claim.

## Server integration contract

The Server must claim **before** Gateway scheduler/outbox acceptance and
backfill all legacy P1 `queue_draft` and confirmation entries before serving
new requests.
If an old immutable record conflicts, fail startup. A crash after `claim`
and before outbox insertion leaves an **unresolved orphan**. It is never
released or retried automatically. The same applies to `claimConfirmation`.
Only verified native `draft_confirmed` with matching
`inclusion.confirmRequestId` can establish actual inclusion through the
separate Server event relay. Backend `accepted:true` remains a transport
receipt only.

## Status

Validated on 2026-11-20 (Windows, Node v24.19.0):

- Independent `npm run typecheck`: **PASS**.
- Independent `npm run lint`: **0 warnings, 0 errors**.
- Independent `npm test`: **10/10 PASS**, including eight fresh SQLite
  databases each racing three independent Node processes, two SQLite handles,
  1,250 FULL-sync claims, malformed input and reopen.
- Root strict `scripts/architecture/check_source_boundaries.mjs`: **0**
  violations, 1,700 source files, 5,637 edges.
- Root `npm run verify:quick` on the library's initial verification pass:
  **14/16** checks passed. Two unrelated suites failed during concurrent
  Backend migration (existing lint findings and stale guardrail paths).

Per prime's later Slice 10 integration report: the library is composed into
Server and the complete Server suite is **87/87 PASS**; independent library
tests remain **10/10 PASS**. Backend source evidence is separately verified
by the Server relay, never inferred by this library.

## Slice 11B status — 2026-11-20

- Added synchronous confirmation claim/read API without changing original
  queue claim/lookup semantics.
- Existing v1 SQLite queue claims migrate atomically into v2 and persist
  unchanged. Confirmation table is append-only and includes an outer request
  ID alias fence. Schema corruption involving missing confirmation state
  fails closed.
- Independent `npm test`: **19/19 PASS** (includes 1,250 queue-confirmation
  pairs and 8 × 3 process races from existing v1 databases).
- Independent `npm run typecheck` and `npm run lint`: **PASS** (0 warnings).
- Root `node scripts/architecture/check_source_boundaries.mjs`: **0**
  violations (1,700 source files, 5,637 edges, one preapproved plugin exception).
- All validation above rerun after the Slice 11 implementation/documentation
  changes; no `server/`, Gateway, Backend, Host, or send-id-ledger files edited
  by this worker.
