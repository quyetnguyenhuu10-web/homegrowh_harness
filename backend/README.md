# Root Backend

Root chạy từ cấu hình của chính nó, giữ Native Session và SQLite hội thoại.
Chat là một client HTTP độc lập. Chat giữ renderer, repository, model catalog,
quyền thực thi, MCP, font và Undo trên máy người dùng.

## Session Commit Journal thuộc Root

Root sở hữu `src/backend/session_commit_journal.ts`, codec tại
`src/backend/session_journal_codec.shared_leaf.ts` và contract
`src/backend/session_commit_journal.contract.ts`. Root cung cấp port
`rootSessionJournal` cho `@hh/root-session-persistence` do Root tạo. File receipts được ghi
trong `<root-conversation-directory>/.pending-session-commits/` và được
`fsync` rồi publish trước SQLite commit; chỉ xóa sau commit ACK. Root khôi phục
các receipt còn lại theo thứ tự hoàn tất Session và giữ nguyên file hỏng để
điều tra, không tự đoán Session đã commit.

Chat chỉ sử dụng `@hh/tool-presentation-dispatcher`, không được cấp
Journal port hoặc đường dẫn local Journal; mọi checkpoint/flush/recover bên Chat
không được phép tạo, đọc, xóa receipt hay commit batch. Tên/format file cũ ở
Root không thay đổi, cho phép khôi phục các receipt đã tồn tại qua nâng cấp.

## Khởi chạy

Build bằng `npm --prefix backend run build`, sau đó chạy
`npm --prefix backend start`. Root mặc định lắng nghe
`http://127.0.0.1:8080`; có thể dùng `HH_ROOT_API_PORT` để đổi cổng.
Trên loopback không cần đặt token hoặc biến môi trường bật API. Truy cập
ngoài loopback chỉ được phép khi có HTTPS và bearer credential đã cấp
riêng; thiếu xác thực thì Root từ chối khởi động listener từ xa.
**Giới hạn bảo mật:** Loopback không xác thực danh tính từng tiến trình;
các tiến trình khác trên cùng máy vẫn có thể gọi API. Không dùng chế độ
không token trên máy chia sẻ với người dùng hoặc tiến trình không tin cậy.
`HH_ROOT_PROVIDER_ORIGINS` chỉ định các origin provider được phép.

Cấu hình, Native executable và SQLite lấy từ bộ cài Root. Có thể chỉ định
`HH_ROOT_NATIVE_CONFIG`, `HH_ROOT_PROTOCOL_PATH` và `HH_ROOT_DATABASE`
khi chạy với vị trí lưu trữ riêng. Chat kết nối trực tiếp tới Root qua
`--root-url http://127.0.0.1:8080` mà không cần bearer token trên loopback.

## Endpoint

- `GET /v1/conversations` và `POST /v1/conversations` đọc hoặc tạo hội thoại.
  Các thao tác title, history và delete dùng endpoint riêng của hội thoại.
- `POST /v1/session/send` nhận nội dung Send và cấu hình model đã chọn.
  `POST /v1/session/control` và `POST /v1/session/input` điều khiển Session
  theo đúng định danh Send.
- `GET /session-events` gửi EventPort, yêu cầu tool và chứng cứ Native kết
  thúc. Chat xử lý quyền trong executor cục bộ. `POST /v1/tool/result` và
  `POST /v1/tool/progress` chuyển kết quả và tiến trình của tool vào Root.
- Root lưu transcript và feedback. Các endpoint ảnh, terminal và bản sao SQLite
  phục vụ dữ liệu hội thoại theo định danh mà client có quyền truy cập.

Chat Backend khởi chạy qua
`node plugins/chat-workspace/scripts/start-backend.mjs --root-url http://127.0.0.1:8080`.
HTTP và SSE giữa Chat và Root đi trực tiếp qua địa chỉ này. Chat tự mở
listener cục bộ và ghi `chat_control_ready` chứa URL `/v1/models` để
Desktop kết nối; không cần `HH_CHAT_HOST_GRANT`.
