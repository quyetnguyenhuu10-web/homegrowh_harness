# Lát cắt 3 — Server thực thi nằm trong server/

> Thực hiện theo [skill](../skill/implention/SKILL.md). Chỉ đánh dấu PASS khi code, test và source-boundary gate được chạy; **không** coi private loopback V0 là Gateway public/multiuser production.

## Mục tiêu và ranh giới

- **Owner chính:** `server/` là composition root và entrypoint duy nhất của Gateway service; các `host/*` trong tương lai chỉ là client mỏng. Không di chuyển runtime/DB đang hoạt động trong các host khi chưa đạt kiểm thử parity.
- **Tận dụng:** `@hh/harness-gateway` (journal, priority runtime, Backend HTTP port). Không copy logic sequence, journal, owner registry vào server.
- **Phạm vi V0:** server local-only `127.0.0.1`, bearer secret lấy từ cấu hình server tin cậy (không sinh token rồi in log), command `edit_draft`/`pause`/`cancel`; một principal local được cấu hình rõ. Route user/backend/session **không nhận từ client JSON**.
- **HTTP và ACK:** `POST /v1/commands` nhận request ID + command sau xác thực, trả receipt ở mức queue/admission, **không** giả kết quả backend `paused/stopped` hay tự phát event SSE. Scheduler P0/P1/P2 chạy trong tiến trình server; backend callback đã chấp nhận vẫn chưa phải finalization.
- **Fail-fast:** backend chết/timeout thì journal giữ `processing/unresolved`; không tự retry side effect, không chuyển backend, không tự restart. Khi shutdown phải báo phần pending thay vì giả đã xử lý.

## Lát cắt 3A — private HTTP ingress (PASS)

- **Owner:** `server/src/private_http.public.ts`; test `server/tests/private-http.test.mjs`.
- Chỉ bind loopback, auth bearer, không CORS, giới hạn JSON body, kiểm schema và method, không lộ token; callback `submit` do server application cấp, không tin route/priority do client tự gắn.
- **Test:** invalid bearer/body/origin/content type, overflow, 404/405, local listen/close, concurrent requests; ít nhất 100 request stress.
- **Đã kiểm thử:** `server/tests/private-http.test.mjs` **13 PASS**, gồm 128 request đồng thời, duplicate/mismatch, receipt per-principal, forged Host/Origin, unauthorized, oversized body. Listener chỉ trả receipt từ callback/SQLite; không tạo sự kiện Pause/Stop.

## Lát cắt 3B — application composition/entrypoint (PASS)

- **Owner:** `server/src/app.public.ts`, `config.public.ts`, `server/runner/src/main.public.ts` và `server/tests/app.test.mjs`. **CLI thuộc owner `server/runner` riêng**, dùng `@hh/server` public exports theo luật source boundary; không dùng `server/src/main.ts` làm leaf để import Public.
- App lấy user/device/Backend route chỉ từ **trusted server configuration**; ghép journal + priority runtime + loopback BackendPort, không tạo event backend từ HTTP ACK. Trả queue receipt, dùng explicit `dispatchOne` để chạy các hop; CLI khởi chạy service local-only.
- **Test:** HTTP BackendPort mock đúng `POST /api` Chat Workspace, edit/Pause/Stop không thực thi trùng, lỗi identity, stop accepted chưa final, close/fail-fast và journal bền vững.
- **Đã kiểm thử:** `server/tests/app.test.mjs` **6 PASS**, gồm HTTP mock, SQLite reopen/duplicate, HHError reject, tenant config fail-closed, Stop đến backend khi Edit đang chặn, parse config. CLI dùng 2 worker thường + 1 slot dành riêng Stop; không bịa UI event.

## Lát cắt 3C — integration/owner proof (PASS)

