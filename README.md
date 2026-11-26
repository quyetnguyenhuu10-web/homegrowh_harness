# Homegrowh Harness

## Chạy ứng dụng từ một bản clone sạch (Windows)

Sau `git clone`, mở PowerShell trong thư mục clone và chạy **một lệnh**:

```powershell
npm run app
```

Lần đầu, lệnh tự cài dependency theo thứ tự, build SDK nội bộ, biên dịch Native
C++ từ chính checkout vào `executable/`, sinh cấu hình `.local/runtimev2.toml`
portable, build Root, Chat, các extension và Electron, chạy verification rồi
mở Homegrowth Harness. Những lần sau bỏ qua setup nếu commit, source và
artifact chưa thay đổi. Có thể dùng `npm run app:setup` để chỉ setup/build;
`npm run app -- --force` để làm lại setup; `npm run app -- --plan` chỉ xem
những bước sẽ thực hiện.

**Yêu cầu có sẵn:** Windows x64, Node.js 24+ kèm npm 11+, CMake 3.25+, MSVC
C++20 / Windows SDK (Visual Studio Build Tools); lần đầu cần Internet để tải
dependencies và Node CMake pin. Lệnh không tự cài Visual Studio hay CMake.

Khác `npm run start:all` (chỉ khởi động bản đã build), `npm run app` chạy được
từ clone chưa có `node_modules`, `dist` hay Native. Mỗi checkout có Native
runtime riêng, không ghi đè bản cài sẵn dưới `%LOCALAPPDATA%/Programs/`.
Dữ liệu hội thoại và profile được lưu ở `%LOCALAPPDATA%/Homegrowh Harness/instances/`
theo đường dẫn checkout, nên giữ lại khi xóa/re-clone tại cùng vị trí.
Khi cổng 8080 đã có một Root khác, launcher tìm cổng loopback còn trống và
không tự đóng tiến trình của ứng dụng khác.

## Hai Rust Backend độc lập

| Project | Trách nhiệm |
|---|---|
| [`session-backend/`](session-backend/README.md) (Root cũ) | Vòng đời phiên, sự kiện, lịch sử, lưu trữ, phục hồi và Native session coordination. |
| [`workspace-backend/`](workspace-backend/README.md) (Chat cũ) | Hội thoại, model, repository, tool execution và presentation. |

Workspace Backend sử dụng public HTTP/SSE API của Session Backend; chiều ngược lại không tồn tại. Native C++ là runtime riêng. Mỗi Rust Backend có Cargo manifest, config, assets và test riêng, có thể build ngoài monorepo. Tên binary và biến môi trường `HH_ROOT_*` / `HH_CHAT_*` giữ nguyên để tương thích deployment.

## Contract kiến trúc

Trước khi sửa code, đọc [`CONTRACT.md`](CONTRACT.md). File này khóa ba boundary
chính của repo: Session là owner của orchestration qua public lib API, Error /
HHError phải đối xứng qua C++/TypeScript/process, và mọi plugin phải tuân thủ
`plugin.json` + plugin loader protocol.

## Kiểm tra tự động

Hướng dẫn đầy đủ: [docs/VERIFICATION.md](docs/VERIFICATION.md).
Chạy các lệnh kiểm tra bên dưới từ thư mục gốc của repo bằng PowerShell.

```powershell
npm ci
npm run verify:quick
npm run verify:semantic
```

`verify:quick` kiểm tra kiến trúc, schema plugin, cấu hình, secret và các
fixture cố tình vi phạm luật. `verify:semantic` chạy thêm typecheck và những
contract test đang được duy trì; yêu cầu dependencies tương ứng đã cài.
`verify:full` thử chạy toàn bộ legacy test, bao gồm các test Host trước
refactor. CI chạy quick trên Windows/Linux và semantic trên Windows.

Báo cáo [đợt dọn ≥100 finding include/import](docs/source-boundary-cleanup100.md)
ghi rõ phạm vi gate, attribution độc lập, test và các blocker còn lại; không
đồng nghĩa toàn bộ source-boundary hoặc semantic gate đã PASS.

## Build chung

Yêu cầu trên Windows: CMake >= 3.25, Visual Studio 2022 hoặc Build Tools 2022
với MSVC v143 x64 và Windows SDK, và kết nối Internet cho lần lấy
dependency đầu tiên. Setup tự tải Node.js và npm; không cần cài trên máy.

Từ thư mục gốc:

```powershell
cmake --workflow --preset setup
```

CMake đọc phiên bản Node.js **24.19.0** và SHA-256 từ
`configs/node-runtime.json`, tải archive chính thức, xác minh checksum và giải
nén vào thư mục cài đặt production trước khi cài dependency hoặc build TypeScript.
Chạy lại setup dùng bản đã cài nếu đúng phiên bản và checksum archive đã ghim.

CMake cấu hình và build tất cả package C++, dependency bên thứ ba, công cụ
TypeScript và các executable trong cây build `build/vs2022/`. Cache và
intermediate cũ của VS2019 được giữ nguyên nhưng không được sử dụng lại.
Source của dependency nằm trong cây build; không cần build từng package hoặc chạy bước cài vào
`.deps/install/`.

