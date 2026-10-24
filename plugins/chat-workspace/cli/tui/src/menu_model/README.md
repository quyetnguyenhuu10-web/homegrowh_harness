# Model picker

Module hiển thị độc lập: chỉ nhận danh sách model và callback `onSelect(model)` /
`onClose()`, không đọc hoặc thay đổi settings.

ChatContainer sử dụng model picker khi mục Composer có `kind: "model"`.
`menu_data.ts` cung cấp danh sách model; ChatComposer sở hữu trạng thái chọn,
cập nhật các mục phụ thuộc (Reasoning) và phát `Send` theo contract hiện có.
Không có kết nối trực tiếp giữa model picker và Host.

## Mở giao diện thử nghiệm

Từ thư mục `plugins/tui`:

```powershell
bun --preload @opentui/solid/preload test/menu-model-demo.tsx
```

Nhập chữ để tìm theo tên, provider hoặc model ID; `↑`/`↓` để chuyển lựa chọn;
`Enter` để chọn; `Esc` để thoát. Có thể nhấp chuột vào một model.

Để chạy test tự động:

```powershell
bun test --preload @opentui/solid/preload test/menu-model.test.tsx test/chat-container-input.test.tsx
```

Danh mục demo là dữ liệu mẫu, không đọc cấu hình thực của ứng dụng.