- **Owner:** package manifest/tsconfig, `server/tests/integration.test.mjs`, tài liệu, kiểm gate.
- Test HTTP listener thật → auth local → server app → Gateway priority/journal → HTTP Chat Workspace mock; event backend chưa có SSE sequence nên **không** tự hứa replay authoritative.
- Ngưỡng nghiệm thu: `npm --prefix server test`, `npm --prefix server run typecheck`, scoped oxlint, `node scripts/architecture/check_source_boundaries.mjs` PASS 0.
- **Đã kiểm thử:** `server/tests/integration.test.mjs` và `server/tests/boot.test.mjs` **2 PASS**: client HTTP thật → Bearer → App → priority/journal 4-hop request → HTTP Backend mock; Stop P0 trước sửa P1 trước Pause P2 khi cùng ready; CLI tự dispatch và đọc receipt backend, duplicate không reexecute. Tổng `npm --prefix server test` **21/21 PASS**, TypeScript build/typecheck PASS, scoped oxlint 0 warnings, architecture gate **0 violations** trên 1.686 source files / 5.624 edges.

## Chưa thuộc lát cắt 3

HTTPS/Internet ingress, OAuth/PKCE, ghép thiết bị, durable owner/fencing, registry multi-backend TOML và `max_users` production, `send` và các API draft khác, backend-issued SSE sequence/replay, client SDK transport mới, chuyển Host Desktop sang thin client. Các hạng mục này phải có kế hoạch/kiểm thử riêng, không đưa vào server private V0 bằng đường tắt.

## Kết luận và điểm nhạy cảm

**Server V0 đã có CLI thực thi độc lập tại `server/runner`**, HTTP ingress trong `server/src`, sử dụng package Gateway thay vì nhúng Session engine vào host. Đây **chưa phải** Gateway V1 public hoặc server multiuser. `POST /v1/commands` trả HTTP **202** và `queued/existing` là admission, không phải kết quả backend hoặc Session finalization; đọc kết quả qua receipt cục bộ. Test backend sử dụng HTTP Node stub theo wire contract hiện tại, **không chạy Native Session thật**. SQLite journal bền vững nhưng priority queue/correlation, CLI client auth index và owner mapping vẫn trong RAM; sau crash phải kiểm receipt/đối chiếu backend thủ công, không tự reexecute Send.

## Lát cắt 4B — Server quản lý spawn backend root (PASS)

- **Mã:** `server/src/backend_process.public.ts`, `server/runner/src/main.public.ts` và `server/src/config.public.ts`. Trusted `backends[].spawn` chỉ định root/executable/entrypoint/Job supervisor. `server/runner` là process owner thực, khởi chạy từng backend, chờ đúng **`workspace_ready`** `http://127.0.0.1:<port>/<48hex>/index.html`, kiểm tra API endpoint bằng HTTP, rồi lấy chính URL `/<token>/api` mà child cấp cho Gateway. `apiUrl` tĩnh chỉ còn cho kiểm tương thích migration và không được ghi đè spawn.
- **Vòng đời:** native `job_owner.exe` chứa Electron Node backend và các native descendant; server xử lý startup timeout, stdout bất thường, child chết và dọn các backend khác khi một sibling chết. **Không auto restart/failover**, không coi readiness thành Session ACK và không để lại SQLite handle khi failfast. Trường hợp không có supervisor production phải fail closed.
- **Nghiệm thu:** `npm --prefix server test` **33/33 PASS** (bao gồm test hai Job backend crash fail-closes sibling, rollback khi khởi động backend thứ hai lỗi, auth/admission/priority, spawn **backend root artifact thật** rồi gọi `bootstrap`, `open` và SQLite worker). `node --test host/desktop/test/workspace-electron-node.test.mjs` **2/2 PASS** cho launcher tương thích cũ; source gate 0.
- **Trạng thái:** server hiện **có quyền khởi chạy backend thực tế** mà không cần Host Desktop. Tuy vậy Host Desktop cũ vẫn còn đường spawn tương thích cho đến khi thay UI bằng thin Gateway client; tuyệt đối không chạy cả hai owner trên một Conversation DB cùng lúc. Còn thiếu Gateway API đầy đủ, Backend SSE seq/replay, tenant isolation cho nhiều user, durable Session-owner migration và client SDK parity.

## Lát cắt 5A–5C — SQLite event replay & client ACK (PASS trong phạm vi private V0)

