# Gateway-owned durable Codex cache state

## Contract thực hiện

Không sửa Session, Chat Workspace hay transcript DB. Conversation ID đi qua trusted localhost URL/header hiện có cũng là session affinity identity. Gateway tự đọc Database root từ `configs/conversation.toml` (hoặc explicit `CODEX_GATEWAY_DATABASE_ROOT`) và tìm đúng thư mục hiện có:

```text
D:/hhdatabase/<project>/<conversation-id>/codex-cache.sqlite
```

Không hardcode D:/hhdatabase trong implementation. Không suy ra project từ cwd; ID missing/ambiguous/unsafe là lỗi, không ghi nhầm hội thoại. Gateway không đọc transcript SQLite hay project registry. Những request standalone không có trusted conversation ID không được tạo folder giả.

## Dữ liệu lưu

- stable identity, prompt_cache_key, model, static-prefix fingerprint;
- full provider wire-copy request trước khi model request được gửi;
- __oailb/__cflb routing pins theo owner + secure endpoint và expiry tuyệt đối;
- visible user-turn SHA-256 + server-issued routing token;
- completed full request/native output snapshot, bao gồm opaque provider fields.

Snapshot completed được lưu đồng bộ trước delivery completed về local. Không lưu OAuth bearer token/auth cookie vào file này. AES-256-GCM mã hóa từng revision, key dẫn xuất từ local API key sẵn có, AAD ràng buộc version + auth owner + conversation ID. Owner được hash ở index SQLite. File cần backup cùng local key; thay/rotate key không tự migrate hoặc reset cache state, mà fail closed.

`cache_state.mts` sở hữu storage primitive riêng của plugin, `gateway.mts` compose persistence + affinity + transport. `routing_affinity.mts` nhận optional explicit store, hydrate khi cần; `websocket.mts` khôi phục token đúng turn và lưu completion. Không đưa policy xuống lib generic hoặc nhập implementation Session.

## Crash consistency / không reset âm thầm

SQLite rollback journal + `synchronous=FULL` + `BEGIN IMMEDIATE` và append-only revisions. Không DELETE/REPLACE/TRUNCATE/VACUUM/reset trong lifecycle. Patch mới merge state đã commit của account đó; failures không ghi empty completed snapshot. Cập nhật giống hệt state hiện tại không thêm bản trùng. Token metadata không thay đổi không ghi mỗi text delta. Index owner/revision hỗ trợ lookup latest.

Stop/cancel/hot reload chỉ clear RAM; disk revisions không bị xóa. Khởi động lại đọc revision đã commit. Transaction đang dở khi process chết được SQLite rollback, không xóa bản trước. Lỗi quyền/disk-full/wrong key/corruption được normalize HHError, không đổi sang success hoặc memory-only fallback. Nếu persistence fail trong handshake callback, lỗi được reject về request thay vì throw unhandled từ EventEmitter; busy/socket được giải phóng.

Cookie expiry/revocation hoặc turn/account mới chỉ thay tính hợp lệ khi replay; các revision cũ vẫn lưu trên đĩa. Giữ dữ liệu không có nghĩa được replay cookie hết hạn hay token sai turn. Socket cũ không thể serialize; completed response ID được lưu làm evidence nhưng không dùng làm predecessor ở connection khác. Process mới thiết lập baseline qua full replay/prewarm bằng history của caller, không sửa transcript hay tự ghép output bị mất.

Không thể cam kết chống ổ đĩa hỏng vật lý, người dùng xóa file/key hoặc backend evict cache. Invariant kiểm soát được: các lifecycle/error path không chủ động xóa state đã commit, không đổi identity/prefix chỉ vì crash, không giả thành cold start khi file unreadable.

## Kiểm chứng đã chạy

`tests/cache-state.test.mjs` thêm 8 tests:

1. Routing pins hydrate từ store mới, clear RAM/stop không mất disk; expiry gốc không kéo dài.
2. Process độc lập save rồi `process.exit(37)` vẫn đọc lại state; không có token plaintext trong file.
3. Completed snapshot còn sau patch metadata mới/khác account; revision cũ retained.
4. Sai key/corrupt SQLite fail closed, không overwrite/reset file gốc.
5. SQLite trigger giả lỗi ghi: save fail nhưng state trước nguyên vẹn.
6. Missing/ambiguous/traversal ID bị từ chối, không đoán project.
7. **Real gateway child process bị SIGKILL**, không gọi stop/finally; child mới phục hồi pin/token từ đúng folder, giữ input/cache key, chỉ tiếp từ warmup mới, không response ID socket chết.
8. Process chết khi SQLite transaction chưa COMMIT: prior synchronized revision phục hồi, uncommitted row không tồn tại.

Tests dùng database fixtures bên trong `.verify-codex-durable/` của workspace, mock OAuth và local WS server; chỉ kill process do test tạo. Không ghi Database thật, không đọc credential thật hay gọi model có phí.

Kết quả:

- Provider/cache/durable suites + endpoint contract: **95 pass / 0 fail**.
- Toàn plugin: **131 pass / 2 fail / 133 tests**; hai lỗi tồn tại từ trước (capability-map thiếu expected uninstall, panel duplicate-open/output validation). Không sửa/disable chúng.
- Plugin build: PASS, 25 modules emitted; typecheck PASS.
- `verify:quick`: **10/10 pass**.
- `verify:semantic`: **28/32 checks pass**. Missing MCP schema, Electron process disconnect, credential CLI system_error, TUI fixture EUNKNOWN vẫn tồn tại; lần này CLI còn timeout 5s ở standalone TUI bootstrap probe. Không thay checker/baseline.

Chưa hot-deploy bản durable-state này, chưa đo cached_tokens backend thật. Các tuyên bố trong báo cáo crash trước rằng pin chỉ ở RAM đã được thay thế bởi implementation durable hiện tại. Không cần sửa/rebuild native Session hoặc Chat Workspace để dùng persistence.
