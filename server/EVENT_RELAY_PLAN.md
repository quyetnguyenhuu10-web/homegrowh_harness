# Slice 5B–5C — Backend event relay, durable client cursor

Backend canonical `backend/src/server.shared_leaf.ts` now exposes a private, bearer-path read-only journal:
`GET /<token>/events-after?after=0|<epoch.seq>&limit=1..512`,
`{streamId,streamEpoch,headSequence,nextSequence,hasMore,events:[{id,sequence,messageId,bodyHash,bodyJson}]}`.
The journal stores exact JSON and hash before legacy SSE. This slice **consumes, validates and relays those actual events**, never creates Session completion from an HTTP command ACK.

## Owner map (no duplicate backend logic)

- 5B — server/src/backend_event_relay.public.ts + server/tests/backend-event-relay.test.mjs.
  A distinct Node 24 SQLite FULL/WAL database stores backend stream cursor,
  exact verified source events, per-authorized-client delivery sequence and
  monotonic client applied ACK in **one atomic transaction** per intake batch.
- 5C — server/src/private_http.public.ts + private-http tests:
  authenticated private-loopback `GET /v1/events?conversationId=...&after=...`,
  `POST /v1/events/ack` with exact JSON and bounded cursor/hash.
  Server runner composes the relay from configured backend URLs and trusted
  user/conversation/client mapping and owns live/replay catch-up.
- Prime owns runner wiring/package public export/docs, final tests + source gate.

## Security and ordering invariants

1. Backend log is **global to one backend** and not externally ACL-filtered.
   Only server reads it; never expose upstream bearer/URL or raw SSE.
2. Validate backend URL is loopback bearer; `bodyHash` must match SHA-256
   of exact `bodyJson` and `event.id=<epoch>.<sequence>`. Sequence must be
   exactly next contiguous number; gap/reorder/epoch mismatch/changed payload
   fail-closed. No resetting cursor after restart.
3. Only dispatch events with trusted `conversationId` mapped to that backend.
   **Never** dispatch global/non-conversation or `viewId`-specific packets until
   there is a server-authorized per-device view registry. Still advance upstream
   applied cursor for these skipped packets; never invent replacement events.
4. For each allowlisted user/client/conversation, assign **independent**
   monotonic Gateway→App delivery sequence and immutable envelope. Two clients
   get identical source event but independent client sequences/cursors.
   Prevent cross-client and cross-conversation reads/ACK.
5. Client ACK must equal the **next** outstanding delivery sequence and its
   exact hash (idempotent repeated current ACK allowed); no future/gap ACK.
   GET returns only durable events after client cursor, no pop-on-read.
6. Handle 409/503/backend disconnect as unresolved. No replaying Send/Stop
   or re-synthesizing business operations. Backend event journal is not atomic
   with the native Session SQLite DB; that remains a recovery blocker.

## Acceptance / edge matrix

- normal start/live intake; 520+ events requiring pagination; 128 replay events;
  duplicate and mismatch; missing #N; bad hash; stale epoch; future cursor;
  crash between reads and apply, reopen SQLite; source unavailable; same source
  event fanout to 2 clients; client-A read/ACK never affects B; malformed ACK,
  duplicate ACK, future ACK, wrong hash; cross-owner authorization; viewId/global
  event exclusion; no synthetic state from HTTP admission.
- Backend source must be tested via actual HTTP fixture; at least one test with
  canonical Electron Node Backend process for start/read/shutdown where possible.
- Need `npm --prefix server test`, `npm --prefix backend test`, TypeScript,
  strict source gate **ZERO**. If a slice cannot be safely completed, preserve
  tested boundaries and record exact blockers; do not weaken edge checks.

## Explicitly outside this slice

Public OAuth or Internet ingress, native Send full API, Desktop cutover, session
owner capacity migration, real multiuser DB isolation, arbitrary viewId access,
cross-SQLite atomic Session proof, durable backend journal compaction/GC. No
claims of full four-hop production until all four directions and ACK paths are
validated under disconnection.

## Kết quả hoàn thành lát cắt 5B–5C (20/11/2026)

- **5B PASS:** `server/src/backend_event_relay.public.ts` dùng Node.js 24
  `node:sqlite` (WAL + synchronous=FULL); exact source/body SHA-256, UUID epoch,
  sequence liên tiếp, source→client outbox trong một transaction; client ACK
  chỉ đúng sequence kế tiếp và hash, repeated ACK idempotent. User map bền vững
  có fingerprint; source/view-specific/global filtering fail-closed. Bắt buộc
  URL private bearer path 48 hex, không nhận URL từ client.
- **5C PASS:** `server/src/private_http.public.ts` có authenticated
  `GET /v1/events`, `POST /v1/events/ack`; ràng buộc strict Host/Origin,
  Content-Type, body size, user/client/conversation scope. `server/runner`
  có option `eventRelay.enabled`, catch-up trước khi mở ingress, read-only
  polling `pollMs` (250–60.000ms), lấy API URL từ child `workspace_ready` nếu
  backend được server spawn; mismatch hoặc backend unavailable fail-close.
- **Kiểm thử thật:** `npm --prefix backend test` **27/27**, `npm --prefix
  server test` **49/49** (10 relay tests, 18 private ingress tests, runner
  end-to-end HTTP/ACK, canonical Electron Node process và SSE source),
  `npm --prefix package/harness-gateway test` **44/44**. Strict source-boundary
  **0 vi phạm / 1.698 production files / 5.635 dependency edges**. Lint
  các source mới **0 errors/warnings**.
- **Giới hạn giữ nguyên:** không có server-to-client live SSE, chưa expose đủ
  `DesktopRequest` Send/History/Composer; một bearer private V0 gắn với một
  principal, chưa có device token/OAuth thực tế; không fan-out viewId-specific
  tới client chưa được đăng ký. Event journal Backend không atomic cùng Native
  Session DB. Retention limit 100.000 event/delivery entries, không tự GC và
  không cho vượt bằng cách nhảy cursor.
