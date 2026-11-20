# Slice 6 — Gateway client live stream + a bounded initial Send route

Follow ../skill/implention/SKILL.md. Do **not** replace canonical
`backend/` Session code or modify Host Desktop UI. The existing tested baseline:
Backend journal 27/27, Gateway priority 44/44, Server 49/49, source gate zero.

## Ownership and surface

- **6A — private event SSE (server HTTP owner).** Add opt-in authenticated
  `GET /v1/events/stream?conversationId=<id>&after=<seq>`. Retain existing
  `GET /v1/events` + `POST /v1/events/ack` exactly. SSE may be a transport
  convenience only: it must read the **same durable client outbox** via the
  existing authorized `events` callback; deliver exactly the same
  `sequence,sourceId,sourceSequence,messageId,bodyHash,bodyJson`, not
  manufacture a new Session event. SSE ID is the per-client sequence, not
  backend-global sequence. Client ACK remains explicit POST.
  Accept `Last-Event-ID` only with matching `after`, reject mismatches,
  future cursor, malformed Host/Origin/Authorization and invalid requests.
  Use bounded polling/backpressure+connection limits and terminate cleanly;
  no events for another principal, no CORS, no credentials in payload.
  Test actual TCP SSE, reconnect missed events, multiple clients, gap, idle,
  disconnect/shutdown and >512 pagination. Input remains private loopback.
- **6B — narrowly scoped text-only Send transport (Gateway owner).** Existing
  canonical Backend `DesktopRequest` has
  `{method:"send",input:{type:"send",id,conversationId,text,items}}` and
  replies `{accepted:boolean,sendId,...}`. Permit **explicitly text-only**
  initial Send through Gateway priority lane `start=P3` after authenticated
  route selection. Preserve original `input.id` for backend's Send idempotency
  lease; keep independent outer `requestId` for Gateway journal.
  Validate exact fields, bounded Unicode text, permitted JSON items with
  explicit selected model/access; no image/mention support in this slice.
  Only `accepted:true` with matching `sendId` is a Backend admission receipt,
  **never completion**. Lost response/timeout is unknown, durable `processing`,
  absolutely no blind retransmission after crash/replay; duplicate same
  request ID/body returns persisted receipt without invoking native Send.
  Tests must exercise P0 stop ahead of queued P3 Send, P1 intervention and P2
  Pause precedence, cross-tenant, ID mismatch, lost ACK, reopened journal.
- **6C — server composition and tests (prime).** Wire Send through
  `server/src/app.public.ts`, `private_http.public.ts` (after 6A API stabilizes),
  `server/runner` if needed. Keep server-owned backend spawn and existing
  private config. Run focused and full test suites, source gate zero. Reuse
  canonical backend, no mock Session runtime.

## Do NOT claim yet

Not all `ChatInput` variants, queue_draft/confirm/remove, rich attachments,
global history/nav, authenticated device OAuth, LAN public gateway, a cut-over
Host or production four-hop protocol. Lack of per-client confirmed view binding
and absence of single-DB atomic Session/event writes remain blockers.

## Verification matrix

6A: SSE client parses exact emitted hash/body; independent auth/ACL; Last-Event-ID
reconnection; 520+ replay without gap/silent skip; stop after close; 128 events;
slow client backpressure fail closed.

6B: strict input schema and limits, backend wire exact, dedup/mismatch,
cancel/stop priority, thrown/cancelled ambiguous result unresolved, Native
send admission != finalized; proof reopens journal, no retry.

Full: backend test, Gateway test, Server test, TypeScript, oxlint,
`node scripts/architecture/check_source_boundaries.mjs` ZERO. If Send cannot
be safely integrated with the existing priority journal this turn, preserve
6A independently and document exact 6B blockers.

## Kết quả Slice 6A–6C — verified 20/11/2026

- **6A PASS:** `server/src/private_http.public.ts` thêm `GET /v1/events/stream`
  có Bearer/private loopback/Last-Event-ID canonical, lấy **đúng** JSON/hashes
  từ SQLite client outbox; `id` = client delivery sequence, frame data có
  `streamEpoch`, `sourceSequence`, exact `bodyHash` và `bodyJson`. Đọc hết
  phân trang ≤512, sau đó poll 350ms, heartbeat, tối đa 32 connection; giới
  hạn 3s backpressure với receiver không đọc. Không tự ACK hoặc tạo Session
  event. **9/9 TCP SSE test PASS**, gồm 520 event, hai client/hai user, 33rd
  refused, malformed Last-Event-ID, disconnect, shutdown/slow-client.
- **6B PASS:** `package/harness-gateway/src` hỗ trợ `send` **text-only** và
  optional `BackendPort.send`. Strict schema/UTF-8 <=32KiB + JSON <=48KiB,
  không image/MCP, bảo toàn `input.id`; lane `start=P3` sau Stop P0, edit P1,
  Pause P2. HTTP Backend phải chứng minh `accepted:true` và `sendId` chính
  xác; đây chỉ là **Send admission**, không phải Native Session hoàn tất.
  Unknown backend result vẫn là `processing`, không retransmit. **Gateway
  54/54 PASS**, gồm 10 Send tests; stress 2.000 lượt qua four-hop PASS.
- **Windows close regression đã sửa:** `priority_runtime.close()` luôn
  đóng SQLite journal trong `finally` ngay cả khi `pending_handoff`; vẫn
  throw và giữ receipt chưa giải quyết. Test Server thực mất HTTP reply,
  reopen journal không chạy Send lần hai, xóa folder SQLite không EPERM.
- **6C PASS:** `server/src/app.public.ts` + `private_http.public.ts` có
  Send text-only ở `POST /v1/commands` và `GET /v1/receipts/:requestId`.
  HTTP bắt đầu bằng `202 queued`; Gateway mới dispatch đến Backend, nhận
  `accepted`/`rejected` và lưu kết quả có sequence độc lập. Các trường
  userId/backendId/priorityLane tự khai bị chặn trước outbox.
  **Server 62/62 PASS**, gồm 4 Send integration tests mới và runner SSE thật.
- **Tiêu chí còn thiếu phải ghi riêng:** Không có durable **per-sendId**
  dedup giữa **hai requestId khác nhau** khi Backend khởi động lại: Backend
  `sends` map hiện ở RAM; Gateway log dedup theo outer requestId nên chỉ
  đảm bảo **same requestId+body** không bị gọi lại từ journal. Cần một
  chỉ mục owner Send ID/fingerprint có transaction và cơ chế authoritative
  reconcile trước khi cho đa client thực thi Send V1. Cần đầy đủ ChatInput
  options/attachments, queue_draft/confirm/remove, client SDK apply+ACK,
  per-view ACL, snapshot/GC và cross-DB recovery.
