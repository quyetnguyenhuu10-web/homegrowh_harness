# Slice 7 — durable Send-ID fence and authoritative read-only evidence

Follow `skill/implention/SKILL.md`. Baseline: slice 6 Gateway text-only Send,
Server 62/62 PASS, Gateway 54/54 PASS, source boundary 0. Host Desktop and the
canonical Backend Session owner remain unchanged. This is a *fence and
reconciliation slice*, NOT an assertion of distributed exactly-once.

## Problem / ownership

Gateway currently deduplicates the client HTTP `requestId`, but canonical
`backend/src/backend/send_request_owner.ts` tracks `input.id` only in RAM.
Two distinct request IDs for the same Send ID can dispatch twice after a
Backend restart. Also backend's native Session DB and event SQLite journal
are not a single atomic transaction; losing an HTTP admission reply must never
cause another Send from an unproved absence.

## Contracts and independent slices

**7A (independent leaf library, worker-2)**:
`lib/send-id-ledger/`: Node24/SQLite WAL+FULL durable claims keyed by
`[backendId,sendId]` (backend canonical RAM Send map is backend-wide). Each
claim permanently binds `userId,clientId,conversationId,requestId` and a
SHA-256 fingerprint of **the normalized complete Send input** (not a
timestamp or mutable model default). Return exact existing claim for identical
identity/payload; mismatch or a different outer requestId MUST fail closed.
No automatic release of claims for ambiguous, crashed or rejected outcome;
no execution API, no lib→lib dependency. Support read-only `lookup` and
monotonic append-only, read-only evidence (`observed running/completed/failed,
persisted`) ONLY if caller supplies verified Backend event proof. Never infer
`not executed` from absent event, empty history or a 404. Set durable claim
BEFORE any outbound Gateway scheduler admission. SQLite busy/races, crash,
cross-process reopened files and bounded storage stress tests. Document
orphan claim after Gateway admission fails: explicit reconciliation, **not
automatic rollback**.

**7B (server read-only source evidence, worker-3)**:
Extend `server/src/backend_event_relay.public.ts` with a read-only
`sendEvidence({backendId,conversationId,sendId})` query against already
verified/stored Backend source events. Match *only exact* HostEvent
`{type:"activity",activity:{conversationId,sendId,status,...}}` and
`{type:"send_persisted",conversationId,sendId,throughPosition}`.
Never use an untrusted client/event as evidence. If no positive event,
return `unknown`, not `safe_to_retry`. Limit scans safely, verify journal
epoch, return event source sequence and hash; no DB update or synthetic
finalization. Unit tests: forged conversation, separate sends, no proof,
out-of-order, persisted evidence and restart.

**7C (server composition, prime)**:
`server/src/app.public.ts` composes ledger independent public interface.
Write claim before `runtime.submitClientCommand`. Different outer requestId
for same backend+sendId rejected **before** creating a Gateway event, even if
payload identical and after `openServerApp` restart; same requestId returns
existing journal envelope and never requeues. If claim commits but Gateway
admission fails, keep the claim as unresolved. Cleanly close both SQLite
handles even when pending_handoff throws. Prefer same server-configured
`dbFile + ".send-ids.sqlite"`, no public client-supplied path.
Server runner may pass positive Backend proof as read-only diagnostics once
validated but MUST NOT settle an unknown business effect by assertion.

## Acceptance / explicit non-goals

Two HTTP clients and different request IDs compete for same sendId; only
first owner can enqueue. Reopen app & restart Backend, no second Send.
Changed body/owner/conversation/ID fails closed. Crash after lease commit
and before Gateway admission stays blocked. Cross-process SQLite race exactly
one winner; close after unresolved frees Windows DB. 1000+ claims stress.

