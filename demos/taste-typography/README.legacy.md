# Homegrowh Harness — Taste Typography Lab (legacy static mock)

**Bản demo tách biệt production.** Không import ứng dụng Electron, backend, Session, CSS runtime hoặc thay đổi bất kỳ file production nào.

## Mở demo

Mở trực tiếp file `demos/taste-typography/index.html` trong trình duyệt. Hoặc chạy từ thư mục demo:

```powershell
cd D:\homegrowh_harness\demos\taste-typography
node server.mjs
```

Sau đó mở `http://127.0.0.1:8787`. Máy chủ Node chỉ phục vụ bốn tệp demo đã liệt kê sẵn và chỉ lắng nghe trên loopback 127.0.0.1; không kết nối hoặc điều khiển app thật. Có thể mở trực tiếp `index.html` khi không cần server.

## Phạm vi

- Clone snapshot của [Leonxlnx/taste-skill](https://github.com/Leonxlnx/taste-skill) tại commit **12af471**, đặt trong `vendor/taste-skill/`. Chỉ giữ mã nguồn, bỏ metadata `.git` lồng nhau để Git của Harness có thể track thư mục này như file thường (không tạo gitlink/submodule).
- Đã đọc `skills/taste-skill/SKILL.md`, `references/app-screens.md`, và chạy `scripts/draw.mjs --app` để chọn định hướng *true-black-flat*. File chọn hướng nằm tại `.taste-skill/direction.json`.
- **Ngoại lệ có chủ đích với Taste:** giữ khung, nền, sidebar, right panel, viền, khoảng cách, family/weight/line-height và bố cục của Harness thật thay vì áp một shell mới từ skill. Chỉ đổi **font-size** và **màu chữ** giữa hai chế độ.
- Bật nút **Nguyên bản / Taste** để so sánh cùng một khung. Tương tác điều hướng/tab/composer là bản mô phỏng; dữ liệu hội thoại, diff là ví dụ, không phải dữ liệu production.

## Hệ vai trò chữ

| Vai trò | Gốc | Taste |
| --- | ---: | ---: |
| Tiêu đề hội thoại | 15px | 16px |
| Nội dung | 13.5px | 14px |
| Tiêu đề phân đoạn | 15px | 16px |
| Secondary | 13px | 13.5px |
| Nav item | 13.5px | 13.5px |
| Nhãn section | 12px | 12.5px |
| Panel title | 14px | 15px |
| Tab | 12px | 13px |
| Tên file | 12.5px | 13.5px |
| Mã | 12px | 12.5px |
| Metadata | 11px | 12px |

Màu chữ được chia primary / secondary / metadata / active / state positive / state negative; giữ nguyên bộ màu nền trung tính của ứng dụng. `styles.css` chứa cả token gốc và các override `[data-mode="taste"]`; chỉ thay các CSS biến `--size-*` và `--ink-*`.

## Các nguồn giao diện để tham chiếu (chỉ đọc)

- `host/renderer/src/desktop_shell.css`
- `host/renderer/src/extension_tabs.css`, `extension_workspace.css`, `overview_panel.css`
- `package/chat-workspace/src/presentation/navigation/{home_rail.css,split_layout.css,styles.css,LeftPanel.css}`
- `package/chat-workspace/src/presentation/chat_container/{styles.css,theme.css,composer.css}`

Cỡ khung tham chiếu: titlebar 32px, rail 56px, navigation 280px, chat header 52px, right panel có tab strip 52px.

**Quan trọng:** đây là bản dựng HTML/CSS riêng mô phỏng giao diện để duyệt thiết kế; không nhúng hoặc sửa DOM của app production. Chưa có bất kỳ thay đổi production nào.
