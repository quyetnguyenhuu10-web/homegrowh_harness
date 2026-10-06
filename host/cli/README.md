# CLI host

Đọc `../../AGENTS.md`, `../../CONTRACT.md` và `../../docs/ERROR_SCHEMA.md` trước
khi thay đổi. CLI dùng public plugin API; các generic primitive đi qua duy nhất
facade `src/support.ts` → `package/host_support/include/host_support.ts`.

## Ranh giới và ownership

`src/runtime.ts` là facade cho UI. `src/orchestration/runtime.ts` sở hữu cấu hình
đã quan sát, draft, error notice, timeline và lease của operation đang chạy.
Thay đổi model/quyền và gửi một lượt dùng cùng lease: acquire trước asynchronous
work, release sau toàn bộ cleanup. Shutdown chuyển sang `closing` trước khi chờ;
operation mới bị từ chối. History read có lease riêng và commit theo boundary
đã đọc, tránh ghi kết quả cũ vào timeline của lượt mới.

`src/domain/` đóng gói API hội thoại, database, Session plugin, projection và
persistence. Mỗi domain giữ dữ liệu/resource của chính nó. Orchestrator gọi các
API đó để compose luồng; domain không quyết định lifecycle của domain khác.
Policy như resident 25 logical items, bước paging 12 items, batching và automatic
tool approval nằm tại host, không nằm trong thư viện generic.

UI chỉ đọc getters và nhận notification qua `subscribe()`, gọi API để thay đổi
dữ liệu. State riêng của UI chỉ gồm palette, focus, trạng thái copy/expand/hover
và geometry của renderer. UI không có bản sao history/live timeline, model,
permission, error data, hoặc các cờ lifecycle của Session.

Node render của live timeline có namespace `live:` riêng. Khi reconcile đưa tin
đã append vào history, việc tháo node live không thể xóa node durable cùng message
identity. Session failure không xóa tin đã ghi; nếu đọc lại history thất bại,
projection đang hiển thị vẫn được giữ và Error gốc được forward.

## Event và cleanup

`orchestration/turn.ts` là caller duy nhất của Session command. Nó đọc
`request_status` khi bắt đầu streaming, sau command hoặc sau notification
`tool_ready`/`request_finished`; `request_failed` giữ nguyên Error gốc. Revision
được ghi trước snapshot để không mất notification trong lúc command đang chạy.
Tool chỉ chạy sau một command `approve_tool` riêng cho head hiện tại.

User message được append trước khi công bố live projection. Identity của item
dựa trên owner của lượt và identity từ event, không dựa trên nội dung message.
Paging đọc đủ owner của segment trước khi commit cửa sổ. Sau turn, pump và writer
được join trước khi thay live projection bằng dữ liệu durable trong database.

`get_session_current` đã trả object `{ provider, model_id, messages }`. Adapter
chuyển nguyên object đó thành `SessionConfig.session_current`; không bọc snapshot
thành một phần tử message. History và các trường reasoning được giữ nguyên.

Cancel dùng AbortSignal và disposer của runtime capability để cắt command đang
blocked, kể cả registration. Worker/runtime/renderer được release đúng một lần.
Persistence failure đánh thức owner ngay; EOF bất thường cũng ngắt command đang
chờ. Cleanup vẫn chạy nếu startup, streaming hoặc ghi database thất bại. Các lỗi
độc lập nằm trong `causes`, không thay thế lỗi ban đầu bằng cleanup error.

`main.tsx` chờ `onDestroy` của renderer sau khi Solid mount, rồi join host cleanup.

## Kiểm tra

Trong `host/cli`: `bun run check` chạy typecheck và bundle main/worker trong RAM;
`bun run test` chạy regression tests của host và `package/host_support`.

Backend/plugin trong checkout hiện khai báo protocol **3** và input
`register_session(config, apply)`, trong khi `CONTRACT.md` mô tả protocol **4**.
Adapter CLI hiện gọi đúng API trong manifest đang có và yêu cầu apply explicit
mỗi lượt; nó không cache hoặc suy ra permission readiness từ một cờ local.
Việc đồng bộ protocol 4 cần cập nhật đồng thời native runtime, SessionConfig,
plugin implementation/manifest và integration tests theo contract.

