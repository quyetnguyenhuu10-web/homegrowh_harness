# Các issue tồn đọng

Thư mục này ghi lại **các lỗi, hành vi bất thường và trạng thái khắc phục** trong Homegrowth Harness.
Mỗi issue có một file Markdown riêng với triệu chứng, cách tái hiện (nếu có),
kết quả mong đợi, những gì đã kiểm tra và tình trạng hiện tại.

## Danh sách issue

| Issue | Trạng thái | Mức xác nhận |
| --- | --- | --- |
| [TerminalRun nhiều lệnh: thời gian riêng và hồi quy trạng thái/feedback khi đang chạy](./terminal-run-multi-command-duration.md) | **Đã đóng — người dùng nghiệm thu** | 16/11/2026; 9/9 regression PASS; giới hạn của test native cũ được ghi riêng |
| [Desktop: bảng kiểm tra cập nhật làm sai lớp hiển thị và để trống hội thoại sau khi đóng](./desktop-update-popup-overlay-layout.md) | **Đã sửa — chờ nghiệm thu** | Popup native giữ nguyên `WebContentsView` (không dùng ảnh); 16/16 regression + E2E Electron PASS, chờ người dùng nghiệm thu |

## Quy ước

- Không coi giả thuyết là nguyên nhân đã xác minh.
- Ghi rõ **Đã xác nhận**, **Chưa xác nhận** và **Hướng kiểm tra** khi thích hợp.
- Mỗi lỗi có một file riêng; khi có thêm lỗi, thêm hàng vào danh mục trên.
- Chỉ đóng issue sau khi có bản sửa và kiểm thử hồi quy phù hợp.
- Tính năng chưa triển khai được ghi ở [../future-features/](../future-features/), không đưa vào danh mục issue.