Sau khi sửa source, build lại bằng:

```powershell
cmake --build --preset all-release
```

Trên Windows, output production được build thẳng vào thư mục cài đặt per-user
`%LOCALAPPDATA%\Programs\Homegrowh Harness\`. Không cần Administrator.
Thư mục `build/` trong repo vẫn dành cho object, thư viện và cache CMake;
`Debug/` vẫn dành cho các executable test độc lập. Layout production:

```text
%LOCALAPPDATA%/Programs/Homegrowh Harness/
├── bin/
│   ├── homegrowth_harness.exe
│   ├── job_owner.exe
│   ├── node/node.exe
│   ├── tool_runtime_tools/
│   ├── computer_use_overlay/
│   └── cursors/
└── configs/
    ├── runtimev2.toml
    ├── settings.toml
    └── COMPACTION.md
```

Host Desktop và CLI gọi executable, Node và runtime TOML tại thư mục cài đặt
trên. Nếu cần cài vào thư mục khác, cấu hình CMake với `-DHH_EXECUTABLE_DIR=...`
và đặt biến môi trường `HH_EXECUTABLE_DIR` cùng giá trị khi chạy launcher.
`settings.toml` được khởi tạo khi cài lần đầu và giữ nguyên qua các lần build
tiếp theo để không ghi đè lựa chọn model đã lưu trong ứng dụng.

Để chỉ chuẩn bị Node, chạy `cmake -P cmake/setup_node.cmake`.
Trên Linux, Node nằm ở `executable/node/bin/node`. Khi đổi phiên bản, cập nhật
version và checksum từng archive trong `configs/node-runtime.json` cùng path
Node phù hợp với hệ điều hành trong `configs/runtime.toml`.

Các test của package tắt theo mặc định. Cấu hình với `-DHH_BUILD_TESTS=ON`
nếu muốn tạo các target test.

## Bộ cài Windows nội bộ

Để đóng gói các artifact production đã build thành Setup `.exe` offline, xem
[quy trình phát hành Windows x64](scripts/release/README.md) và
[các nguồn tham khảo production](docs/INTERNAL_WINDOWS_SETUP.md).

## Dùng từ CLI C++ bên ngoài

Header tổng hợp là `#include <homegrowh_harness>`. CMake target tương ứng là
`homegrowh_harness::homegrowh_harness`:

```cmake
add_subdirectory("D:/homegrowh_harness" "${CMAKE_BINARY_DIR}/homegrowh_harness")
add_executable(my_cli main.cpp)
target_link_libraries(my_cli PRIVATE homegrowh_harness::homegrowh_harness)
```

CLI vẫn có thể include một header package riêng và link đúng package khi không
cần toàn bộ API. Các path runtime được khai báo explicit trong
`configs/runtime.toml` dưới `[runtime]`; runtime không tự tìm qua
PATH, environment variable hoặc vị trí tương đối cạnh executable.

Session lấy quyền runtime từ hai entry `runtime.executable_directory` và
`runtime.config_directory`. Cấu hình hiện tại cấp `read_only` cho toàn bộ cây
`executable/` và `configs/`, bao gồm file con hiện có và file con tạo sau đó.
Các entry artifact chỉ khai báo path; root quyền phải resolve tới thư mục.
`workspaces[].registry_mode` và `[runtime].registry_mode` nhận `refresh` hoặc `reconcile`.
Cả hai mode dùng OS trực tiếp, không lưu trạng thái đăng ký ra đĩa;
`reconcile` bỏ qua quyền đúng và sửa quyền thiếu/lệch. Sandbox từ chối
symbolic link, junction/reparse point và hard link, không theo hoặc sửa quyền đích link.

`sandbox::registry()` đăng ký quyền và trả lỗi từng path. `sandbox::process()`
chỉ dùng config đã chuẩn bị; bỏ qua registry để child nhận ACCESS_DENIED/EACCES
tự nhiên khi truy cập. Session runtime protocol 4 nhận
`{sessions:[...],workspaces:[{path,filesystem_access,registry_mode}]}` và dùng `session_id`
để định tuyến từng Session. Registrar chạy riêng, đăng ký từng workspace tuần tự;
Session bind đúng path + access từ `sandbox_config`, đủ mọi root mới ready;
workspace độc lập chưa xong không ngăn Session chạy. Network dùng trực tiếp từ
config Session, không chờ registry. Bootstrap chuẩn bị quyền runtime
qua `register_runtime_permissions`; `register_session` chỉ dùng config/quyền đã chuẩn bị.
Tool worker không tự đăng ký hoặc sửa quyền.

`configs/settings.toml` chứa model, storage và conversation. `settings_path` trong
Session API, `open_runtime` và `set_credential` trỏ tới file runtime riêng.
Test caller khai báo `runtime_config_path` trong `tests/session.json`; đường dẫn
relative được resolve từ thư mục chứa JSON này. Tham số settings của test caller
vẫn là file model dùng để lấy endpoint.
