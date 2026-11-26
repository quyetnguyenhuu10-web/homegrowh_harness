# Kiểm chứng bằng máy: tách Chat Workspace thành package/lib cho Server thống nhất

> **Đã được thay thế (2026-11-25):** Web PC và Mobile hiện dùng chung Workspace Backend Rust qua HTTP/SSE. Hai package backend fork trong hồ sơ này đã bị loại bỏ; các lệnh và kết quả bên dưới chỉ mô tả kiến trúc lịch sử.

**Ngày kiểm chứng:** 2026-11-19  
**Môi trường:** Windows, Node.js `v24.19.0`, Bun `1.3.14`  
**Trạng thái:** **Chứng minh được ranh giới core/backend và HTTP transport; chưa chứng minh toàn bộ Gateway production.**

> **Hồ sơ lịch sử (2026-11-19).** Script `scripts/verification/prove_chat_workspace_split.mjs`
> đã nghỉ hưu khi Root độc lập được port lên `feat/root-independent-sandbox-next`.
> Script trước đây build Host/Workspace nằm sai ownership trong `backend/src` và
> không còn đại diện kiến trúc hiện tại. Bằng chứng thực thi mới là
> `npm --prefix backend test` (Root HTTP/native/SQLite) cùng
> `node --test package/chat-workspace/tests/split-host.node.mjs` (ranh giới
> Root/Chat). Xem `backend/ROOT_ISOLATION.md` cho quy trình setup độc lập.

Tài liệu này bổ sung các quyết định thiết kế trong
[`SERVER_ARCHITECTURE_MODELS.md`](SERVER_ARCHITECTURE_MODELS.md),
[`LOAD_BALANCING.md`](LOAD_BALANCING.md) và
[`USER_CONVERSATION_STORAGE.md`](USER_CONVERSATION_STORAGE.md).

## 1. Phương pháp: chứng minh bằng mã đang chạy

Chạy tại gốc `D:\homegrowh_harness`:

```powershell
node backend/scripts/setup.mjs
npm --prefix backend test
node --test package/chat-workspace/tests/split-host.node.mjs
node scripts/architecture/check_source_boundaries.mjs
npm --prefix package/chat-workspace run typecheck
npm --prefix package/chat-workspace-web run build
npm --prefix package/chat-workspace-web run typecheck
npm --prefix host/web_pc test
npm --prefix lib/device-pairing-qr test
```

Script đầu tiên **không sửa các module production** và không dùng source fork
`package/chat-workspace-web`. Nó lấy source gốc của Chat Workspace và:

1. Build **hai artifact ESM độc lập** bằng esbuild, `core.mjs` (backend owner + config + Conversation Store) và `transport.mjs` (HTTP/SSE), cho Node.js 24, không cần tiến trình Electron.
2. Import hai artifact độc lập rồi ghép qua hai port có sẵn: `request()` và `emit()`.
3. Tạo backend nghiệp vụ thật (`createDesktopHost`), SQLite/Conversation Store thật, cấu hình và repository tạm. **Chỉ capability Session native/model provider là test double xác định**, để kiểm tra số lần start mà không gọi model thật.
4. Mở ba kết nối HTTP/SSE riêng đại diện Desktop/Web PC/Mobile, ba `viewId` cho cùng hội thoại; gọi `send` **một lần**, kiểm tra ba render patch, ba `resync`, và đóng một view.
5. Tạo **backend thứ hai** với DB root riêng, mở HTTP Server thứ hai, xác nhận owner ID khác và từ chối mở hội thoại thuộc backend đầu tiên.
6. Tự kiểm tra giới hạn `primaryViewId`: mở primary view thứ hai, xác nhận primary đầu không còn resync được.
7. Dọn artifact/DB tạm sau khi kết thúc. Không đọc/sửa database người dùng.

### Kết quả đã chạy

