# Slice 10 — Durable Draft-ID claim and verified native inclusion evidence

Follow `skill/implention/SKILL.md`. Keep the canonical Session owner in root
`backend/`, Gateway journal in `package/harness-gateway/`, Server owner in
`server/`, and Host Desktop unchanged. Baseline: Backend 36/36,
Gateway 67/67, Server 76/76, strict source boundary ZERO.

## Why

Gateway command dedup is keyed by outer `requestId`, while Backend native
`interventionQueue` owns its Draft IDs **only in RAM**. Two devices or two
outer IDs could queue the same ID, and a backend restart wipes this map.
`confirm_draft` is especially sensitive: its HTTP acceptance only says
`enqueueUserMessage` was invoked; the native Request inclusion callback is
the real proof, leading to `draft_confirmed`.

This slice implements a **conservative permanent Draft-ID claim** and
**read-only positive native proof**, NOT remote `confirm_draft` yet.

## 10A — independent `lib/draft-id-ledger`

Node 24/SQLite WAL/FULL, no lib→lib import. Public
`openDraftIdLedger(dbFile)` with `claim`, `lookup`, `close`. Key:
`[backendId,conversationId,draftId]`, immutable binding to
`userId,clientId,requestId`, SHA256 fingerprint of **strict exact**
`{id,conversationId,text}` queue input. Different outer ID (even
identical input) or different owner/payload cannot claim same Draft ID.
Same key+body+request ID returns `existing`; no release, no TTL, no
auto retry or reconciliation inference. Max 256 UTF-8 bytes ID and
65536 UTF-8 text, no NUL or malformed UTF-16, bounded storage and
safe SQLite concurrency. Conservative orphan claim after failure
**cannot** be automatically deleted/reused. At least 1,000 claims
stress + cross-process race/reopen/mismatch tests.

## 10B — verified Backend source proof, read-only

`server/src/backend_event_relay.public.ts` reads **already persisted**
backend source events (validated UUID epoch, monotonically sequenced
envelope, SHA256 body), and extracts only exact Native-produced
`draft_confirmed` with `conversationId` and
`draft:{id,conversationId,text}` matching the requested ID/scope.
No fabricated events from HTTP `confirm_draft` ACK or mutable
`draft_queue` snapshot. No match ⇒ `unknown`, never
`not_submitted`/`safe_to_retry`. Provide source sequence/epoch/hash,
NOT prompt text in public evidence response. Test 520+ events, forged
conversation, no event, malformed/sensitive payload, DB reopen.

## 10C — Server composition

Before new `queue_draft` enters priority runtime or any Backend POST,
commit its claim at `<gateway.dbFile>.draft-ids.sqlite`.
On startup, scan **all** existing per-device P1 immutable
`app_to_gateway` outboxes and backfill past `queue_draft` records
before admitting requests (including prior version Slice 9).
On history mismatch refuse startup; after crash between claim
and Gateway outbox fail-closed even if same requestId is retried.
For exact existing outbox with same body, return `existing` and
do not run native again. Do NOT bind Draft ID to native SendId
without trusted evidence; do not release a claim merely because
`remove_draft` returned success. Continue to permit already
authenticated `edit_draft/remove_draft` semantics for migration;
different devices share the same configured user conversation.
Close all SQLite handles on failure/unresolved.

Optional scoped read-only API:
`GET /v1/drafts/evidence?conversationId=...&draftId=...` for a
principal owning the claimed conversation only. Return `unknown` or
Native `confirmed` source metadata; do not send prompt/text or
trigger `confirm_draft`.

## Acceptance / non-goals

- Two clients, two outer IDs same Draft ID: only first reaches Gateway
  journal. Mismatched content/cross-user/scope rejected.
- Reopen and backend crash; permanent claim still rejects new outer ID.
- Backfill legacy P1 queue events, retain actual journal receipt,
  orphan claim stays blocked, no blind resends.