- **5A backend đã có nguồn sự kiện thật:** `backend/src/event_journal.shared_leaf.ts` lưu `HostEvent` immutable + body hash/sequence/epoch trước SSE. Endpoint loopback `GET /events-after` phân trang 1–512; SSE `GET /events` có ID và `Last-Event-ID` trong mode local. Không thay API/JSON SSE cũ.
- **5B server-owned event consumer:** `server/src/backend_event_relay.public.ts` xác minh endpoint loopback 48-hex bearer, một UUID epoch, source streamId, exact SHA-256 `bodyJson`, full contiguous event sequence. Cùng một SQLite `BEGIN IMMEDIATE/COMMIT` ghi source event/cursor và outbox mỗi principal/conversation. Outbox client có sequence riêng, ACK đúng next+hash, idempotent ACK lặp, không forward event global/viewId chưa xác thực, chống cross-owner. Backend cursor tiếp tục sau SQLite reopen.
- **5C private HTTP/runner:** `GET /v1/events` và `POST /v1/events/ack` có xác thực Bearer, giới hạn JSON/cursor, kiểm Host/Origin/method, không lộ backend token. `server/runner` cấu hình `eventRelay.enabled`, catch-up trước ingress, kiểm định kỳ `pollMs`, dừng toàn bộ khi event log có lỗi; không tạo event từ `202 queued` hoặc kết quả Pause/Stop.
- **Máy đã kiểm:** `npm --prefix backend test` **27/27 PASS**, `npm --prefix server test` **49/49 PASS** (10 relay, 18 ingress, server CLI và Electron Node thật), `npm --prefix package/harness-gateway test` **44/44 PASS**. TypeScript/server build PASS. Architecture source gate **ZERO** trên **1.698 file / 5.635 cạnh**. Có kiểm thử 520 sự kiện, reopen/2 client/ACK độc lập, bad epoch/hash/gap, HTTP 503/409 và backend thực.
- **Giới hạn chưa giải quyết:** Gateway mới đọc **JSON replay theo chu kỳ**, chưa có SSE outbound/SDK gap handling live; một V0 bearer vẫn chỉ xác thực một client HTTP; Backend Session DB và event journal là hai transaction; full Send/queue_draft/confirm chưa qua Gateway; viewId chưa có registry per-device; retention hạn chế fail-closed và chưa có GC; backend crash không auto restart. Đừng gọi đây là bốn hop V1 hoàn chỉnh.

## Lát cắt 6A–6C — Client SSE & Send văn bản qua Gateway (PASS private V0)

- **6A:** `GET /v1/events/stream` SSE từ SQLite per-client outbox; `Last-Event-ID` là **client sequence**, không phải Backend sequence. Kiểm SHA256 và stream epoch, không bỏ qua gap và không tự ACK; JSON frame giữ nguyên `bodyJson/bodyHash`, có `streamEpoch` để client kiểm trước khi áp dụng. 512/page, 350ms poll, 32 sockets, 3s backpressure, cleanup khi client disconnect/server shutdown.
- **6B:** Send chỉ **text-only** với `{method:"send",conversationId,input:{type:"send",id,conversationId,text,items:{model_id,access}}}`; validation chặt, P3 thấp hơn Stop P0, edit/intervention P1, Pause P2 cả hai chiều lệnh. Backend HTTP nhận đúng native `DesktopRequest` Send, receipt `accepted` với `sendId===input.id` chỉ chứng minh admission, không sinh sự kiện Session finalized. Mất ACK ⇒ `processing/unresolved` và không thực thi lại từ journal.
- **6C:** Server app + private HTTP nhận Send và trả `202 queued`; xác thực principal và ownership trước handoff. Đã sửa close khi unresolved để luôn nhả SQLite handle trên Windows mà vẫn báo cần reconciliation. Không thay Native Backend Session code.
- **Kiểm chứng:** `npm --prefix package/harness-gateway test` **54/54 PASS**, stress **2.000 lượt** trên 4-hop; `npm --prefix server test` **62/62 PASS** (9 SSE TCP tests, 4 Send integration tests); Backend journal ở lát cắt 5A **27/27 PASS**. Scoped TS/lint/source gate phải luôn zero trước kết luận.
- **Blocker có thật:** Gateway chỉ dedup Send theo **outer requestId**; backend `sends` map dedup `input.id` bằng RAM. Hai requestId khác nhau tái sử dụng `input.id` sau backend restart chưa được chặn bằng chỉ mục durable per-Send, nên **không được khẳng định exactly-once toàn cục**. Còn thiếu API Composer/attachments/queue_draft và per-device OAuth/view ownership; nguồn Backend và Session SQLite chưa có transaction chung. SSE vẫn local loopback, chưa đưa SDK UI qua gateway.

