# BLOCK TOOLS

## 1. Hai public surface hiện tại

Tool stack hiện có hai public entrypoint phục vụ hai loại consumer.

TypeScript facade:

~~~ts
import * as tools from "@hh/tools";
~~~

C++ Sessions chạy executable `tool_runtime` qua `sandbox::process`, gửi tool
call dưới dạng JSON qua stdin và nhận kết quả JSON từ stdout. `tool_runtime`
không còn header hoặc hàm C++ public để include. @hh/tools vẫn là facade public
cho consumer TypeScript.

## 2. Public tools

@hh/tools export đúng bảy hàm:

~~~text
read
write
edit_file
glob
grep
webfetch
todowrite
~~~

Mỗi hàm có dạng:

~~~ts
await tools.read(toolCall, context);
tools.read.definition;
~~~

Root facade không yêu cầu consumer import registry, _shared, read_file hoặc implementation nội bộ.

## 3. Một nguồn schema

Nguồn duy nhất được chỉnh sửa cho schema public nằm tại:

~~~text
package/tools/src/tool_definitions.json
~~~

TypeScript toolDefinition(name) đọc file JSON này và trả structured clone.

TypeScript tự sinh bản JSON trong `package/tools/dist/src/` khi build.
Packaging chỉ chép cây `dist` một lần vào `executable/tool_runtime_tools/`;
Host và Node runtime cùng dùng bản đã đóng gói tại
`executable/tool_runtime_tools/src/tool_definitions.json`. Không tạo thêm bản
JSON ở thư mục cha. Cấu hình đường dẫn trong `configs/settings.toml` qua
`tool_definitions_path`.

~~~toml
[runtime]
tool_definitions = { path = "..." }
~~~

Host nạp schema rồi truyền vào `SessionConfig::tool_definitions`. Khi chạy tool,
Sessions gửi chính JSON này cho `tool_runtime` qua stdin. `tool_runtime` không mở
file definitions bên trong sandbox. Không có provider-side bản sao schema cần
đồng bộ thủ công.

## 4. Runtime registry

Executable tool_runtime đăng ký worker như sau:

| Tool | Worker |
| --- | --- |
| read | TypeScript/Node |
| write | TypeScript/Node |
| glob | TypeScript/Node |
| grep | TypeScript/Node |
| webfetch | TypeScript/Node |
| todowrite | TypeScript/Node |
| edit_file | native C++ executable |

Sessions lấy thời hạn chờ **kết quả của từng tool** từ
`SessionConfig::tool_result_timeout_ms` sau khi validate/normalize; `-1` là
chờ không giới hạn. Tool quá hạn được dừng riêng và trả về `tool_result`
chứa lỗi `timeout` có cấu trúc để model xử lý trong request tiếp theo;
không kết thúc Session và không áp dụng giá trị này cho EOF của broker.
Native `Shell` nằm độc lập trong `lib/shell/`: API tại
`include/shell`, implementation tại `src/shell.cpp`, backend OS tại
`src/windows/process.cpp` và `src/linux/process.cpp`, giao thức executable tại
`executable/shell.cpp`. Build xuất `shell_tool.exe` trên Windows và
`shell_tool` trên Linux. `tool_runtime` đọc `runtime.native_tools` từ
cấu hình để gọi executable bằng giao thức native chung, không include mã Shell.
Shell không có timeout riêng; schema không nhận `timeout`. Hạn chờ kết quả
do Session quyết định.
Quyền filesystem và network do caller khai báo trong
`SessionConfig::sandbox_config` cho cả process tool_runtime; runtime không tự
đổi quyền sandbox theo tên tool.

Sessions CLI kiểm tra và canonicalize workspace trước khi tạo SessionConfig.

## 5. TypeScript execution path

Sáu TypeScript tool chạy qua Node tool host:

~~~text
sessions::approve_tool
  ↓
sandbox::process(request)
  ↓
validate và normalize OpenAI function call
  ↓
