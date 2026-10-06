# Khối Sessions

## 1. Trách nhiệm và boundary

`package/sessions` sở hữu vòng đời Session và điều phối Provider, context,
credential, sandbox, tool runtime và EventPort. Session gọi public facade của
các library; library không biết Session hay policy cấp phép của caller.

Public C++ facade là `package/sessions/include/session`. Executable
`session_runtime` chuyển command IPC thành lời gọi facade này. Plugin
`plugins/session-api` chuyển API TypeScript thành command và giữ nguyên lỗi
có cấu trúc ở hai chiều.

Model chuẩn bị quyền workspace và publish nhiều Session được mô tả riêng tại
[SESSION_SANDBOX_PERMISSION_MODEL.md](SESSION_SANDBOX_PERMISSION_MODEL.md).

## 2. Flow công khai

~~~text
register_runtime_permissions (bootstrap explicit)
  -> register_session
  -> request
  -> declare_request
  -> start_request
  -> streaming
       request_status
       approve_tool(turn_id, tool_index), từng tool theo thứ tự
       complete_request(turn_id)
  -> request nếu model có tool, hoặc finished nếu không có tool
  -> close_session
  -> closed
~~~

`declare_request` chỉ chuẩn bị metadata: compact, context usage, context limit,
model và provider. `start_request` consume RequestStage, tạo snapshot input,
khởi chạy model ở background và trả turn id ngay.

Trong state `streaming`, model tiếp tục stream trong khi caller inspect queue
và cấp phép từng tool. Việc parse xong, phát event hoặc model kết thúc không tự
cấp phép cho tool.

`complete_request` là barrier: model phải kết thúc và mọi tool phải có result.
Nó đóng tool worker của lượt, commit history/usage và chuyển state. Caller chỉ
được bắt đầu request kế tiếp sau barrier này.

## 3. API và ownership

~~~cpp
Session register_session(SessionConfig&& config);
void register_runtime_permissions(SessionConfig& config);
SessionResult close_session(Session&& session);

RequestStage declare_request(Session& session);
std::uint64_t start_request(Session& session, RequestStage&& stage);
StreamingRequestStatus request_status(Session& session);
StreamingRequestStatus wait_request(Session& session);
void approve_tool(Session& session, std::uint64_t turn_id, std::uint64_t tool_index);
void complete_request(Session& session, std::uint64_t turn_id);

LoopResult loop(SessionConfig&& config);
~~~

Session và RequestStage không copy được. Config được move vào Session; stage
được move vào `start_request`; `close_session` consume Session và chuyển quyền
sở hữu history/usage cho caller.

RequestStage mang generation và token. Session kiểm tra state, generation và
token trước khi bắt đầu request. Stage đã consume hoặc thuộc generation khác
không thể khởi chạy thêm request.

`SessionData` sở hữu config, context, checkpoint, timeout, ToolCallHandler và
StreamingTurn. StreamingTurn sở hữu model thread, snapshot input, queue, result
và mutex. Thread dừng và join trước khi các dependency của Session bị hủy.
ToolWorker sở hữu tiến trình tool và stream qua RAII.

## 4. Provider và hàng đợi tool

Provider lấy từ SessionConfig: OpenAI, DeepSeek hoặc Bonsai. Provider forward raw
SSE event data; Session tự sở hữu `ToolStreamParser` để ghép tool call và tạo
snapshot `{tool_index, tool_call, ready}`. Provider không chứa tool parser.

Với policy `complete_json`, call có id/type/name đầy đủ và arguments JSON
object/array hoàn chỉnh trở thành ready. Với `explicit_end`, cần thêm rule end
cho call đó; EOF không thay thế end của call hợp lệ. Call ready được chốt semantic một lần;
thay đổi id, name hoặc arguments sau đó là protocol error. Thay đổi whitespace
không làm đổi semantic arguments.

Các fragment đang stream cập nhật queue. Queue giữ thứ tự index; một tool đến
trước không được vượt qua head còn thiếu. Call chưa hợp lệ khi model kết thúc
được đưa cho tool runtime để trả tool result lỗi theo contract của runtime.

