# Chat Workspace — Hợp đồng Renderer ↔ Backend

> Tài liệu bất biến kiến trúc. Khi refactor đường giao tiếp, RAM, paging hoặc Session, phải giữ các quy tắc dưới đây; không được thay thế bằng suy đoán theo UI.

## 1. Vì sao tách Renderer khỏi Backend?

- **Dễ đọc và bảo trì:** Renderer chỉ đảm nhiệm tương tác, bố cục và hiển thị. Nếu nhồi Session, database, tool và điều phối event vào đây, mã render sẽ phình lớn, lẫn trách nhiệm và rất khó sửa an toàn.
- **Cô lập sự cố:** Agent/tool loop thuộc tiến trình Backend riêng. Renderer treo, mất focus, reload hoặc lỗi render **không được là tín hiệu hủy Session**. Backend tiếp tục xử lý khi chính tiến trình Backend và native runtime còn hoạt động; UI khôi phục bằng cơ chế đồng bộ.
- **Một nơi quyết định:** Backend sở hữu trạng thái nghiệp vụ, thứ tự row và vòng đời Session; Renderer không tranh quyền sở hữu dữ liệu.

## 2. Tuyến giao tiếp bắt buộc

```text
Renderer (mỗi viewport có một buffer cửa sổ hiển thị)
    │ yêu cầu có định danh, qua request buffer/transport
    ▼
HTTP POST /api  ──►  Chat Workspace Backend  ──► Session / Tool / Row RAM / DB
    ▲                       │
    └──── SSE /events ◄─────┘ (event render, activity, status...)

Electron IPC: chỉ dành cho chức năng Host (cửa sổ, layout, clipboard,
extension...), không phải đường tắt để đọc hoặc sửa dữ liệu Session.
```

**Bất biến:** UI chỉ xin dữ liệu hoặc gửi lệnh nghiệp vụ qua **buffer request/transport đã định nghĩa**. UI không tự đọc DB, không truy cập Session/worker/row RAM, không gọi thẳng thư viện Backend và không tự tạo đường giao tiếp song song. Backend kiểm tra quyền, định tuyến và trả kết quả/event theo một hợp đồng chung. Upload/preview ảnh dùng endpoint asset do Backend sở hữu, không phải ngoại lệ cho phép truy cập dữ liệu tùy ý.

UI được phép giữ **bản nháp/optimistic row** và buffer hiển thị tạm thời để phản hồi nhanh, nhưng đó không phải trạng thái nghiệp vụ có thẩm quyền; Backend xác nhận bằng ID ổn định.

## 3. Bất biến RAM và vòng đời

1. **Một chủ sở hữu timeline:** Backend định tuyến mỗi hội thoại đến một trong **4 `worker_threads`**. Worker sở hữu dữ liệu row và thứ tự của hội thoại; tầng router chỉ giữ ánh xạ owner → worker và metadata vòng đời tối thiểu, không tạo bản sao timeline.
2. **Hai vai trò, một thứ tự:** `Row RAM` có thể được bổ sung từ trang DB; `Active Session RAM` lấy từ RAM của Session đang hoạt động. Cả hai được quản lý qua cùng một bộ định tuyến/thứ tự row, không ghép hai danh sách độc lập rồi làm đảo thứ tự.
3. **Active không bị thay thế:** Khi Session còn active, không unmount/xóa dữ liệu sở hữu Session, không lấy DB để dựng lại hay ghi đè row active. Đổi hội thoại, cuộn, trim DOM, mất SSE hoặc DB chậm không thay đổi quyền sở hữu này.
4. **Bàn giao có căn cứ:** Chỉ sau **tín hiệu kết thúc native được xác nhận** mới bàn giao quyền quản lý row từ Session active sang Row RAM. Tool result, HTTP response, DB commit/ACK hoặc timeout không tự chứng minh Session đã kết thúc.
5. **ID và thứ tự ổn định:** Cập nhật row theo ID tại vị trí hiện có; event cũ và trang DB đến muộn không được ghi đè bản RAM mới hơn, tạo row trùng hoặc đẩy tool cũ xuống dưới reply mới.

## 4. Paging, đồng bộ và khả năng phục hồi

- Mỗi viewport của Renderer chỉ giữ **một buffer cửa sổ hiển thị**; các tab sidebar có `viewId` và cursor độc lập, dùng chung timeline theo hội thoại ở Backend. `append/update/prepend/trim` là thay đổi cửa sổ, **không phải thao tác xóa dữ liệu Backend**. Paging xin Backend định tuyến dữ liệu từ RAM hoặc DB theo trạng thái sở hữu.
- SSE là kênh đẩy sự kiện, **không có bảo đảm replay/ACK từng event**. Khi mất focus, ngắt kết nối hoặc cần bắt kịp, UI gửi `resync`; Backend trả snapshot có thẩm quyền. Event mới đến trong lúc đọc snapshot không được bị snapshot cũ ghi đè.
- Mọi response/event phải được so khớp `conversationId`, `viewId`, `sendId`, `requestId` hoặc ID row/command phù hợp. Phản hồi của view cũ không được thay đổi view mới.
- `Cancel` là row vòng đời riêng, có **native command ID**; luôn hiển thị độc lập với nhóm tool và chỉ cập nhật thành công/thất bại theo tín hiệu native. `TerminalRun` có tool result không có nghĩa lệnh PTY đã hoàn tất; chỉ tín hiệu hoàn thành đúng `terminalId`/`commandId` mới chốt trạng thái.
- Lỗi persistence phải báo riêng. DB chậm/lỗi không được chặn event live hoặc ép UI trở về `running`; receipt giao vận, ACK lưu trữ và trạng thái native là ba khái niệm khác nhau.