Node
  ↓
tool_runtime_tools/src/_runtime/tool_host.js
  ↓
selected TypeScript tool
~~~

Sandbox config chọn quyền đã đăng ký khi Sessions khởi chạy tool_runtime. Worker Node là
child process do tool_runtime tạo.

Tool host nhận:

~~~text
tool name
normalized toolCall
repositoryPath
readFiles state
~~~

Sau khi worker thành công, readFiles trả về được merge vào state theo workspace.

## 6. Native edit_file

edit_file là native tool:

~~~text
sessions::approve_tool
  ↓
sandbox::process(request)
  ↓
executable/edit_file[.exe]
  ↓
--toolcall-stdin
~~~

Runtime lấy executable từ file `configs/runtime.toml` qua `settings_path`:

~~~toml
[runtime]
edit_file_executable = { path = "...", access = "read_only" }
~~~

## 7. Sandbox process boundary

Sessions tạo `sandbox::process_request` rồi gọi `sandbox::process(request)`
để chạy executable tool_runtime. Process sống trong cả lượt model và nhận đúng một
frame cho mỗi lần `approve_tool`. Nó chờ giữa các lần cấp phép. Tool runtime dùng process API nội bộ để chạy Node hoặc
edit_file dưới quyền của process đã được tạo.

Request của Sessions mang:

~~~text
executable
working directory
stdin_data hoặc stdin_source
stdout_sink
timeout
config gồm filesystem và network
runtime_config
~~~

`request.results` giữ:

~~~text
started
timed_out
terminated
cancelled
exit_code
os_error_before_termination
final_error
~~~

Lỗi config, launch, timeout hoặc output sai được Sessions báo bằng exception;
nếu runtime đã trả JSON hợp lệ thì lỗi nghiệp vụ của tool nằm trong tool
result. Không còn executable broker `sandbox_process`.

## 8. Filesystem modes

Session runtime config chứa `sessions` và `workspaces`. Mỗi workspace khai báo
`path`, `filesystem_access` và `registry_mode` (`refresh` hoặc `reconcile`). Sandbox registry
chỉ đăng ký một root/quyền. Session sở hữu batch và gọi API này tuần tự trên luồng
registrar riêng; kết quả bind theo exact path + access trong `sandbox_config`.
Session chỉ được công bố ready sau khi đủ mọi filesystem root nó yêu cầu để
caller gửi declare/start/approve trong khi workspace khác đang được đăng ký.

`SessionConfig::sandbox_config` và `process_request::config` chỉ chọn quyền dùng.
`runtime_config` chọn quyền cho runtime artifacts. Session đăng ký riêng các
directory runtime qua bước bootstrap explicit `register_runtime_permissions`,
gắn resource vào `runtime_config` trước khi gọi `register_session`. Tạo Session chỉ
consume config/quyền. Tool worker
và sandbox process không quét cây, sửa ACL, đăng ký lại hoặc xác minh registration.
Thiếu workspace registration dẫn tới ACCESS_DENIED/EACCES thật trong tool results.

File `configs/runtime.toml` sở hữu table `[runtime]`; `configs/settings.toml`
chứa model/app. Session, `open_runtime` và `set_credential` nhận file runtime
qua `settings_path`. Runtime policy lấy path/access từ hai entry thư mục:

~~~toml
[runtime]
registry_mode = "reconcile"
executable_directory = { path = "D:/homegrowh_harness/executable", access = "read_only" }
config_directory = { path = "D:/homegrowh_harness/configs", access = "read_only" }
tool_runtime_executable = { path = "D:/homegrowh_harness/executable/tool_runtime.exe" }
~~~

Artifact phải nằm trong `executable_directory`, runtime TOML phải nằm trong
`config_directory`. Access được caller cấu hình, Session không hardcode quyền
runtime. Node/tool host/tools và edit_file có entry path riêng trong runtime TOML.

## 9. Native filesystem operations