No auto retry/failover, no claim GC, no release on backend rejection without
strong negative application proof, no claim that absence of a source event
proves nonexecution. Direct Backend `/api` Send bypassing Gateway is not
covered (server-owned single process is the target); native DB and Backend
event journal still not atomic. Still no OAuth/per-device view registry,
full rich ChatInput, History/Paging or Host thin-client cutover.

Required: dedicated library tests/stress/types/lint; server tests with real
HTTP backend, SQLite reopen and source replay; backend 27/27, Gateway 54/54,
Server 62+; `scripts/architecture/check_source_boundaries.mjs` ZERO.

## Kết quả 7A–7C (20/11/2026)

- **7A / lib độc lập:** `lib/send-id-ledger/` có Public
  `openSendIdLedger(file)` và `claim/lookup/recordEvidence/lookupEvidence/close`.
  WAL/FULL + transaction SQLite `BEGIN IMMEDIATE` lưu vĩnh viễn binding
  `[backendId,sendId]` → user/client/conversation/requestId/fingerprint của
  toàn bộ Send input; không có API release, không tự retry Send. Cùng binding
  trả `existing`; khác requestId/client/conversation/payload chặn trước
  admission. `npm --prefix lib/send-id-ledger test` **10/10 PASS**; stress
  **1.250 claims** qua hai kết nối và reopen; 3 tiến trình tranh chấp một
  Send ID đúng một winner. Bảo vệ Windows SQLite PRAGMA WAL init race.
- **7B / Backend source proof:** `server/src/backend_event_relay.public.ts`
  thêm `sendEvidence({backendId,conversationId,sendId})` **read-only** từ
  `source_event` đã xác thực epoch/sequence/SHA256. Chỉ công nhận bản ghi
  `HostEvent.activity` đúng conversation+sendId và `send_persisted` có
  `throughPosition`; không dùng event client, không tin input tự khai, không
  trả body/prompt. Không thấy sự kiện ⇒ `state:"unknown"`, **không** chứng
  minh chưa thực thi. Relay test **16/16 PASS** (6 bằng chứng mới).
- **7C / server root:** `server/src/app.public.ts` khởi tạo ledger ở
  `<gateway.dbFile>.send-ids.sqlite`, **backfill** từ toàn bộ P3 Send
  `app_to_gateway` immutable journal cũ khi boot, fail-closed nếu lịch sử
  conflict. Claim Send ID TRƯỚC runtime.scheduler admission; nếu có claim
  nhưng thiếu outbox sau crash thì `send_id_unresolved`, không chạy lại
  dù cùng requestId. Cross-device và hai requestId bị từ chối ngay.
  `close()` luôn giải phóng hai SQLite handles ngay cả khi Session effect
  unresolved. Test server Send recovery (2 client, 2 hội thoại, đổi body,
  restart, legacy migration, orphan crash) **PASS**.
- **Đối chiếu có quyền:** `GET /v1/sends/evidence?conversationId=...&sendId=...`
  là API Bearer/private-loopback read-only. Server xác thực user,
  conversation và claim đã được Gateway cấp, sau đó mới đọc source proof
  từ relay; ghi append-only nguồn positive proof vào Send ledger.
  `unknown` giữ claim và không kích hoạt dispatch lại; `send_persisted`
  là bằng chứng đã có native seal, không do `HTTP 202` tự sinh. Test
  runner HTTP ↔ fake Backend /events-after ↔ SQLite proof **PASS**.

**Chưa tuyên bố exactly-once toàn hệ thống:** Gateway backend-wide Send-ID
fence bảo vệ các Send đi qua Gateway cấu hình hiện tại và có historical
journal. Native Backend `/api` trực tiếp ngoài Gateway vẫn có thể bypass
fence; Backend Session DB và event SQLite chưa chung transaction. Không
thực thi lại claim orphan/unknown khi chưa chứng minh bằng nguồn có thẩm
quyền; nguồn event vắng mặt không phải negative proof. Chưa có claim GC,
OAuth/multiuser, toàn bộ rich ChatInput/Composer, Host thin-client cutover.