### Viewport sidebar và đóng tab

Host chỉ sở hữu tab/outlet tổng quát; Chat Workspace compose SDK cho nội dung.
`open.secondary=true` thêm viewport, không đổi primary selection. `release_view`
chỉ giải phóng đăng ký hiển thị/cursor, không cancel Send, đóng Session/terminal,
xóa hội thoại hoặc giải phóng Row RAM. X đóng tab không phải lệnh nghiệp vụ dừng.
Send đã submit vẫn đi tới receipt; recovery/terminal ownership không thuộc mount.
Chi tiết: [Chat sidebar tabs](CHAT_SIDEBAR_TABS.md).

### Tin chờ chưa gửi khi phiên kết thúc

Backend TypeScript giữ FIFO các tin chờ chưa được user xác nhận. Sau native
release, checkpoint và RAM handoff của Send cũ, tin đầu được chuyển thành một
Send user mới qua đường chuẩn, mở Session mới; các tin còn lại tiếp tục chờ và
có thể sửa/xóa trong Send tiếp theo. Không tự gửi lại tin đã vào nhánh xác nhận
native, không dùng receipt/đóng tab làm tín hiệu kết thúc và không khởi động phiên
mới khi ứng dụng shutdown. Model/quyền được đọc lại tại admission, không phát lại
ảnh hoặc permission override của Send trước. Chi tiết và test:
[Queued user next Session](QUEUED_USER_NEXT_SESSION.md).

## 5. Bảo toàn lỗi tại boundary

- HTTP API/upload phải đọc error Result kể cả khi HTTP status không phải 2xx.
  HHError hợp lệ được forward đủ sáu field và toàn bộ cây `causes`.
- `image_send_rejected` giữ `message` cho presentation/consumer cũ và bổ sung
  `error: HHError` bắt buộc. Kết quả Send bị từ chối cũng mang cùng `error`;
  `accepted: false` vẫn là receipt từ chối, không phải Send thành công.
- Callback presenter `onImageError(message, error)` giữ tham số message đầu tiên
  tương thích callback cũ, đồng thời chuyển lỗi đầy đủ cho owner hiển thị chi tiết.
  Không đổi schema HHError, request hoặc lifecycle/permission semantics.

## 6. Quy tắc khi sửa code

Thay đổi `server.public.ts`, `host.public.ts`, `session_row_ram*`, `paging.ts`, `ui/state.ts`, `ui/transport.ts`, `resync_controller.ts` hoặc `protocol.public.ts` phải đối chiếu tài liệu này. Tối thiểu kiểm thử: Send/Cancel sớm, tool result trước/sau output PTY, DB treo, SSE đứt và resync, đổi hội thoại khi Session active, cuộn lịch sử và phản hồi đến sai thứ tự. **Không được sửa lỗi bằng cách để Renderer tự đọc DB, tự đoán `completed`, hoặc tạo thêm buffer nguồn sự thật.**

Nguồn hợp đồng thực thi: `package/chat-workspace/src/`, `package/desktop_protocol/src/protocol.public.ts`; xem thêm [HISTORY_PAGINATION.md](HISTORY_PAGINATION.md) và [CHAT_SCROLL_ANCHOR.md](CHAT_SCROLL_ANCHOR.md).


## 7. Chẩn đoán cấu hình và phần body mới của Session

- Backend ghi đúng một event row `source=chat_workspace`, `type=session_config`
  cho mỗi Send, với `data={version:1, config:...}` và references
  `conversation_id`, `desktop_run_id`, `input_id`. Đây là snapshot cấu hình cuối
  cùng sau model/reasoning/context/permission overrides, trước `open_persistent_runtime`.
  Backend đợi `append_delivery` xác nhận `stored:true`; lỗi DB giữ nguyên HHError,
  giải phóng lease và không bắt đầu native/model. Cancel vẫn ngắt được preflight.
- Đây là ngoại lệ ghi DB **trước model** dành riêng cho diagnostic config; không
  thay đổi RAM/live-event/EOF ownership. Không đưa row này vào EOF batch lần nữa,
  không chiếu nó thành UI row hoặc model message. Opaque `credential_signature`
  được giữ; secret fields, authentication headers và credential trong URL bị redact.
- Native Session V2 phát `request_payload` trước `request_start`, với
  `data={version:1, turn_id, loop_id, delta:true, base:"session_config",
  body:{messages:[...]}}`. `body.messages` là **canonical session-current delta**,
  không phải bản sao toàn bộ HTTP wire body. Không gửi lại model/tools/context
  config hoặc history. Request đầu có delta rỗng vì current đã nằm trong config;
  các Request sau chỉ mang current messages mới (tool calls/results/intervention).
  `turn_id` là cursor Request; không lưu thêm một bản history để tạo diagnostic.
  Compaction/provider responses giữ các event riêng hiện hành.
- Hai diagnostic `request_payload`/`request_payload_failed` không có quyền điều
  khiển Session: lỗi EventPort/encoding/Hub-send chỉ được báo best-effort bằng
  HHError, không retry, không gửi lại body và không làm Session failed. Quy tắc
  này **không** nuốt lỗi HTTP/provider, tool, command hay event nghiệp vụ khác.