Chi tiết tiêu chí và nội dung đã hoàn thành: [`NEXT_CLIENT_TRANSPORT_PLAN.md`](NEXT_CLIENT_TRANSPORT_PLAN.md).

## Lát cắt 7A–7C — Durable Send-ID fence và read-only Backend proof (PASS private V0)

- **7A:** lib TypeScript độc lập `lib/send-id-ledger/`, public
  `openSendIdLedger`, SQLite WAL+FULL/`BEGIN IMMEDIATE`, key
  `[backendId,sendId]` và fingerprint SHA256 toàn bộ text-only Send input.
  Binding user/client/conversation/outer requestId là bất biến, khác outer
  request **dù body giống nhau** bị chặn. No release, no retry, no
  implicit negative proof. `npm --prefix lib/send-id-ledger test`
  **10/10 PASS**, stress **1.250 claims**, 12 lần tranh chấp 3 tiến trình
  cùng SQLite đúng một winner; WAL init retry đã được kiểm trên Windows.
- **7B:** `server/src/backend_event_relay.public.ts` có
  `sendEvidence({backendId,conversationId,sendId})` read-only từ Backend
  source journal có sequence/epoch/SHA256 đã xác minh. Event `activity`
  và `send_persisted` với metadata nguồn; `unknown` không có nghĩa chưa
  thực thi. Không đụng client ACK hoặc Session process. Relay
  **16/16 tests PASS**, có 6 mới, dữ liệu từ canonical Electron Backend.
- **7C:** `server/src/app.public.ts` bắt buộc claim trước Send admission,
  boot backfill toàn bộ legacy P3 `app_to_gateway` Send outbox; conflict
  lịch sử fail-close, orphan claim trước outbox không thể gửi lại kể cả
  requestId trùng. API `GET /v1/sends/evidence` loopback Bearer trả
  trạng thái nguồn đã xác minh cho Send được cấp quyền; cache positive
  proof thêm vào Send ledger theo thứ tự, không phát lại tác vụ AI.
  Có kiểm thử cross-device, cross-conversation, lost ACK, restart,
  journal migration và runner HTTP/evidence integration.
- **Nghiệm thu cuối:** `npm --prefix server test` **71/71 PASS**,
  `npm --prefix lib/send-id-ledger test` **10/10 PASS**, Gateway giai
  đoạn 6 **54/54 PASS**, server+runner+lib TypeScript PASS, scoped oxlint
  0, source gate **0 violations / 1.699 files / 5.636 edges**.
- **Hạn chế:** Backend direct `/api` có thể bypass Gateway fence;
  Event journal và Native Session DB chưa atomic. Không dùng absent
  event hoặc HTTP 202 làm bằng chứng chưa/chắc đã chạy. Chưa có
  GC/snapshot cho claim, rich Send/attachments, OAuth/multiuser,
  authenticated viewId và UI thin-client cutover.

Chi tiết: [`SEND_ID_RECOVERY_PLAN.md`](SEND_ID_RECOVERY_PLAN.md).

## Lát cắt 8A–8C — Backend chỉ nhận mutation từ owner Server (PASS)

- **8A:** Opt-in `HH_CHAT_GATEWAY_OWNER_TOKEN` đúng 64 hex thường
  trong Backend, được scrub trước khi sinh Native/MCP child. Mọi
  managed `POST /api` phải có đúng một `X-HH-Gateway-Owner`,
  constant-time comparison, sai/thiếu/trùng 403 trước khi đọc body
  hoặc gọi Session. Upload/image/font mutations chưa có Gateway parity
  bị khóa; GET assets/events-after và legacy Host mode không thay đổi.
