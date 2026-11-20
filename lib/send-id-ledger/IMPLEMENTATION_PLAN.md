# Send ID Ledger — Slice 7A

## Scope and contract

Independent Node 24 TypeScript leaf library with no library-to-library
dependencies. One durable Send-ID reservation per `[backendId,sendId]`
shared across all conversations/clients assigned to that backend.

Public module `@hh/send-id-ledger`:

- `openSendIdLedger(file)`: absolute SQLite file path, creates WAL/FULL DB.
- `claim({backendId,userId,clientId,conversationId,requestId,sendId,sendInput})`:
  `{status:'claimed'|'existing',backendId,sendId,userId,clientId,conversationId,requestId,fingerprint}`.
  Same identity and byte-exact canonical Send input is idempotent. Distinct
  requestId or owner/payload always rejects. The complete strict-normalized Send
  input (text-only V0 with explicit model/access) is fingerprinted using SHA-256
  of deterministic JSON field order. No implicit model defaults or Unicode
  normalization. Claims are never released and survive crashes.
- `lookup({backendId,sendId})`: read-only immutable binding or null.
- `recordEvidence({backendId,sendId,conversationId,sourceEpoch,sourceSequence,bodyHash,
  kind:'activity'|'send_persisted',status?,throughPosition?})`: **trusted
  caller only**. Stores append-only positive Backend event proof (source UUID
  epoch, canonical decimal source sequence, exact original source body hash).
  Valid `activity` requires running/completed/failed; `send_persisted`
  requires a canonical throughPosition. No fabricated lifecycle or inference
  from missing event, empty timeline or HTTP ACK.
- `lookupEvidence({backendId,sendId})`: read-only chronological proof rows.
- `close()`: idempotent close, no claim release.

## Safety invariants

1. Commit the claim **before** Gateway app-to-gateway scheduler admission.
   A committed orphan when scheduler admission fails is **unresolved**, never
   undone or automatically retried. A separate authorized reconciliation path
   is required.
2. One `BEGIN IMMEDIATE` transaction per claim/evidence append; SQLite
   `journal_mode=WAL`, `synchronous=FULL`, busy timeout, no process-local
   uniqueness assumption. Same backend+sendId always refers to exactly one
   identity, including across database reopen.
3. Strict Send-input V0 shape: `{type:'send',id,conversationId,text,
   items:{model_id,access}}`, no unknown fields, no images, no mentions or
   implicit model defaults. UTF-8 text up to 32 KiB, no unpaired surrogate.
   Digest of exactly these values in a fixed field order.
4. Evidence append must not be accepted for an unknown Send claim or foreign
   conversation/backend; same proof idempotent, changed hash/status rejected,
   out-of-order proof sequence rejected. Per-backend source epoch is pinned.
   Running cannot overwrite an observed terminal state. Evidence receipt is
   **not** a claim of Session finalized until the originating Backend event
   has independently passed trusted source sequence/hash verification.
5. Explicit capacity bounds; at capacity, fail closed rather than delete
   irreversible Send reservations.

## Tests to run

- Two concurrent SQLite connections, three separate Node processes racing on
  the same DB, reopen/restart, duplicate/mismatched request or payload,
  fingerprint stability under property insertion order, surrogate/size
  validation, orphan claim with no dispatch and no release, source proof
  monotonicity, foreign-owner rejection, >1000 claims/stress.
- `npm --prefix lib/send-id-ledger test`,
  `npm --prefix lib/send-id-ledger run typecheck`,
  lint on authored sources/tests and the unchanged strict root source gate.

## Out of scope

No server, Gateway, Host, Backend, Session runtime or DB mutation outside
this new leaf package. The library cannot guarantee distributed exactly-once
when direct Backend HTTP Send bypasses the Gateway, and Backend event SQLite
and Session SQLite remain separate transactions. Positive source proof must
be verified by the server's canonical event relay; this library does not
authenticate upstream event sources or manufacture finalization.

## Verified implementation status — 2026-11-20

- New independent `@hh/send-id-ledger` created under this library subtree.
  Public TypeScript source: `src/ledger.public.ts`, with no other library
  imports. `package.json` exports `dist/ledger.public.js` and declarations.
- Exact immutable `[backendId,sendId]` claim and strict normalized V0
  Send-input digest implemented. Identical claim returns `existing`; owner,
  requestId, conversation, payload and model/access conflicts fail closed.
  Orphan claims are **never** released. Outer request ID cannot alias a
  different Send ID on the same backend/user/client/conversation route.
- Evidence is restricted to positive, independently verified source proofs
  supplied by trusted caller; it records monotonic backend epoch/sequence,
  bodyHash, observed activity or `send_persisted`. Duplicate same proof is
  idempotent, conflicting proof/epoch/status rejected. Lookup never
  synthesizes `completed`, `failed` or `safe_to_retry` from an absent row.
- SQLite setup handles concurrent WAL initialization by first setting busy
  timeout and retrying **only the local WAL PRAGMA** with a bounded wait.
  Schema creation runs inside `BEGIN IMMEDIATE`; all claims/evidence commits
  use `BEGIN IMMEDIATE` plus `synchronous=FULL`. Nothing invokes or retries
  a native Send.
- `npm --prefix lib/send-id-ledger test`: **10/10 PASS**.
- `npm --prefix lib/send-id-ledger run typecheck`: **PASS**.
- `npm --prefix lib/send-id-ledger run build`: **PASS**.
- Scoped oxlint on authored TypeScript and tests: **0 warnings/errors**.
- Independent 3-process race rerun **12/12 PASS**, one winning claimant
  each run (the other two get `duplicate_identity`).
- Stress: **1,250** FULL-sync claims across two SQLite connections, DB close,
  reopen, fingerprint/owner readback and duplicate rejection **PASS**.
- Root `scripts/architecture/check_source_boundaries.mjs`:
  **0 violations**, 1,699 source files, 5,636 edges.

**Integration remains the server owner's responsibility:** claim must happen
BEFORE the server's Gateway journal/scheduler admission, and existing
historical Send records must be migrated through the same immutable `claim`
API with conflicts blocking startup. Do not treat any absence of Backend
evidence as permission to resend.
