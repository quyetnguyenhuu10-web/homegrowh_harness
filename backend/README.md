# Chat Workspace Backend — nguồn triển khai chính tại root

`D:\homegrowh_harness\backend` là **source of truth của Chat Workspace Backend**. Nguồn được chuyển từ `package/chat-workspace/src/backend` và runtime/HTTP/worker có liên quan, **không viết lại** Session/DB hay tạo backend mô phỏng.

## Phân tách trách nhiệm

- `backend/src/backend/`: chủ sở hữu nghiệp vụ Chat Workspace, toàn bộ catalog/conversation, Session/Send, intervention/draft, trạng thái hoạt động, history/paging/stream projection, models, MCP, tool events, attachment/fonts và I/O.
- `backend/src/runtime.public.ts`: vòng đời native Session, thư viện DB/Session/MCP, worker threads, setup/shutdown và tín hiệu `workspace_ready`.
- `backend/src/server.public.ts` + `server.shared_leaf.ts`: HTTP `POST /api`, SSE `GET /events`, nội dung UI qua URL bearer nội bộ và các route assets hiện có.
- `backend/src/event_journal.shared_leaf.ts`: Backend sở hữu nhật ký sự kiện SQLite bền vững, cấp sequence và SHA-256 trước khi phát SSE. Endpoint private `GET /events-after` hỗ trợ phát lại đúng nội dung theo cursor; `GET /events` có SSE ID/Last-Event-ID cho kết nối loopback, vẫn giữ JSON body cũ.
- `backend/src/database_service.worker.public.ts` và `backend/src/backend/session_row_ram.worker.public.ts`: worker DB/row tiếp tục build ra các file độc lập.
- `backend/src/prompt` và `backend/src/fonts`: tài nguyên/contract backend.
- `backend/scripts/build.mjs`: tạo **artifact chính** `backend/dist/main.mjs`, `runtime.mjs` và các worker. Yêu cầu **Electron Node**, không chạy bằng Bun hoặc node.exe thuần để khởi động production backend.
- `server/src/backend_process.public.ts` + `server/runner`: **server sở hữu khởi chạy, giám sát và dừng** các tiến trình backend qua native Job owner. Backend không tự load balance, không biết Host UI.

## Build và nghiệm thu

```powershell
npm --prefix backend install --ignore-scripts
npm --prefix backend run typecheck
npm --prefix backend run build
npm --prefix backend test
npm --prefix package/chat-workspace run typecheck
node --test host/desktop/test/workspace-electron-node.test.mjs
npm --prefix server test
node scripts/architecture/check_source_boundaries.mjs
```

`backend/dist/main.mjs` cần được server spawn bằng executable **Electron Node** và native supervisor. Người vận hành cấu hình `server/server.example.json` và `HH_SERVER_CONFIG_FILE` / `HH_SERVER_INTERNAL_TOKEN`; **không đưa bearer URL backend nội bộ cho client**. Server nhận descriptor `workspace_ready` gồm URL loopback + token từ đúng tiến trình, rồi xác minh và tạo URL `/<token>/api`.

## Tương thích khi chuyển đổi

- `plugins/chat-workspace/scripts/build-backend.mjs` hiện gọi build chính và tạo **artifact tương thích** dưới `plugins/chat-workspace/dist/backend` để Host Desktop không hỏng đột ngột. Đây **không phải** bộ nguồn backend thứ hai.
- `package/chat-workspace/src` tiếp tục giữ UI và public facade cũ; toàn bộ logic backend chạy từ root `backend/`. Các host chỉ chuyển sang client mỏng sau khi Gateway có đủ full Send/History/SSE replay và đã qua kiểm thử parity.
- API nguyên gốc vẫn có `bootstrap`, `create/open`, `resync/page`, `send`, `queue_draft/edit_draft/confirm_draft/remove_draft`, `pause/resume/cancel`, hội thoại, approval, MCP và event stream. Gateway V0 hiện có adapter cho **`send` văn bản (P3), `queue_draft/edit_draft/remove_draft/confirm_draft` (P1), `pause` (P2), `cancel` (P0)**. Xác nhận Draft qua Gateway cần Backend-applied queue receipt + durable confirm claim, chỉ Native callback mới chứng minh inclusion. Lát cắt 12 đã thêm **View History/Paging read-plane qua Server** với View ID được cấp quyền theo từng thiết bị, nhưng chưa gộp View RPC vào 4-hop priority journal chung; read-only `draft_queue_list` vẫn chưa mở. Backend có nhiều API hơn, **không đồng nghĩa Gateway đã expose hết**.