Status có các field:

| Field | Ý nghĩa |
| --- | --- |
| turn_id | Lượt model hiện tại |
| model_finished | Model đã kết thúc |
| tools_seen | Số call đã thấy |
| tools_completed | Số call đã có result |
| next_tool | Head với tool_index, tool_call, ready; hoặc null |
| context_usage | Checkpoint cộng estimate result mới |
| context_limit | Giới hạn context |
| checkpoint_exact | Baseline đã được thay bằng usage thực |

`approve_tool` cấp phép đúng một head ready. Turn id stale, index sai thứ tự,
call chưa ready hoặc call đã chạy không được thực thi. Lỗi kiểm tra quyền này
giữ Session streaming để caller có thể gửi lại lệnh hợp lệ.

## 5. Tiến trình tool sống lâu

ToolCallHandler chỉ khởi tạo ToolWorker khi caller approve tool đầu tiên.
Worker chạy một `tool_runtime` qua API stream của sandbox. Bootstrap mang
settings path và tool definitions. Sau bootstrap, mỗi lần approve gửi đúng một
frame tool call và chờ một result tương ứng.

~~~text
approve_tool đầu tiên -> khởi tạo broker -> gửi tool 0 -> nhận result 0
                                       -> chờ
approve_tool tiếp theo -----------------> gửi tool 1 -> nhận result 1
                                       -> chờ
complete_request -----------------------> kết thúc broker
~~~

Broker sống trong cả lượt model. Các worker Node/native do broker dispatch có
vòng đời của từng tool. Tool chạy tuần tự; giữ broker sống không tự cho phép
tool tiếp theo chạy.

Broker dùng quyền workspace/runtime đã được registrar/bootstrap chuẩn bị. Sandbox filesystem,
network và timeout lấy từ config của caller. Library không chọn quyền theo tên
tool. Close hoặc lỗi request/tool sẽ hủy worker và dừng model stream.

## 6. Context, usage và compaction

Trước request, `declare_request` trả checkpoint của history/tool definitions
cộng estimate `session_current`. Model thread sở hữu snapshot input; result
mới không sửa input của request đang gửi.

Ngay khi một tool trả result, StreamingTurn ghi result theo call id và Session
cập nhật `session_current`. Status/event context usage được cập nhật theo từng
tool, kể cả khi model vẫn stream.

Baseline trước khi usage về là estimate. Khi Provider trả usage thực, Session
thay baseline bằng checkpoint và tính lại estimate của toàn bộ result đã nhận.
Checkpoint không bị cộng nhiều lần và result đã nhận không bị xóa.

Checkpoint theo provider:

| Provider | Context usage |
| --- | --- |
| OpenAI | total_tokens |
| DeepSeek | total_tokens |
| Bonsai | cache_n + prompt_n + predicted_n |

Compaction được quyết định ở request boundary và sau từng tool result. Message
body thực tế đã gửi Provider (`history` hoặc summary của history, cộng
`session_current`) trở thành base cho request kế tiếp. Canonical tool call được
gắn vào `history`, còn tool result được giữ trong `session_current`. Nếu
`usage_checkpoint(history) + estimate(session_current)` vượt ngưỡng thì Session
compact chỉ `history`, giữ nguyên `session_current`, rồi cho tool kế tiếp chạy.
Provider stream hiện tại vẫn chạy độc lập trên message body snapshot đã nhận.
Chi tiết nằm trong `docs/BLOCK_COMPACTION.md`.

## 7. Credential, timeout và lỗi

SessionConfig mang credential signature. Session resolve credential qua public
facade của secrets tại request boundary; raw API key không nằm trong config
công khai và không được đưa vào command line của tool worker.

Timeout nhận `-1` hoặc số nguyên dương và được normalize khi register Session.
Tool timeout giới hạn việc chờ result/đóng worker. Close và lỗi thực thi hủy
tiến trình tool cùng các child, đồng thời dừng model thread.