- **8B:** Server sinh khóa 256-bit riêng cho mỗi Backend spawn và
  không ghi vào readiness/URL/config/client. Startup probe vô hại
  xác minh Backend thực sự thực thi owner guard (missing owner 403,
  valid owner parser 400/500), nếu binary cũ bỏ qua token thì fail-close.
- **8C:** Gateway HTTP adapter nhận token chỉ từ trusted process
  composition, đưa vào HTTP header của mọi Backend POST
  Stop/Intervention/Pause/Send nhưng **không** đưa vào immutable
  request body, SQLite journal hay client API. Canonical Electron Node
  có direct POST bị chặn và authenticated bootstrap/open thành công.
  Legacy `apiUrl` migration mode không có guard và chưa được chuyển.
- **Nghiệm thu:** `npm --prefix backend test` **36/36 PASS**,
  `npm --prefix package/harness-gateway test` **56/56 PASS**,
  `npm --prefix server test` **73/73 PASS**. Backend/Gateway/
  Server/Runner TypeScript PASS; scoped lint 0; source boundary gate
  **0/1.699 production files, 5.636 edges**.
- **Chưa đạt:** Đây là application-layer mutation guard, không
  bảo đảm process-memory isolation/OS sandbox; SQLite Session ↔
  Event journal chưa atomic, OAuth/device ACL/View auth, full
  Composer/History và Host thin-client cutover vẫn chưa triển khai.

Chi tiết: [`BACKEND_OWNER_BOUNDARY_PLAN.md`](BACKEND_OWNER_BOUNDARY_PLAN.md).

## Lát cắt 9A–9C — P1 queue_draft/remove_draft qua Gateway (PASS)

- **9A:** Gateway mở đúng hai API Composer native `queue_draft`
  và `remove_draft`, cùng priority P1 với `edit_draft`, giữ
  FIFO và P0 Stop vượt trước. HTTP Backend adapter giữ header
  owner server-managed, kiểm exact native receipt identity.
  Queue/removal không chứng minh Native Send đã được thêm vào Session.
- **9B:** Server app và HTTP ingress kiểm strict fields/owner,
  Draft ID ≤256 UTF-8 bytes, text ≤65536 bytes, không NUL hay
  surrogate lỗi. `POST /v1/commands` trả 202 queued/P1.
  Lost ACK giữ `processing/unresolved` và SQLite reopen không
  tự gọi lại native.
- **9C:** Gateway **67/67 PASS** (11 mới), stress 2/2 gồm
  2.000 lượt 4-hop và 128 chu kỳ Draft, Server **76/76 PASS**
  (3 bài P1 HTTP/priority/lost ACK mới). TypeScript, lint và
  strict source gate tiếp tục là điều kiện nghiệm thu.
- **Chưa xong:** `confirm_draft` cần Native inclusion proof,
  Draft queue RAM không bảo đảm exactly-once cho hai outer
  request IDs khác nhau dùng lại draftId sau crash.
  `draft_queue_list`/History/`open/resync/page` cần
  authenticated per-device view ownership trước khi mở.

Chi tiết: [`DRAFT_CONTROL_PLAN.md`](DRAFT_CONTROL_PLAN.md).

## Lát cắt 10A–10C — Durable Draft-ID fence và Native proof (PASS)

- **10A:** `lib/draft-id-ledger/` độc lập dùng SQLite WAL/FULL:
  claim bất biến theo backend/hội thoại/draftId + user/client/
  requestId/body hash trước khi enqueue. Không release/TTL/auto
  retry. Test **10/10 PASS**, tranh chấp ba processes và
  1.250 claim/two SQLite connections/reopen.
- **10B:** `backend_event_relay` đọc `draft_confirmed`
  từ native source đã kiểm chứng hash/epoch/sequence,
  không tin `draft_queue` hay HTTP ACK. Trả metadata nguồn,
  không trả prompt/text, không suy ra Send ID. **7/7 proof
  tests PASS**, gồm 530 sự kiện và tampering.