- Read-only native `draft_confirmed` proof cannot be forged by
  `draft_queue`, missing data, bad hash or client command receipt.
- All Server/Gateway/Backend regression and strict source boundary 0.

**Not implemented:** Gateway `confirm_draft` itself; a safe inclusion
and anti-double-enqueue protocol will be a separate slice after
this ledger/proof groundwork. Native RAM queue is not made durable,
nor is Session DB atomic with event journal. Full History/Paging,
authenticated per-device view IDs, OAuth, multi-tenant DB and
Host thin-client cutover also remain pending.

## Kết quả lát cắt 10A–10C (20/11/2026)

- **10A PASS:** lib độc lập `lib/draft-id-ledger/`, export
  `openDraftIdLedger(file)` với `claim/lookup/close`; SQLite
  WAL/FULL + transaction `BEGIN IMMEDIATE` khóa bất biến
  `[backendId,conversationId,draftId]` theo user/client/request ID
  và SHA256 của toàn bộ draft input đã chuẩn hóa.
  Không có release/TTL/auto-retry. `npm --prefix
  lib/draft-id-ledger test` **10/10 PASS**, gồm tranh chấp ba
  Node processes đúng một winner, hai SQLite connections và
  **1.250 claim** bền vững qua reopen.
- **10B PASS:** `server/src/backend_event_relay.public.ts` có
  `draftEvidence({backendId,conversationId,draftId})` read-only,
  chỉ đọc **source event đã persist và verify SHA/epoch/sequence**
  với exact Native `draft_confirmed` và nested
  `draft:{id,conversationId,text}`. Trả `unknown` hoặc
  `confirmed` kèm source metadata, không trả prompt và không
  tự suy ra Send ID. Có **7 bài test riêng PASS**, gồm
  530 source events, dữ liệu giả owner/view, trùng proof,
  sửa SHA/source ID/epoch/sequence/gap và DB reopen.
- **10C PASS:** `server/src/app.public.ts` tạo
  `<gateway.dbFile>.draft-ids.sqlite`, **backfill** toàn bộ P1
  `queue_draft` trong các outbox đã tồn tại từ lát cắt 9,
  và claim trước khi `runtime.submitClientCommand`.
  Trùng Draft ID từ request ID/client khác bị từ chối trước
  Gateway admission; orphan claim sau crash giữ
  `draft_id_unresolved`. Đóng Server giải phóng cả
  Gateway journal, Send-ID ledger, Draft-ID ledger ngay cả khi
  có handoff chưa rõ kết quả.
  `GET /v1/drafts/evidence?conversationId=...&draftId=...`
  yêu cầu Bearer và owner của hội thoại/claim, read-only;
  không trả draft text, không thực hiện native `confirm_draft`.
- **Nghiệm thu:** Server **87/87 PASS** (+11 test);
  Draft-ID lib **10/10 PASS** (stress kèm theo);
  TypeScript server/runner/lib PASS, scoped oxlint 0,
  source-boundary checker **ZERO/1.700 source files/5.637 edges**.

**Ranh giới quan trọng:** `draft_confirmed` Native có đúng
Draft ID + conversation/text nhưng **không có outer requestId
hoặc Send ID**. Vì vậy kết quả `confirmed` là *bằng chứng
Native từng nhận một Draft cùng ID và hội thoại*, không tự
chứng minh tương quan với một yêu cầu khác ID đã có trong lịch sử;
không được dùng để auto-retry, release claim hay tự biến
HTTP 202 thành Session confirmation. Draft queue gốc vẫn RAM,
claim hiện không được GC hoặc dùng lại ID ngay cả khi
`remove_draft` thành công. Khi sau này cho phép thay đổi client
roster, cần một ledger roster/migration đầy đủ để không bỏ sót
outbox của thiết bị đã bị loại khỏi config. `confirm_draft`,
History/Paging, per-device view ACL, TLS/OAuth và Host cutover
vẫn chưa triển khai.
