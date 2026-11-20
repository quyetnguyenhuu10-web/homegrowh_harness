# Slice 11 — Confirm Draft: durable confirmation fence, native correlation and P1 routing

Follow `skill/implention/SKILL.md`. Baseline: Backend 36/36,
Gateway 67/67, Server 87/87, `lib/draft-id-ledger` 10/10, source gate 0.
Canonical Session engine stays in `backend/`, Server owns all managed
Backend mutation, Hosts and UI remain unchanged.

## Threat model and current gap

`confirm_draft` can insert a real user message into the active Native Session.
Backend `{accepted:true,draftId}` means the native enqueue was requested,
**NOT** included in a Native Request. Only `on_user_message_request_accepted`
→ `commitInterventionProof` → `draft_confirmed` proves inclusion.
Today that event has no outer confirmation request ID, Send ID or native turn
ID. An ACK can be lost, a process can crash, and two authorized clients
can confirm the same Draft ID using different outer request IDs.

Goal: one immutable confirmation identity per Server-claimed Draft ID,
no blind replay, and **source-backed correlation to the original outer
request ID** when native proof exists. HTTP 202 is never native acceptance.

## 11A — Backend native provenance (worker)

Extend only the existing `DesktopRequest.confirm_draft` contract with an
**optional** bounded `requestId`, preserving legacy Host behavior. Server
managed Gateway always supplies it. The Backend's existing
`interventionQueue.beginConfirm` retains this exact ID atomically in
its RAM-owned draft before native enqueue. If already submitting with a
different request ID, fail closed; same ID is idempotent inside a running
Backend. Do not allocate another Native Session, do not change draft removal
rules, do not retry a native enqueue on timeout. Only the existing Native
`Request` callback may produce a `draft_confirmed` event with an additive
provenance field
`inclusion:{confirmRequestId,sendId,nativeTurnId}` bound to the originally
captured **internal Gateway→Backend** request ID. The Server maps this
back to the outer client request through its immutable forwarding
journal. Legacy no-requestId emits the old exact event.
Correlated Backend HTTP confirmation receipt:
`{accepted:true,draftId,confirmRequestId}` when requestId supplied,
preserving old result shape in legacy mode.
Keep original message row, raw Native user_message follower and Session
owner behavior unchanged. Test async ACK before proof, duplicate same/new
ID, failure after enqueue, native-proven event and legacy compatibility.

## 11B — confirmation lease in existing independent Draft-ID ledger (worker)

Extend `lib/draft-id-ledger` with monotonic, immutable
`claimConfirmation({backendId,conversationId,draftId,userId,clientId,requestId})`,
`lookupConfirmation({backendId,conversationId,draftId})`. Claim requires
a preexisting queue Draft claim for the same backend, conversation and user;
confirmation may be issued by **another authorized device** of that user
(the Server checks device authorization). Per-Draft confirm ID and original
request identity are immutable, permanent, SQLite WAL/FULL serialized.
Same full identity returns `existing`; changed requestId/client/user
fails closed. No `release`, no settlement from HTTP accepted, no
claim expiry or auto retry. Preserve old SQLite user_version=1 data;
upgrade atomically to v2, retain all queue claims, reopen concurrently.
Test two processes race and 1,000+ Draft claims/confirmations.

## 11C — Gateway/Server composition (prime)

`confirm_draft` is authenticated `P1 intervention`, exact
`{method:"confirm_draft",conversationId,draftId}` external shape and a
new **native** request with `confirmRequestId` derived from the durable
Gateway command message ID (never accepted from a client field).
Server must verify the original `queue_draft` had an **applied Backend
queue receipt** (HTTP admission is not enough) and immutable Draft claim,
then commit the confirmation fence **BEFORE** Gateway P1 admission.
Another client/new outer ID for that Draft is rejected, even after restart.
If fence committed but Gateway outbox missing, refuse automatic retry
even with same outer ID; require manual evidence reconciliation. On reopen,
backfill any historical P1 confirm envelopes into the upgraded ledger.
Within the same outer requestId, journal replay yields `existing`, not
another native call. No client-provided priority/backend/owner/proof fields.

`Gateway BackendPort.confirmDraft` issues exactly one managed HTTP
`DesktopRequest` `{method:"confirm_draft",conversationId,draftId,
requestId:<internal-backend-id>}`, validates exact receipt ID, marks only
`status:"accepted"` in the durable **transport receipt**. Native inclusion
is not inferred. Gateway P0 Stop outranks P1 confirm; within P1
queue/edit/remove/confirm FIFO, then Pause P2 and Send P3.

Verified event relay adds **read-only**
`confirmEvidence({backendId,conversationId,draftId,confirmRequestId})`.
Only Native-produced `draft_confirmed` with exact correlated
`inclusion.confirmRequestId`, nonempty native Send ID/turn ID and
validated source event epoch/sequence/body SHA can prove inclusion.
Return source proof metadata without prompt text. If no match: unknown,
never safe-to-retry. The existing legacy `draftEvidence` still reports
historical uncorrelated inclusion as diagnostic, never as proof for a
particular confirmation request.

Private read-only `GET /v1/drafts/evidence` remains authorized by
conversation+Draft claim; include an optional `confirmation` member only
when a matching confirmation ledger claim exists. Do not allow a client to
submit a claimed source proof or request ID through the GET URL.

## Acceptance

- Single device and two-device same Draft ID, distinct outer IDs:
  exactly ONE journal P1 confirmation and one native enqueue request.
