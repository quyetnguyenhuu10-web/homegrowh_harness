# Tool Runtime Path Gate

Khi LLM gọi tool có tham số đường dẫn (`path` / `filePath`) trỏ ra ngoài repo/workspace hiện tại, cần thêm một gate tại `tool_runtime` trước khi thực thi tool.

Gate chịu trách nhiệm kiểm tra đường dẫn mục tiêu có nằm ngoài workspace hiện tại hay không và xử lý/kiểm tra quyền truy cập tương ứng trước khi dispatch tool.

Không đẩy logic gate này xuống từng tool riêng lẻ; đặt ở `tool_runtime` để áp dụng thống nhất cho các tool dùng đường dẫn như `read`, `write`, `edit_file`, `glob`, `grep`.
