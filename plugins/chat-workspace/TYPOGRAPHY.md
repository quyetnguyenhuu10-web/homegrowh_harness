# Sửa typography trực tiếp trong CSS

Không còn file `typography.json` và không còn bước xác thực checksum/semantic typography khi build. Thay đổi màu chữ, cỡ chữ, font hoặc khai báo CSS mới trực tiếp trong stylesheet nguồn; build sẽ dùng đúng CSS hiện tại.

- Giao diện hội thoại, composer, tin nhắn, thanh điều hướng và công cụ: `package/chat-ui-react/src/presentation/**/*.css` (đặc biệt `chat_container/theme.css`, `chat_container/composer.css`, `navigation/styles.css`, `tools/styles.css`).
- Phần CSS của runtime Desktop: `package/chat-workspace/src/ui/styles.css`.
- Giao diện demo: `plugins/chat-workspace/demo/shell.css`.
- Các biến màu/font cho xterm, Mermaid và Recharts (đọc qua `getComputedStyle`): trực tiếp trong `.hh-chat-container` ở `package/chat-ui-react/src/presentation/chat_container/theme.css`. Các component có fallback riêng khi không có DOM.

CSS của Chat UI SDK được dùng chung cho Desktop và demo. Khi sửa, chạy `npm --prefix plugins/chat-workspace run build:desktop` cho Electron (bao gồm backend) hoặc `npm --prefix plugins/chat-workspace run build` cho demo. Tải lại giao diện để nhận CSS mới.

Các plugin còn lại cũng lấy CSS trực tiếp từ nguồn và không yêu cầu JSON typography. Các quy tắc kiểm tra chất lượng khác như cú pháp, TypeScript và CSS bundling vẫn áp dụng.


## Cá nhân hóa font và màu chữ

Trong **Cá nhân hóa → Giao diện**, có năm nhóm độc lập: AI (kèm tiêu đề chat),
user, dòng tool/thống kê nhóm tool, tên repo và tên hội thoại điều hướng.
Mỗi nhóm có ô font nhập tay kèm danh sách gợi ý, bộ chọn màu và nút về mặc định.
Có thể dùng font đã cài trên máy hoặc nạp file font bên dưới; không tải font từ mạng. Xóa tên font rồi rời ô để
trở lại font mặc định mà vẫn giữ màu; nút Mặc định đặt lại cả font và màu của nhóm.

`textAppearance` là trường tùy chọn bổ sung trong preferences hiện có tại
`<databaseRoot>/tmp/chat-workspace-ui.json`; không tạo `typography.json` hoặc
localStorage mới. Các khóa là `ai`, `user`, `tool`, `repository`, `conversation`,
mỗi khóa có `{fontFamily, color}`. Chuỗi rỗng giữ nguyên CSS/theme mặc định.
Preferences cũ không có trường này vẫn hợp lệ và không bị ghi migration khi đọc.
UI cập nhật qua appearance store chung của SDK; Chat Workspace sở hữu bootstrap,
validation wire và hàng đợi lưu. Đổi ngôn ngữ/toggle không xóa typography đã lưu.

Các cấu hình trên chỉ thay font/màu của văn bản hiển thị. Kích thước, độ đậm,
khoảng cách, icon và màu diff/syntax/terminal kỹ thuật vẫn do CSS hiện hành sở hữu.


### Nạp font từ file

Mục **Font đã nạp** hỗ trợ `.ttf`, `.otf`, `.woff`, `.woff2`, tối đa 8 MiB/font
và 20 font. Renderer kiểm tra decode bằng `FontFace` trước khi upload; backend
kiểm tra chữ ký/định dạng, giới hạn stream, ID SHA-256 và metadata. Không cài font
vào hệ điều hành. Mỗi font có family riêng `HHFont_<sha256>`; file hiển thị tên gốc
trong danh sách gợi ý và thư viện. Khi mở lại ứng dụng, renderer đọc metadata và
bytes qua kênh HTTP riêng có bearer path/origin hiện có, đăng ký `FontFace` và
phục hồi các lựa chọn đã lưu. Không đọc font từ đường dẫn máy tùy ý hoặc URL ngoài.

Bytes nằm ở `<databaseRoot>/tmp/fonts/assets/<sha256>.<format>`; metadata `customFonts`
nằm trong cùng `tmp/chat-workspace-ui.json` hiện có (không nhúng base64 vào preferences).
Gỡ font xóa metadata/asset, gỡ `FontFace` và đặt về mặc định những lựa chọn đang dùng
đúng family của font đó. Font còn lại, màu chữ và preferences khác được bảo toàn.