- Confirm before queue's **backend-applied** receipt: reject without
  confirmation claim. Queue/remove/confirm P1 FIFO and Stop priority.
- Unknown/malformed native reply or lost ACK → unresolved, backend
  work NEVER auto replay after SQLite reopen.
- Backend direct managed API still requires server-only owner token.
- Reopen ledger and Server, migrate legacy v1 and P1 outboxes safely;
  orphan claim cannot turn into another Send.
- A proved source event with same Draft ID but wrong confirm request
  or wrong native Send ID does NOT settle confirmation evidence.
- Tests for corrupted source SHA/epoch/gap, forged owner, no view/secret,
  520+ source events, Unicode, 128 queue capacity, multi-process race.
- Backend + Protocol, Gateway, Ledger, Server unit/integration suites,
  TypeScript, scoped lint, strict source-boundary ZERO.

## Explicit limitations

Native Draft queue is still RAM, not durable across Backend restart.
Confirmation claim is a *permanent fence* but not a distributed
transaction with native Session DB. A Native Request inclusion event
still originates in the canonical callback and is asynchronously
persisted; failure after Native admission but before journaling the
event remains `unknown` (NEVER auto retry).
Legacy Host direct mode remains compatible and does not provide outer
request correlation. Dynamic client roster migration, full rich
Composer, History/Paging/per-device views, OAuth/multiuser isolation,
and Desktop thin-client cutover remain future slices.

## Kết quả triển khai 11A–11D (20/11/2026)

**11A — Native Backend + DesktopProtocol: PASS.** Backend giữ nguyên
Session runtime và bổ sung `DesktopRequest.confirm_draft.requestId?`
kiểm định chặt chẽ. Trong managed mode, RAM queue ghim nguyên mã
trước khi gọi enqueue; cùng mã đang submitting trả receipt idempotent,
khác mã/cross-mode chặn trước Native. HTTP receipt
`{accepted:true,draftId,confirmRequestId}` là **enqueue accepted**,
không phải Request inclusion. Chỉ callback
`on_user_message_request_accepted` qua `commitInterventionProof`
mới phát `draft_confirmed.inclusion:{confirmRequestId,sendId,nativeTurnId}`
sau khi Native nhận user row. Chế độ Host legacy vẫn dùng đúng
`draft_confirmed` ba trường và receipt hai trường.
Backend **43/43 PASS**, DesktopProtocol **19/19 PASS**.

**11B — Draft-ID Ledger SQLite v2: PASS.** Public
`claimConfirmation/lookupConfirmation` bắt buộc đã có queue claim
cùng backend/conversation/user; client có thể là thiết bị khác của
cùng user đã xác thực, nhưng Draft chỉ có một client+outer request
được confirm. SQLite WAL/FULL nâng v1→v2 nguyên tử, mọi claim
vĩnh viễn, không tự release/retry. **19/19 PASS** gồm
**1.250 cặp queue/confirmation** và tranh chấp 3 processes.

**11C — Gateway / Server: PASS.** `confirm_draft` giờ là lệnh
P1 (P0 Stop > P1 queue/edit/remove/confirm > P2 Pause > P3 Send),
với external payload chính xác
`{method:"confirm_draft",conversationId,draftId}`.
Server yêu cầu **Backend-applied queue receipt thật** của Draft cũ
trước confirmation claim và P1 admission. Claim commit trước Gateway
outbox; orphan sau crash bị chặn `confirm_id_unresolved`, khác
outer request/client bị chặn, lặp nguyên outer request sau startup
chỉ trả `existing`. Server backfill P1 queue trước confirm xuyên
nhiều thiết bị. BackendPort gửi một HTTP POST kèm owner secret
và **mã yêu cầu NỘI BỘ Gateway→Backend** (khác external requestId).
Receipt accepted ghi durable không tạo giả Native Session event.
Source relay `confirmEvidence` chỉ đọc source
`draft_confirmed.inclusion.confirmRequestId` khớp mã nội bộ,
Send ID và Native Turn ID, kiểm SHA256/epoch/gap; rồi Server
kiểm tra mapping bất biến external→internal qua Gateway outbox,
trả metadata không có prompt text ở `GET /v1/drafts/evidence`
nhánh `confirmation`. Không có Native event ⇒ `unknown`,
không phải `safe_to_retry`.

**11D — Nghiệm thu:** Backend **43/43 PASS**,
DesktopProtocol **19/19 PASS**, Draft-ID ledger **19/19 PASS**,
Gateway **70/70 PASS**, Server **93/93 PASS**;
TypeScript backend/protocol/Gateway/Server/Runner/ledger PASS;
scoped oxlint **0 lỗi/cảnh báo**, strict source-boundary
**0 vi phạm / 1.700 files / 5.637 edges**. Các ca kiểm
chứng gồm Native Request callback, lost ACK, 530+ source events,
cross-device confirm, SQLite reopen/legacy migration,
tampered source hash và 1.250 confirmation stress.

**Còn lại:** Native Draft queue ở RAM, Native Session DB và
event journal là hai giao dịch độc lập; mất cả source proof sau
Native admission vẫn là `unknown` và claim không được phát lại.
Đây là *at-most-one dispatch qua Gateway với fail-closed
reconciliation*, chưa phải distributed exactly-once.
Legacy Host không có correlation ID, roster client động chưa
có migration chứng minh, không có full rich Composer, History,
viewId ACL, OAuth/multiuser hay Host thin-client cutover.