- **10C:** Server khởi động backfill toàn bộ P1
  `queue_draft` outboxes từ lát cắt 9 trước khi chấp nhận
  lệnh mới; claim mới trước scheduler. Trùng outer ID/body
  cũ trả `existing`; ID khác bị chặn; orphan claim được
  giữ `draft_id_unresolved`. Thêm loopback Bearer read-only
  `GET /v1/drafts/evidence`, chỉ cho configured user/
  conversation/claim và không có native side effect.
- **Nghiệm thu:** Server **87/87 PASS** (11 mới);
  Draft-ID lib **10/10 PASS**; TypeScript và scoped oxlint
  PASS; source-boundary **0 violations/1.700 files,
  5.637 edges**.
- **Chưa xong:** `confirm_draft` qua Gateway vẫn bị chặn;
  `draft_confirmed` thiếu SendId/requestId để xác nhận tương
  quan chính xác với một yêu cầu mới sau khi có lịch sử trùng
  ID. Draft queue RAM không bền vững, claim không thể thu hồi
  an toàn, client roster dynamic cần migration đầy đủ,
  History/Paging và per-device view ACL còn thiếu.

Chi tiết: [`DRAFT_ID_RECOVERY_PLAN.md`](DRAFT_ID_RECOVERY_PLAN.md).

## Lát cắt 11A–11D — Confirm Draft Native inclusion tương quan (PASS)

- **Backend+protocol:** `confirm_draft.requestId?` bổ sung
  tương thích legacy; managed backend giữ bất biến ID và chỉ
  phát `draft_confirmed.inclusion` sau Native Request callback
  (có `confirmRequestId,sendId,nativeTurnId`).
  HTTP accepted chưa phải tin nhắn đã vào Session.
- **Ledger v2:** `claimConfirmation/lookupConfirmation` yêu cầu
  Draft queue claim cùng user/Backend/conversation, cho phép
  thiết bị thứ hai nhận quyền confirm nhưng Draft chỉ có
  một outer request được claim, v1→v2 migration nguyên tử.
- **Server+Gateway:** lệnh P1 `confirm_draft` cần native
  `queue_draft` backend-applied receipt trước admission;
  ledger claim trước enqueue và backfill immutable P1
  queue/confirm outbox khi restart, orphan không được retry.
  Backend HTTP nhận requestId **nội bộ Gateway→Backend**.
  `confirmEvidence` từ Native event kiểm source SHA/epoch/
  sequence, Server map internal ID về outer request qua
  journal và trả `confirmation.state` tại
  `GET /v1/drafts/evidence` (không có Draft text).
- **Nghiệm thu:** Backend **43/43**, DesktopProtocol
  **19/19**, Draft-ID Ledger **19/19**, Gateway **70/70**,
  Server **93/93 PASS**. TypeScript PASS, scoped lint 0,
  source-boundary ZERO.
- **Giới hạn:** không có exactly-once nguyên tử xuyên
  Native Session DB/event journal; Draft queue RAM,
  thiếu correlation cho legacy Host, client roster dynamic,
  rich Composer/History/Paging/per-device view ACL và
  thin-client cutover.

Chi tiết: [`CONFIRM_DRAFT_NATIVE_PROOF_PLAN.md`](CONFIRM_DRAFT_NATIVE_PROOF_PLAN.md).

## Lát cắt 12 — History/Paging theo View ID xác thực

- **12A — thư viện riêng:** `lib/view-id-ledger/`,
  SQLite WAL/FULL và View ID bất biến theo Backend,
  hội thoại, user, client. Lifecycle `claimed/opened/paging/
  released`, lệnh `beginPage` commit trước Native
  rồi `finishPage` chỉ sau đúng Native Page receipt.
  Page ID+direction được lưu vĩnh viễn để không lặp
  một lần di chuyển cửa sổ lịch sử sau mất ACK/restart.
