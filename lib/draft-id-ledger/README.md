# @hh/draft-id-ledger

Node 24 / SQLite claim fences for Draft IDs and their confirmation requests. This leaf library has no dependencies
on any other `lib/` package. The caller commits a draft claim **before** Gateway
outbox admission or native draft submission. A claim survives a server or Backend
crash, even if the next operation never completed.

```ts
import { openDraftIdLedger } from "@hh/draft-id-ledger"

const ledger = openDraftIdLedger("D:/data/gateway.sqlite.draft-ids.sqlite")
try {
  const result = ledger.claim({
    backendId: "backend-1", userId: "user-1", clientId: "phone-1",
    conversationId: "conversation-1", requestId: "gateway-request-1",
    draftId: "draft-1",
    draftInput: { id: "draft-1", conversationId: "conversation-1", text: "hello" },
  })
  // status: 'claimed' | 'existing'; fingerprint and immutable owner metadata
  const stored = ledger.lookup({
    backendId: "backend-1", conversationId: "conversation-1", draftId: "draft-1",
  })
  void result
  void stored
} finally {
  ledger.close()
}
```

Public API: `openDraftIdLedger(file): DraftIdLedger` with synchronous
`claim(DraftIdClaimInput): DraftIdClaimResult`,
`lookup(DraftIdLookup): DraftIdClaim | null`,
`claimConfirmation(DraftIdConfirmationInput): DraftIdConfirmationResult`,
`lookupConfirmation(DraftIdLookup): DraftIdConfirmation | null`, and `close(): void`.
`claim()` returns `{status,backendId,conversationId,draftId,userId,clientId,
requestId,fingerprint}` (`status` is `claimed` or `existing`). `lookup()` returns
the same fields excluding `status`, or `null`. `fingerprint` is `sha256:` plus
64 lowercase hex digits. On failure a `DraftIdLedgerFault` preserves the
operation, error type, and available underlying SQLite cause.

The immutable key is `(backendId, conversationId, draftId)`. Identical input,
owner and **outer requestId** returns `existing`; changed owner/requestId or
SHA256 of canonical `{id,conversationId,text}` fails. `requestId` also cannot
alias a second draft in one backend/client/owner/conversation scope. Distinct
conversations and backends are distinct namespaces. `claim` does **not**
enqueue or confirm a draft and does **not** prove inclusion in native Session
history. Missing native evidence never means safe to retry. No release,
expiration, deletion, automatic reconciliation or native dispatch API exists.

Confirmation claims use the *same* immutable Draft key in a separate SQLite
table. A confirmation requires an existing queue claim with matching
`backendId`, `conversationId`, `draftId` and `userId`. Its `clientId` may differ
from the queueing device when the Server has authenticated another device of
the same user. The first `claimConfirmation` locks the confirmation identity:

```ts
const result = ledger.claimConfirmation({
  backendId: "backend-1", conversationId: "conversation-1",
  draftId: "draft-1", userId: "user-1", clientId: "phone-2",
  requestId: "confirm-request-1",
})
// status: 'claimed' | 'existing'
const saved = ledger.lookupConfirmation({
  backendId: "backend-1", conversationId: "conversation-1", draftId: "draft-1",
})
```

The confirmation receipt contains exactly `status`, `backendId`,
`conversationId`, `draftId`, `userId`, `clientId` and `requestId` (the lookup
omits `status`); no user prompt or Native result is returned. Replaying the
same confirmation identity returns `existing`. A different `requestId`,
`clientId` or `userId` cannot take over the Draft confirmation. A confirmation
request ID also cannot claim another Draft within its backend/conversation.
Missing queue claims fail with `missing_claim`; another queue owner fails with
`scope_mismatch`. An orphan confirmation fence after a crash stays permanent,
and even an exact `existing` result does **not** authorize another Native
enqueue. The Server must correlate `draft_confirmed` to actual Native Request
inclusion; HTTP acceptance is not a settlement or proof.

Both claim methods accept UTF-8 Draft ID of 1–256 bytes, with all other IDs
bounded to 1–1024 UTF-8 bytes. Queue Draft text accepts 1–65536 bytes with
at least one non-whitespace character. The database filename must be absolute,
at most 4096 UTF-16 code units, and free of invalid UTF-16 and NUL. No NUL,
unpaired UTF-16, accessor fields, hidden/symbol keys or unknown fields are
accepted in claim/lookup objects. No Unicode normalization or
trimming changes the digest. Prompt text is never returned by this API or
persisted in the claim rows: only the SHA256 digest is stored.

SQLite uses `journal_mode=WAL`, `synchronous=FULL`, `BEGIN IMMEDIATE`
transactions, a schema version+format marker and unique immutable keys.
Opening a v1 queue ledger upgrades atomically to v2, retaining all original
queue claims; concurrent openers serialize migration. A v2 database missing
its confirmation table/counter fails closed instead of recreating forgotten
permanent claims. SQLite
errors are wrapped as `DraftIdLedgerFault` with native cause preserved. Storage
capacity is bounded to 200,000 queue and 200,000 confirmation claims;
reaching either bound fails closed without
eviction. `close()` closes the connection but leaves every claim untouched.

Run `npm test`, `npm run typecheck`, and `npm run lint`. `npm test` includes
eight independent three-process races on new v1 migration databases and
1,250 queue-plus-confirmation pairs with DB reopen, in addition to the original
queue tests. `node` must be v24+.
