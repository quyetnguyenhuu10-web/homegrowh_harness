# Kế hoạch triển khai Server — theo skill/implention/SKILL.md

> Bản kế hoạch song hành với code. Mỗi lần chỉ hoàn tất một phần độc lập, có test và báo cáo edge case. Không biến thiết kế V1 trong docs thành lời khẳng định production đã có.

## Mục tiêu kiến trúc cuối cùng — server/ là chủ, host/ là client mỏng

- **Đường dẫn đích:** `D:\homegrowh_harness\server`, dùng `server/src` cho entrypoint và composition root của Gateway + Chat Workspace Backend pool, `server/tests` cho kiểm thử server thật. Đây là thư mục **đã được tạo**, nhưng chưa phải nơi đang vận hành đầy đủ server production.
- **Vai trò của host:** mọi `host/*` (Desktop, Web PC, Mobile và các host tương lai) chỉ giữ UI/UX, SDK client, device/UI bridge và cache hiển thị; không tự sở hữu Session Runtime, điều phối Gateway, Backend, DB hội thoại hoặc các hàng đợi có thẩm quyền. Cả Send, intervention, sửa draft, Pause/Stop và stream trạng thái đi qua server Gateway.
- **Tái sử dụng kiến trúc hiện tại:** giữ `lib/sequence-replay`, `lib/sequence-journal`, `lib/priority-transport` và `package/harness-gateway` là thành phần độc lập; `server/` **lắp ghép** chúng qua public API, không sao chép code vào host hay tạo Backend riêng cho từng host. Tái sử dụng Chat Workspace Session/DB owner hiện có.
- **Thứ tự chuyển dịch:** (1) hoàn thiện server-side composition/entrypoint trong `server/`; (2) kết nối auth, gateway admission, backend owner, sequence/replay và SSE thật; (3) đưa host sang client SDK/API Gateway và kiểm thử parity; (4) loại bỏ logic server còn nhúng trong host **sau khi** đường thay thế đạt kiểm thử. Không chuyển thư mục hoặc bỏ hành vi hiện tại chỉ vì đã ghi mục tiêu.
- **Tiêu chí nghiệm thu cuối:** có thể chạy server không phụ thuộc tiến trình/UI Host Desktop; mỗi host chỉ kết nối endpoint Gateway, một Session do Backend duy nhất xử lý; UI đồng bộ bằng sequence/ACK, các event Pause/Stop authoritative qua Gateway; test multi-client/DB isolation và fail-fast PASS.

## Bản đồ trách nhiệm (đọc repo ngày 2026-11-19)

| Owner hiện có | Trách nhiệm | Bất biến cần giữ |
| --- | --- | --- |
| `package/chat-workspace/src/server.shared_leaf.ts` | HTTP JSON `/api`, SSE `/events` nội bộ | Hiện SSE phát `data:` không có replay log/ACK sequence |
| `package/chat-workspace/src/backend/host.public.ts` | Session owner, Send, `queue_draft` / `edit_draft` / `confirm_draft`, resync | Không bypass intervention; backend xác nhận edit trước UI |
| `package/chat-workspace/src/backend/intervention_queue.ts` | Draft theo conversation và Send, FIFO, edit/remove/confirm | Native inclusion proof mới là xác nhận tin đã vào Request |
| `package/chat-client/src/send.public.ts` / `resync.public.ts` | Composer Send và snapshot resync client | Hiện chưa có kiểm sequence bốn chiều |
| `lib/conversation-store`, `lib/session-runtime-v2` | SQLite và native runtime | Không viết lại, giữ owner và lỗi gốc |
| `docs/server/GATEWAY_SEQUENCE_REPLAY.md` | Quyết định sequence trên bốn chiều | Bốn miền sequence riêng; không tự retry side-effect |
| `docs/server/BACKEND_ADAPTER_REAL_CONTRACT.md` | Audit API thực để viết Gateway adapter | `POST /api` result envelope, SSE thiếu event ID; `cancel` ACK không phải kết thúc |
| `docs/server/GATEWAY_ACCEPTANCE_MATRIX.md` | Ma trận nghiệm thu hai chiều và phân loại event | 10 case ưu tiên + edge case từng hop, không giả authority/finalization |

## Lát cắt 1 — lib thuần sequence/replay (HOÀN TẤT, đã kiểm thử độc lập)

- **Owner mới:** `lib/sequence-replay` — chỉ cung cấp thuật toán envelope, canonical body, kiểm sequence, ACK/cursor, dedupe, gap, replay trong cửa sổ lưu giữ.
- **Không** sở hữu HTTP, Gateway queue, Session, SQLite, network, user identity, auth, restart hoặc orchestration; **không phụ thuộc lib/package khác**.
- **Public API:** sender cấp sequence và lưu envelope bất biến; receiver xác minh scope/epoch/hash, buffer có giới hạn, chỉ tiến cursor sau khi callback xử lý thành công; sender replay từ cursor và đọc receipt theo message ID. Hash SHA-256 được compose bởi caller, không ép thư viện biết runtime Node/Electron/Web.
- **Contract:** sequence dạng chuỗi uint64 không mất độ chính xác JSON; mỗi scope/epoch độc lập; body canonical hóa, so khớp nội dung chứ không chỉ tin hash do client báo; stale/no-retention báo lỗi, không đoán.
- **Điều kiện hoàn thành:** build TypeScript, Node tests từng edge case và stress ít nhất 4 hop × 2.000 thông điệp; test duplicate không chạy hai lần, body mismatch, gap/reorder, overflow, epoch mismatch, ACK loss, replay limit, crash của callback không tiến cursor, input JSON invalid, không mutate body.
- **Giới hạn chứng minh:** lib dùng RAM; API lưu log bền vững/cấp ID theo phân vùng, bắt tay snapshot và Gateway thực tế là lát cắt sau. Không coi lib PASS là V1 production PASS.

## Lát cắt 2 — Gateway admission và request sequencing (chưa làm)

- Package Gateway riêng: auth/ACL, queue request đầu Session và nhắn chen, multi-backend registry, `max_users`, session affinity, forwarding qua API backend hiện hữu.
- Compose `sequence-replay` ở App→Gateway và Gateway→Backend; ghi receipt/journal bền vững và bảo đảm side-effect không thực thi trùng khi mất ACK.
- **Test:** ma trận 11 edge case cho hai hop request, `queue_draft/edit_draft` không bypass, fail-fast process death, multi-client và user isolation.
- **API control V1:** Pause (`pause`, kèm `conversationId/sendId`) và Stop (backend `cancel`, kèm `conversationId`) đều là request user → Gateway → đúng Session owner, với sequence/receipt riêng; **Stop không bị kẹt sau queue đầu Session/nhắn chen, còn Pause xếp sau nhắn chen nhưng trước Session Start**. Activity/finalization phải do Backend → Gateway → App, không tự coi ACK `accepted` là kết quả cuối. Test mất ACK, duplicate, Pause/Stop không hợp lệ và fan-out nhiều thiết bị.
- **Priority scheduler V1 (bắt buộc, hai chiều):** request của user **đang có Session hoạt động** và phản hồi/event có thẩm quyền của Session đó được ưu tiên hơn Session Start mới **và phản hồi Start backlog**. Thứ tự **P0 Stop > P1 nhắn chen (tạo/sửa/xóa/xác nhận) > P2 Pause > P3 Start** trên **App → Gateway, Gateway → Backend, Backend → Gateway, Gateway → App**. Tầng transport bên gửi phân loại bản tin đã sẵn sàng, dùng priority lane/stream có sequence/cursor/replay độc lập khi cần vượt mức thấp; không được bỏ gap trong cùng stream, phá thứ tự nhân quả, giả ACK hoặc cho Pause vượt intervention. **Test:** đồng thời 4 loại ⇒ handoff **và relay** đúng P0→P1→P2→P3; Stop event vượt Start receipt còn pending ở lane khác; không vượt event đã commit sequence trước trong cùng stream; fan-out hai UI đúng cursor; backend owner không đổi.