- **12B — adapter:** `package/harness-gateway`
  `createChatWorkspaceViewPort` tái sử dụng chính
  `DesktopRequest.open/page/resync/release_view` và
  bộ paging nguyên gốc của root Backend. Luôn
  `secondary:true`, token Backend owner do Server
  quản lý, không retry/fabricate render.
- **12C — server:** tạo View ID `view-<UUID>`,
  cấp quyền theo Bearer user/client/conversation,
  chỉ mở read-plane HTTP khi Backend đã bật
  managed owner guard:
  `POST /v1/views`,
  `GET /v1/views/:id/resync?conversationId=...`,
  `POST /v1/views/:id/page`,
  `DELETE /v1/views/:id`.
  Device B không thể page/release View của A.
- **12D — event relay:** `render` có `viewId`
  chỉ được phân phối tới thiết bị có View claim
  bất biến; giữ body/hash/sequence gốc, cùng
  per-device ACK đã có. Sự kiện viewId giả,
  nested/không được cấp quyền bị loại bỏ.
  Kiểm thử 522 source events qua mốc 512 và reopen.
- **12E — PASS:** Gateway **75/75**, Server
  **102/102**, View-ID Ledger v2 **25/25**,
  thêm 7 bài tập trung View/Page fence **7/7**.
  Test stress 1.250 page ID bất biến qua SQLite reopen,
  tám vòng nâng cấp DB tranh chấp ba processes.
  TypeScript/lint PASS; source-boundary
  **0/1.703 source files, 5.641 edges**.
- **Chưa hoàn tất:** native View RAM không phục hồi
  cursor sau Backend crash; page mất ACK bị giữ
  pending cho tới khi đóng View/mở View khác.
  Lệnh View qua Server HTTP read-plane có ledger,
  **chưa** đi qua bốn hop command priority/ACK
  chung; chưa có mobile/Desktop SDK cutover,
  OAuth/multiuser DB/rich Composer.

Chi tiết: [`VIEW_HISTORY_PAGING_PLAN.md`](VIEW_HISTORY_PAGING_PLAN.md).

## Lát cắt 13 — Verified thin-client SDK và View bốn hop

- **13A — Headless SDK:** `@hh/chat-client` có
  `createVerifiedClientEventReplay` và `createClientViewRpc`.
  Không tạo renderer/pager mới: dùng lại `createChatClientState`.
  Replay xác minh toàn bộ page, sequence, SHA256
  của `bodyJson`, source epoch/cursor, `viewId`
  trước khi apply. Chỉ ACK **sau** khi apply;
  mất ACK thì cần resync, không tự lặp.
  **43/43 SDK tests PASS**, TypeScript và
  offline tarball consumer không DOM PASS.
- **13B — Priority:** `lib/priority-transport`
  thêm `view_page` P3 và `view_page_receipt`
  đúng correlation, không giả `session_start`.
  **21/21 PASS**, stress 5.120 messages và
  P0>P1>P2>P3 cả bốn chiều.
- **13B — Four-hop protocol proof:** Gateway
  `openViewCommandTransport` với bốn journal
  streams theo thiết bị, immutable request/
  receipt, không replay sau lost ACK, không
  giả Backend render. **90/90 Gateway PASS**.
  Chưa production-scheduled, không mở HTTP
  endpoint View bốn hop riêng.
- **13C — Server ↔ SDK:** kiểm thử HTTP thật
  giữa Server và hai client Desktop/Mobile
  giả lập, Native Paging nguyên gốc, render
  phân phối theo View và ACK độc lập PASS.
  Server có `viewRoute` và `pageFromGateway`
  kiểm quyền trước Native. Legacy HTTP View
  còn nguyên và chưa cutover.
- **Tiếp theo:** hợp nhất View journal và
  Session journal dưới **một** ưu tiên
  dispatch, slot P0 Stop phải được giữ;
  chỉ sau đó chuyển ingress View. OAuth,
  backend multiuser DB, Host thin-client
  cutover chưa hoàn tất.

Chi tiết: [`VIEW_SEQUENCE_CLIENT_PLAN.md`](VIEW_SEQUENCE_CLIENT_PLAN.md).