| Kiểm tra | Kết quả | Ý nghĩa chính xác |
| --- | --- | --- |
| Node24 build riêng backend + HTTP module từ **canonical source** | **PASS** | Hai phần này có thể build/import độc lập mà không chạy Electron |
| Cùng backend: 3 SSE client / 3 `viewId` | **PASS** | Các client có thể chia sẻ một event owner |
| Một `send`, ba render patch | **PASS** | Một lần admission và **một lần** gọi `start_request` test double; không tạo ba Session cho ba view |
| Ba `resync` cùng Send ID | **PASS** | Snapshot lấy từ một backend owner; ba cursor/view riêng |
| Đóng view Mobile, Web vẫn hoạt động | **PASS** | View lifecycle có thể tách khỏi Session lifecycle |
| Hai backend độc lập với hai DB root | **PASS** | Hai bộ owner/SQLite khác nhau; backend B từ chối ID conversation của backend A |
| Nhiều primary view ngang hàng | **GAP xác nhận** | Primary thứ hai thay primary thứ nhất vì `primaryViewId` chỉ có một giá trị toàn cục |
| Architecture source gate | **PASS** | 1.674 files, 62 owners, 5.607 edges, **0 violations**, 1 exception đã phê duyệt |
| Chat Workspace TypeScript | **PASS** | Không có lỗi TS trong phạm vi package |
| Web backend Node-only build và typecheck | **PASS** | Bản Web fork chứng minh đường chạy Node hiện có; không đồng nghĩa đã hợp nhất fork |
| Web PC Host tests | **PASS: 2/2** | Có bài thử client Web/Mobile gọi backend thật qua RPC |
| QR pairing library build + decoder tests | **PASS: 2/2** | Library trả về bit QR được decoder độc lập giải mã đúng; chưa là phiên ghép nối hoàn chỉnh |

**Cảnh báo về test runner:** `bun test` trên một số bài kiểm tra tích hợp backend dùng `node:sqlite` báo `No such built-in module: node:sqlite`. Đây là khác biệt runtime Bun/Node, **không phải test PASS**. Bài proof mới chạy trên Node24, có tạo/đọc SQLite thật; không dùng kết quả fail dưới Bun để kết luận module không tách được.

## 2. Ranh giới đã chứng minh tách được

```text
host/desktop     host/web_pc     host/web-mobile
       \             |              /
         Public Gateway (chưa triển khai)
           | Auth + Owner Routing + SSE Relay
           v
      Internal HTTP transport                 <-- package có thể tách
           | request / emit
           v
      Chat Workspace Backend Owner           <-- package có thể tách
           | composition / explicit ports
           +--> lib/conversation-store        [đã có]
           +--> lib/session-runtime-v2        [đã có]
           +--> lib/message_hub               [đã có]
           +--> lib/mcp-workspace             [đã có]
           +--> Các SDK/event/viewport hiện có

Gateway sẽ gọi:
           +--> lib/device-pairing-qr          [đã có]
           +--> Identity/Auth Session Store  [chưa có]
           +--> Owner Registry/Scheduler     [chưa có]
```

**Vì sao có thể tách:**

- `package/chat-workspace/src/server.public.ts` chỉ cung cấp HTTP interface. Ở composition chính,
  `openChatWorkspaceServer(assets, request => host.request(request), ...)` nhận callback thực thi nghiệp vụ;
  chiều phát event ngược lại đi qua `server.emit(event)`. Không cần import backend business vào HTTP module.
- `package/chat-workspace/src/backend/host.public.ts` sở hữu `createDesktopHost` và ánh xạ tĩnh các capability
  (`database.events`, `session.runtime`, `session.model`) thông qua registry. Nó không cần tự quản lý Electron window.
- Conversation Store, Session Runtime, Event Dispatcher, Paging, QR bits, Client SDK đã tồn tại dưới những owner riêng.
- Architecture gate hiện cho phép tách các *package* composition mà không buộc các *lib* phụ thuộc nhau.

**Ranh giới machine proof:** đã build/load hai module độc lập *từ source* và chạy qua port. Chưa chuyển file vật lý thành hai package production mới, chưa có launcher/service supervisor production độc lập Electron.

## 3. Phân chia package/lib đề xuất, không nhân bản code

