# Bộ cài Windows nội bộ: tham khảo production và thiết kế

## Nguồn chính thức đã đọc

| Nguồn | Quy trình/đặc điểm được tham khảo | Áp dụng trong Harness |
| --- | --- | --- |
| [VS Code: Windows setup](https://code.visualstudio.com/docs/setup/windows) | Tải User Setup `.exe`, chạy wizard, cài per-user dưới LocalAppData không cần admin, mở từ Start menu; phân biệt System Setup và ZIP | Chọn per-user Setup; không yêu cầu admin; có Start menu và chọn thư mục |
| [PowerToys: Install](https://learn.microsoft.com/en-us/windows/powertoys/install) | Tải đúng x64/ARM64 từ Assets, chạy `.exe`, xử lý runtime prerequisite, có giao diện sau cài; phân biệt per-user/machine-wide | Một artifact ghi rõ win-x64, runtime có sẵn, nút mở app khi Finish; không tự coi máy đích có môi trường dev |
| [Electron-builder: NSIS](https://www.electron.build/docs/nsis/) | Phân biệt installer offline và web installer; assisted wizard, checksum, lifecycle uninstall, danh tính ổn định | Dùng NSIS offline bao stage hiện có; không đổi sang web bootstrapper hay tải dependency lúc cài |
| [Microsoft: Redistribute Visual C++ files](https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files?view=msvc-170) | Phải triển khai DLL phụ thuộc, có thể app-local; phải có quyền phân phối; app-local không được central servicing | CRT x64 từ thư mục REDIST của Visual Studio, cạnh executable; không sao chép System32; cập nhật CRT thuộc trách nhiệm release |
| [Microsoft: SmartScreen reputation](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation) | Không ký có thể cảnh báo; self-signed không tương đương publisher tin cậy; enterprise/Smart App Control có thể chặn hẳn | Không ký theo yêu cầu nội bộ; cung cấp SHA-256 và nói rõ giới hạn, không tắt bảo vệ Windows |
| [NSIS: GetFullPathName](https://nsis.sourceforge.io/Reference/GetFullPathName) | Có thể lỗi nếu phần path chưa tồn tại | Validate thư mục mới bằng Win32 GetFullPathNameW trước khi tạo, không buộc người dùng tự tạo sẵn thư mục |

Đây là đối chiếu tài liệu chính thức trên mạng, không phải tuyên bố đã chạy hoặc
sao chép giao diện/binary của các sản phẩm đó. Không có một wizard duy nhất bắt
buộc cho mọi app production; bản nội bộ chọn phương án đơn giản, offline.

## Luồng người nhận

1. Nhận file `Homegrowh-Harness-Setup-<version>-win-x64.exe` từ kênh nội bộ tin cậy.
2. Đối chiếu SHA-256 với file `.sha256` gửi kèm qua kênh tin cậy. Hash là kiểm tra
   tính toàn vẹn, không thay thế xác thực nhà phát hành.
3. Chạy Setup. Nếu SmartScreen cảnh báo, chỉ tiếp tục khi xác minh được nguồn và
   chính sách máy cho phép; không vô hiệu hóa Defender/Smart App Control.
4. Chọn thư mục writable, tùy chọn shortcut Desktop, Install, Finish/Launch.
5. App mở với Chat Workspace và 5 extension sản phẩm đã cài: Browser, Git View,
   Open File, OpenAI Codex, Terminal. Người dùng đăng nhập/cấu hình provider riêng.
6. Mở phần MCP để tự thêm server. Danh sách mặc định trống; các executable/package
   của MCP bên thứ ba phải được người dùng tự chuẩn bị theo yêu cầu server đó.
7. Gỡ qua Windows Installed Apps hoặc Uninstall ở Start menu. Dữ liệu người dùng
   không bị xóa. Đóng app trước khi nâng cấp/gỡ; nâng cấp nội bộ bằng Setup mới
   vào đúng thư mục đã cài, chưa có auto-update.

## Ownership và phạm vi thay đổi

- `scripts/release/stage.mjs`: tạo bản sao distribution; không sửa output nguồn.
- `audit.mjs`: lấy shipped catalog, thêm Terminal production độc lập, kiểm tra
  manifest/process entry/UI assets. Không lấy published store/profile cá nhân.
- `bundle-vc-runtime.mjs`: kiểm tra PE x64 và đóng gói app-local CRT explicit.
- `prune-browser-chunks.mjs`: chỉ chạy trong release-dist; giữ graph import hiện
  tại, bỏ chunk hash cũ phục vụ các renderer phát triển đã mở trước đó.
- `first-run.cjs`: owner của mặc định distribution/profile ban đầu; giữ nguyên
  model/MCP/provider và lựa chọn gỡ extension của người dùng ở các lần mở sau.
  Runtime TOML là cấu hình generated cho installation hiện tại.
- `installer.nsi`: owner file/shortcut/uninstall metadata của bộ cài; có marker
  và managed subtree, không dọn conversation DB hay thư mục project.
- `installer-smoke.mjs`: kiểm thử trên thư mục độc lập, backup/restore metadata
  Preview của tài khoản kiểm thử. `smoke.mjs` dùng user state riêng, chỉ dừng cây
  tiến trình do chính bài test tạo.

Không đổi Session/public lib API, plugin wire protocol hoặc business logic để
đóng gói. Không ký số, không thêm account/token hay server MCP của developer.

## Kiểm chứng và giới hạn

Xem hướng dẫn tái tạo trong [scripts/release/README.md](../scripts/release/README.md).
Release này tái sử dụng native/JS production đã build trên máy và overlay
self-contained đã có checksum; không phải một lần build sạch toàn bộ source.

Các tầng kiểm tra tách biệt: unit/contract tests → boot stage → build Setup →
install/boot/reinstall/uninstall artifact thực → clean-machine acceptance.
Chỉ các tầng đã chạy thành công mới được ghi PASS trong báo cáo giao hàng.
Bản `0.2.0-internal.20261110.2` đã cài và mở được từ thư mục thử có dấu cách
trên máy build. Kiểm tra xác nhận shortcut, mục uninstall, native launcher,
5 extension được cài và MCP mặc định trống. MCP stdio thử nghiệm kết nối được
trên cùng payload staging. Lần gỡ đầu ngay sau force-close của boot smoke còn
file bị giữ; lần gỡ tiếp theo đã dọn app/uninstaller/marker và giữ file không
thuộc bộ cài. Không chạy lại bước reinstall hay clean VM cho artifact cuối.

Một boot smoke không chứng minh đăng nhập provider, phiên agent native sandbox,
Computer Use hay một MCP server bên ngoài đã hoạt động trên máy sạch. Các phần
này cần kiểm thử riêng trước triển khai rộng.
