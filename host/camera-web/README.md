# Camera Web

Web độc lập chụp nhiều ảnh, gửi một lần đến GPT-6.1 Sol và hiển thị một kết quả
duy nhất. Không cần Workspace, Session, Electron, repository hoặc conversation.

## Chạy

Từ repo root, với Node.js 22+ và Vendor Backend đã chạy, tài khoản Codex đã
được xác thực và native verifier đã đăng ký:

```powershell
npm --prefix host/camera-web start
```

Mặc định lắng nghe 127.0.0.1:8787 và dùng Vendor ở
http://127.0.0.1:20128. Checkout launcher lấy khóa cục bộ qua credential owner
đã build của Codex Gateway và inject vào server, không đọc/ghi DPAPI riêng.
Có thể cung cấp khóa Vendor
qua `HH_CAMERA_VENDOR_KEY` từ một secret provider phía server nếu chạy độc
lập ngoài checkout. Không truyền khóa qua URL hoặc JavaScript.
Nếu cần, cấu hình `HH_VENDOR_URL` và `HH_CAMERA_PORT`.

Mở **đường dẫn có fragment truy cập** được in trong terminal. Fragment là
bearer riêng của Camera Web, không phải khóa Vendor. Không chia sẻ cho người
khác; khởi động lại server tạo token mới. Refresh cần mở lại link ban đầu.

## iPhone / Android

Truy cập trực tiếp trên cùng Wi-Fi:

```powershell
npm --prefix host/camera-web run start:lan
```

Launcher tự chọn IP LAN Wi-Fi/Ethernet, in link điện thoại và link localhost
cùng token truy cập. Nếu có nhiều adapter, đặt `HH_CAMERA_LAN_IP` bằng IP
LAN mong muốn. Chỉ dùng HTTP LAN trên Wi-Fi riêng tin cậy: ảnh và token
không được mã hóa. Nút chụp sẽ mở camera hệ thống qua input capture khi
trình duyệt không hỗ trợ getUserMedia trên HTTP. Nếu cần camera trực tiếp
và truyền ảnh mã hóa, đặt `HH_CAMERA_TLS_PFX` là đường dẫn PFX chứa chứng
chỉ TLS có SAN IP LAN, `HH_CAMERA_TLS_PASSWORD` nếu cần; thiết bị phải tin
cậy CA cấp chứng chỉ. Không mở port router ra internet. Firewall Windows
có thể cần cho phép TCP 8787 trên mạng Private.

Camera trực tiếp trong trang yêu cầu secure context (HTTPS hoặc localhost). Dùng HTTPS tunnel
được xác thực trỏ tới cổng 8787. Khai báo đúng public origin trước khi chạy:

```powershell
$env:HH_CAMERA_PUBLIC_ORIGIN = 'https://<your-tunnel-host>'
npm --prefix host/camera-web start
```

Mở link điện thoại do server in ra. Server vẫn bind loopback, không mở Vendor
Backend hoặc credential trực tiếp ra internet. Không dùng tunnel công khai
không có kiểm soát truy cập.

## Lifecycle

- Ảnh chụp/ảnh nhập nằm trong RAM, được chuyển JPEG, tối đa 16 ảnh,
  5 MiB/ảnh, 22 MiB/lần gửi. Không ghi file hoặc lưu browser storage.
- Gửi mới thay thế batch đã gửi và kết quả cũ, hủy stream cũ, bỏ qua delta
  đến muộn theo generation. Dừng và đóng trang hủy request.
- Server chỉ chuyển tiếp POST /v1/responses với model cố định, stream=true,
  store=false, không tool, không history, không conversation ID hoặc cache key.
- Vendor tự cấp request UUID. Không có Conversation Store. Chính sách lưu
  giữ dữ liệu upstream độc lập với ứng dụng này.
- Kết quả hiển thị văn bản thuần an toàn, chưa render Markdown/LaTeX.

## Kiểm thử

```powershell
npm --prefix host/camera-web test
```

HTTP/SSE fixture kiểm tra nhiều ảnh, request độc lập, hủy stream, xác thực,
origin, giới hạn input và terminal receipt. Không gọi model thật khi chạy test.
