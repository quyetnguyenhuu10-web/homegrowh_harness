# Hướng dẫn theo dự án (Repository Instructions)

**Trạng thái:** Dự kiến — chưa triển khai.

## Mục tiêu

Cho phép người dùng tạo **một prompt hướng dẫn riêng cho mỗi repository**.
Khi gửi yêu cầu trong một hội thoại, ứng dụng tự nhận biết hội thoại đó thuộc
repository nào và áp dụng hướng dẫn của đúng repository đó cho model.

Người dùng không phải dán lại cùng một bộ hướng dẫn ở từng hội thoại.

## Yêu cầu chức năng

1. **Theo repository:** Mỗi repo có nội dung hướng dẫn riêng, có thể tạo, xem,
   sửa và xóa. Nội dung của repo A không áp dụng cho hội thoại của repo B.
2. **Tự động theo hội thoại:** Dựa trên repository gắn với hội thoại đang thực
   hiện request, lấy hướng dẫn tương ứng và đưa vào ngữ cảnh gửi model.
   Việc chuyển hội thoại phải chuyển đúng bộ hướng dẫn, không dùng lại repo cũ.
3. **Dùng chung giữa các hội thoại:** Nhiều hội thoại thuộc cùng một repo cùng
   sử dụng bộ hướng dẫn hiện hành của repo đó; không cần lưu bản sao trong từng
   hội thoại.
4. **Không có hướng dẫn:** Nếu repo chưa được cấu hình, request vẫn hoạt động
   bình thường; không tự lấy hướng dẫn của một repo khác.
5. **Chỉnh sửa và lưu:** Cho phép sửa prompt trong phần cài đặt và lưu để dùng
   lại sau khi đóng/mở ứng dụng. Hướng dẫn được áp dụng ở các request tiếp theo;
   không sửa lại nội dung lịch sử đã gửi.
6. **Ranh giới quyền hạn:** Đây là hướng dẫn của người dùng theo phạm vi dự án,
   không được ghi đè những chỉ dẫn hoặc giới hạn có mức ưu tiên cao hơn.

## Vị trí giao diện dự kiến

**Cá nhân hóa → Phiên làm việc → Hướng dẫn theo dự án**.

- Chọn repository từ danh sách repo mà ứng dụng đang quản lý.
- Có ô nhập/chỉnh sửa prompt của repository đã chọn.
- Hiển thị rõ repo hiện hành để tránh chỉnh nhầm hướng dẫn.
- Có khả năng lưu và bỏ thiết lập riêng của repo; không xóa repo hay hội thoại.

Đặt trong **Phiên làm việc** thay vì tạo mục điều hướng mới, vì tính năng
thay đổi cách model xử lý request trong phiên, không phải hình thức hiển thị.

## Ví dụ hành vi

| Hội thoại | Repo liên kết | Prompt được áp dụng |
| --- | --- | --- |
| Hội thoại 1 | Repo A | Hướng dẫn của Repo A |
| Hội thoại 2 | Repo B | Hướng dẫn của Repo B |
| Hội thoại 3 | Repo A | Hướng dẫn của Repo A |
| Hội thoại 4 | Chưa gắn repo | Không áp dụng hướng dẫn theo repo |

Ví dụ prompt của Repo A: `Ưu tiên TypeScript, giữ tương thích API hiện tại,
chạy typecheck và test liên quan sau khi sửa.`

## Tiêu chí nghiệm thu

- Chỉnh hướng dẫn repo A không làm thay đổi hướng dẫn repo B.
- Hai hội thoại cùng repo A đều nhận đúng hướng dẫn repo A ở request tiếp theo.
- Chuyển từ hội thoại repo A sang repo B không làm rò nội dung hướng dẫn repo A.
- Hội thoại không có repo hoặc repo không có prompt vẫn gửi request bình thường.
- Cấu hình không mất sau khi khởi động lại ứng dụng.
- Việc thay đổi prompt không tự ý ghi đè hay thay đổi lịch sử hội thoại.

## Các quyết định còn mở

- **Định danh repo:** Quy tắc dùng đường dẫn đã chuẩn hóa hay ID repo ổn định
  khi repo được di chuyển hoặc đổi tên.
- **Cơ chế đưa vào ngữ cảnh:** Cách đóng gói và thứ tự ưu tiên so với các hướng
  dẫn cấp hội thoại, đảm bảo đúng contract của model/provider đang sử dụng.
- **Hội thoại chưa gắn repo:** Có cần thêm hướng dẫn toàn cục hay không. Đây
  là một hướng mở rộng, **không nằm trong yêu cầu cốt lõi** hiện tại.
- **Trạng thái chỉnh sửa:** Lưu tự động hay dùng nút lưu; cách xử lý các thay
  đổi chưa lưu khi chuyển repo.

> Tài liệu này là đặc tả tính năng tương lai, không xác nhận chức năng đã có
> trong ứng dụng.
