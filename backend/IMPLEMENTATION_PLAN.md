# Backend Chat Workspace — di chuyển implementation nguyên vẹn về backend/

> **Tài liệu kế hoạch lịch sử, không phải kiến trúc hiện tại.** Branch
> `feat/root-independent-sandbox-next` đã tách Root thành capability provider,
> với tên package `@hh/root-backend` và `@hh/root-session`. Các tên
> `@hh/chat-workspace-backend` bên dưới chỉ mô tả kế hoạch cũ. Xem
> [ROOT_ISOLATION.md](./ROOT_ISOLATION.md) để biết contract hiện hành.

> Thực hiện theo [skill](../skill/implention/SKILL.md). Backend đã tồn tại và độc lập với UI; nhiệm vụ là **chuyển toàn bộ cùng hành vi**, không thiết kế hoặc viết lại Session/DB/SSE.

## Đích kiến trúc bắt buộc

- `backend/` là owner nguồn và executable của **Chat Workspace Backend hoàn chỉnh**, gồm Session runtime orchestration, native runtime bridge, DB/event store, conversation/catalog/history, composer/send/intervention, model/MCP, asset/attachment, HTTP JSON/SSE server và streaming.
- `server/` chỉ quản lý **spawn/stop/health/capacity/owner**, authentication, Gateway routing, admission và relay; không nhúng bản sao của backend. Mỗi backend là tiến trình riêng; Chat Workspace backend đã có HTTP API + SSE và phải giữ các tính năng hiện có.
- Các `host/*` và UI plugins chỉ là client nhận giao diện/stream, không spawn/own business backend sau khi cutover được nghiệm thu; **trong thời gian chuyển đổi** launcher cũ có thể giữ adapter compatibility để không phá Host hiện đang dùng.
- Chỉ thay đổi **tenant/device identity, authorization và ownership** khi cần dùng chung cho nhiều client: Server/Gateway cấp danh tính đáng tin cậy, backend không tin user do client tự khai; một Session có backend owner duy nhất; fan-out UI không được đồng nghĩa duplicate Session/DB write.

## Bản đồ source ban đầu

1. `package/chat-workspace/src/backend/`: 56 file TypeScript triển khai nghiệp vụ, không chứa UI React; entry `host.public.ts`.
2. `package/chat-workspace/src/runtime.public.ts`: toàn bộ runtime/process orchestration, native MCP bridge, LibraryRegistry, worker DB; chỉ có một phần public bootstrap nhận `createDesktopHost`.
3. `package/chat-workspace/src/server.public.ts`, `server.shared_leaf.ts`, `server.contract.ts`: HTTP JSON, SSE, bearer URL, custom font and attachment routes.
4. `plugins/chat-workspace/scripts/build-backend.mjs`: build runtime executable `plugins/chat-workspace/dist/backend/main.mjs` + workers `database_service.worker.mjs`, `session_row_ram.worker.js`, `terminal_delta.worker.js`; trước đây launcher Host Desktop spawn Electron Node.
5. `package/chat-workspace/src/ui/` và `plugins/chat-workspace` renderer: **không phải backend**, không được di chuyển vào backend/.

## Slice 4A — relocate backend implementation (worker-1)

- Chuyển **nguồn thật** của 56 file backend vào `backend/src`, cùng các runtime/HTTP/bootstrap/worker phụ thuộc backend; không để hai bản logic cùng hoạt động. Kiểm lại toàn bộ đường dẫn module tương đối và Node worker URLs.
- Cung cấp package public entry `@hh/chat-workspace-backend`, build executable từ `backend/`. Có thể giữ **adapter re-export mỏng** tại API cũ để các consumer/test Host hiện tại không hỏng trong lúc cutover.
- Mọi dependency sang `package/chat-workspace` phải qua public contract, không import implementation UI; sửa nguồn template/config hard-coded path sau move. `Host Desktop` không được sửa.
- Test sau di chuyển: typecheck backend/source, Node 24 backend tests và legacy regressions liên quan, build Electron Node bundle/worker, runtime start/close, source gate **0**. Nếu một migration step chưa an toàn, hoàn tác phần dở dang và báo bằng chứng.

## Slice 4B — server-owned process manager (worker-2)

- `server/` là owner spawn `backend/` executable theo trusted config. Child truyền readiness một lần chứa URL; parent kiểm token path/loopback, PID/exit/error, giới hạn startup timeout, tách stderr, không log secret.
- Có lifecycle `start→ready→stop`, `crash→unavailable`, không auto restart/failover, không xem HTTP ACK như Send/Stop finalized. Khi server đóng phải giải phóng child của chính server, không kill process ngoài quyền.
- Server Gateway routing luôn gắn mỗi Session vào đúng backend owner; không đặt logic Session vào server/ hoặc Host; các API còn thiếu và multiuser phải ghi blocker thực tế.
- Test bằng child fixtures riêng và build backend thật khi sẵn có.

