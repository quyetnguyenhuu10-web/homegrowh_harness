# Bắt đầu với OpenAI Codex

1. Build Rust Vendor: `cargo build --locked --release --manifest-path vendor-backend/Cargo.toml`.
2. Build extension: `npm --prefix plugins/codex_gateway run build`.
3. Chạy Homegrowh theo launcher thông thường. Launcher khởi chạy Vendor độc lập trước extension; Vendor mặc định lắng nghe `127.0.0.1:20128`. Cấu hình database riêng tại `vendor-backend/vendor.toml`.
4. Mở panel OpenAI Codex, chọn **Thêm tài khoản**, hoàn tất OAuth trong trình duyệt, nhấn **Làm mới** rồi **Chọn tài khoản**. Đăng nhập chỉ lưu tài khoản, không tự chọn.
5. Chọn model Codex trong Chat Workspace. **Bỏ chọn** giữ thông tin đăng nhập; **Xóa** yêu cầu xác nhận. Quota được đọc khi mở panel và tự làm mới mỗi 60 giây cho tài khoản đã chọn; không gửi prompt.

## Vendor chạy riêng hoặc từ xa

Vendor và extension dùng cùng control grant riêng. Vendor không nhận khóa Native thô trong quá trình cấu hình. Extension gửi SHA-256 verifier trước khi gửi access token, account ID và thời hạn; refresh token vẫn ở máy extension.

Ví dụ với PowerShell, sau khi đã thiết lập một control grant bí mật đủ mạnh trong môi trường:

```powershell
$env:HH_VENDOR_URL = 'https://vendor.example.com'
# HH_VENDOR_CONTROL_GRANT must already be configured securely
node scripts/start-all.mjs
```

Với Vendor cục bộ tự quản lý, chạy binary Rust với `--config vendor-backend/vendor.toml` và control grant, sau đó đặt `HH_VENDOR_URL=http://127.0.0.1:20128` ở tiến trình extension. Remote dùng HTTPS, chứng chỉ được tin cậy. Không cấu hình khóa Native hoặc refresh token trong Vendor.

## CLI dịch vụ tài khoản (tùy chọn)

Chỉ dùng CLI khi Desktop extension không đồng thời sở hữu cùng vault. Vendor phải đang chạy và cả hai biến môi trường Vendor phải được thiết lập.

```powershell
node plugins/codex_gateway/dist/setup-local-key.mjs --ensure
node plugins/codex_gateway/dist/backend/plugin.public.mjs
# Khi muốn thêm tài khoản qua OAuth:
# node plugins/codex_gateway/dist/backend/plugin.public.mjs --login
```

CLI khôi phục tài khoản đã chọn, đồng bộ verifier và authorization, giữ dịch vụ hoạt động đến Ctrl+C. `--login` tạo URL OAuth để lưu tài khoản mới; việc chọn tài khoản thực hiện trong panel Desktop sau khi dừng CLI. CLI không mở cổng inference 20128 và không khởi chạy Vendor. Khi Vendor được khởi động lại độc lập, khởi động lại dịch vụ tài khoản để đồng bộ grant.

Chi tiết kiến trúc và kiểm thử: [README.md](./README.md).