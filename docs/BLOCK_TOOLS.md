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

Schema public của cả bảy tool nằm tại:

~~~text
lib/tools/src/tool_definitions.json
~~~

TypeScript toolDefinition(name) đọc file JSON này và trả structured clone.

Build tổng đóng gói file này cạnh executable `tool_runtime` tại
`executable/tool_runtime_tools/tool_definitions.json`. App/host có thể lấy path
explicit từ:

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

Sessions lấy timeout process từ `SessionConfig::tool_result_timeout_ms` sau khi
validate/normalize. Quyền filesystem và network do caller khai báo trong
`SessionConfig::sandbox_config` cho cả process tool_runtime; runtime không tự
đổi quyền sandbox theo tên tool.

Sessions CLI kiểm tra và canonicalize workspace trước khi tạo SessionConfig.

## 5. TypeScript execution path

Sáu TypeScript tool chạy qua Node tool host:

~~~text
sessions::approve_tool
  ↓
sandbox::process(tool_runtime, process_stream)
  ↓
validate và normalize OpenAI function call
  ↓
Node
  ↓
tool_runtime_tools/src/_runtime/tool_host.js
  ↓
selected TypeScript tool
~~~

Sandbox config được áp khi Sessions khởi chạy tool_runtime. Worker Node là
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
sandbox::process(tool_runtime, process_stream)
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

Sessions tạo `sandbox::process_request` rồi gọi `sandbox::process(..., process_stream)`
để chạy executable tool_runtime. Process sống trong cả lượt model và nhận đúng một
frame cho mỗi lần `approve_tool`. Nó chờ giữa các lần cấp phép. Tool runtime dùng process API nội bộ để chạy Node hoặc
edit_file dưới quyền của process đã được tạo.

Request của Sessions mang:

~~~text
executable
working directory
stdin
timeout
config gồm filesystem và network
refresh
runtime_config
runtime_registry_mode
~~~

`request.results` giữ:

~~~text
started
timed_out
terminated
exit_code
os_error_before_termination
final_error
config.final_error
config.path_errors
~~~

Lỗi config, launch, timeout hoặc output sai được Sessions báo bằng exception;
nếu runtime đã trả JSON hợp lệ thì lỗi nghiệp vụ của tool nằm trong tool
result. Không còn executable broker `sandbox_process`.

## 8. Filesystem modes

Session có hai nhóm policy độc lập:

~~~text
config          -> sandbox_config
registry mode   -> workspace_registry_mode

runtime_config  -> quyền cho runtime artifacts
runtime_registry_mode -> [runtime].registry_mode
~~~

Các field mode nhận `refresh` hoặc `reconcile`; C++ dùng
`sandbox::registry_mode`, TOML/JSON dùng string. Mặc định C++/caller là
`reconcile`. Mode sai trả lỗi cấu hình, giữ field và giá trị gốc.

File `configs/runtime.toml` sở hữu table `[runtime]`; `configs/settings.toml`
chứa model/app. Session, `open_runtime` và `set_credential` nhận file runtime
qua `settings_path`. Runtime policy lấy path/access từ hai entry thư mục:

~~~toml
[runtime]
refresh = "refresh"
executable_directory = { path = "D:/homegrowh_harness/executable", access = "read_only" }
config_directory = { path = "D:/homegrowh_harness/configs", access = "read_only" }
session_runtime_executable = { path = "D:/homegrowh_harness/executable/session_runtime.exe" }
credential_executable = { path = "D:/homegrowh_harness/executable/credential.exe" }
tool_runtime_executable = { path = "D:/homegrowh_harness/executable/tool_runtime.exe" }
node_executable = { path = "D:/homegrowh_harness/executable/node/node.exe" }
edit_file_executable = { path = "D:/homegrowh_harness/executable/edit_file.exe" }
tool_host = { path = "D:/homegrowh_harness/executable/tool_runtime_tools/src/_runtime/tool_host.js" }
tool_runtime_tools = { path = "D:/homegrowh_harness/executable/tool_runtime_tools" }
tool_definitions = { path = "D:/homegrowh_harness/executable/tool_runtime_tools/tool_definitions.json" }
~~~

Root policy phải resolve tới thư mục. Hai access hợp lệ là `read_only` và
`read_write`; Session không hardcode quyền của runtime. Artifact phải nằm trong
`executable_directory`, runtime TOML phải nằm trong `config_directory`.
Node được tải theo version/checksum trong `configs/node-runtime.json`.
Definitions truyền qua stdin tool runtime; file trong executable nhận quyền
từ cây này.

Session dùng mode đã cấu hình khi tạo worker đầu tiên, sau đó chuyển từng nhóm
sang `reconcile` khi tạo worker tiếp theo:

~~~cpp
process.workspace_registry_mode = std::exchange(
    workspace_registry_mode_, sandbox::registry_mode::reconcile);
process.runtime_registry_mode = std::exchange(
    runtime_registry_mode_, sandbox::registry_mode::reconcile);
~~~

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

`release(path)` tính trực tiếp cả hai identity access từ root explicit, duyệt
cây và bỏ ACE đúng SID. `release_all(paths)` nhận danh sách root từ caller.
Lỗi vẫn giữ đầy đủ theo path, không có retry ẩn.

Linux dùng `lstat` kiểm tra cây, từ chối symbolic link và hard link.
Không đổi quyền host; hai mode đều dựng và áp Landlock native cho mỗi child
từ các root đã kiểm tra trực tiếp.
Release không thể gỡ Landlock của process đang chạy.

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

> Schema có một nguồn tại lib/tools/src/tool_definitions.json; Sessions chạy executable tool_runtime qua sandbox để thực thi cùng tập tool.
