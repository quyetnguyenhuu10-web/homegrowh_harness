# Chat Workspace — Hợp đồng Renderer ↔ Backend

> Tài liệu bất biến kiến trúc. Khi refactor đường giao tiếp, RAM, paging hoặc Session, phải giữ các quy tắc dưới đây; không được thay thế bằng suy đoán theo UI.

## 1. Vì sao tách Renderer khỏi Backend?

- **Dễ đọc và bảo trì:** Renderer chỉ đảm nhiệm tương tác, bố cục và hiển thị. Nếu nhồi Session, database, tool và điều phối event vào đây, mã render sẽ phình lớn, lẫn trách nhiệm và rất khó sửa an toàn.
- **Cô lập sự cố:** Agent/tool loop thuộc tiến trình Backend riêng. Renderer treo, mất focus, reload hoặc lỗi render **không được là tín hiệu hủy Session**. Backend tiếp tục xử lý khi chính tiến trình Backend và native runtime còn hoạt động; UI khôi phục bằng cơ chế đồng bộ.
- **Một nơi quyết định:** Backend sở hữu trạng thái nghiệp vụ, thứ tự row và vòng đời Session; Renderer không tranh quyền sở hữu dữ liệu.

## 2. Tuyến giao tiếp bắt buộc

```text
Renderer (một buffer cửa sổ hiển thị)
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

- Renderer chỉ giữ **một buffer cửa sổ hiển thị**. `append/update/prepend/trim` là thay đổi cửa sổ, **không phải thao tác xóa dữ liệu Backend**. Paging xin Backend định tuyến dữ liệu từ RAM hoặc DB theo trạng thái sở hữu.
- SSE là kênh đẩy sự kiện, **không có bảo đảm replay/ACK từng event**. Khi mất focus, ngắt kết nối hoặc cần bắt kịp, UI gửi `resync`; Backend trả snapshot có thẩm quyền. Event mới đến trong lúc đọc snapshot không được bị snapshot cũ ghi đè.
- Mọi response/event phải được so khớp `conversationId`, `viewId`, `sendId`, `requestId` hoặc ID row/command phù hợp. Phản hồi của view cũ không được thay đổi view mới.
- `Cancel` là row vòng đời riêng, có **native command ID**; luôn hiển thị độc lập với nhóm tool và chỉ cập nhật thành công/thất bại theo tín hiệu native. `TerminalRun` có tool result không có nghĩa lệnh PTY đã hoàn tất; chỉ tín hiệu hoàn thành đúng `terminalId`/`commandId` mới chốt trạng thái.
- Lỗi persistence phải báo riêng. DB chậm/lỗi không được chặn event live hoặc ép UI trở về `running`; receipt giao vận, ACK lưu trữ và trạng thái native là ba khái niệm khác nhau.

## 5. Quy tắc khi sửa code

Thay đổi `server.public.ts`, `host.public.ts`, `session_row_ram*`, `paging.ts`, `ui/state.ts`, `ui/transport.ts`, `resync_controller.ts` hoặc `protocol.public.ts` phải đối chiếu tài liệu này. Tối thiểu kiểm thử: Send/Cancel sớm, tool result trước/sau output PTY, DB treo, SSE đứt và resync, đổi hội thoại khi Session active, cuộn lịch sử và phản hồi đến sai thứ tự. **Không được sửa lỗi bằng cách để Renderer tự đọc DB, tự đoán `completed`, hoặc tạo thêm buffer nguồn sự thật.**

Nguồn hợp đồng thực thi: `package/chat-workspace/src/`, `package/desktop_protocol/src/protocol.public.ts`; xem thêm [HISTORY_PAGINATION.md](HISTORY_PAGINATION.md) và [CHAT_SCROLL_ANCHOR.md](CHAT_SCROLL_ANCHOR.md).
