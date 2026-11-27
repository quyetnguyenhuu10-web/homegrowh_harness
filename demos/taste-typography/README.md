# Taste Typography Lab — Host-shell demo

Đường dẫn: `http://127.0.0.1:8787/`.

## Phạm vi

- **Dùng cấu trúc Host thực từ source**: một `.desktop-titlebar` chung, `#hh-host-shell`, `#hh-host-workspace`, `#hh-host-panel`, `.extension-workspace`, `.extension-content` và splitter. Bố cục này được xây từ markup trong `desktop_preload.public.ts` và CSS Host gốc, không còn thanh tiêu đề và rail bên phải tự chế.
- **Dùng owner chia panel gốc**: `host-frame.ts` import `installHostLayoutOwner` từ `host/renderer/src/host_panel_layout.owner.ts` để áp dụng kích thước và resize như trong app.
- **Demo import một chiều** từ source React/TypeScript, CSS Chat Workspace và plugin Git/Browser gốc. Không có import từ production ngược vào demo.
- **Chỉ so sánh cỡ chữ và màu chữ** bằng `typography.css` khi chọn `Taste`; nút `Nguyên bản` hiển thị CSS gốc. Kích thước panel tuân theo owner production.
- **Giới hạn demo**: Chat Workspace React, owner layout và CSS gốc được dùng trực tiếp, nhưng plugin Git/Browser vẫn nhúng qua iframe cùng origin và dùng dữ liệu mô phỏng. Do đó đây không phải một phiên Electron production đầy đủ.

## Chạy

```powershell
cd D:\homegrowh_harness\demos\taste-typography
bun build.mjs
node verify.mjs
node server.mjs
```

`build.mjs` ghi kết quả **chỉ** vào `demos/taste-typography/dist/`, không build đè đầu ra production. `server.mjs` chỉ nghe tại `127.0.0.1:8787`. Thư mục demo giữ bản static cũ trong `legacy-mock.html`, không dùng làm giao diện chính.

Taste Skill đã clone trong `vendor/taste-skill/`.
