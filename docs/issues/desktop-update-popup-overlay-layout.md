# Desktop: bảng kiểm tra cập nhật làm sai lớp hiển thị và để trống hội thoại sau khi đóng

**Trạng thái:** Đã sửa trong mã nguồn — chờ nghiệm thu trên Desktop thực tế (chưa đóng).

**Ngày ghi nhận:** 16/11/2026.

**Phạm vi:** Homegrowth Harness Desktop, cửa sổ kiểm tra cập nhật và các vùng chat hiển thị qua native `WebContentsView`.

## Hiện tượng và thứ tự ảnh đã được người dùng đính chính

1. Nhấn nút **tải/kiểm tra cập nhật** tại cuối thanh biểu tượng trái.
2. **Ảnh 2 — ngay sau khi nhấn icon:** giao diện **đã bị lỗi**: phần hội thoại vẫn hiển thị, nhưng toàn cửa sổ bị phủ tối; **bảng Kiểm tra cập nhật chưa xuất hiện đúng**. Không phải trạng thái mở modal bình thường.
3. Người dùng nhấn **bừa một vị trí khác trên giao diện** (không phải nút `+` cụ thể); lúc đó bảng **Kiểm tra cập nhật** mới xuất hiện.
4. Đóng bảng **Kiểm tra cập nhật**.
5. **Ảnh 1 — sau khi đóng bảng:** vùng hội thoại chính và vùng nội dung phải trở thành khoảng trống màu tối, trong khi sidebar, thanh tab và tiêu đề vẫn tồn tại.

**Lưu ý về bằng chứng:** Người dùng xác nhận **ảnh 2 là lỗi xuất hiện ngay sau cú nhấn icon cập nhật đầu tiên**, cần một **cú nhấn bất kỳ** mới thấy modal, còn **ảnh 1 là sau khi đóng bảng**.
Sau bản sửa đầu tiên, ảnh nghiệm thu mới cho thấy modal đã hiển thị nhưng vùng ChatContainer phía sau **bị đen hoàn toàn** vì native view bị ẩn. Người dùng yêu cầu **giữ nguyên WebContentsView đang chạy**, không thay bằng ảnh chụp.

## Hành vi mong đợi

- Nhấn biểu tượng cập nhật mở bảng kiểm tra ngay lần đầu, nổi trên toàn bộ UI, kể cả các `WebContentsView` nhúng, **không cần bất kỳ cú nhấn phụ nào**.
- Khi bảng cập nhật mở, backdrop có thể làm tối nền nhưng **phải hiển thị chính bảng modal**, không bị che bởi native view.
- Đóng bảng cập nhật khôi phục chính xác giao diện và trạng thái chat đang có trước đó: không làm mất nội dung, không tạo vùng trống, không thay đổi tab/conversation, không để lại backdrop.
- Mở/đóng lặp lại, chuyển tab, dùng panel bên phải và thay đổi kích thước cửa sổ đều ổn định.

## Nơi cần kiểm tra trong mã

Đã xác định đường gây lỗi trong mã:

- `host/renderer/src/workspace_frame.owner.ts`: ban đầu popup `#hh-host-update-popup` được tạo trong **workspace bên trái**, không thuộc toàn bộ Host shell.
- `host/renderer/src/desktop_update_view.owner.ts`: popup DOM ban đầu không có lớp native riêng để phủ lên các `WebContentsView`.
- `host/renderer/src/desktop_update.css`: popup trước bản sửa có `z-index:60` bên trong workspace, không vượt qua các native view (Electron vẽ trên DOM) và không bảo đảm phủ Right Panel cùng cấp.
- `host/renderer/src/chat_surface_webview.owner.ts`: việc **ẩn native chat** trong bản sửa đầu tiên làm nền popup trở thành một khối đen; đây là hướng xử lý không phù hợp. Không có lý do phải ngắt hiển thị hoặc tạo lại ChatContainer khi chỉ đang mở modal cập nhật.

## Bản sửa đã triển khai (16/11/2026)

- `host/desktop/src/desktop_update_native.owner.ts`: tạo **native child BrowserWindow trong suốt**, modal và chỉ dùng để hiển thị bảng cập nhật/overlay tối trên cửa sổ chính. Đây là lớp native thực sự nằm trên `WebContentsView`, không dựa vào `z-index` của DOM.
- `host/desktop/src/desktop_update_overlay_preload.public.ts`: cập nhật nội dung bảng qua IPC giới hạn từ Host và chuyển lại các hành động đóng / kiểm tra hoặc tải / sao chép lỗi cho controller ở Host; renderer này **không có quyền gọi updater hay truy cập dữ liệu chat**.
- `host/renderer/src/desktop_update_view.owner.ts`: giữ một state machine cập nhật hiện có; chỉ gửi HTML hiển thị đến cửa sổ native bằng `desktop:update-native-overlay`. Popup DOM gốc là nguồn nội dung ẩn, không được đè lên chat.
- `host/renderer/src/chat_surface_webview.owner.ts`: **bỏ cơ chế ẩn/hiện WebContentsView khi mở popup**. Cả chat chính và chat trong panel phải vẫn visible và cập nhật trực tiếp ngay trong lúc modal hiển thị.
- Hủy hoàn toàn hướng chụp screenshot/ảnh nền của `WebContentsView`; **không dùng ảnh chụp, không lưu ảnh, không remount ChatContainer và không sửa DB**.
- Build thêm preload riêng của cửa sổ native vào `host/desktop/scripts/build.mjs`; giữ nguyên đường tải xuống, SHA-256 và cài đặt bản cập nhật.

**Xác minh:** `bun test test/desktop-update-visibility.test.ts test/chat-surface-webview.test.ts test/desktop-update.test.ts` đạt **16/16 PASS**. `node test/desktop-update-native.browser.cjs` **PASS trong Electron thật**: Child modal xuất hiện trên cửa sổ chính, native chat vẫn visible, nội dung chat vẫn thay đổi được và không mất sau khi đóng modal. `npm run typecheck` tại `host/desktop` PASS.

## Hướng kiểm thử hồi quy

1. Mở Desktop với chat thật có sẵn nội dung ở giữa và tab bên phải đang hiển thị.
2. Nhấn biểu tượng cập nhật một lần: modal phải xuất hiện đúng ngay, **không tái hiện màn hình bị phủ tối mà không thấy modal như ảnh 2**, không cần nhấn thêm bất cứ nơi nào.
3. Đóng modal: chat và panel bên phải vẫn còn nguyên nội dung, **không tái hiện các vùng trống của ảnh 1**, không còn overlay tối.
4. Lặp lại mở/đóng ít nhất hai lần và thử khi đang có `WebContentsView` của extension ở panel phải.
5. Kiểm tra thay đổi focus, lựa chọn tab, cửa sổ maximize/resize trước và sau khi đóng.
6. Regression và E2E Electron xác nhận popup native mở/đóng mà không ẩn chat; **cần nghiệm thu thực tế** trên bản Desktop đã nạp build mới, bao gồm lớp phủ tối đúng và popup phản hồi ngay cú nhấn đầu tiên.

**Chưa đóng issue:** Đã sửa và kiểm thử các đường trạng thái trong mã. Cần người dùng xác nhận giao diện Electron thực tế không còn lỗi ảnh 1/ảnh 2 rồi mới đóng.