## Vấn đề chưa được giải quyết bởi việc di chuyển nguồn

Backend→Gateway giờ đã có sequence/replay qua SQLite, và `server/src/backend_event_relay.public.ts` ghi cursor nguồn cùng outbox mỗi client trong một giao dịch SQLite. Server có SSE private ra client và Send văn bản cơ bản. Lát cắt 7A–7C đã thêm **durable Send-ID fence tại Gateway**, chặn hai outer requestId cùng input.id trên **cùng Backend**, kể cả khởi động lại, và read-only proof từ native `activity`/`send_persisted`. **Lát cắt 8A–8C** bổ sung chế độ managed Backend: HTTP `POST /api` chỉ nhận header owner token do Server cấp (constant-time), chặn direct Send/Stop/Pause không qua Gateway và từ chối binary cũ không có guard khi readiness. Token bị xóa khỏi biến môi trường Backend trước khi tạo native/MCP child. Tuy nhiên **Backend Session DB và event journal vẫn không atomic với nhau**, legacy/migration mode không dùng owner guard, mã chạy trong cùng trust boundary có thể trộm token; Gateway chưa chuyển đủ Send giàu nội dung/History/Composer; SDK client và per-device `viewId` chưa được cutover. Xác thực nhiều thiết bị và cách ly DB nhiều user chưa xong. Server V0 vẫn giới hạn một user có nhiều client allowlisted và dùng polling để đọc thêm event từ Backend. Không chạy đồng thời Host legacy và server-owned backend trên cùng DB/Conversation khi chưa chứng minh single-writer ownership.

Lát cắt 10A–10C bổ sung **durable Draft-ID fence** dưới
`lib/draft-id-ledger/` và đọc `draft_confirmed` Native từ
nguồn event đã kiểm SHA256/sequence/epoch. Lát cắt 11A–11D
tiếp tục mở P1 `confirm_draft` có confirmed Native correlation:
trong managed mode chỉ `on_user_message_request_accepted`
mới tạo `draft_confirmed.inclusion:{confirmRequestId,sendId,nativeTurnId}`;
`confirmRequestId` là **mã Backend request nội bộ do Gateway
cấp** (server đối chiếu với outer client ID qua journal).
Legacy Host không cung cấp requestId vẫn có đúng ba trường
event cũ. SQLite Draft-ID ledger v2 giữ confirmation claim bất
biến, không tự retry khi không có inclusion proof. Draft queue
gốc vẫn ở RAM, không thay Native Session và chưa có
exactly-once nguyên tử xuyên Session DB/event journal.

Lát cắt 12 dùng lại trọn vẹn các API
`open/page/resync/release_view` của Backend, không viết lại
`createIndexedHistoryPaging`. Server quản lý `view-<UUID>`,
View ledger SQLite WAL/FULL và per-device ACL trước khi
gọi Native HTTP owner-guarded. `open` luôn `secondary:true`;
`page` có durable begin/finish theo exact native response;
lost ACK giữ pending, ngăn trượt qua trang khi client
gửi lại. Event relay chỉ chuyển `render` có `viewId`
đến đúng thiết bị đã claim, dùng source hash/sequence
và ACK hiện có. Native View RAM/cursor và Session DB
vẫn do backend quản lý, không tự khôi phục từ ledger
sau crash. Host UI chưa bị thay đổi.

Theo dõi giao thức và kết quả: [EVENT_SEQUENCE_PLAN.md](EVENT_SEQUENCE_PLAN.md), [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md), [server/README.md](../server/README.md).
