---
name: codex-panel-ui
description: Thiết kế và review UI extension Homegrowh Harness, đặc biệt panel Codex Gateway; ưu tiên hierarchy, accessibility, lifecycle và tông Desktop.
---

# UI extension theo ngôn ngữ Homegrowh Desktop

Đọc kèm `../ui-sources/frontend-design/SKILL.md` và `../ui-sources/web-design-guidelines/SKILL.md` khi thiết kế/review; đây là bản tổng hợp **phù hợp app**, không thay contract runtime trong `../add_plugin/SKILL.md`.

## Định hướng

- **Bối cảnh:** panel tiện ích chiều rộng gần 430px nằm trong desktop phát triển phần mềm; công việc chính là cấu hình gateway và xem quota.
- **Dùng đúng tiếng nói của app:** dark charcoal (#101010 Host, #151515 canvas, #1d1d1d layer, #292929 interactive, #343434 border), chữ chính #ececec, phụ #a2a2a2; blue #6f9deb cho action/focus, không dùng màu cho trang trí.
- **Phân cấp:** header sản phẩm → tab → chỉ dẫn nhiệm vụ / thông số → action. H1 gọn và có khoảng thở, phần mô tả thứ yếu; không lặp nhiều banner lớn.
- **Trạng thái thật:** chưa kiểm tra không phải offline; gateway chạy chưa đồng nghĩa OAuth đã xác minh; Usage thiếu dữ liệu khác quota 0%; stale vẫn hiển thị snapshot cũ có cảnh báo.
- **Hành động:** primary mỗi khu vực tối đa một, ghi nhãn đúng tác dụng; dùng semantic button, disabled, focus-visible, progress có aria-label và status/alert có aria-live.
- **Panel hẹp:** tránh cột song song bắt buộc; 5 bước cho phép truy cập bằng bàn phím; scroll thuộc content, header/footer cố định; thông tin mã có wrap/overflow.
- **Motion:** không animation lặp, chỉ transition state ngắn; tôn trọng prefers-reduced-motion.
- **Ranh giới:** không đọc token/OAuth trong renderer; không thay đổi endpoint/protocol, không gọi test tốn quota tự động; unmount hủy fetch; build/test rồi mới ExtensionDeploy.

## Review trước publish

1. Kiểm tra 360–430px: title, button, dòng quota và reset không cắt; focus đủ rõ.
2. Với Usage: loading, có dữ liệu, null window, stale error, limitReached đều dễ nhận ra.
3. Với Setup: key absent/present, external gateway, OAuth unknown, verify true/false, pending/disabled và copy error.
4. Regression test UI, CSS bundling, TypeScript build; candidate stage/approval thuộc Host.
