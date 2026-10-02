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

Runtime lấy executable từ settings:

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
runtime_refresh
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

## 8. refresh semantics

refresh không có nghĩa tạo capability identity mới.

Trong Sessions có hai nhóm config độc lập:

~~~text
config          -> sandbox config do caller truyền vào
refresh         -> refresh_workspace

runtime_config  -> quyền cho runtime artifacts
runtime_refresh -> [runtime].refresh
~~~

`runtime_config` chứa quyền cho toàn bộ hai cây thư mục `executable` và `configs`.
Session lấy path và access từ hai entry thư mục trong `[runtime]`; sandbox không
chấp nhận file làm root quyền. Node được setup tải theo phiên bản và checksum
ghim trong `configs/node-runtime.json`, đặt tại `executable/node`.

~~~toml
[runtime]
refresh = true
executable_directory = { path = "D:/homegrowh_harness/executable", access = "read_only" }
config_directory = { path = "D:/homegrowh_harness/configs", access = "read_only" }
tool_runtime_executable = { path = "D:/homegrowh_harness/executable/tool_runtime.exe" }
node_executable = { path = "D:/homegrowh_harness/executable/node/node.exe" }
edit_file_executable = { path = "D:/homegrowh_harness/executable/edit_file.exe" }
tool_host = { path = "D:/homegrowh_harness/executable/tool_runtime_tools/src/_runtime/tool_host.js" }
tool_runtime_tools = { path = "D:/homegrowh_harness/executable/tool_runtime_tools" }
~~~

`tool_definitions` vẫn là path dành cho app/host nạp schema:

~~~toml
tool_definitions = { path = "..." }
~~~

Agent nhận definitions qua stdin của `tool_runtime`. File definitions nằm trong
`executable` cũng nhận quyền đọc từ cây thư mục này.

Session không hardcode access mode cho hai thư mục. Giá trị hợp lệ là
`read_only` hoặc `read_write`; giá trị khác fail với `configuration_error`.
Các path runtime chạy trong sandbox phải nằm trong `executable_directory`, và
settings TOML phải nằm trong `config_directory`; path nằm ngoài fail khi nạp config.

Hai cờ refresh đều được consume riêng khi chạy tool call đầu tiên:

~~~cpp
process.refresh = std::exchange(refresh_pending_, false);
process.runtime_refresh = std::exchange(runtime_refresh_pending_, false);
~~~

Sau đó các tool execution còn lại dùng `false` cho đúng nhóm tương ứng.

### Windows refresh=true

Registry:

1. canonicalize path;
2. derive deterministic capability name/SID từ capability signature + canonical path + access mode;
3. nếu registry đã có entry thì kiểm tra name/SID phải khớp;
4. giữ mutex riêng của capability, ghi durable marker `acl_ready=false`;
5. duyệt root và descendants ngoài mutex chung, cấp ACL theo batch đã cấu hình
   (mặc định tối đa 1.000 đối tượng, tính cả root, thư mục và file); mỗi batch giữ mutex chung và đọc lại
   registry state;
6. nhả mutex chung giữa các batch; chỉ commit `acl_ready=true` sau khi toàn bộ cây
   hoàn tất và không có lỗi nghiêm trọng.

reconcile_acl chỉ bỏ qua khi ACL hiện tại đã compatible. Nếu ACE của capability đã bị xóa bên ngoài, refresh=true sẽ apply lại ACL cho cùng deterministic SID rồi verify lại.

Refresh là thao tác explicit tại thời điểm registration. Không có watcher tự động sửa ACL sau đó.

### Windows refresh=false

reuse:

- yêu cầu capability đã có trong durable registry;
- derive lại deterministic identity để validate;
- không probe ACL;
- không repair ACL;
- không mutate registry state.

Nếu ACL đã bị thay đổi ngoài hệ thống, filesystem operation thật được phép fail và trả lỗi OS gốc.

Release ACL thuộc registry nội bộ của sandbox, không thuộc refresh.

## 9. Durable Windows registry

Default state:

~~~text
%LOCALAPPDATA%/<capability_signature>/sandbox-registry.state
~~~

Override:

~~~text
HOMEGROWPH_SANDBOX_REGISTRY_STATE
~~~

Registry state được khóa bằng mutex:

~~~text
Local\HomegrowphHarness.Sandbox.Registry
~~~

Mặc định batch là 1.000 đối tượng và thời gian chờ mutex là 5.000 ms; cấu hình
build nằm trong `lib/sandbox/src/configs/registry.cmake`, qua các biến CMake
`SANDBOX_ACL_BATCH_LIMIT` và `SANDBOX_REGISTRY_LOCK_TIMEOUT_MS`. CMake sinh header
private từ `registry_config.h.in`; thay đổi cấu hình cần configure/build lại.

Mutex chung chỉ được giữ khi đọc/commit state hoặc xử lý một batch theo giới hạn
đã cấu hình. Mỗi capability SID có mutex riêng dưới tên
`Local\HomegrowphHarness.Sandbox.Registry.Capability.<SID>` để refresh và release
của cùng capability không chạy chồng nhau. Không chờ mutex capability trong lúc
giữ mutex chung; các capability khác có thể tiếp tục giữa các batch.

`SetFileSecurityW` cập nhật từng đối tượng, giữ trạng thái bảo vệ DACL và cờ
kế thừa cho đối tượng mới. Không gọi API tự lan ACL xuống toàn cây vì sẽ vượt
giới hạn batch. Release cũng dùng batch và xóa cả ACE explicit lẫn inherited
đúng SID của entry; chỉ xóa durable entry khi dọn cả cây thành công. Marker
`acl_ready=false` vẫn tồn tại nếu lỗi hoặc tiến trình dừng giữa chừng; reuse trả
`incomplete_registration` cho tới khi explicit refresh/release hoàn tất.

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