| Owner | Trạng thái | Quyền sở hữu |
| --- | --- | --- |
| `lib/conversation-store` | **Giữ nguyên** | Ghi/đọc SQLite của conversation owner |
| `lib/session-runtime-v2` | **Giữ nguyên** | Giao diện thao tác Session/model runtime |
| `lib/message_hub`, `lib/mcp-workspace`, `lib/parse-token`, `lib/tool-status` | **Giữ nguyên** | Các capability tĩnh hiện có |
| `lib/device-pairing-qr` | **Đã có và đã test** | Sinh challenge và bit matrix QR; không lưu phiên, không cấp token |
| `lib/sequence-replay` | **Đã tạo và test (lát cắt 1)** | Pure sender/receiver cho cả bốn hop; canonical body/hash, gap/mismatch, ACK, replay trong RAM; đã có journal độc lập nhưng chưa ghép adapter Gateway production |
| `lib/sequence-journal` | **Đã tạo và test (lát cắt 1.5)** | Durable SQLite journal độc lập cho 4 hop: outgoing/ACK, incoming staged/processing/settled, replay/receipt, crash unresolved; chưa nối Gateway/Backend production |
| `lib/priority-transport` | **Đã tạo và test (lát cắt 2A)** | Scheduler P0 Stop > P1 intervention > P2 Pause > P3 Start cho đủ 4 hop; độc lập HTTP/SQLite/native; 16/16 tests, 5.120 stress messages, không bypass sequence trong lane |
| `package/chat-workspace-core` (tên đề xuất) | **Tách từ backend hiện có** | Xử lý các user trong giới hạn `max_users` cấu hình; Session đã nhận do backend đó quản lý đến finalization, hội thoại/DB/event/paging/resync |
| `package/chat-workspace-http` (tên đề xuất) | **Tách từ server hiện có** | HTTP JSON `/api`, SSE `/events`, upload/assets; gọi core qua port |
| `package/harness-gateway` | **Đã có composition 2B/2D/2E/2F/2G, chưa có server public** | Application ghép `sequence-replay` + `sequence-journal` + `priority-transport`; priority runtime 4 hop Stop/Intervention/Pause; HTTP BackendPort `edit_draft/pause/cancel`; max_users owner registry **in-memory**; definitive rejected HHError/unknown receipt. Chưa có public HTTPS/Auth/ACL, Gateway queue durable admission, owner durable/fencing, backend native SSE sequence/replay hay UI production; chưa phải Gateway V1 hoàn chỉnh |
| `package/harness-identity` (tên đề xuất) | **Cần xây** | `user_id` bền vững, pairing approval, access/refresh token, device session và revocation |
| `package/harness-owner-routing` (tên đề xuất) | **Cần xây** | Backend registry, `max_users`/active user leases, admission atomically, Session owner routing/fencing; không ghim user cố định |
| `package/chat-client`, `package/chat-ui-react` | **Giữ nguyên** | Trạng thái client, composer, UI; không sở hữu Session/SQLite |
| `host/desktop`, `host/web_pc`, `host/web-mobile` | **Giữ vai trò client** | UI và các khả năng nền tảng riêng; cùng API công khai |

Không tạo một package riêng cho từng client để fork backend. Không chuyển trách nhiệm quản lý extension/plugin UI vào Chat Workspace. Các package ứng dụng **compose** library qua Public API; nếu tách một thuật toán thuần thành `lib` mới thì phải giữ quy tắc **library không phụ thuộc library**.

## 4. Các khoảng trống bắt buộc giải quyết trước production