## Slice 4C — prime integration/acceptance

- Xác thực backend build từ **một nguồn** trong `backend/`, không còn copy nguồn logic; plugin/UI chỉ thin adapter.
- Test compatibility HTTP/SSE native, client paging/send/intervention & control, worker DB, reopen SQLite, multi-device event visibility, event ordering. Không tuyên bố 4-hop replay production nếu Backend SSE chưa có sequence.
- Build/typecheck/lint/strict source boundary; đánh dấu từng mục PASS/FAIL riêng; tất cả tác vụ dở dang phải được lưu tại kế hoạch, không bỏ test hay sửa rule để qua.

## Rủi ro gốc cần xử lý, không suy đoán đã xong

- Nhiều test/plugin nội bộ đang import **đường dẫn vật lý cũ** từ `package/chat-workspace/src/backend/*`.
- Một số file backend phụ thuộc config/font/paging contracts, manager_conversation nằm cùng package cũ; phải đổi thành public contract hoặc chuyển cùng owner.
- Executable hiện yêu cầu **Electron Node** (`ELECTRON_RUN_AS_NODE`), native runtime config và worker artifact; server không được tùy ý thay thành Node.js thuần khi chưa kiểm tương thích.
- Backend HTTP SSE hiện `data:`, chưa có Gateway-issued/backend-issued event sequence durable; chuyển thư mục **không** giải quyết gap/replay/ACK, cần lát cắt riêng.
- Multiuser đồng thời chia DB hiện chưa có tenant isolation đã chứng minh; không cho phép public shared multiuser trước auth/fencing/DB owner proofs.
- `host.public.ts` hiện có `primaryViewId` dùng chung cho owner backend; một lệnh `open` có `secondary:false` có thể giải phóng primary view trước đó. Khi nhiều client cùng dùng backend, server/Gateway phải cung cấp view identity đã xác thực theo thiết bị (hoặc dùng secondary views riêng) và kiểm chứng hai client không đóng view của nhau. Không tin `viewId` tự khai là user identity.
- HTTP backend bearer path chỉ được sở hữu **nội bộ bởi server**; không công bố trực tiếp URL backend cho client, không cho một client truy cập quyền toàn bộ conversation bằng token nội bộ dùng chung. Gateway phải định tuyến per-user/per-conversation/per-device, khóa cross-tenant và gửi thông báo Authoritative Backend → Gateway → đúng client.

## Kết quả đã kiểm bằng máy — migration 4A/4B

- **4A source được chuyển thực:** 55 file backend TypeScript sang `backend/src/backend` (ngoại trừ catalog test đưa sang `backend/tests`); runtime, HTTP/SSE, contracts, worker, prompt sang `backend/src`. `backend/package.json` `@hh/chat-workspace-backend` và `backend/scripts/build.mjs` tạo artifact chính `backend/dist/main.mjs`. Package UI cũ chỉ còn facade public compatibility; script build plugin gọi builder chính và copy artifact tương thích. Không copy nguồn logic cho Host.
- **Đã chạy PASS:** `npm --prefix backend run typecheck`, `npm --prefix backend test` **20/20** với **Node 24** (14 catalog + 5 relocation/runtime/bundle/paging và 1 kiểm tra worker DB thật), `node backend/scripts/build.mjs` và `node plugins/chat-workspace/scripts/build-backend.mjs`; `npm --prefix package/chat-workspace run typecheck`; kiểm thử Electron Node native thật `node --test host/desktop/test/workspace-electron-node.test.mjs` **2/2 PASS**: descriptor backend, bootstrap, open, SQLite worker qua native Job owner.
- **4B process manager đã chạy thực:** `server/src/backend_process.public.ts` chỉ spawn executable `backend/dist/main.mjs` từ trusted config bằng Electron Node + native Job owner, xác minh token path nội bộ, lấy API URL qua `workspace_ready`, đóng tất cả sibling backend khi một backend chết, không restart/failover. `server/runner` sử dụng URL thật thay cho static API khi có `spawn`.
- **Đã chạy PASS server:** `npm --prefix server test` **33/33**, gồm test spawn **canonical backend root thật** từ server và native SQLite + 2-child crash/no-orphan, HTTP commands, receipt/admission, Stop priority. TypeScript server typecheck PASS. Strict source gate đã trở lại **0 vi phạm** sau chỉnh đúng dependency/role.
- **Giới hạn nghiệm thu:** 20 test `backend/tests` và Electron Node 2/2 **không tương đương** toàn bộ bộ regression Bun/React; một lần chạy các test cũ bằng Bun 1.3.14 ghi nhận lỗi `node:sqlite` không có trong môi trường Bun, kiểm tra regex MCP cũ và thiếu file plugin GitHub. Không quy các lỗi này cho migration hoặc coi là PASS khi chưa xác minh baseline. Chưa có full Gateway API/Backend→Gateway SSE sequence, chưa triển khai đa user/thiết bị end-to-end hoặc chuyển Host Desktop thành thin client.
- **Legacy test paths đã sửa:** `package/chat-workspace/tests/custom-fonts-routes.test.ts`, `server-remote.test.ts` và `typescript-workers.test.ts` trỏ đúng sang `backend/src`; chạy bằng preload cũ **4/4 PASS** (75 assertions), bao gồm HTTP token/origin, SSE remote restrictions và Node DB worker. Full `npm --prefix package/chat-workspace test` **đã chạy lại sau sửa**: **210 PASS / 19 FAIL, 14 module-load errors** (Bun 1.3.14 không hỗ trợ `node:sqlite`, snapshot UI khác hiện trạng). Bài worker khi chạy trong full Bun suite dùng `process.execPath` là Bun, nên Node SQLite import fail, trong khi targeted/môi trường Node smoke PASS. **Không tuyên bố full legacy suite PASS** và không sửa UI vượt phạm vi backend migration.