Lỗi có đúng sáu field theo `docs/ERROR_SCHEMA.md`:

~~~text
source, operation, type, message, data[], causes[]
~~~

Boundary bảo toàn lỗi gốc, gồm native code/category/path và cây causes.
`ErrorException` giữ Error có cấu trúc khi đi qua C++ exception API. Runtime,
plugin và CLI giữ nguyên error này trong Result và error event. Lỗi cleanup
độc lập được giữ riêng hoặc trong causes theo contract, không ghi đè lỗi chính.

## 8. Runtime IPC và caller

Runtime protocol version là 4. Config đăng ký là
`{sessions:[...],workspaces:[{path,filesystem_access,registry_mode}]}`.
Luồng registrar của Session gọi registry tuần tự từng workspace. Dependency lấy
từ `sandbox_config`, khớp exact path + access, bind bằng `config::use`; đủ toàn bộ
filesystem root mới publish Session. RO không thay RW và RW không thay RO.
Session thiếu kết quả tương ứng giữ pending tới close/cancel; lỗi registry chỉ
đến Session yêu cầu đúng capability đó. `workspace_registration_failed` giữ lỗi
workspace không có Session phụ thuộc và không đóng runtime. Network không đi qua
workspace registry; `SessionConfig::network_access` được chuyển trực tiếp xuống
`process_request::network` và enforce khi tạo child process.
Registrar/bootstrap gọi `register_runtime_permissions`
riêng trước khi tạo Session. `register_session` consume `runtime_config`, không
đăng ký quyền; tool worker chỉ dùng quyền. Các command theo Session nhận `session_id` là index uint64 từ 0;
event có reference cùng tên. Register trả state registering; session_ready và
session_registration_failed báo riêng từng Session. Lệnh chỉ chờ Session được
chọn, không chờ batch. Close dừng/join registrar rồi đóng toàn bộ batch và trả kết quả từng Session.
Command CBOR và plugin API có mã riêng:

| Thao tác | Runtime opcode | Plugin API ID |
| --- | --- | --- |
| register_session | 1 | 1 |
| declare_request | 2 | 2 |
| start_request | 9 | 18 |
| request_status | 10 | 19 |
| approve_tool | 11 | 20 |
| complete_request | 12 | 21 |
| close | 8 | 8 |

Command id tăng dần. Payload approve chứa `turn_id` và `tool_index`; complete
chứa `turn_id`. Mỗi approve là một lần cấp phép riêng.

Plugin dùng một IPC reader rồi route theo `session_id` vào buffer riêng của từng
Session; không có global Session-event queue. Caller chờ
`stream_event(runtime_id, session_id)` bằng blocking read. Session phát `tool_ready`
cho mỗi tool ready, `request_finished` khi model xong và `request_failed`
với `{turn_id, error}` khi request lỗi. `request_status` chỉ đọc snapshot khi
có thông báo cần xử lý, không polling. Caller theo dõi event liên tục trước
khi inspect status để không bỏ lỡ thay đổi xảy ra trong lúc gửi command.

`loop()` là caller tự động: nó dùng `wait_request` để chờ condition variable,
rồi gọi `approve_tool` riêng cho từng head. `wait_request` chỉ dành cho caller
C++ sở hữu Session; IPC dùng luồng event để vẫn gửi close/approve khi chờ.

CLI test `tests/session_runtime_cli.ts` chờ nhập `approve` cho mỗi tool.
Caller test có thể đặt `HH_TEST_AUTO_APPROVE_TOOLS=1` để tự cấp phép; Session
runtime vẫn nhận một command approve riêng cho mỗi tool.

## 9. Kiểm chứng

- Stage API test kiểm tra ownership và các facade công khai.
- Streaming integration chạy cả ba provider, kiểm tra queue, quyền từng tool,
  một broker cho nhiều tool, usage cập nhật ngay, complete barrier và close.
- Tool/error boundary test kiểm tra lỗi gốc giữ nguyên qua sandbox và IPC.
- CLI test kiểm tra gating, lifecycle và lỗi tool/stream/cleanup.
