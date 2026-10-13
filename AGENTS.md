0. Trước khi sửa code, bắt buộc đọc [`CONTRACT.md`](CONTRACT.md). Session ownership, error symmetry và plugin protocol trong đó là contract kiến trúc; implementation không được tự định nghĩa semantic khác.
1. Khi dùng các API OS luôn thêm if else,try catch hoặc mệnh đề phù hợp để lưu lỗi theo schema \homegrowh_harness\docs\ERROR_SCHEMA.md khônng được throw trần.
2. Áp dụng RAII cho các tài nguyên nguyên quan trọng như HANDLE và các loại quan trọng.
3. Các thư viện cấp thấp đặt trong `lib/`; `package/` dành cho Session. Cây thư viện tổ chức như sau:
lib/
    ipc/
        src/
            linux/
            windows/
        include/
            ipc
        test/
        CmakeLists.txt
- file trong include chỉ được là 1 file umbrella, các header detail để cùng với C++ tương ứng của nó.
- Bên trong implementation chi tiết chia các domain của library thành các file/folder trách nhiệm
- logic chung để ở src/
4. Không dùng các câu suy diễn lỗi, chỗ nào cần lỗi, lấy lỗi gốc và lưu vào struct
5. Dùng các kiểu dữ liệu biểu diễn semantics. Ví dụ: std::move cho các nơi cần chuyển quyền sở hữu. tránh dùng byvalue trần(để không bị copy không cần thiết)
6. Các libary generic tuyệt đối, không tồn tại bất cứ hardcode nào.
7. UI không được tồn tại trạng thái về dữ liệu, UI được dùng các api logic để thao tác lên các dữ liệu trong config. nhưng nó không được chứa thông tin dữ liệu.
8. Nghiêm cấm dùng kill process cưỡng bức, nếu dùng hỏi user trước. còn lại phải return chuẩn schema error
9. Trước khi hoàn thành thay đổi, chạy `npm run verify:quick` từ repo root; khi sửa TS/Session/Host/plugin, chạy thêm `npm run verify:semantic` và owner tests phù hợp. Không được vô hiệu checker để tạo PASS. Tham khảo `docs/VERIFICATION.md`. Mọi lỗi từ test cũ phải báo rõ, không được giả vờ pass.