## Cập nhật backend test runtime (2026-11-19)

Backend không còn chạy Bun tests hoặc phụ thuộc `@types/bun`. **Tất cả 20/20 test backend chạy bằng Node 24**: các test catalog TypeScript được esbuild biên dịch sang ESM và dùng `node:test`; bài worker/runtime vẫn dùng native Node runner. Production executable tiếp tục chủ động từ chối Bun và Node thường, chỉ nhận Electron Node. Bộ test UI/legacy nằm ngoài backend vẫn có tình trạng riêng.

**Độ ổn định build trên Windows:** có một lần `npm --prefix backend test` gặp lỗi `UNKNOWN copyfile` ở bước build `package/error_contract`, chạy lại cùng command ngay sau đó **20/20 PASS**. Lỗi transient Windows file copy chưa được phân tích nguyên nhân dứt điểm; không âm thầm khẳng định build luôn ổn định 100%.

## Lát cắt 5A–5C — nguồn event bền vững và Gateway relay (PASS theo phạm vi)

- **5A Backend:** `backend/src/event_journal.shared_leaf.ts` cấp ID `<epoch>.<sequence>`, lưu immutable `bodyJson` và `sha256` trước khi phát SSE, `GET /events-after` chỉ cho loopback tokenized server truy vấn lại 1–512 bản ghi. SSE local hỗ trợ Last-Event-ID, không sửa wire JSON cũ. Source streamId là `chat-workspace`, UUID epoch được giữ qua restart.
- **5B Server:** `server/src/backend_event_relay.public.ts` tiêu thụ source event có sequence liên tiếp, kiểm hash/epoch và ghi source cursor cùng outbox per-client trong một SQLite WAL/FULL transaction. Không forward event global, theo `viewId` chưa xác thực, hoặc khác conversation owner. Client ACK đúng thứ tự và exact hash, duplicate ACK không làm phát lại tác vụ AI.
- **5C Client local API:** server cấu hình tùy chọn `eventRelay.enabled`, catch-up trước khi mở cổng và poll read-only theo `pollMs`, có private `GET /v1/events` và `POST /v1/events/ack`; không công bố backend bearer URL. Ngoại lệ fatal làm server fail-close và dừng backend, không tự restart/failover.
- **Đã chạy máy:** `npm --prefix backend test` **27/27 PASS**, `npm --prefix server test` **49/49 PASS** (có test thực sự đọc backend Electron Node và kiểm replay/ACK), `npm --prefix package/harness-gateway test` **44/44 PASS**, source-boundary gate **0 vi phạm trên 1.698 file / 5.635 cạnh**, TypeScript build PASS.
- **Chưa xong:** Gateway full Send/draft/history, public OAuth/device sessions, authenticated per-device `viewId`, server→UI live SSE, client SDK apply+ACK end-to-end, journal GC/snapshot và cross-DB Native Session ↔ Backend event atomicity. Bằng chứng này **không** thay thế toàn bộ regression UI đang đỏ.


