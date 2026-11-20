# Codex — từ số 0 trên Windows

## 1. Chuẩn bị

- Tài khoản có quyền dùng Codex, trình duyệt và Internet cho OAuth.
- Homegrowh Harness đã cài/build và thư mục source chứa `plugins/codex_gateway`.
- **Không cần MCP, tunnel, OpenAI API key, mở router hay cài Codex CLI.**

Nếu chỉ có source, cài Git, CMake >= 3.25 và Visual Studio 2022 Build Tools
với workload **Desktop development with C++**. Mở PowerShell (không cần admin).
Thay đường dẫn ví dụ bằng thư mục source thực tế của bạn; chạy từng lệnh,
chờ thành công mới sang lệnh tiếp. Không dán cả hướng dẫn vào Terminal.

```powershell
cd "D:\homegrowh_harness"
# Chỉ khi Homegrowh chưa build/cài:
cmake --workflow --preset setup
```

Setup tải Node đã xác minh. Nếu đã cài Homegrowh, bỏ qua build. Chuẩn bị Node
cho **mỗi PowerShell mới** (thay đường dẫn nếu bản cài của bạn tùy chỉnh):

```powershell
$env:PATH = "$env:LOCALAPPDATA\Programs\Homegrowh Harness\bin\node;$env:PATH"
node --version
Test-Path .\plugins\codex_gateway\src\cli.mjs
```

Phải thấy phiên bản Node (>=20; bản đi kèm là 24) và `True`.
Nếu `node` không tìm thấy, kiểm tra thư mục cài thay vì chạy tiếp.
Mở Homegrowh → Extensions → OpenAI Codex → Cài đặt → mở panel Codex.
Host đăng ký model `codex/`; không sửa settings.toml để thêm model.

## 2. Chọn MỘT cách chạy

### Cách A — kết nối trong panel (khuyến nghị)

1. Mở menu **ba chấm** ở header, chọn **+ Thêm tài khoản**. Plugin tự chuẩn bị khóa gateway bằng DPAPI và khởi chạy gateway khi cần.
2. Host Electron yêu cầu hệ điều hành mở trang OAuth trong trình duyệt mặc định. Nếu trình duyệt không hiện, nhấn **Sao chép liên kết** trong phần đăng nhập và dán vào Chrome/Edge; không làm mất phiên OAuth đang chờ. Đăng nhập xong quay lại menu ba chấm ở header và chọn **Làm mới** để cập nhật danh sách account. **Không đọc quota trong thao tác này.**
3. Khi mở panel, danh sách account hiển thị khung xương và plugin **tự động đọc quota lần lượt** theo từng tài khoản, kể cả khi chưa chọn tài khoản nào để dùng model. Nếu gateway chưa chạy, plugin chuẩn bị gateway để đọc quota nhưng không tự chọn account. Card nào đọc xong hiện ngay, không chờ các card khác. Mở menu **ba chấm** ở card để **Kết nối**, **Ngắt kết nối**, **Đổi tên** hoặc **Xóa**; menu header có **+ Thêm tài khoản**, **Làm mới** và **Đọc lại tất cả hạn mức**. Nút icon làm mới dưới hạn mức mỗi card (có đồng xu ở giữa, cùng màu nét icon) dùng để **Đọc lại quota** riêng card đó. Dấu ✓ cạnh tên đánh dấu account được chọn. Xóa yêu cầu xác nhận, không có tự chuyển tài khoản.

Không cần tạo khóa, bắt đầu gateway, kiểm tra thủ công từng bước hoặc gửi
lượt thử Codex. Trạng thái đã kết nối chỉ xác minh gateway và OAuth cục bộ;
quyền dùng từng model do tài khoản OpenAI quyết định.
Nếu gateway thuộc một tiến trình khác, panel không chiếm quyền hay dừng tiến trình đó.

### Cách B — Terminal: thấy toàn bộ lệnh

Không nhấn Kết nối để mở thêm gateway từ panel nếu muốn Terminal giữ quyền điều khiển.

```powershell
# Chạy một lần: tạo khóa ngẫu nhiên, lưu DPAPI, đồng bộ Credential Manager.
# Không in khóa; --ensure giữ nguyên khóa đã có.
node plugins/codex_gateway/dist/setup-local-key.mjs --ensure
# Chạy mỗi lần dùng: mở Responses 127.0.0.1:20128.
node plugins/codex_gateway/dist/cli.mjs
```

Lần đầu CLI in URL OAuth: mở URL đó trong trình duyệt và đăng nhập OpenAI.
Callback cục bộ dùng `http://localhost:1455/auth/callback`.
Giữ PowerShell chạy trong suốt lúc dùng; lệnh này không thoát ngay là bình thường.
Quay về panel và nhấn Làm mới để đọc phiên OAuth. Gateway do Terminal sở hữu không bị panel tự chiếm quyền.
Panel không điều khiển phiên đăng nhập do Terminal sở hữu.

## 3. Dừng và khởi động lần sau

- Terminal sở hữu gateway: nhấn **Ctrl+C tại đúng cửa sổ đó**.
- Panel sở hữu gateway: gateway đi theo vòng đời Host/extension; không cần dừng thủ công.
- Lần sau: chuẩn bị `cd`/PATH rồi chạy `node plugins/codex_gateway/dist/cli.mjs`;
  tái dùng khóa và OAuth. Không tạo lại khóa mỗi lần.
- Chỉ khi cần đăng nhập lại: dừng gateway Terminal của mình rồi chạy
  `node plugins/codex_gateway/dist/cli.mjs --login`, mở URL mới.
- Không chia sẻ khóa, URL OAuth, access/refresh token hoặc file profile.

## 4. Chẩn đoán (không tự kill tiến trình)

Mở PowerShell thứ hai. Cổng Listen chỉ chứng minh có dịch vụ, không chứng minh
đúng Codex Gateway hoặc OAuth thành công:

```powershell
Get-NetTCPConnection -State Listen -LocalPort 20128,1455 -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess
# Thay 1234 bằng OwningProcess thực tế để nhận diện chủ sở hữu:
Get-Process -Id 1234
```

- `EADDRINUSE`: không mở bản thứ hai; xác định tiến trình đang chiếm cổng và chỉ
  dừng tiến trình của mình bằng cách bình thường. Không dùng kill hàng loạt.
- Thiếu khóa: trong panel nhấn Kết nối để tự bảo đảm khóa; với CLI có thể dùng
  `--ensure`. Không xoay khóa hoặc xóa OAuth như cách sửa lỗi mặc định.
- Chưa OAuth: nhấn Kết nối để mở trang đăng nhập khi gateway thuộc panel,
  hoặc mở URL do CLI quản lý in ra.
- Model có trong menu nhưng request lỗi: kiểm tra quyền tài khoản/quota và lỗi
  upstream; không suy ra quyền sử dụng từ tên model.
- Không mở public cổng 20128/1455. Không cấu hình MCP để chữa lỗi Codex.