### Lát cắt 2A — priority transport độc lập (PASS — kiểm thử độc lập)

- **Owner:** \`lib/priority-transport\`, một thư viện policy-free đối với HTTP/SQLite/native. Cung cấp hàng đợi có giới hạn theo **lane sequence độc lập**, strict priority **P0 Stop > P1 intervention > P2 Pause > P3 Session Start** cho cả đường đi và đường về. Chỉ scheduler chọn **bản ghi đã sẵn sàng** để vận chuyển; bên nhận tự kiểm sequence/cursor.
- **Giới hạn an toàn:** classification do tầng đã xác thực cung cấp theo method/event+backend correlation, **không chấp nhận nhãn priority do user tự gắn**. Không vượt sequence trong cùng lane, không đảo quan hệ nhân quả giữa các lane, không thay backend owner, không preempt message đã dispatch, không tự tạo business ACK.
- **Test tối thiểu:** bốn mức cùng sẵn sàng ⇒ dispatch P0→P1→P2→P3 trên cả hai chiều; 1.000+ Start pending không chặn Stop; cùng lane FIFO/sequence; missing head không được bypass; đầy queue trả lỗi; duplicate không thực thi lặp; stress ≥4.000 task, syntax/typecheck/lint/source gate.
- **Bằng chứng đã chạy:** `npm --prefix lib/priority-transport test` **16/16 PASS**, stress **5.120** bản tin, oxlint **0 warning**, source-boundary gate 0 vi phạm sau khi phân loại Gateway như application. Không có HTTP/network/Session runtime trong lib.

### Lát cắt 2B — Gateway transport composition (PASS — SQLite stress trên 4 hop)

- **Owner:** \`package/harness-gateway\`; compose **hai thư viện có sẵn** \`lib/sequence-replay\` + \`lib/sequence-journal\` với các port/callback rõ ràng. Transport 4 hop, theo từng stream/epoch/correlation và durable receipt; backend nghiệp vụ vẫn là owner và chỉ được gọi qua request adapter.
- **Giới hạn V1:** chưa có HTTPS/OAuth/real Gateway ingress hoặc SSE Backend production. Tests dùng backend stub **chỉ chứng minh composition**; không được claim Session thật đã nối. Lệnh \`edit_draft\` phải cần backend applied receipt, \`pause\` accepted không phải paused, \`cancel\` accepted không phải stopped; mất ACK chỉ read-only receipt, không tự replay execution.
- **Test tối thiểu:** 4-hop request/edit/event; backend từ chối sửa ⇒ không update UI; Stop/Pause ack vs. final event; gap/replay và duplicate/altered body; SQLite reopen/unresolved; nhiều user/thiết bị và cursor độc lập; stress ≥2.000; typecheck/gate PASS.
- **Bằng chứng đã chạy:** `npm --prefix package/harness-gateway test` **7/7 PASS** (backend edit rejected, forged event blocked, Pause/Stop accepted ≠ finalized, SQLite reopen, lost ACK/unresolved và Stop riêng lane không bị callback backend khác chặn), cùng `npm --prefix package/harness-gateway run stress` **1/1 PASS**: **2.000 lượt sửa đi đủ 4 hop trên SQLite thật**, fan-out Desktop/Mobile, reopen giữa chừng; stress test ≈165 giây trong môi trường Windows hiện tại. Tổng cộng **8 PASS**. Build/typecheck và oxlint 0; `node scripts/architecture/check_source_boundaries.mjs` PASS **0 violations** sau khi package được phân loại đúng vai trò **application composition** (không phải independent library).

### Lát cắt 2C — ghép và nghiệm thu hai chiều (prime làm sau 2A/2B)

- Compose adapter + priority scheduler **trong package**, giữ \`lib\` độc lập. Verify *cùng một semantic priority* ở cả App→Gateway→Backend và Backend→Gateway→App; backend event chỉ được phân ưu tiên khi đã có receipt/event authoritative.
- **Kiểm thử cross-lane:** song song Stop/Intervention/Pause/Start: cả request handoff và event relay P0→P1→P2→P3 khi đã đủ điều kiện; thiếu sequence đầu stream thì chặn stream đó chứ không bỏ gap; Stop khác lane vẫn có thể vượt Start pending; event Stop accepted không phải finalized; nhiều UI resync giữ đúng cursor.
- **Không yêu cầu hoàn tất toàn bộ server trong một lần:** nếu adapter HTTP Gateway/backend production chưa thể bảo đảm receipt/idempotency, dừng tại composition đã kiểm thử và cập nhật tồn đọng thay vì viết đường tắt.
- **Bằng chứng composition đã chạy:** `node --test scripts/verification/prove_gateway_priority_transport.mjs` **7/7 PASS** (4 chiều ưu tiên, cùng stream không vượt sequence, backlog Start không chiếm Stop slot, edit → backend receipt → Gateway → UI, Stop accepted ≠ finalized). Test sử dụng **backend mô phỏng** và chưa tạo runtime wiring giữa scheduler với adapter production.

### Lát cắt 2D — Priority Runtime wiring trong Gateway application (PASS — test/typecheck/lint)

- **Owner:** `package/harness-gateway/src/priority_runtime.public.ts` và test riêng. Đây là **tầng application composition thực**, không phải chuyển thuật toán scheduler vào `lib/sequence-journal` hay thay thế Backend Session queue.
- **Handoff:** sử dụng `createPriorityTransport` làm scheduler, `openGatewayTransport` làm chủ durable envelope/receipt; mỗi hop đăng ký bằng scope xác thực (direction, stream_id, stream_epoch, owner_id). Đường đi/đường về cùng chính sách **P0 Stop > P1 intervention > P2 Pause > P3 Session Start**, cùng-lane theo sequence, causal order giữa lane.
- **Fail-fast:** không để callback/backend chậm trên intervention chặn Stop lane khác; Stop có reserve capacity. Queue admission ACK không phải Backend ACK; Stop accepted chưa phải Session ended. Chỉ sau khi durable receipt được ghi mới settle scheduler claim; mất ACK/exception không tự thực thi lại side effect.
- **Test nghiệm thu:** hai chiều P0–P3, Start backlog khi có Stop, sự kiện backend đã xác nhận, missing gap và causal dependency, duplicate/rejected; kiểm tra không tự phát sự kiện Session finalization.
- **Bằng chứng đã chạy:** `node --test package/harness-gateway/tests/priority-runtime.test.mjs` **9/9 PASS**: Stop vượt edit đang block ở backend khác lane, response priority hai chiều, causal lane order, Stop accepted chưa finalized, backend Stop rejected không được tạo finalization, duplicate/forged route/cross-user fan-out fail closed. Runtime thực dùng `openPriorityGatewayRuntime({transport,applyClientEvent})`, không chỉ là mã test. `npx --no-install oxlint` các file runtime/HTTP/owner mới PASS **0 warnings**; TypeScript build/typecheck PASS; strict source gate PASS.

### Lát cắt 2E — Backend HTTP adapter thật (PASS — HTTP test độc lập)

- **Owner:** `package/harness-gateway/src/chat_workspace_http_backend.public.ts` và test với HTTP server Node mô phỏng **wire contract thật** của Chat Workspace: `POST /api`, JSON `{request:DesktopRequest}` → `Result {value,error}`.
- **Phạm vi:** mapping `edit_draft`, `pause`, `cancel` vào `BackendPort`, URL/backend owner do trusted Gateway config cấp, kiểm tra shape `value`, `HHError`, HTTP status/timeout/EOF; **không retry** với các lệnh có side effect. Edit chỉ `applied` khi backend trả đúng draft ID/conversation/text, Pause/Stop chỉ được coi đã nhận lệnh, không phải paused/stopped.
- **Giới hạn:** hiện Chat Workspace `/events` chỉ SSE `data:` không có backend event sequence/replay log; HTTP adapter **không được tự dựng event** từ ACK. Chưa thể claim end-to-end event exactly-once, authorization Gateway public, hay no-loss SSE return path.
- **Test nghiệm thu:** server HTTP Node local có request thật, kiểm nguyên JSON body và result, backend reject, lỗi transport không xác định, timeout, response sai schema, các lệnh đồng thời và không có retry. Không truy cập Internet hoặc Host Desktop.
- **Bằng chứng đã chạy:** `package/harness-gateway/src/chat_workspace_http_backend.public.ts`, public `createChatWorkspaceHttpBackendPort({apiUrl})`; test HTTP Node trên localhost với bearer path thực. Phân biệt HTTP status và backend `Result.error`/HHError, kiểm draft identity/text, Stop/Pause ACK chưa final, timeout/EOF giữ `unknown_outcome`, chặn URL không loopback, redirect và bearer leak. `npm --prefix package/harness-gateway test` chạy **39/39 PASS** tổng các test nhanh của Gateway (2D/2E/2F và transport cũ). `node --test scripts/verification/prove_gateway_http_priority.mjs` **1/1 PASS**: HTTP loopback thực + durable journal + priority request/event hai chiều đến Desktop/Mobile; event ingress backend vẫn mô phỏng có chủ đích vì SSE chưa sequenced.

**Tiêu chí dừng sau 2D/2E:** chỉ công bố hai lát cắt khi test/typecheck/lint/source gate PASS; giữ lại Gateway public HTTP/Auth/ACL, Backend Registry `max_users`, durable Backend→Gateway SSE sequence và full UI wiring thành các lát cắt riêng. Không chỉnh kiến trúc gate để cho qua lỗi.

### Lát cắt 2G — Backend definitive rejection vs unknown outcome (PASS — receipt durable)

- **Vấn đề thực:** Chat Workspace `POST /api` có thể trả `Result.error` với HHError có thẩm quyền (ví dụ `edit_draft` bị validation/state reject **trước khi sửa**). Nếu chỉ `throw` vào `receiveBackendCommand`, journal giữ `processing/unresolved` cho cả lỗi từ chối chắc chắn, làm UI không nhận được receipt từ chối.
- **Hướng sửa giới hạn:** HTTP adapter phân loại **chỉ các lỗi proven pre-apply** là `definitive_rejection`; riêng lỗi có thể xảy ra sau side effect, mất kết nối, timeout hoặc không đủ chứng cứ phải tiếp tục `unknown_outcome` để không replay. Composition layer lưu `rejected` với **HHError đầy đủ** và tăng cursor atomically, không tạo `draft_edited` thành công giả. Giữ interface lỗi nguyên nguồn; không biến mọi HTTP error thành reject.
- **Test cần có:** persisted rejected receipt sau HTTP definitive reject, body/error nested nguyên vẹn, không gọi backend lại dù duplicate/lost ACK, edit UI không optimistic; unknown outcome vẫn `processing`. Đây chưa phải UI error relay production.
- **Đã triển khai:** `openGatewayTransport({dbFile,backend,classifyBackendFailure?})` nhận callback phân loại từ tầng transport tin cậy, không phụ thuộc trực tiếp HTTP adapter. `classifyChatWorkspaceHttpFailure(error)` chỉ trả `definitive_rejection` cho HHError gốc quan sát được trong chính HTTP Result và chứng minh `edit_draft` lỗi **pre-apply**. Gateway kiểm **chính xác cùng object lỗi** và toàn bộ schema HHError sáu trường, lưu `{status:"rejected",error:HHError}` + cursor trong transaction. Mọi lỗi HTTP không xác định, hậu side-effect hoặc classifier giả đều **không** được settle thành rejected.
- **Bằng chứng:** `node --test scripts/verification/prove_gateway_http_priority.mjs` **2/2 PASS**, gồm HTTP loopback + priority 4-hop và definitive edit reject giữ nested HHError, không giả event, SQLite reopen không gọi lại backend. Các test HTTP/Gateway bổ sung kiểm chứng classifier spoof, next sequence, error unknown giữ `processing`. `npm --prefix package/harness-gateway test` **44/44 PASS** tổng 2B/2D/2E/2F/2G; bài stress riêng 2B **2.000 edit × 4 hop PASS** trước đó. Chưa có SSE event/receipt error relay tới UI production.

### Lát cắt 2F — Backend owner/max_users registry đồng bộ, chưa persistence (đã kiểm thử độc lập)

- **Owner:** `package/harness-gateway/src/backend_owner_registry.public.ts` (application-level policy, không import lib). API `createBackendOwnerRegistry` với cấu hình mỗi backend `backendId/maxUsers/maxSessions/readiness`, các thao tác `reserve`, `markAdmitted`, `routeActive`, `rejectReservation`, `releaseFinalized`, `setReadiness` và `stats`.
- **Nguyên tắc:** `maxUsers` đếm **user khác nhau có lease hoạt động**, không phải số Session. Các Session đồng thời của một user cùng giữ backend để tránh xung đột DB user; sau khi **tất cả** Session và persistence hoàn tất, lần tạo mới có thể được chọn backend khác. `reserve` thực hiện đồng bộ trong một Gateway process, chọn normalized least-load, đồng thời giữ owner generation để kiểm tra receipt.
- **Fail-fast:** backend unavailable đánh dấu Session chưa hoàn tất là `unresolved`, không giải phóng slot, không tự failover, không tự coi ready lại là Session đã chạy tiếp. Stop/Pause tra owner theo user/conversation/session; không chọn backend mới. Chỉ release lease khi có explicit backend finalization + durable persistence proof; mất ACK chưa đủ để release.
- **Bằng chứng:** `node --test package/harness-gateway/tests/backend-owner-registry.test.mjs` **6/6 PASS**, thử capacity/unique users, sticky ownership, identity/idempotency, generation, unavailable/unresolved và 200 vòng với 10 user đang hoạt động. TypeScript build và oxlint **0 warning**.
- **Ranh giới quan trọng:** registry **chưa durable**, không phải lease/fencing giữa nhiều Gateway process, chưa kết nối Chat Workspace admission thật. V1 production phải lưu owner trong persistent store, xác thực receipt/finalization và phục hồi thủ công theo chính sách fail-fast; không sử dụng in-memory registry này làm nguồn duy nhất cho một Gateway phục vụ Internet.

### Lát cắt 1.5 — SQLite sequence journal/receipt độc lập (HOÀN TẤT — kiểm thử độc lập)

- **Owner mới:** `lib/sequence-journal`, dùng Node 24 `node:sqlite` và `node:crypto` built-in, **không import `lib/sequence-replay` hay lib/package khác**. Tầng composition ghép `canonicalJson` của `sequence-replay` vào `bodyJson` của journal.
- **Public contract dự kiến:** `openSequenceJournal(dbFile)` trả `appendOutgoing`, `replayOutgoing`, `outgoingReceipt`, `ackOutgoing`, `stageIncoming`, `claimNextIncoming`, `settleIncoming`, `incomingReceipt`, `incomingCursor`, `close`.
- **Một scope:** `(direction, stream_id, stream_epoch)`, với `direction` là 1 trong 4 chiều; sequence decimal uint64 chính xác; body JSON/string + SHA-256 bất biến. Chặn đổi epoch trên cùng `(direction,stream_id)` khi chưa có quy trình bàn giao rõ ràng.
- **Sender:** `appendOutgoing` ghi body/hash + cấp sequence **cùng transaction SQLite trước gửi**; cùng message ID/body trả receipt cũ, khác body báo mismatch; replay/ACK của mỗi receiver riêng biệt. SQLite WAL + synchronous FULL + busy timeout; không auto restart.
- **Receiver:** `stageIncoming` lưu bản tin có thứ tự/thiếu gap; không chạy lệnh. `claimNextIncoming` chỉ lấy sequence kế tiếp liên tiếp, đánh dấu `processing` bền vững **trước gọi business handler**. `settleIncoming` chỉ sau khi backend xác nhận và áp dụng/reject; ghi status/result/cursor trong transaction. Nếu chết sau khi claim nhưng trước settlement thì trạng thái `processing/unresolved`, **KHÔNG chạy lại** khi reopen, đòi read-only reconciliation.
- **Không thể bảo đảm exactly-once side effect chỉ bằng journal:** hiệu ứng backend và receipt thuộc 2 DB/tiến trình, có crash gap. Composition phải kiểm backend idempotency/receipt hoặc atomic business transaction; journal chỉ ngăn **blind replay**.
- **Kiểm thử độc lập:** tạo/đóng/mở file DB thật; restart lúc có pending/processing; hai writer cạnh tranh; nhiều receiver ACK; gap/out-of-order, duplicate/body mismatch, epoch/scope, sai input, replay chưa tồn tại, mất ACK; thử 4 × 1.000 envelope trên DB thật, không chỉnh gateway/backend production.

## Lát cắt 3 — event relay backend ↔ gateway ↔ app (chưa làm)

- Backend cấp sequence **trước khi** phát event, giữ body/replay; Gateway kiểm đủ prefix, phát theo stream đã lọc, lưu log rồi mới SSE. App kiểm cursor và lấy missing event; snapshot/epoch fallback.
- **Test:** ma trận edge case cho hai hop event, 100→102→replay 101, bad epoch, retention, duplicate, permission isolation; sửa draft backend accepted trước Gateway/ UI update.
- **Event control và return-path priority:** test Backend `pausing/paused/resuming/running` và shutdown/finalization → **Backend outbox P0/P1/P2/P3** → Gateway ưu tiên relay cùng mức → UI tự kiểm sequence; hai UI cursor độc lập. Pause/Stop ACK chỉ thay đổi trạng thái nhận lệnh, **không** là chứng cứ Native đã thực thi xong. UI có thể hiển thị local request-pending nhưng không tự commit `paused/stopped`.

## Lát cắt 4 — DB user root + quản lý dịch vụ (chưa làm)

- TOML user root, relative DB paths, isolation owner; cấu hình `max_users` mỗi backend; trạng thái/health; fail-fast V1 không restart/failover tự động.
- **Test:** DB multi-user, capacity, admission nguyên tử, migration, crash/error UX, Session không chuyển backend.

## Báo cáo theo từng lần

| Lát cắt | Trạng thái | Bằng chứng | Chưa giải quyết |
| --- | --- | --- | --- |
| 1. lib/sequence-replay | **PASS — hoàn tất API thuần** | Node24 + TypeScript build/typecheck, **42/42 tests**, 4 × 2.000 envelope stress, oxlint **0 cảnh báo**, source architecture gate **0 vi phạm** | Đã bổ sung `sequence-journal` riêng cho phần durable; còn thiếu phân quyền scope, distributed epoch, Gateway/backend/SDK wiring |
| 1.5. lib/sequence-journal | **PASS — durable SQLite journal/receipt độc lập** | Node24 `node:sqlite`, **23/23 tests**, 4 × 1.000 disk envelope stress/reopen, 3 tiến trình ghi cùng DB, crash thật, typecheck/lint/gate PASS | Chưa có Gateway adapters, không có atomic commit chung business DB, chưa có pruning/TTL/quota/epoch handoff |
| 2A. lib/priority-transport | **PASS — độc lập** | 16/16 tests, stress 5.120 bản tin; source gate 0 | Đã được 2D compose; chưa có public HTTP ingress production |
| 2B. package/harness-gateway | **PASS — transport composition stub** | 7/7 functional + 1/1 stress, 2.000 lần edit 4-hop SQLite, fan-out 2 UI, restart/reconcile, source gate 0 | Chưa có public HTTP server, Auth/ACL, Backend real, SSE source |
| 2C. Gateway bidirectional composition proof | **PASS — proof độc lập** | 7/7 tests ở `scripts/verification/prove_gateway_priority_transport.mjs`, cả 4 hop P0–P3, Stop backlog, UI edit/Stop authority | 2D đã nối scheduler+transport; HTTP Gateway public/SSE vẫn chưa wired |
| 2D. Gateway priority runtime | **PASS — code composition** | `npm --prefix package/harness-gateway test` (44/44 tổng), priority runtime test 12 PASS, Stop capacity xuyên hop | Chỉ hỗ trợ cancel/edit_draft/pause; P3 Start và draft queue API cần mở port |
| 2E. Chat Workspace HTTP backend port | **PASS — wire adapter** | HTTP Node test POST /api, token path, HHError, timeout, concurrency; integration HTTP priority 2/2 | Chưa nối backend chạy thực và SSE sequence |
| 2F. Backend owner registry | **PASS — single-process policy** | 6/6 tests, distinct max_users, session sticky/fail-fast | Chưa durable lease/owner fencing hay TOML service config |
| 2G. Definitive rejection receipt | **PASS — durable SQLite** | HTTP+SQLite proof và 44/44 package tests; rejection full HHError, unresolved khi mơ hồ | Chưa chuyển receipt lỗi về UI production |
| 2. Gateway request path production | Chưa làm | — | Auth, queue, admission, request ledger, real HTTP/Backend adapter |
| 3. Event relay 4-hop | Chưa làm | — | Backend replay, SSE/client cursor |
| 4. Per-user service | Chưa làm | — | User DB root, max_users, V1 fail-fast |

Khi kế hoạch thực thi không còn khả thi trong scope này, **hoàn tác phần code dở dang của chính lát cắt**, cập nhật plan/test trước khi làm tiếp; không sửa rule/gate để ép PASS.

### Báo cáo lát cắt 1 — 2026-11-19

**Đã triển khai:** `lib/sequence-replay/src/sequence.public.ts` với `createSequenceSender`, `createSequenceReceiver`, `canonicalJson`, `SequenceFault`. Sender giữ envelope/body/receipt, cung cấp replay và ACK cho từng consumer. Receiver kiểm scope/epoch/sequence/body hash và chống trùng, buffer thiếu sequence có giới hạn, tiến cursor **sau** khi callback xử lý thành công. Không dùng lib/package khác, không tự tạo mạng, không tự retry business command.

**Đã kiểm thử:** `npm --prefix lib/sequence-replay test` **42 PASS, 0 FAIL** (gồm các nhóm edge cho đủ 4 chiều, 2 test composition mô phỏng request sửa qua đủ 4 hop và bị từ chối, 4 × 2.000 envelope mất gói/đảo thứ tự/trùng lặp và 2 receiver độc lập). `npm --prefix lib/sequence-replay run typecheck` PASS, `npx --no-install oxlint lib/sequence-replay/src/sequence.public.ts` PASS; `node scripts/architecture/check_source_boundaries.mjs` PASS, **0 violations trên 1.675 file / 5.607 cạnh**.

**Edge đã giải quyết:** duplicate cùng ID/body không tạo sequence mới, cùng sequence nhưng body khác báo mismatch, sai epoch/scope không áp dụng, callback lỗi không tiến cursor, mất ACK chỉ replay/tra receipt, replay quá retention báo `replay_unavailable`, buffer đầy vẫn nhận được **sequence đầu đang thiếu** (tránh deadlock), đầu vào getter/sparse/cycle bị từ chối và không kích hoạt getter, sender không tiêu thụ sequence khi digest lỗi.

**Nhạy cảm/chưa giải quyết:** Sender/receiver hiện là **RAM primitive**, mất dữ liệu khi process chết; phải có durable journal và receipt store trước khi tích hợp sản xuất. Dedupe chỉ được bảo đảm trong cửa sổ giữ lịch sử; production phải có idempotency ledger bền vững, không dùng lib để tự chạy lại Send. Bài 4-hop là **test composition giả lập backend chấp nhận edit**, chưa chạy với Chat Workspace thực/SSE. Chưa triển khai Gateway/Backend/Client transport, auth, max_users, queue và user DB. `sequence` không thay native Request inclusion proof. Chính sách V1 **fail-fast** vẫn nguyên.

**Bước tiếp theo được phép triển khai tách riêng:** package/bộ lưu durable receipt theo public contract, rồi adapter Gateway → Backend + Backend → Gateway trên API backend hiện có, kiểm tra một request sửa thật đi qua `edit_draft` và sequence/receipt hai chiều. Không sửa Session Runtime và không thay source boundary gate.

### Báo cáo lát cắt 1.5 — 2026-11-19

**Đã triển khai:** `lib/sequence-journal` (Public API `openSequenceJournal`, không phụ thuộc lib/package khác), lưu outgoing envelope với sequence + JSON body + SHA-256 trong **SQLite transaction trước khi gửi**, replay đọc gốc, ACK riêng receiver; incoming có `stage → processing → applied/rejected`, cursor chỉ tiến cùng transaction ghi settlement. Scope theo đúng bốn chiều và epoch; chặn epoch mismatch. SQLite WAL, synchronous FULL, BEGIN IMMEDIATE, busy timeout 5 giây. Không tự retry/khôi phục tiến trình.

**Đã kiểm thử:** `npm --prefix lib/sequence-journal test`: **23 PASS, 0 FAIL**, gồm bốn test process exit đột ngột để chứng minh `processing` tồn tại qua restart nhưng không tự re-execute; 3 process song song cấp 300 sequence liên tục; 4 × 1.000 envelope disk stress mất gói/đảo/trùng/đóng mở giữa chừng; nhiều ACK client độc lập, JSON mismatch, epoch và overflow. Build/typecheck, oxlint, strict source-boundary gate cần được duy trì.

**Edge đã giải quyết:** duplicate message ID/body không tạo sequence mới; cùng sequence nhưng body khác không ghi đè; ACK lùi/vượt head bị chặn; gap được stage nhưng không claim vượt; callback/caller backend chưa settle thì cursor không tăng; crash sau claim tạo `processing/unresolved`; hai/ba writer cùng file SQLite không cấp trùng sequence; đủ dữ liệu replay nguyên body sau restart.

**Điểm nhạy cảm/chưa giải quyết:** `lib/sequence-journal` không import `lib/sequence-replay` theo luật "Libraries never depend", nên **caller phải compose** body canonical từ lib trước khi lưu. Journal không sở hữu quyền user/path; đường dẫn SQLite chỉ nhận từ config tin cậy, không từ client. Sau crash **không được kết luận** một request `processing` đã thành công hay thất bại cho tới khi đối chiếu backend. SQLite journal và business DB/Native Session không atomic chung; **chưa chứng minh exactly-once business side effect**, chưa có durably journaled Gateway queue, queue admission, auth, frontend/backend transport, pruning/retention, GC/TTL, quota disk, backup và phiên bản epoch handoff.

**Bước tiếp theo sau 1.5:** adapter composition `package/harness-gateway` đã được triển khai ở **lát cắt 2B** và kiểm thử với backend mô phỏng. Công việc còn lại là tích hợp scheduler/transport vào Gateway runtime thật, nối Gateway → Chat Workspace `edit_draft`/Pause/Stop qua API thực và replay Backend → Gateway. Không sửa Session Runtime hay source-boundary checker để đạt PASS.

### Báo cáo lát cắt 2A/2B/2C — 2026-11-19

**Đã triển khai:** `lib/priority-transport` với bốn mức P0 Stop > P1 Intervention > P2 Pause > P3 Start, sender lane đã có sequence, FIFO, owner/epoch binding, causal gate và slot ưu tiên Stop; `package/harness-gateway` là **application composition**, không phải library, ghép `sequence-replay` + `sequence-journal` với `BackendPort` xác thực bởi caller và đủ 4 hướng. `scripts/verification/prove_gateway_priority_transport.mjs` là kiểm thử composition trên lớp API public.

**Bằng chứng:** priority test **16 PASS / 5.120 stress messages**, Gateway **7 functional PASS + 1 stress PASS / 2.000 sửa 4-hop, SQLite durable, fan-out hai UI, mở lại DB**, external composition proof **7 PASS**. Oxlint 0 ở nguồn mới. Source-boundary gate đã PASS **0 violations** trên **1.679 file / 5.613 cạnh** sau sửa đúng metadata package ứng dụng; không sửa source checker.

**Edge đã kiểm:** Stop không bị Start backlog chiếm hết slot, Stop response cùng correlation được ưu tiên P0 ở hop return, không bỏ sequence thấp cùng stream, dependency cycle bị chặn; backend edit reject không cập nhật UI, backend Stop/Pause ACK khác event final, mất ACK/crash unresolved không auto reexecute, scope user/device tách biệt, callback stream khác đang pending không khóa toàn Gateway.

**Chưa chứng minh ở mốc 2A–2C:** Gateway chưa có public HTTP ingress/Auth/ACL, backend multi-tenant/`max_users`, backend-native sequence emission, durable admission queue, SSE wire replay hoặc client production. Sau mốc này, **2D đã bổ sung Runtime nối scheduler+adapter**, nhưng vẫn chưa có Gateway server public hay Session native thật. V1 vẫn fail-fast khi Gateway/Backend chết, không tự failover/restart/replay side-effect.

### Báo cáo lát cắt 2D–2G — 2026-11-19

**Đã triển khai:** `package/harness-gateway/src/priority_runtime.public.ts` nối scheduler với SQLite Gateway transport **bằng API thật**, ưu tiên hai chiều Stop > Intervention > Pause, mỗi lane seq riêng, causal dependencies, fan-out thiết bị có thẩm quyền và deferred durable outbox để tránh deadlock khi chuyển hop trong queue đầy. `chat_workspace_http_backend.public.ts` gọi `POST /api` loopback token path của Chat Workspace theo đúng `DesktopRequest/Result`; `backend_owner_registry.public.ts` giữ giới hạn user đồng thời và Session owner trong một Gateway process; `gateway.public.ts` phân biệt receipt từ chối chắc chắn với trạng thái không xác định.

**Chứng minh bằng máy:** `npm --prefix package/harness-gateway test` **44 PASS / 0 FAIL**, gồm test Stop có reserve khi backlog Edit, HTTP timeout, mất ACK, backend rejected, cross-user, multi-device, owner registry; `node --test scripts/verification/prove_gateway_priority_transport.mjs scripts/verification/prove_gateway_http_priority.mjs` **9 PASS**. `lib/priority-transport` **16 PASS / 5.120 stress packets**; `package/harness-gateway run stress` đã chứng minh **2.000 edits × 4 hops** ở lần kiểm tra 2B. Oxlint nguồn mới và source architecture gate cần luôn giữ **0**.

**Những giới hạn chưa giải quyết:** chưa có **public Gateway server/HTTPS/Auth/ACL**, chưa có **backend registry durable/fencing**, chưa đọc TOML `max_users` tự động, chưa bổ sung `send`/`queue_draft`/`confirm_draft`/`remove_draft` vào BackendPort, chưa có **Backend → Gateway authoritative SSE sequence/replay**, client production chưa kiểm cursor. HTTP tests dùng **server loopback mô phỏng đúng wire shape**, không phải Chat Workspace Native Session đầy đủ; response `cancel` accepted chưa thể đổi UI thành stopped. Không tuyên bố exactly-once nghiệp vụ end-to-end khi backend DB và Gateway SQLite chưa commit chung.

## Lát cắt 3A–3C — server/ là composition root chạy được (PASS, V0 PRIVATE)

- **Đã tạo:** `server/package.json`, `server/tsconfig.json`, `server/src/app.public.ts`, `config.public.ts`, `private_http.public.ts` và **CLI owner riêng** `server/runner/src/main.public.ts`. Entry point thuộc `server/runner` để chỉ import các public package exports của `@hh/server` đúng Source Boundary Rules; không sửa checker. Tái sử dụng `@hh/harness-gateway` cho sequence/journal/priority/backend HTTP.
- **Đường chạy:** HTTP chỉ bind `127.0.0.1`, Bearer từ trusted env, strict JSON `{requestId,command}` cho `edit_draft/pause/cancel`. Backend URL, stream epoch, user/client/conversation mapping từ JSON local config. **V0 chỉ 1 user** vì backend Chat Workspace hiện chưa có chứng minh DB tenant isolation; nhiều client ID của cùng user có thể được cấu hình nhưng CLI một bearer vẫn là principal tĩnh.
- **Scheduler:** 2 worker thường + slot P0 Stop, xử lý qua journal và Chat Workspace HTTP port, không đợi backend trong HTTP request. `HTTP 202` chỉ là admission; `GET /v1/receipts/:requestId` cho thấy receipt của request gốc còn trong auth index local, không là bằng chứng Session đã ended/paused. Không tự phát Backend SSE events.
- **Đã kiểm thử:** `npm --prefix server test` **21/21 PASS**, gồm 13 HTTP ingress, 6 server app/config và 2 end-to-end HTTP/boot; stress 128 POST đồng thời, Stop vẫn xử lý khi Edit bị block, duplicate ID không reexecute, lost ACK không giả success. `npm --prefix server run typecheck` PASS, oxlint 0, strict architecture gate **0 violations / 1.686 files / 5.624 edges**.
- **Đã giải quyết:** server có entrypoint ngoài Host Desktop, source gate không có vi phạm, quyền route không lấy từ client JSON, duplicate/read receipt có scope, timeout/rejection giữ HHError; không tự gán Stop accepted thành finalization.
- **Còn lại:** private V0 **không phải public V1**; thiếu HTTPS/OAuth/Device pairing/multiuser owner DB, full Send/intervention API, backend-issued SSE sequence/replay/return priority trên wire production, durable scheduler/restart reconciliation, client SDK migration. Host hiện vẫn chưa chuyển thành thin client; chỉ có **kiến trúc đích và server bước đầu**.

Chi tiết và lệnh chạy: [`server/README.md`](../../server/README.md), [`server/IMPLEMENTATION_PLAN.md`](../../server/IMPLEMENTATION_PLAN.md).

## Lát cắt 4A–4B — Backend thực sự tại root, Server spawn Backend

- `backend/` giờ là **canonical source + executable** của toàn bộ Chat Workspace Backend hiện có. 55 module `backend/src/backend` cùng runtime/SSE/DB workers và prompts đã được chuyển khỏi `package/chat-workspace/src`; API backend không được thay bằng stub hoặc viết lại Session runtime. `backend/dist/main.mjs` là executable chuẩn dưới Electron Node. Build plugin cũ chỉ làm **adapter copy artifact tương thích** cho Host/Desktop trong giai đoạn di chuyển.
- `server/` đã có `backend_process.public.ts` và `runner` để **sở hữu spawn/stop** backend qua native Job owner, lấy URL bearer loopback thật từ một readiness descriptor và fail-close toàn bộ backend pool nếu một member chết. Không tự restart hoặc gán Session sang backend khác. API/Session/DB vẫn do backend sở hữu; Gateway chỉ xếp lịch và định tuyến.
- **Kiểm chứng:** `npm --prefix backend run typecheck` PASS; `npm --prefix backend test` **20/20 Node 24** (14 catalog, 5 relocation tests, 1 DB worker test); root builder + plugin compatibility builder PASS; `npm --prefix package/chat-workspace run typecheck` PASS; Electron Node backend bootstrap/open/SQLite thật **2/2 PASS**; `npm --prefix server test` **33/33 PASS** (có server-owned canonical backend process smoke và hai secondary views); `npm --prefix package/harness-gateway test` **44/44 PASS**; source gate **0 violations**.
- **Điểm nhạy cảm ở thời điểm migration 4A–4B:** Host UI chưa cutover thành thin client và backend HTTP `/events` khi đó chưa có nguồn sequence/replay (**đã bổ sung ở 5A–5C phía dưới**). Gateway V0 vẫn chỉ forward `edit_draft/pause/cancel` (không phải toàn bộ `DesktopRequest`); phân vùng multiuser DB và per-device primary view chưa có kiểm chứng production. Không đưa URL backend hoặc token path cho client.
- **Regression chú ý:** đã chỉnh các pinned tests cũ `custom-fonts-routes`, `server-remote` và `typescript-workers` sang root backend; test riêng có Bun preload **4/4 PASS**. Bộ UI Bun đầy đủ **sau khi sửa** là **210 PASS / 19 FAIL (14 module-load errors)**, trong đó có hạn chế Bun `node:sqlite` và UI snapshots cũ không khớp. Full suite vẫn đỏ; ghi nhận rõ và giữ ngoài phạm vi backend migration thay vì thay đổi chức năng UI để làm đẹp số liệu.

Tài liệu nguồn: [`backend/README.md`](../../backend/README.md), [`backend/IMPLEMENTATION_PLAN.md`](../../backend/IMPLEMENTATION_PLAN.md).

## Lát cắt 5A–5C — Backend→Gateway durable event replay và Gateway→client ACK

- **5A** đã thêm Backend-authoritative SQLite journal tại `backend/src/event_journal.shared_leaf.ts`, phát SSE `id: <epoch.seq>` và hỗ trợ GET private `/events-after` theo cursor với immutable `bodyJson`/`bodyHash`. Backend lưu event trước khi phát; phiên Native Session không bị viết lại.
- **5B** đã thêm `server/src/backend_event_relay.public.ts`: đọc read-only source journal từ URL backend cấp qua `workspace_ready`, bắt lỗi gap/epoch/hash/mismatch, persist cursor backend + toàn bộ per-client outbox trong một SQLite FULL transaction. Lọc theo cấu hình quyền user/conversation và **không** forward event global/viewId-specific chưa chứng minh quyền. Client cùng conversation có sequence/ACK độc lập, fail-closed khi nguồn lỗi.
- **5C** đã nối `server/src/private_http.public.ts` và `server/runner`: private `GET /v1/events`, `POST /v1/events/ack` với Bearer/Host/Origin validation, read-only catch-up trước ingress và polling 250–60.000ms khi bật `eventRelay`. ACK event cursor không bao giờ là xác nhận Session Stop/Send đã finalized.
- **Máy đã kiểm:** Backend `npm --prefix backend test` **27/27 PASS**; Server `npm --prefix server test` **49/49 PASS**; Gateway `npm --prefix package/harness-gateway test` **44/44 PASS**; real Electron Node canonical backend/SQLite boot và verified read passed; TypeScript + scoped lint PASS; source boundary **0 violations / 1.698 files / 5.635 edges**.
- **Chưa phải V1 đầy đủ:** thiếu API `send`/`queue_draft`/`confirm_draft`, đa thiết bị dùng token riêng/OAuth, server-to-client live SSE, SDK client xác minh sequence/state, authenticated `viewId` registry, Session DB + event journal cross-DB atomicity và GC/snapshot retention. Không tự restart hay failover backend; Host cũ vẫn giữ compatibility launcher, chưa cutover thành thin client.

Chi tiết: [`server/EVENT_RELAY_PLAN.md`](../../server/EVENT_RELAY_PLAN.md), [`backend/EVENT_SEQUENCE_PLAN.md`](../../backend/EVENT_SEQUENCE_PLAN.md).

## Lát cắt 6A–6C — Live SSE cho client và Send văn bản đầu tiên

- **6A server→client:** `GET /v1/events/stream` private Bearer / loopback lấy **chính các event đã hash và lưu ở outbox Gateway**; gửi SSE `id` là client sequence kèm `streamEpoch`, `bodyJson`, `bodyHash`, hỗ trợ `Last-Event-ID`, đọc hơn 512 events bằng pagination, giới hạn 32 connections và backpressure. **SSE không tạo ACK hoặc Session event**; client vẫn gửi `POST /v1/events/ack` sau khi tự áp dụng.
- **6B Gateway P3 Send:** Bổ sung một dạng **ChatInput văn bản** (model_id + access) đi App→Gateway→Backend thật qua `POST /api`, xếp P3 thấp hơn Stop P0, can thiệp P1 và Pause P2. Backend accepted + exact sendId được lưu thành receipt, không phải trạng thái final; network unknown giữ `processing`, không tự retry. Bổ sung test dedicated cho ưu tiên, lost ACK/reopen, duplicate identity, mismatch và SQL handle.
- **6C ingress:** `POST /v1/commands` nhận Send text-only strict fields, auth principal rồi route Backend owner; `GET /v1/receipts` cho biết admission/rejection/processing có scope nhưng không nói Session hoàn tất. Full legacy command semantics giữ nguyên. **Server 62/62 PASS**, **Gateway 54/54 PASS**, Gateway stress 2.000 events PASS; đã có test runner/SSE và Backend canonical process thực.
- **Còn lại không được lờ đi:** **Hai requestId khác nhau cùng Send input.id** chưa có durable dedup sau Backend restart (Backend RAM lease); full Composer/Send với images/MCP, queue_draft/confirm/remove, History/Paging APIs, authenticated per-device view, UI SDK apply+ACK, các công việc liên quan Snapshot/GC và Session DB→event atomicity. V0 server vẫn chỉ mở loopback và một configured principal, Host Desktop chưa cutover.

Tài liệu chi tiết: [`server/NEXT_CLIENT_TRANSPORT_PLAN.md`](../../server/NEXT_CLIENT_TRANSPORT_PLAN.md).

## Lát cắt 7A–7C — Server-owned Send-ID ledger + Backend positive receipt

- `lib/send-id-ledger/` là lib TypeScript độc lập dùng SQLite WAL/FULL.
  Khóa vĩnh viễn theo `[backendId,sendId]` và fingerprints của
  `ChatInput` văn bản đúng nguyên dữ liệu; mỗi Send ID chỉ có một
  principal/client/conversation/outer requestId. Không hỗ trợ release
  lệnh đã không rõ kết quả hoặc tự retry. Stress 1.250 claims qua 2
  SQLite connections và 12 lượt race 3 Node processes; **10/10 PASS**.
- `server/src/app.public.ts` tạo Send-ID fence trước khi nhận lệnh
  Send từ scheduler, đọc lại legacy `app_to_gateway` P3 outbox khi
  khởi động để backfill ID cũ. Khác outer ID cùng Send ID bị chặn
  dù Backend RAM dedup đã mất sau restart. Claim đã commit nhưng
  Gateway outbox chưa ghi thì **unresolved**, không thử lại.
- `server/src/backend_event_relay.public.ts` đọc evidence từ nguồn
  Backend-native `activity` / `send_persisted`, kiểm exact
  conversation/sendId/epoch/sequence/body hash, không tin dữ liệu
  client. `GET /v1/sends/evidence` cho principal có quyền xem trạng
  thái `unknown/running/completed/failed/persisted` và lưu cache
  positive proof, không thay đổi native Session hoặc ACK. Không có
  event ⇒ `unknown`, **không bao giờ là 'safe to retry'**.
- **Kiểm thử:** Server **71/71 PASS**, lib **10/10 PASS** và stress,
  Gateway (6B) **54/54 PASS**, strict source gate 0.
- **Chưa giải quyết:** Backend direct /api bypass, cross-DB Session/event
  atomicity, full Composer/images/MCP/Queue Draft, per-device ACL/auth
  và client SDK. Không khẳng định exactly-once toàn hệ thống.

Chi tiết: [`server/SEND_ID_RECOVERY_PLAN.md`](../../server/SEND_ID_RECOVERY_PLAN.md).

## Lát cắt 8A–8C — Khóa quyền đột biến Backend cho server owner

- Backend được **Server spawn** nay bắt buộc có khóa `HH_CHAT_GATEWAY_OWNER_TOKEN` riêng,
  64 ký tự hex (random 256-bit) và xóa token khỏi process env trước
  khi native Session/MCP children được spawn. `POST /api` thiếu/sai/
  duplicate `X-HH-Gateway-Owner` bị trả 403 trước JSON/body/native.
  Font/image mutable endpoints không có Gateway parity bị khóa.
- `server/src/backend_process.public.ts` kiểm thực tế tại readiness:
  URL backend cũ chỉ chứng minh HTML còn hoạt động là **chưa đủ**,
  thiếu owner header phải 403 và có header đúng phải vào parser JSON
  (400/500); build cũ bỏ qua owner guard bị fail-close.
- `package/harness-gateway/src/chat_workspace_http_backend.public.ts`
  gửi owner header riêng từ Server-runner composition cho toàn bộ
  Stop/Pause/Edit/Send, không ghi vào body/client event/SQLite receipt.
  Backend legacy dùng Host Desktop không có env tiếp tục tương thích;
  `apiUrl` migration chưa có managed guard.
- **Nghiệm thu:** `npm --prefix backend test` **36/36 PASS**,
  `npm --prefix package/harness-gateway test` **56/56 PASS**,
  `npm --prefix server test` **73/73 PASS**; canonical Electron Node thật
  chứng minh direct POST 403 và authenticated bootstrap/open thành công.
  TypeScript, lint và strict source gate **0 vi phạm**.
- **Còn lại:** Không có OS-level process memory isolation; Backend
  Session DB ↔ event journal không atomic; chưa có client SDK cutover,
  OAuth/device ACL, authenticated per-device view và rich Composer/
  History. Không khẳng định exactly-once trên toàn bộ đường hệ thống.

Chi tiết: [`server/BACKEND_OWNER_BOUNDARY_PLAN.md`](../../server/BACKEND_OWNER_BOUNDARY_PLAN.md).

## Lát cắt 9A–9C — Xếp và xóa Draft qua Gateway priority P1

- **Đã nối native API có sẵn**, không viết lại Composer: 
  `queue_draft` nhận đúng `{id,conversationId,text}` và
  `remove_draft` nhận đúng `{conversationId,draftId}`.
  Server HTTP Bearer → Gateway immutable 4-hop journal →
  Backend HTTP với managed owner header. Hai lệnh cùng P1
  với `edit_draft`, Stop P0 vượt trước, Pause P2/Send P3 sau.
- Backend trả chính xác Draft queued hoặc `{removed:true}`
  mới ghi `applied`; HTTP 202 chỉ là Gateway admission, không
  giả tạo Draft submitted/Session finalized. Lỗi mạng hoặc
  native reply không rõ ⇒ `processing/unresolved`, không replay
  khi SQLite reopen. Cùng outer requestId+body trả `existing`,
  đổi body/scope bị chặn.
- Validate exact JSON fields, conversation owner, 256 UTF-8 bytes
  Draft ID, 65.536 bytes text, không NUL/unpaired surrogate.
  Tổng HTTP body mặc định chỉ 64 KiB nên Draft văn bản sát
  giới hạn native có thể bị từ chối trước khi nhập hàng đợi.
- **Kiểm thử:** Gateway **67/67 PASS** (+11),
  stress 2/2 có 2.000 lượt bốn hop và 128 chu kỳ
  queue/remove, Server **76/76 PASS** (+3 tích hợp).
- **Chưa giải quyết:** Backend Draft queue ở RAM và
  chưa có durable per-Draft-ID fence xuyên hai outer IDs.
  `confirm_draft` cần Native inclusion proof;
  `draft_queue_list`/History/`resync/page` cần per-device
  view ACL; Host vẫn chưa cutover.

Tài liệu chi tiết: [`server/DRAFT_CONTROL_PLAN.md`](../../server/DRAFT_CONTROL_PLAN.md).

## Lát cắt 10A–10C — Durable Draft-ID ledger và nguồn Native inclusion proof

- `lib/draft-id-ledger/` độc lập, Node24 SQLite WAL/FULL:
  bất biến `[backendId,conversationId,draftId]` với
  user/client/outer requestId và hash toàn draft input,
  commit trước khi `queue_draft` vào Gateway journal. Không
  có API release/GC/tự retry. Test **10/10 PASS**, gồm
  1.250 claim qua hai SQLite connections/reopen và tranh
  chấp ba tiến trình chỉ một winner.
- `server/src/app.public.ts` boot **backfill** các P1
  `queue_draft` outbox cũ, fail-close nếu cùng Draft ID
  bị gán cho outer request khác. Crash sau claim trước
  admission ⇒ `draft_id_unresolved`, không gọi Backend.
  Lặp cùng outer ID và nguyên body đã có outbox trả
  `existing`, không chạy lại Native.
- `server/src/backend_event_relay.public.ts` chỉ đọc
  `draft_confirmed` có đúng conversation/draftId từ
  Native source đã kiểm hash/epoch/sequence; không tin
  `draft_queue` hoặc HTTP accepted. API private
  `GET /v1/drafts/evidence` có Bearer/principal/conversation
  claim, chỉ trả source proof metadata, **không trả text**.
  Native confirmation không chứa outer requestId/Send ID;
  không suy ra lệnh hiện tại được thực thi từ ID lịch sử.
- **Kiểm thử:** Server **87/87 PASS** (+11),
  Draft-ID lib **10/10 PASS**, TypeScript + scoped oxlint
  PASS, strict source gate **0/1.700 files, 5.637 edges**.
- **Còn lại:** không expose `confirm_draft`, Draft RAM
  chưa durable, không giải phóng Claim ngay cả sau remove,
  roster client động chưa có migration cứng, Native
  Session DB ↔ event journal chưa atomic, History/Paging/
  per-device view ACL và Host thin-client cutover còn thiếu.

Chi tiết: [`server/DRAFT_ID_RECOVERY_PLAN.md`](../../server/DRAFT_ID_RECOVERY_PLAN.md).

## Lát cắt 11A–11D — Confirm Draft với Native request-inclusion proof

- **Native Backend (11A):** mở tùy chọn
  `DesktopRequest.confirm_draft.requestId` trong managed mode,
  ghim bất biến ID trước khi enqueue. HTTP accepted chỉ là
  tiếp nhận lệnh; chính Native `on_user_message_request_accepted`
  → `commitInterventionProof` mới phát
  `draft_confirmed.inclusion:{confirmRequestId,sendId,nativeTurnId}`.
  Legacy Host giữ schema ba trường cũ.
- **Draft-ID Ledger (11B):** SQLite WAL/FULL nâng schema v1→v2,
  thêm `claimConfirmation/lookupConfirmation` bất biến theo
  Backend+conversation+Draft ID và một user/client/outer ID.
  Thiết bị khác của cùng user có thể xác nhận một Draft đã queue
  nhưng không thể xác nhận lại bằng ID mới. Không release,
  TTL hay auto retry.
- **Gateway/Server (11C):** `confirm_draft` text-only
  theo priority P1 cùng queue/edit/remove. Chỉ nhận lệnh
  khi queue gốc đã có **Backend-applied receipt**,
  commit confirmation claim trước Gateway journal.
  Backfill P1 queue+confirm khi restart; orphan claim
  giữ unresolved. Gateway→Backend phát sinh requestId **nội bộ**
  (khác outer HTTP client ID); server đối chiếu mapping đó
  qua immutable receipt trước khi tin `confirmEvidence` từ
  event relay đã kiểm SHA256/epoch/sequence. API riêng tư
  `GET /v1/drafts/evidence` trả `confirmation.state`
  và source/sendId/nativeTurnId metadata, không trả prompt.
  `HTTP 202` và backend `accepted` không được coi là
  Native Session đã nhận tin nhắn.
- **Nghiệm thu (11D):** Backend **43/43 PASS**,
  DesktopProtocol **19/19 PASS**, Draft-ID Ledger **19/19 PASS**
  (1.250 queue+confirmation pairs, race 3 processes),
  Gateway **70/70 PASS**, Server **93/93 PASS**.
  TypeScript và scoped lint PASS, strict source-boundary
  **0 vi phạm / 1.700 files / 5.637 edges**.
- **Chưa giải quyết:** Native queue gốc vẫn RAM;
  source event và Native Session DB không atomic;
  mất cả proof sau admission vẫn `unknown`,
  không tái thực thi. Full Composer/History/Paging,
  device view ACL, OAuth và Host thin-client cutover chưa có.

Chi tiết: [`server/CONFIRM_DRAFT_NATIVE_PROOF_PLAN.md`](../../server/CONFIRM_DRAFT_NATIVE_PROOF_PLAN.md).

## Lát cắt 12 — Lịch sử có View ID riêng từng thiết bị

- Đã sử dụng trực tiếp Backend có sẵn
  `open/page/resync/release_view` và
  `createIndexedHistoryPaging`; không xây dựng
  bộ phân trang riêng phía Gateway/Host.
- Thêm `lib/view-id-ledger` WAL/FULL, View ID
  Server cấp bất biến theo Backend + conversation
  + user + client, giữ qua restart. Ledger
  `beginPage` lưu ID, hướng và trạng thái
  `paging` trước Native request; chỉ
  `finishPage` sau đúng `ChatPageResponse`.
  Mất ACK không được tự gọi lệnh lại bằng ID khác.
- Server mở read-plane HTTP có Bearer:
  `POST /v1/views`, `GET .../resync`,
  `POST .../page`, `DELETE /v1/views/:id`.
  Mỗi request xác thực chủ sở hữu View, Native
  `open` bắt buộc `secondary:true`, release
  thu hồi quyền trước native cleanup.
- Backend→Gateway event relay chỉ phát
  `render` của View tới thiết bị có
  immutable claim, cùng source hash/epoch/sequence
  và ACK riêng mỗi client. Test 522 sự kiện
  bao gồm phân trang nguồn 512+.
- Gateway View adapter **75/75 PASS** (+5),
  Server full **102/102 PASS**, View-ID
  Ledger v2 **25/25 PASS** gồm 1.250
  page claims/reopen và tám vòng tranh chấp
  ba processes khi migrate SQLite. TypeScript,
  scoped lint PASS, source gate ZERO.
- Chưa thể coi đây là chuyển đổi Host:
  Native View RAM không tự khôi phục sau
  backend restart; View RPC read-plane
  chưa được chuyển qua priority scheduler
  4-hop chung, Auth/OAuth, multiuser,
  full Composer và SDK cutover còn thiếu.

Chi tiết: [`server/VIEW_HISTORY_PAGING_PLAN.md`](../../server/VIEW_HISTORY_PAGING_PLAN.md).

## Lát cắt 13 — SDK delivery và View command bốn hop

`package/chat-client` thêm `createVerifiedClientEventReplay`
và `createClientViewRpc`, dùng chính keyed buffer/resync
gốc, kiểm SHA256/sequence/epoch/View scope và chỉ
ACK sau khi áp dụng. **43/43 SDK tests PASS**, gồm
520 sự kiện nguồn, mất ACK và đóng View giữa read.

`lib/priority-transport` thêm `view_page` P3,
chỉ nhận `view_page_receipt` đúng correlation;
**21/21 PASS**, stress 5.120 messages. Gateway
thêm `openViewCommandTransport`: bốn hop journal,
immutable device-bound request/receipt, không
giả render, không tự retry native sau lost ACK;
**90/90 Gateway tests PASS**.

Server có `viewRoute`/`pageFromGateway` và
kiểm thử Server↔SDK HTTP thật với Desktop/Mobile
giả lập, đảm bảo View của Desktop không đến Mobile.
**Chưa** nối View transport vào cùng production
priority scheduler với Stop/Pause/Intervention.
Không mở hàng đợi P3 riêng vượt Stop; Hosts
chưa cutover.

Chi tiết: [`server/VIEW_SEQUENCE_CLIENT_PLAN.md`](../../server/VIEW_SEQUENCE_CLIENT_PLAN.md).