1. **Primary view hiện toàn cục:** `package/chat-workspace/src/backend/host.public.ts` dùng `let primaryViewId`; cần primary theo `client_id` hoặc `device_session_id`. `composerSnapshots` hiện theo `conversationId`, phải tách snapshot/ownership theo Send hoặc view chính xác để client không ghi đè lựa chọn của nhau.
2. **Cấu hình multi-user theo backend chưa có trong production:** `createDesktopHost(config, ...)` hiện gắn một `databaseRoot` vào instance, chưa có `max_users`, user isolation/DB lease đầy đủ ở API. V1 **phải** cho phép mỗi backend giữ số user đồng thời theo `capacity.max_users`, không ghim user cố định; proof hai DB root chỉ chứng minh phân tách được, **chưa** chứng minh multi-user trên một instance.
3. **Gateway/Auth chưa được thực thi:** chưa có user identity bền vững, OIDC/PKCE, Refresh Token Rotation, ACL user/conversation, phiên thiết bị hay pairing approval. QR generator chỉ là một primitive.
4. **SSE tại backend broadcast chung:** `server.shared_leaf.ts` phát tới mọi socket, chưa có contract sequence/replay đồng nhất **bốn chiều**. Gateway và Backend phải có log/ACK/cursor riêng cho từng hop, Backend phải đánh số event **trước** khi gửi Gateway, Gateway lọc user/conversation trước khi phát cho App. V1 contract + ma trận edge case trong [GATEWAY_SEQUENCE_REPLAY.md](GATEWAY_SEQUENCE_REPLAY.md) **chưa được proof thực thi xác nhận**.
5. **Session affinity và load balancing chưa có:** cần Session Owner Registry, `max_users` có thể cấu hình, admission/lease nguyên tử, health, fencing generation; không được chuyển một Session đang chạy sang node khác chỉ vì backend rảnh hơn. Session mới sau finalization có thể chọn backend khác.
6. **Launcher chưa production-independent:** bản Desktop `plugins/chat-workspace/dist/backend/main.mjs` yêu cầu Electron Node và Job Owner đóng cùng Host; bài proof chỉ xác minh core code chạy Node. Cần launcher/supervisor riêng cho Server và cho Desktop attach/detach.
7. **Bản fork Web đang trùng mã:** `package/chat-workspace-web` không được giữ thành backend thứ hai lâu dài; cần chuyển khác biệt transport/launcher về package chung sau khi có test tương đương.
8. **DB per-user:** bước ít thay đổi là `databaseRoot` riêng theo user, bên trong vẫn `conversation.db` theo hội thoại. Nếu bắt buộc **một file SQLite/user**, cần refactor/migration storage khác, chưa được proof xác nhận.
9. **Chưa thử provider thật/failover:** proof Session native bằng test double; chưa chạy end-to-end với LLM, network interruption nhiều thiết bị thật, restart Gateway, backend crash, replay/idempotency và backup/restore.

## 5. Trình tự tách có thể kiểm chứng từng bước

1. Xuất một `ChatWorkspaceCore` Public contract theo `create/request/subscribe/close`; giữ nguyên các owner Session/DB hiện có. Tách transport thành package riêng, dùng bài proof làm regression test; không thay API/DB trước.
2. Thay desktop-only bootstrap bằng Server supervisor Node (loopback/private), giữ quyền đóng riêng của Server. Desktop attach thay vì tự spawn một backend dùng riêng.
3. Sửa client-scoped `primaryViewId`, composer snapshot, subscription/view ownership và khả năng kết nối lại; chạy test với **ba primary client**, không chỉ một primary + hai secondary như proof hiện tại.
4. Thêm Gateway public và Auth/Pairing + Session Store. Test cross-user denial với token thật, không chỉ với hai `databaseRoot` khác nhau.
5. Thêm Session owner routing/health/load, `max_users` của từng backend, đồng bộ SSE/resync và lease/fencing an toàn với DB user. Test giới hạn user đồng thời, tăng ngưỡng bằng TOML, Session pin từ đầu đến cuối, Session kế tiếp có thể ở backend khác, overload/fail-fast, idempotency và DB isolation.
6. Sau khi mọi test và gate PASS, chuyển Desktop/Web PC/Mobile về dùng một endpoint; loại bỏ fork backend Web mà không thay Session Runtime hay format lịch sử.

**Kết luận:** Máy đã chứng minh rằng **core backend và HTTP transport của Chat Workspace có thể thành các package build độc lập, dùng lại lib hiện có, và một backend có thể phục vụ ba view đồng thời mà không nhân ba Send**. Máy cũng đã chứng minh khả năng chạy hai owner/SQLite root độc lập. **Mô hình Gateway đa user và cân tải vẫn cần các package điều phối và kiểm thử bảo mật/ownership riêng**; không được tuyên bố đã hoàn thành dựa trên proof này.