Mọi mode kiểm tra/dùng OS trực tiếp. Không có state file, journal, pending
marker, cache, inventory hoặc lock file trên ổ đĩa.

Windows derive capability SID từ canonical root và access:
`refresh` áp lại ACL của từng object; `reconcile` bỏ qua khi ACL native khớp
chính xác, sửa và verify khi policy thiếu/lệch. Mỗi check mở một HANDLE, đọc
metadata bằng `GetFileInformationByHandle` và DACL bằng `GetSecurityInfo`.
Object đúng không dựng/ghi ACL. Lỗi API giữ native code, category và path.

Scope quyền hiện tại và scope kế thừa file/thư mục được kiểm tra riêng.
Giữ đầy đủ ngữ nghĩa `OBJECT_INHERIT_ACE`, `CONTAINER_INHERIT_ACE` và
`INHERIT_ONLY_ACE`. ACE chỉ kế thừa cần một ACE khác cấp quyền hiện tại.
Quyền thừa, deny liên quan hoặc scope thiếu đều cần sửa; ACE của identity khác
và trạng thái DACL protected được giữ.

Symbolic link, junction/reparse point và hard link bị từ chối với
`unsupported_path` theo path gặp lỗi. Root và các thành phần đường dẫn được
kiểm tra trước canonicalization; không theo link hoặc sửa ACL đích của link.
`SetFileSecurityW` cập nhật từng object. ACL kế thừa vẫn áp dụng cho child tạo mới.

Windows đồng bộ qua kernel mutex `Local\\Sandbox.FilesystemAcl` theo batch;
mutex riêng `.Capability.<SID>` giữ suốt operation. Không chờ mutex riêng khi
đang giữ mutex chung. Duyệt cây ngoài mutex chung; batch đọc ACL hiện tại để
giữ các identity cập nhật đồng thời. Mặc định batch 1.000 object và timeout
mutex 5.000 ms, cấu hình qua `lib/sandbox/src/configs/registry.cmake` bằng
`SANDBOX_ACL_BATCH_LIMIT` và `SANDBOX_REGISTRY_LOCK_TIMEOUT_MS`.

Sandbox có hai operation public `registry` và `process`; không có batch hay
mảng workspace/process. Cleanup ACL native dùng trong fixture là detail private.
Linux registry dùng `lstat`, từ chối link, giữ directory handle native bằng RAII;
process dùng các handle explicit để vào domain Landlock của một child, không
mở lại hoặc kiểm tra path và không thay đổi quyền host.

## 10. Tool result contract

Executable tool_runtime nhận OpenAI-style function tool call:

~~~json
{
  "id": "...",
  "type": "function",
  "function": {
    "name": "...",
    "arguments": "{}"
  }
}
~~~

Runtime normalize arguments, kiểm tra schema, dispatch theo registry nội bộ và
trả JSON chứa `tool_call` canonical cùng `result` dạng message role=tool.

Lỗi do runtime tạo được encode trong `result.content`, ví dụ:

~~~text
invalid_tool_call
tool_schema_not_found
invalid_arguments
invalid_tool_output
tool_execution_error
unsupported_tool
~~~

Runtime tự bọc kết quả vào envelope của tool definition. Timeout và lỗi
sandbox::process xảy ra trước khi runtime trả JSON được Sessions báo bằng
exception.

## 11. Boundary

Tools stack chịu trách nhiệm:

~~~text
public tool schema
TypeScript tool implementation
native edit_file route
tool dispatch
structured tool result
~~~

Sessions sở hữu sandbox config và process request để khởi chạy tool_runtime.

Tools stack không chịu trách nhiệm:

~~~text
provider request loop
compaction threshold
assistant parsing
session credential ownership
database persistence
UI rendering
~~~

> Schema chỉ có một nguồn được chỉnh sửa tại package/tools/src/tool_definitions.json; các file trong dist/executable là sản phẩm build, không chỉnh sửa độc lập.
