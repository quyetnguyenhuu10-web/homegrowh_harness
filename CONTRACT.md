# Homegrowh Harness Contract

Đây là contract kiến trúc bắt buộc của repo.

**Đọc file này trước khi sửa code.** Public header, manifest và schema được link
bên dưới là phần chi tiết của contract. Implementation không được tự tạo một
semantic khác với contract này.

## 1. Session là tầng gọi public API của lib

Trong runtime của harness, `package/sessions` là tầng orchestration duy nhất
được compose các public API của thư viện trong `lib/` để thực hiện session flow.

```text
host / plugin / UI
        |
        v
     Session
        |
        +--> public API: provider
        +--> public API: sandbox
        +--> public API: event_port
        +--> public API: secrets
        +--> public API: context_usage
        +--> public API của lib khác khi Session cần capability đó
```

Luật:

- Session chỉ gọi **public facade** của lib; không include/call `src/`,
  `detail` hoặc platform backend của lib.
- Lib là generic capability. Lib không được biết Session, không gọi ngược vào
  Session và không chứa policy riêng của Session.
- Lib phải là **deterministic primitive**: một public operation chỉ thực hiện
  đúng operation đã được caller yêu cầu, dựa trên input explicit và trạng thái
  bên ngoài mà operation đó quan sát tại thời điểm chạy. Lib không được tự tạo
  thêm workflow, vòng điều phối hoặc hành vi cấp cao ngoài contract của operation.
- Lib phải **fail-fast**. Khi operation không thể hoàn thành đúng contract, lib
  trả/throw failure ngay tại boundary của operation và bảo toàn nguyên nhân lỗi;
  không tiếp tục chạy theo một nhánh thay thế chỉ để cố tạo ra success.
- Lib **không tự cứu**. Không fallback sang strategy khác, không tự repair state,
  không tự refresh/recreate/reconnect/recover một resource chỉ vì operation hiện
  tại thất bại, trừ khi chính public operation được caller gọi có semantic explicit
  là thực hiện hành động đó.
- Lib **không retry**. Một lời gọi public API tương ứng một lần thực hiện semantic
  operation. Retry, backoff, circuit breaker, replay và quyết định thử lại thuộc
  caller/Session/host phù hợp; không được ẩn bên trong lib.
- Lib **không quản lý** policy hoặc lifecycle cấp cao. Lib không sở hữu pool,
  scheduler, supervisor, multi-session orchestration, health policy, restart
  policy, recovery policy hay background manager để quyết định thay caller.
  Lib có thể sở hữu resource nội bộ cần thiết để hoàn thành **một operation hoặc
  một object primitive theo public contract**, nhưng không được nâng resource đó
  thành một hệ quản lý tự trị.
- Nếu cần retry, recovery, prewarm, replacement, scheduling, concurrency limit,
  multi-session hoặc bất kỳ policy cấp cao nào, tầng sở hữu policy phải compose
  public lib API từ bên ngoài. Không được đẩy policy xuống lib để làm lib
  "thông minh" hơn.
- Host, plugin và UI không xuyên qua Session để tự ghép các lib thành một
  session flow khác. Boundary bên ngoài dùng Session API hoặc adapter/plugin
  công khai của Session.
- Việc một lib có public API không có nghĩa mọi tầng đều được phép compose nó
  vào agent/session runtime. Public API là contract của capability; Session là
  owner của orchestration.

Đọc chi tiết trước khi sửa Session hoặc lib:

- [`package/sessions/include/session`](package/sessions/include/session) — public Session API.
- [`docs/API_REFERENCE.md`](docs/API_REFERENCE.md) — danh mục public API.
- [`lib/context_usage/include/context_usage`](lib/context_usage/include/context_usage)
- [`lib/event_port/include/event_port`](lib/event_port/include/event_port)
- [`package/sessions/include/session_contract.h`](package/sessions/include/session_contract.h) — Session-owned transport metadata, usage and callback types.
- [`lib/model_protocol/include/model_protocol`](lib/model_protocol/include/model_protocol) — canonical V2 HTTP/SSE/protocol API.
- [`lib/sandbox/include/sandbox`](lib/sandbox/include/sandbox)
- [`lib/secrets/include/secrets`](lib/secrets/include/secrets)
- [`lib/message_hub/include/message_hub`](lib/message_hub/include/message_hub) — addressed binary IPC API.

### Native Session V2 filesystem execution

Trong Desktop, Chat Workspace giữ lease quyền và khởi động `session_tool_executor_v2`
cho từng Send trước Request đầu tiên. Session giữ điều phối tool gốc, bao gồm
`Execute`, `ToolCatalog`, MCP, phê duyệt và lịch sử model. Chat gửi tool packet
đã được kiểm tra qua **stdin/stdout JSONL** của native executor con, không mở
thêm Hub/Named Pipe của Chat để tiếp nhận request. Tiến trình này dùng
policy từ Workspace và trả cặp call/result nguyên gốc cùng event native liên quan.
Session phát cặp `tool_call`/`tool_result` và event con theo EventPort gốc trước khi
chiếu bản sao kết quả sang model. Root chuyển EventPort theo thứ tự qua SSE để
Workspace dùng Tool Status và Parse Token hiện có. IPC còn lại trong Root chỉ
là kết nối Root Native Session ↔ Root-local tool transport; Chat Tool Executor
không còn mở Named Pipe riêng. Địa chỉ Named Pipe của Chat không được truyền
qua Session Config hoặc HTTP Send đến Root.

**Tool-result transport:** Root phát `tool_request` có `requestId`,
`conversationId`, `sendId`, operation và packet nguyên bản qua private
`/session-events` SSE. Chat bóc envelope, thực thi bằng executor đã giữ lease,
rồi gọi `POST /v1/tool/result` với cùng identity và native result packet.
Với yêu cầu thực thi, Chat trả đủ `conversationId`, `sendId`, `turnId`,
`toolIndex`, `toolCallId`; Root đối chiếu cả năm trường với request đang
pending trước khi trả nguyên kết quả tới Native Session. HTTP POST không phát `tool_result` EventPort, không render và không
ghi SQLite; Session gốc là nguồn phát `tool_result` hoàn tất duy nhất. Replay
SSE không được gây thực thi tool trùng và HTTP retry không cấp kết quả hai lần.
Chat xử lý và áp dụng quyền ngay khi thực thi tool call đã nhận. UI Chat xác
nhận quyền với Chat, và executor áp dụng quyền trên lease của Send hiện tại.
Tool Result gốc là phản hồi của tool call qua Root.

**Direct Session admission boundary:** Chat Workspace sở hữu lựa chọn model,
`map_static_config`, provider profile, native tool executor và lease của từng Send.
Chat tự khởi tạo executor từ cấu hình cục bộ và tự đóng/cleanup trên shutdown;
Root không gửi `executor.start` hoặc `executor.close` cho Chat.
Chat gọi `map_static_config` để lấy đủ model, protocol, context, conversation,
tool definitions và runtime options, nhưng **loại `protocol.registry_path` và
`runtime.runtime_path` khỏi HTTP payload**: đó là đường dẫn máy Chat. Root chỉ
khôi phục hai trường này từ cấu hình Root-local đã kiểm chứng trước khi đăng
ký Native Session, từ chối bất kỳ payload nào cố chỉ định hai đường dẫn hoặc
field runtime/protocol ngoài contract. Không bỏ `credential_signature`,
`transport_id`, `reasoning_effort`, multimodal, compaction prompt, context
limits hay timeout khỏi cấu hình model/session gốc.
Chat là chủ sở hữu duy nhất của MCP Manager, MCP Client Runtime, cấu hình,
kết nối MCP Server và catalog tool MCP. Root không khởi tạo MCP Manager,
không nạp MCP config và không cấp MCP IPC route cho Native Session; quản trị
MCP chỉ được chuyển tới Chat khi Chat đang sẵn sàng, nếu thiếu Chat thì
fail closed. Root vẫn điều phối `tool_call`/`tool_result` của Native Session,
nhưng không thực thi hay quản lý kết nối MCP.
Sau khi chuẩn bị thành công, caller gửi JSON `{request, model}`
đến `POST /v1/session/send`. Request mang `conversationId`, `sendId`,
`text` và ảnh của hội thoại nếu có. Model mang `staticConfig`,
`provider` và `profile`. Root giải quyết đường dẫn local từ cấu hình Root,
kiểm tra origin provider theo danh sách cấu hình, rồi đăng ký và chạy Native
Session. HTTP trả Result sáu trường với mã `202` sau khi nhận Send.
EventPort vẫn đi qua `GET /session-events`.

**Khởi động độc lập.** Root mở catalog và API từ cấu hình của chính nó. Mỗi hành
động của client bắt đầu bằng request vào endpoint đã cấu hình. Các endpoint Root
sử dụng bearer token. Listener từ xa dùng TLS. Chat chỉ mở luồng SSE để tiêu
thụ sự kiện và trả tool result qua HTTP. Các lệnh thuộc Chat dùng endpoint
cục bộ của Chat.

**Bất biến phụ thuộc một chiều (bắt buộc): Chat → Root.** Hai backend phải chạy
được trên hai máy vật lý khác nhau, không có filesystem/IPC dùng chung. Root là
nhà cung cấp năng lực Session, catalog phẳng và persistence, không phải caller
hay orchestrator nghiệp vụ Chat. Cấm Root gửi HTTP/RPC đến Chat, lưu địa chỉ/
endpoint Chat, gọi ngược Chat, khởi động Chat hoặc đọc workspace/repository/
terminal log vật lý của Chat. Chat chủ động compose các API Root và tự sở hữu
repository association, tool policy/execution, nghiệp vụ hội thoại và lifecycle
của executor. Cấm đưa các workflow này vào Root kể cả bằng adapter/callback/SSE
operation chuyên biệt. Root chỉ phát sự kiện trạng thái/năng lực chung trên
luồng SSE do client mở; client tự chọn xử lý và gọi API Root để nộp kết quả.
Root được kiểm tra identity và chuyển kết quả đúng Native Session đang chờ,
không được quyết định nghiệp vụ thay client. Không phục hồi active-repository
prompt/endpoint đã bỏ; SessionPermissions là nguồn workspace của model.

Conversation Tools (`SendMessage`, `ListConversations`): prepared Root không
stage opcode 17. Native gửi chính canonical child call qua remote executor
hiện có; Chat xử lý `executor.tool_dispatch` và chủ động POST kết quả nguyên
bản đến Root. Root chỉ kiểm tra correlation và chuyển packet về Native.
Extension tools vẫn giữ trusted staging; với external-only Execute hỗn hợp,
chỉ stage các Extension child. Không thêm endpoint hoặc operation chuyên biệt
cho nghiệp vụ hội thoại. Xem docs/CONVERSATION_STANDARD_TOOLS.md.

**Root-authoritative Send completion:** `response.completed` từ provider chỉ
đóng *một model request*, không chứng minh Native Session/Send đã kết thúc.
Root phát một terminal marker `send_finished` có `conversationId`, `sendId`
và `status` (`completed`/`failed`)
trên **cùng private Session SSE** sau khi Native Session đóng thành công,
Send handoff hoàn tất và Root giải phóng per-Send native route. Chat chỉ được
giải phóng đúng Executor Lease tương ứng sau khi tiêu thụ marker có thẩm quyền.
Transport cursor của marker dùng cùng SSE replay/`Last-Event-ID` như các
EventPort frame; replay/duplicate không được giải phóng lease hai lần. Khi
gặp replay gap, nguồn SSE hỏng hoặc không có chứng cứ đóng Native, phải fail
closed và giữ lease, không suy diễn EOF/response.completed thành `send_finished`.
Private SSE này là một stream dùng chung cho các Send của Root: nó tiếp tục
mở cho các Send khác thay vì đóng TCP mỗi khi có một `send_finished`.
Không tạo thêm polling/RPC `root.session.wait` để xác nhận cùng kết thúc Send.

`package/sessions_v2` compose public API `account_sandbox::run_native`.
Child chạy với user Windows hiện tại, bị giới hạn bằng native PSEC bắt buộc,
**ngoại trừ nhóm tool Computer Use V2 được nêu rõ bên dưới**.
Quyền đọc/chạy chỉ lấy từ `permissions.read_execute_roots` trong runtimev2;
workspace của Session là vùng ghi/sửa/xóa, các carveout vẫn chỉ đọc.
Session V2 không tạo account, đọc password account, cấp RX, sửa ACL hoặc quét
cây thư mục. API account riêng `account_sandbox::run` không phải fallback của V2.
Lỗi native giữ Error gốc; không chạy lại ngoài sandbox khi enforcement thất bại.
Ngoại lệ chủ động của Session V2: chỉ các tên tool Computer Use V2 thuộc danh
sách cố định trong `ToolCallHandler` được chạy trong một tiến trình Computer Use
native hiện tại-user **ngoài PSEC** để truy cập desktop tương tác. **Chỉ khi**
model gọi `ComputerRegisterSession`, Session mới khởi động tiến trình bằng
`CreateProcessW`.
Chính tiến trình Computer Use (không phải Tool Runtime sinh GUI child mới cho mỗi
lệnh) giữ nguyên PID qua mọi provider Request của cùng một Session, kể cả khi
Session kết thúc một Request để bắt đầu tool loop tiếp theo. Gọi
`ComputerCancelSession` hủy đăng ký và **kill tiến trình** qua Job Object
kill-on-close. Mỗi tool call dùng một kết nối named pipe độc lập tới PID đó;
lỗi worker/IPC không làm chết tiến trình hoặc khóa các lần gọi tiếp theo.
Sau khi đăng ký thành công, resident khởi động cùng giao diện EdgeGlow,
PanelRenderer và click ripple của bài test cursor preview trong một child
process thuộc Job Object. Giao diện sống tới khi hủy Computer Use, đóng
Session hoặc nhấn ESC; nếu overlay biến mất thì resident cũng kết thúc
để không tiếp tục điều khiển máy tính khi mất chỉ báo. Khi đăng ký resident
cũng áp dụng đầy đủ Bibata Modern Ice Extra Large qua CursorShapeScope RAII;
hủy/đóng Session bình thường gửi ComputerCancelSession để phục hồi system
cursor trước khi kill Job. OS kill cưỡng bức không chạy destructor: trên
Windows phải SPI_SETCURSORS để phục hồi nếu rơi vào trường hợp này.
Các Computer Use tool khác bị từ chối với `session_inactive`
khi chưa đăng ký hoặc đã hủy. Session đóng/cancel cũng kill worker; một Session
mới phải đăng ký lại. Tool definitions nạp vào worker chỉ thuộc nhóm Computer Use.
Toàn bộ tool khác (kể cả `Shell`, `read`, `write` và tool mới không nằm trong
danh sách) vẫn dùng `account_sandbox::run_native`; không bao giờ có fallback
từ sandbox lỗi sang worker ngoài sandbox. Worker Computer Use có đầy đủ quyền
filesystem/network của tài khoản Windows đang chạy Session — đó là ngoại lệ
quyền có chủ đích, không phải mức cách ly tương đương PSEC.
Native child chỉ nhận các biến hệ thống Windows cùng PATH/PATHEXT để tìm lệnh;
home/cache/temp được đặt trong workspace, không copy môi trường credential của host.
Terminal vẫn thuộc resident runtime/conversation và sống qua việc đóng Session.

### Native processing-loop correlation

Mỗi lần native Session V2 `register_session` cấp một `loop_id` opaque mới bằng
OS CSPRNG. Native Session sở hữu identity này đến EOF/cancel/close; mọi provider
Request, tool continuation, queued user intervention và compaction của cùng
Session dùng cùng ID. `turn_id` vẫn là token của từng RequestStage, không đổi
nghĩa. Đăng ký mới sau restart cấp ID mới; hiện không có API resume native loop
checkpoint nên không suy diễn/phục hồi loop cũ từ transcript hay gateway state.

Native HTTP gửi `X-HH-Loop-Id` là transport correlation metadata, không chèn vào
model body/history/prompt. Native request start/finish/failure và session EOF
phát thêm `data.loop_id` để đối chiếu cùng ID gốc. Chat Workspace không cấp hoặc
suy luận ID. Gateway dùng nó để scope turn-routing token, không thay conversation
cache identity. `model_protocol::endpoint_client::request` chỉ chuyển optional
caller-supplied headers theo public contract, không biết Session/Codex/cache.

### Model-owned compaction transcript policy

Mỗi model khai báo optional boolean `transcript` trong `[[model]]` của
`configs/settings.toml`, hoặc trong definition do extension sở hữu. Mặc định
`true` giữ luồng compaction render transcript hiện hành. Giá trị sai kiểu bị
reject, không ép kiểu. Cấu hình đi qua `SessionConfigV2.model.transcript` tới
`SessionConfig::transcript`; không đưa field policy này vào provider body.

Với `transcript = false`, native Session tạo summary bằng cùng request builder,
model/endpoint, request options (gồm reasoning), tools, context/system prompt,
workspace projection và `loop_id` như request thường. Input là native history
cộng current messages đã có đủ tool results, rồi nối user compaction prompt;
không render lại thành transcript văn bản và không tạo loop/model phụ. Gateway
không nhận diện prompt hay bỏ history: continuation vẫn chỉ dùng khi prefix
khớp chính xác. Prompt/summary không được tự đưa vào tool execution. Summary
request vẫn có stream/usage/error riêng, không retry/fallback ngầm khi thất bại.
Sau summary, replacement history và current messages được xử lý như luồng cũ;
current messages vẫn được giữ nguyên cho response request kế tiếp. Không cam
kết cache hit: backend quyết định cache và request sau khi thay history bằng
summary có thể cần full replay.

### Native Session V2 pause/resume

Native Session owns a non-cancelling provider-dispatch gate. Pause never interrupts
an admitted provider request or current tool-result processing; every subsequent
HTTP dispatch (including summary/response compaction) waits for explicit resume.
There is no pause timeout; session deadline accounting excludes accepted pause to
resume, independently of tool-result timeout. Native `session_paused`, correlated
to pause command ID and loop_id, is the sole proof that dispatch is waiting.
Runtime V2 single-Session protocol is now 5 (previously 3), adding reader-priority
opcodes 20/21 for pause/resume. Existing opcodes remain unchanged. Host/UI only
forward controls and project native state. Details: [PAUSE.md](package/sessions_v2/PAUSE.md).

## 2. Error contract đối xứng

C++ `Error` và TypeScript `HHError` là các representation của **cùng một
semantic contract**, không phải các định nghĩa độc lập.

Contract cố định:

```text
Error / HHError
  source    : string
  operation : string
  type      : string
  message   : string
  data      : array
  causes    : Error[] / HHError[]
```

Đối xứng nghĩa là khi lỗi đi qua module, ngôn ngữ, process hoặc wire format:

```text
C++ Error <-> serialized error <-> TS HHError
```

sáu field và semantic của chúng phải được bảo toàn theo cả hai chiều, kể cả
`data` và toàn bộ cây `causes`.

Luật:

- `source`: nơi lỗi thực sự phát sinh.
- `operation`: operation đang thất bại tại semantic layer đó.
- `type`: loại lỗi; không suy diễn lại từ message khi đã có lỗi gốc.
- `message`: message thực tế/semantic; không dùng để thay thế dữ liệu lỗi gốc.
- `data`: luôn là array, giữ metadata và dữ liệu đặc thù của lỗi/module/native API.
- `causes`: luôn là array, giữ nguyên các lỗi con độc lập hoặc lỗi của layer thấp hơn.
- Không được làm mất native error code, category, path, API name hoặc payload
  gốc khi chúng đã tồn tại.
- Không flatten `causes` vào `message` hoặc `data`.
- Một semantic layer mới được phép wrap lỗi để thêm context, nhưng lỗi thấp hơn
  phải còn nguyên trong `causes`.
- Nếu value đã là HHError/Error đúng contract thì forward/preserve nó; không
  normalize lại chỉ để đổi wording.

`Result<T>` cũng đối xứng:

```text
success -> value có giá trị, error rỗng/null
failure -> value rỗng/null, error có Error/HHError
```

Không được trả đồng thời một success value có nghĩa và một error có nghĩa.

Đọc chi tiết trước khi sửa error handling:

- [`lib/event_port/include/event_port`](lib/event_port/include/event_port)
- [`lib/message_hub/include/message_hub`](lib/message_hub/include/message_hub)
- [`package/sessions/include/session_contract.h`](package/sessions/include/session_contract.h)
- [`lib/sandbox/include/sandbox_error_contract.h`](lib/sandbox/include/sandbox_error_contract.h)
- [`lib/secrets/include/secrets`](lib/secrets/include/secrets)
- [`package/error_contract/error.mjs`](package/error_contract/error.mjs)
- [`package/plugin/src/result.ts`](package/plugin/src/result.ts)
- [`package/plugin/src/error.ts`](package/plugin/src/error.ts)
- [`plugins/session-api/src/error.ts`](plugins/session-api/src/error.ts)
- [`lib/message_hub/tests/message_hub_tests.cpp`](lib/message_hub/tests/message_hub_tests.cpp) — IPC transport regressions.

## 3. Plugin phải tuân thủ giao thức plugin

Plugin không phải code được host hiểu riêng. Plugin phải tự khai báo cách host
gọi nó qua `plugin.json`, và implementation phải tuân thủ manifest đó.

Contract tối thiểu:

```text
plugin.json
  -> id/version/api_version
  -> execution/lifecycle/sandbox/references
  -> apis[]: id + name + input schema + output schema
  -> data

module entry
  -> export const plugin
  -> plugin.invoke({ api, input })
```

Luật:

- `plugin.json` là public machine-readable contract của plugin.
- Manifest phải hợp lệ theo schema chung; không thêm giao thức riêng ngoài
  contract rồi bắt generic host phải hiểu implementation.
- `api_version` phải tương thích host.
- API `id` và `name` phải duy nhất.
- Host resolve API từ manifest và validate `input`/`output`; host không đọc
  implementation để đoán cách gọi.
- Module entry phải export `plugin.invoke(request)`.
- `execution.entry` phải nằm trong thư mục plugin.
- Mọi plugin phải có `get_error` đúng contract loader yêu cầu: input object rỗng,
  output là array lỗi theo HHError contract.
- API đặc thù nằm trong `apis[]`/`data`; phần generic không được hardcode từng plugin.

### Local plugin composition — đích chuyển Chat Workspace sang package

- Đích kiến trúc là `package/chat-workspace` compose public API của các plugin
  độc lập. Trong giai đoạn chuyển tiếp, Chat Workspace hiện có được gọi public
  local facade của plugin qua package/root entry được công bố, không import
  `src/`, `dist/` chi tiết hoặc dùng private registry. Không bắt buộc một lời gọi
  trong cùng process phải vòng qua Plugin Service/Message Hub.
- Local facade phải khai báo input/output/error và owner/lifecycle rõ ràng;
  callback trong cùng scope được phép. Manifest và `plugin.invoke` vẫn là
  contract cho Loader/Service; không loại bỏ validation hoặc đổi Session policy.
  Quy định Service phía dưới tiếp tục áp dụng cho các client dùng Service.
- Plugin độc lập không phụ thuộc implementation/state của Chat Workspace.
  Composition giữ session flow đúng owner hiện hành. IPC vẫn bắt buộc tại các
  boundary process có protocol riêng (native Session, MCP runtime, PTY).
- Bước MCP: `lib/mcp-workspace` sở hữu config/connection choice, catalog,
  revision/generation và lifecycle peer; public local API `createMcpManager`
  được Chat Workspace gọi trực tiếp. MCP không còn manifest plugin; Host không
  import thư viện này và native peer do `package/chat-workspace` inject.

### Host ↔ extension: không có source dependency

- `host/**` và `plugins/**` không được import/include mã của nhau ở cả hai
  chiều, kể cả public entry của extension/Host, type-only import, re-export,
  dynamic import, require hoặc mã test. Không dùng barrel trung gian để lách.
- Hai bên giao tiếp bằng API công khai: capability/`invoke`, Host bridge hoặc
  IPC có contract rõ ràng. Các type/protocol dùng chung thuộc public package
  trung lập (ví dụ `@hh/desktop-protocol`, `@hh/plugin/protocol`), không re-export
  implementation hay type riêng của Host/extension.
- Host được resolve manifest/assets và yêu cầu Plugin Service nạp extension theo
  lifecycle; đây không phải quyền import trực tiếp implementation vào Host.
- `check:architecture` / `verify:quick` / `verify:semantic` chặn dependency trực
  tiếp qua ownership gate; `check:source` còn kiểm tra graph qua facade/contract.

### Plugin Service capability boundary (V2 Host)

- `package/plugin/src/service/` là **owner của capability registry và các plugin instance**;
  `package/plugin/src/loader/` cùng các public Loader API là implementation
  của cùng package `@hh/plugin`; Host không gọi trực tiếp các Loader API.
  Host/Session client **không import Plugin Loader**, kể cả Loader-specific types.
- Manifest được phép khai báo `capabilities.provides[]` và `capabilities.requires[]`.
  Mỗi capability trong `provides[]` phải liệt kê danh sách `apis[]` được phép gọi
  (tên operation); mỗi API plugin thuộc đúng một capability. Service kiểm tra
  danh sách ở startup và không cho handle của capability này gọi API của
  capability khác, kể cả khi hai capability cùng do một plugin cung cấp.
  Plugin không khai báo `capabilities` vẫn hợp lệ với Loader cũ, nhưng không
  được tự suy diễn thành provider của Service.
- Service phát hiện provider từ manifest; **mỗi capability có đúng một provider**.
  Không chọn tùy tiện khi trùng provider, thiếu dependency, sai phiên bản hoặc
  gặp dependency cycle. Khi có `version`, đối chiếu chính xác; không ngầm áp dụng
  range/fallback. Phiên bản cung cấp mặc định là `manifest.version`.
- Client gửi `resolve(capability, version?)` qua Message Hub đến
  `plugin.service.requests`. Kết quả là API descriptors theo capability và
  opaque `instance_id` + `generation`, **không trả manifest path hoặc Loader
  handle**. Mỗi capability có một instance identity riêng, dù chung plugin.
  `invoke(operation, inputObject)` là thao tác gọi Service **duy nhất**; input
  phải là object với field có tên, được Loader validate theo JSON Schema, không
  nhận tham số vị trí. Request phải mang cả `instance_id`, `generation` và
  capability khớp handle đã cấp. Handle stale hoặc operation không thuộc
  capability phải bị từ chối.
- Service trả đúng **một** `Result<T> = {value,error}`: nếu Loader thành công
  nhưng plugin trả một kết quả `{value,error}` hợp lệ thì Service trải lớp
  kết quả này ra, giữ nguyên `HHError` gốc trong nhánh lỗi. Không trả
  `Result<Result<T>>`. Public Loader API cũ có thể tiếp tục hỗ trợ
  `PluginHandle.call()` cho code ngoài Service trong thời gian chuyển đổi;
  **Host không dùng** đường gọi positional này.
- `@hh/plugin/protocol` (source: `package/plugin/src/protocol.ts`) là
  public contract TypeScript/wire dùng
  chung cho Service và clients. Message Hub chỉ chuyển bytes, address và receipt;
  `accepted`/`delivered` **không chứng minh plugin API đã xử lý thành công**.
  Mọi business result/lỗi phải đi qua correlated reply, theo nguyên schema HHError
  sáu trường và giữ nguyên `causes[]`.
- `resolve` chỉ là lựa chọn capability; Session vẫn sở hữu policy, approval,
  tool loop và orchestration. Plugin Service không cấp sandbox permission, không
  tự khởi động lại Session hay retry ngầm khi một plugin lỗi.

Đọc chi tiết trước khi viết hoặc sửa plugin:

1. [`package/plugin/src/plugin.schema.json`](package/plugin/src/plugin.schema.json) — manifest schema chuẩn.
2. [`package/plugin/src/plugin.ts`](package/plugin/src/plugin.ts) — public TypeScript contract.
3. [`package/plugin/src/loader/manifest.ts`](package/plugin/src/loader/manifest.ts) — invariant loader bắt buộc.
4. [`package/plugin/src/loader/invoke.ts`](package/plugin/src/loader/invoke.ts) — input/output validation khi gọi API.
5. [`package/plugin/plugin.json`](package/plugin/plugin.json) — plugin tối thiểu tham chiếu.
6. [`lib/session-runtime-v2/src/index.ts`](lib/session-runtime-v2/src/index.ts) — public library entry Session V2; không còn manifest plugin.

## 4. Streaming request và cấp phép tool

### Không chèn terminal/TODO snapshot vào model context

- Session V2 dùng `context_prompt` cố định. Không có `runtime_context` thay đổi
  theo Request, không có map RAM hay cơ chế restore TODO để tạo prompt.
- `todowrite` và terminal tools vẫn phát kết quả, sự kiện, log và dữ liệu
  lịch sử theo cơ chế chuẩn. Không tự tạo thêm tool result hoặc thay đổi
  vòng đời terminal.
- CBOR opcode 15 (`set_runtime_context`) và 16 (`runtime_terminals`) đã
  ngừng hỗ trợ. Các opcode khác giữ nguyên số và hợp đồng.

### Terminal completion không tự sinh tool result mới

Trong một provider response, các tool call đã được chuẩn hóa theo DSL
được xử lý theo cùng `turn_id`. Các call thường độc lập có thể thực thi theo
batch tối đa 4 native worker đồng thời, nhưng model chỉ được gọi lại sau khi
tất cả `tool_call_id` nhận đúng một tool result. Thứ tự result đưa vào history
theo chỉ số provider, bất kể thứ tự hoàn thành worker. Các tool quản lý
quyền, danh mục, MCP/Computer và extension giữ thứ tự xử lý tuần tự.
Không tự tạo provider Request giữa các tool call trong cùng response.

- **Tool call, native terminal command và provider Request là ba vòng đời khác nhau.**
  `TerminalRun`/`TerminalInput` trả kết quả cho **tool call đã cấp phép** theo đúng
  `tool_call_id`; một command có thể tiếp tục chạy sau khi tool result ấy được trả,
  sau khi model đã gọi nhiều tool khác, thậm chí sau khi Session kết thúc.
- **Cấm tự chèn kết quả PTY đến muộn vào model history.** Terminal output hoặc
  native completion không phải một provider tool call mới. Không tạo tool result
  vô danh, không dùng lại call ID đã hoàn tất, không giả lập tool call thay model,
  và không sửa snapshot của Request đang chạy. Khi cần biết kết quả, agent chủ động
  gọi `TerminalManager`/`read` bằng một tool call hợp lệ mới; UI vẫn được nhận
  output/status theo kênh hiển thị độc lập.
- **Không dùng PTY output thô làm model result tự động.** Luồng PTY có thể chứa
  ANSI/VT escape, `\r`, redraw và output chưa hoàn chỉnh; lưu log theo native
  `terminalId`/`commandId`, để agent chọn phần cần đọc. `pty: false` dùng pipes,
  chờ native completion tối đa 300000 ms (quá hạn trả `running` nhưng không kill);
  `pty: true` trả theo `yield_time_ms` (mặc định 0) và cho phép quan sát tiếp.
  `TerminalRun` bắt buộc nhận `commands` gồm 1–32 lệnh, kể cả khi chỉ chạy
  một lệnh. **Mỗi command luôn tạo một terminalId mới**, có đúng một tiến trình,
  `commandId=1`, completion và log riêng dưới thư mục DB hội thoại. Nếu có
  `terminalId` trong đầu vào, nó chỉ là mẫu shell/workdir/PTY từ terminal
  cùng hội thoại; mỗi terminal mới nhận chính sách PSEC hiện hành của Session,
  không ghi thêm vào terminal cũ. Không có `command`, `stopBefore`, `rows` hay
  `columns` trong public schema. Không tự kill command cũ khi chạy batch mới;
  batch dùng **một** ngân sách chờ chung, không nhân theo số lệnh.
  `TerminalInput` chỉ yêu cầu `terminalId` và `text`; không nhận `commandId`. Chỉ
  đưa bytes vào hàng đợi stdin của **chính command PTY còn sống** đó. ACK
  chỉ xác nhận đã enqueue, không khẳng định chương trình đã xử lý input.

Lý do, ví dụ tool-loop và quy tắc thực thi: [`docs/TERMINAL_TOOL_RESULT_LIFECYCLE.md`](docs/TERMINAL_TOOL_RESULT_LIFECYCLE.md).

### Multimodal image assets (V1; view_image only)

- Model configuration declares optional per-model multimodal array
  (canonical values image, video, audio); only image execution exists in V1.
- Image sources are a file via view_image(path) or public HTTPS URL via
  view_image(url), both running under the existing sandbox. These inputs are
  mutually exclusive. This tool does not expose a user-upload API.
- The image tool validates its bytes and creates a tool_result containing
  an input_image data URL plus metadata (MIME, length, SHA-256). The existing
  database persists the complete content in one ordinary row; no image-asset
  files are created.
- The existing DSL forwards tool content to provider history unchanged.
  Session never identifies view_image or converts its result to image parts.
  This iteration does not add a separate upload pipeline for other modalities.
- Blob ownership, cleanup and network/filesystem policy remain explicit
  responsibilities of the caller or sandbox; the low-level tool and protocol
  do not grant permissions or start a public URL server.
- See docs/MULTIMODAL.md for image V1 scope and the source/output contract.

**Model-generated image history (separate from view_image and user images):**
- The model_protocol output-images DSL projects provider image output to the
  canonical `output_images` event. Chat Workspace stores the bytes under its
  conversation-owned assets and commits a `generated_image` metadata event;
  the provider Base64 event is not a persistent display row.
- The database event DSL maps `generated_image` to historical **assistant**
  `input_image` parts holding only `hhasset:<sha256>.<ext>` references. Session
  resolves these references to size- and MIME-validated local bytes when preparing a model
  Request, not while storing the canonical history. A text-only model excludes
  assistant images from its projected history without editing persistent rows.
- When a completed native Responses item already contains that generated image,
  keep the exact native item (ID, phase/result) and suppress the redundant
  metadata-derived image in model history. UI history still uses the persisted
  `generated_image` asset row. Do not relabel generated images as user uploads.

Session chỉ có một flow công khai: request streaming với cấp phép từng tool.

```text
declare_request -> start_request -> streaming
                               -> request_status
                               -> approve_tool(turn_id, tool_index) [từng tool]
                               -> complete_request(turn_id) -> request / finished
```

- `start_request` chỉ chạy Provider. Tool đã đủ dữ liệu được xếp vào hàng đợi;
  parse, event `tool_ready`, status hoặc kết thúc model **không cấp phép chạy tool**.
- `approve_tool` là quyền chạy đúng một tool ở đầu hàng đợi, theo `turn_id` và
  `tool_index`. Tool chạy tuần tự; cấp phép sai thứ tự, lặp hoặc stale bị từ chối.
- Một tool runtime sống từ lần cấp phép đầu tiên tới `complete_request` hoặc
  close/cancel. Runtime chờ giữa các tool; giữ process sống không cấp quyền chạy.
- Provider được chọn từ SessionConfig. Provider chỉ sở hữu transport/request,
  provider error/usage và forward raw SSE event data; Provider không parse hay
  ghép tool call. Provider nhận JSON body do caller truyền **nguyên vẹn**:
  không kiểm tra các field riêng của model, không tự thêm stream_options,
  không ghép history và không tự thực hiện compaction.
- Việc nối history, session_current, fixed context, tool definitions và dựng
  yêu cầu tóm tắt được cô lập ở `package/sessions/src/util/` và được điều
  phối bởi Session trước khi gọi Provider. Chỉ request gửi model mới được
  gắn fixed context; history lưu lại và summary request không mang fixed context.
- Session sở hữu `ToolStreamParser`: nhận raw provider event, ghép từng tool call,
  tạo snapshot chuẩn `{tool_index, tool_call, ready}` và sở hữu hàng đợi, event,
  approval, context cùng vòng đời tiến trình tool.
- Một call với id/type/name đầy đủ và arguments là JSON object/array hoàn chỉnh
  được chốt theo `complete_json`, hoặc chờ rule end khi dùng `explicit_end`. Sau khi chốt, thay đổi call
  là protocol error; whitespace arguments không thay đổi semantic. Mỗi call
  chỉ được đưa vào trạng thái ready một lần. Call sai schema còn lại chỉ được
  chốt khi stream kết thúc để runtime trả tool result lỗi qua cùng contract.
- Request đang chạy sở hữu snapshot input. Tool result mới được ghi ngay theo
  từng tool, đúng call id, vào context của lượt kế tiếp; không sửa input đã gửi.
- `tool_result_timeout_ms` giới hạn thời gian chờ kết quả của từng tool (`-1` là
  không giới hạn). Tool quá hạn được dừng riêng; Session phát `tool_result` có
  `results[].ok=false` và lỗi `timeout` theo Error sáu field, đánh dấu tool đã
  hoàn thành và chuyển kết quả lỗi cho model ở request kế tiếp. Timeout tool
  không làm Session thất bại; không dùng timeout này làm hạn đóng broker khi EOF.
- Usage thực của Provider là checkpoint; phần tool result mới là estimate.
  Khi checkpoint về, thay baseline và tính lại estimate của toàn bộ result đã
  thu, không reset result và không cộng checkpoint nhiều lần.
- `complete_request` chỉ thành công khi model đã xong và tất cả tool đã được
  cấp phép, nhận result. Sau đó mới được gửi request tiếp theo.
- State công khai chỉ gồm `request`, `streaming`, `finished`, `closed`.
- Runtime protocol version là 4. Payload `register_session` là
  `SessionRuntimeConfig { sessions: SessionConfig[], workspaces: WorkspaceConfig[] }`.
  `sessions` không rỗng; `workspaces` có thể rỗng. Mỗi workspace khai báo
  `path`, `filesystem_access` (`read_only`/`read_write`), `network_access`
  (`none`/`internet_client`) và `registry_mode` (`refresh`/`reconcile`).
  Runtime dùng luồng registrar riêng, gọi `sandbox::registry` tuần tự từng
  workspace explicit. Dependency lấy từ `SessionConfig::sandbox_config` và khớp
  đúng path cùng filesystem access: RO và RW là hai capability khác nhau. Runtime
  bind kết quả bằng `config::use` và chỉ công bố Session ready khi toàn bộ root
  được yêu cầu đã bind; không chờ workspace độc lập của batch. Quyền chưa có
  registration tương ứng giữ Session pending cho tới close/cancel, không sinh
  lỗi suy diễn về registration bị thiếu. Lỗi registry chỉ giữ tại các Session
  yêu cầu đúng capability đó; lỗi workspace không có Session phụ thuộc phát
  `workspace_registration_failed` nonfatal. Network đi trực tiếp từ config
  Session vào process, không cần registry và không tham gia readiness.
  Registrar chuẩn bị quyền runtime qua bước `register_runtime_permissions`
  explicit trước khi tạo Session; `register_session` chỉ consume config/quyền.
  `SessionConfig` giữ shape per-session; `workspace_path` chọn workspace làm việc,
  `sandbox_config` khai báo quyền yêu cầu dùng và `runtime_config` chứa quyền
  runtime/artifact process cần dùng. Hai config không đăng ký quyền.
  Các lệnh declare/start/status/approve/complete nhận `session_id` là index uint64
  trong mảng; lệnh chờ riêng Session được chọn ready. `register_session` trả ngay
  các entry state `registering`, rồi phát `session_ready` hoặc
  `session_registration_failed` với Error gốc. Event của Session mang reference
  `session_id`. `close` dừng/join registrar rồi đóng toàn bộ
  Session và trả mảng kết quả theo cùng index. Mỗi Session vẫn có một caller sở hữu.
- Caller IPC chờ `stream_event` bằng blocking read; `tool_ready`,
  `request_finished` hoặc `request_failed` đánh thức caller. `request_status`
  chỉ đọc snapshot khi cần xử lý, không được gọi định kỳ để chờ thay đổi.
  `request_failed` mang `{turn_id, error}` với nguyên Error sáu field và causes.
- Provider stream phát snapshot khi một đoạn response đã chắc chắn kết thúc.
  Với request, khi delta chuyển giữa reasoning và content, snapshot của đoạn trước
  phải được phát **trước** delta đầu tiên của đoạn mới; khi stream kết thúc, đoạn
  đang active được snapshot trước `provider/finished`. Reasoning dùng event type
  `reasoning_snapshot` với `{phase:"request", response:"reasoning", reasoning:<full>}`;
  reply dùng event type `content_snapshot` với
  `{phase:"request", response:"content", content:<full>}`. Summary tích lũy content
  và phát event type `summary_snapshot` với
  `{phase:"summary", response:"summary", content:<full>}` trước
  `provider/finished`. Checkpoint chỉ biểu diễn loại delta hiện tại; khi loại delta
  khác xuất hiện checkpoint đổi ngay, không phụ thuộc lịch sử state trước đó.
- Caller C++ dùng `wait_request` để chờ head ready, model kết thúc hoặc lỗi bằng
  condition variable. Hàm không cấp phép tool; Session vẫn do một caller sở hữu.
- `loop()` là caller tự động của cùng flow: nó chờ `wait_request` và gọi
  `approve_tool` riêng cho từng tool. Session runtime IPC chỉ chạy tool khi nhận
  lệnh `approve_tool` của caller.
- Mọi lỗi và cleanup vẫn bảo toàn sáu field Error/HHError cùng cây causes.


## Rule khi thay đổi contract

Không sửa một representation riêng lẻ rồi để các boundary khác tự theo sau.

Khi contract thực sự cần đổi:

1. xác định semantic mới tại boundary;
2. cập nhật mọi representation C++/TS/wire/manifest liên quan;
3. cập nhật schema hoặc version nếu wire/plugin contract thay đổi;
4. cập nhật contract/integration test để chứng minh hai phía vẫn đối xứng;
5. sau cùng mới sửa implementation phụ thuộc contract đó.

Nếu chỉ sửa implementation mà semantic public không đổi, **không sửa contract**.

## 5. Filesystem sandbox dùng trực tiếp OS

- `sandbox::registry_mode` chỉ gồm `refresh` và `reconcile`, thuộc operation
  đăng ký quyền. TOML/JSON biểu diễn bằng string cùng tên mode.
- `sandbox::registry()` là API duy nhất đăng ký filesystem permission; mọi lỗi
  kiểm tra cây/cấp quyền theo path nằm trong `registry_result::path_errors`.
- Sandbox chỉ có hai operation public: `registry(registry_request, mode)` đăng
  ký một root/quyền và `process(process_request&)` chạy một child. Không có API
  batch, mảng workspace/process hoặc inventory trong sandbox. Session sở hữu
  các mảng config/workspace và phép ghép batch.
  `config::use(registry_result)` chọn quyền đã có cho config, không
  cấp quyền, kiểm tra OS hay báo trạng thái đăng ký bị thiếu.
  `config::requests(path, access)` và `config::filesystem_bound()` chỉ đọc
  declaration/binding trong bộ nhớ để caller điều phối; process không gọi chúng.
- `sandbox::process()` giữ `config` và `runtime_config` làm quyền dùng. Không
  gọi registry, quét cây, sửa ACL hoặc xác minh quyền đã đăng ký. Bỏ qua registry
  để child tự gặp ACCESS_DENIED/EACCES khi truy cập; lỗi xuất hiện từ OS/tool
  results, không có lỗi sandbox suy diễn về trạng thái đăng ký.
- Registrar/bootstrap của Session đăng ký riêng các directory runtime từ
  settings qua `register_runtime_permissions(config)` rồi truyền `runtime_config`
  đã chuẩn bị vào `register_session`. Tạo Session không gọi registry hoặc cấp
  quyền. Quyền workspace chỉ đến từ danh sách runtime explicit. Tool call
  và tool worker chỉ dùng các config đã chuẩn bị, không đổi registry mode.
- `refresh` áp dụng lại capability ACL trực tiếp lên từng object được hỗ trợ.
  `reconcile` đọc metadata và ACL native của toàn bộ cây; object có policy
  chính xác được bỏ qua, object thiếu/lệch policy được sửa và kiểm tra sau khi ghi.
  Đây là semantic explicit của operation, không phải fallback/retry.
- Không đọc/ghi registry state, journal, pending marker, cache hay lock file trên
  ổ đĩa. Windows chỉ đồng bộ bằng mutex native trong kernel.
- Kiểm tra quyền hiện tại và kế thừa tách theo scope ACE. Giữ ngữ nghĩa
  OBJECT_INHERIT_ACE, CONTAINER_INHERIT_ACE và INHERIT_ONLY_ACE; inherit-only
  không được tính thành quyền của object hiện tại.
- ACL của các identity không liên quan và trạng thái DACL protected được bảo toàn.
  Symbolic link, junction/reparse point và hard link bị từ chối. Không theo
  link hoặc sửa ACL đích của link. Mọi lỗi giữ path, native facts và Error sáu
  field; lỗi đọc/ghi OS không được biến thành “ACL lệch”.
- Linux không cấp/sửa quyền filesystem của host. Registry kiểm tra cây trực
  tiếp và giữ handle directory native bằng RAII trong kết quả/config explicit.
  Process dùng những handle đó để vào domain Landlock của child, không mở lại
  hoặc kiểm tra path. Config chưa được gắn handle không cấp quyền filesystem;
  domain rỗng vẫn được áp dụng để OS từ chối tự nhiên. Không có inventory ẩn,
  state/cache trên ổ đĩa hoặc cơ chế gỡ hạn chế một process đang chạy.

## 6. Desktop tool-event delivery

- Desktop dùng JSON DSL tại `@hh/tool-status/tool_status.json` (SDK tại `lib/tool-status`) để
  đọc event chuẩn của Session V2. Chọn provider/endpoint và chuẩn hóa wire vẫn
  thuộc native model protocol; Host không chạy lại tool hoặc tạo session flow mới.
- Host giữ liên kết conversation/run/turn/call tới row ID ổn định. Run identity
  phân biệt các Session khởi tạo lại bộ đếm turn. Terminal gắn thêm đúng
  conversation/terminal/command; PTY có thể đến trước result.
- Tool thường hoàn tất theo matching result. TerminalRun chỉ bind
  ID khi result đến; hoàn tất sau final frame và ACK/cursor đã xử lý đúng command.
  Failure không tạo native command có nhánh kết thúc riêng.
- Session buffer và worker PTY chỉ bỏ dữ liệu sau ACK xử lý của Host. Message Hub
  accepted/delivered không đồng nghĩa ACK nghiệp vụ. Transport reconnect phải
  explicit; không suy ra khả năng phục hồi RAM chưa commit sau process crash.
- `database.events` 2.1 thêm `append_delivery` và `append_terminal_delta`: receipt
  và dữ liệu commit nguyên tử; replay cùng identity không ghi lặp, payload đổi
  hoặc cursor PTY thiếu bị từ chối. PTY không trở thành model history.
- DB được chọn từ metadata conversation của event. UI chỉ cập nhật row đang có
  của conversation mở; việc bỏ qua UI không ngăn ghi DB. Owner của live page
  quyết định thêm bubble mới, không chèn lại row đã bị trim khi result đến.
- Tool result ảnh giữ nguyên các part `input_text`/`input_image` trong DB. Parser
  tool-status 0.2 giữ data URL bằng selector media của DSL; projection đưa vào
  `ComputerScreenshotWindow.image.src` và `view_image.src`. Live và restore dùng
  cùng parser; Host không đọc lại file ảnh, fetch URL hoặc thay DB để dựng ảnh.
- Lean kiểm chứng reference semantics và invariants; runtime parser được đối
  chiếu bằng differential tests. Không đưa Lean vào hot path hay suy diễn các
  proof này thành bảo đảm tuyệt đối về OS/IPC, DB hoặc UI.

### Electron shell và UI độc lập

- Static config API 22 và config-builder API 26 của `session-runtime-v2` 4.1.0 trả
  runtime locator gồm `workspace_path`, `runtime_path`, `session_timeout_ms`.
  Schema không yêu cầu các field registry/permission cũ hoặc tự chọn quyền thay
  caller. Network của Send vẫn lấy từ lựa chọn explicit được khóa trong repo.json.

- `host/desktop/src` không import implementation hoặc type từ bất kỳ plugin nào,
  kể cả UI. Tương tự CLI V2 khởi chạy TUI runtime, Electron chỉ tải page do
  `plugins/chat-workspace` build độc lập; preload chuyển tiếp wire qua Message Hub.
- Chat Workspace là plugin nhúng mặc định của repo (`workspace.chat`), không
  phải một entry có thể cài/gỡ hoặc một icon trong danh mục Extensions.
  Descriptor 1.1 cung cấp `runtimeEntry`, `rendererEntry`, `embeddedScript` và
  `embeddedStyle`. Host nạp adapter độc lập qua cùng registry contribution dùng
  cho GitHub; renderer page chỉ cung cấp document/origin để chứa khung Host.
- Host cấp outlet panel giữa và slot topbar bằng `runtimeId`/`slotIds` theo
  contract `EmbeddedViewContribution` trong `package/desktop_protocol`.
  Chat Workspace sở hữu toàn bộ frame bên trong outlet: Home/MCP rail, điều
  hướng hội thoại, splitter, ChatContainer, trạng thái mở/độ rộng điều hướng và
  nút đóng/mở điều hướng được render vào topbar đã được cấp. Host chỉ sở hữu
  khung cửa sổ, lịch sử Back/Forward, outlet và kích thước panel Extensions.
  Mỗi contribution có disposer riêng; đóng contribution giải phóng root React,
  portal topbar, listeners, observers và tài nguyên UI của chính nó.
- Conversation Store (`lib/conversation-store`) là library độc lập; Chat Workspace
  gọi public `createConversationStore().invoke(name,input)` trực tiếp thay vì
  Plugin Service/Loader. Lib sở hữu SQLite, transaction, delivery receipts và
  display-cache persistence. Giữ nguyên tên thao tác, định dạng dữ liệu và
  bảo toàn HHError. Không import implementation private vào Chat Workspace.
- Session Runtime V2 (`lib/session-runtime-v2`) là library độc lập với hai
  public facade `sessionRuntime` / `sessionModel`. Chat Workspace compose
  trực tiếp, không đăng ký capability plugin. Native Session vẫn giữ tiến trình
  riêng qua Message Hub, runtime IDs, event reader và persistent leases.
  Close/release và Cancel vẫn đúng owner; kết thúc Send không tự động hủy
  resident runtime hoặc terminal. Không thêm quyền, retry hoặc fallback private.
- Contract process-neutral v1 nằm tại `package/desktop_protocol`. Request có
  correlation ID; render/page mang conversation + view ID; lifecycle Send mang
  conversation + Send ID. Shared wire không phụ thuộc Host hay plugin.
- UI append tin nhắn user ngay khi Send với UUID `input.id`; Host echo và lịch sử
  DB dùng cùng ID. Parse-token phát fragment ngay với identity
  conversation/Send/native-stream/channel, trùng identity snapshot. Không có ID
  tạm rồi đổi ID khi ghi DB; không thay DB hoặc replay toàn transcript khi stream.
- Diff thuộc UI render buffer. Row cùng ID và nội dung bằng nhau không append
  hay repaint thừa; row thay đổi cập nhật cùng DOM key. Snapshot và kết thúc
  animation không đổi key. Spinner navigation được UI giữ theo lifecycle của
  từng conversation, độc lập conversation đang mở.
- Session tiếp tục sở hữu request/tool flow và chỉ đọc status khi native work
  notifications yêu cầu; command ACK và text fragment không tự kích vòng query
  status. Host giữ native repo.json lease tới sau Session cleanup.



## Vendor conversation service

- Chat Workspace owns every conversation, metadata, renderer and viewport. Optional
  `repo.json.chat_vendor.extension_id` is a vendor association, never extension
  ownership of SQLite, history or Session. Conversation Store and Session Runtime
  V2 retain their existing responsibilities and schemas.
- Host-scoped `EmbeddedViewContext.conversations` (desktop protocol 1.2) provides
  create/list/open/close. Host binds
  identity to the authorized mount, checks installed/requested capability and keeps
  its backend authorization private. No vendor identity or arbitrary DOM outlet is
  trusted from an extension API payload.
- Host grants an inline child outlet inside the existing extension tab; vendor
  open/close never creates another HostPagePort page/tab. Chat Workspace owns its
  portal, viewport and paging in that outlet. Existing ordinary sidebar tabs are
  unchanged. Close releases presentation only, not Session. There is one shared
  catalog/navigation system. Account popups remain inside the extension panel,
  not the Host-wide modal/top layer.
- Vendor model scope is enforced in backend Send/model persistence, not merely UI.
  Missing models/vendors preserve history and saved model/reasoning IDs; no silent
  migration/fallback is persisted. Icons come from the current Host catalog.
- Public service details and errors: [VENDOR_CONVERSATIONS.md](docs/VENDOR_CONVERSATIONS.md).

## MCP Desktop / Session runtime

Contract bổ sung tại [docs/MCP_RUNTIME.md](docs/MCP_RUNTIME.md): `lib/mcp-workspace`
sở hữu `configs/mcp.toml`, lựa chọn kết nối, catalog và lifecycle peer MCP qua
Message Hub. Chat Workspace gọi public local facade trực tiếp; bootstrap cung cấp
path/route/sandbox đáng tin cậy và composition đóng manager khi kết thúc.
Thêm mới luôn ngắt kết nối.
`ListMcp` chỉ liệt kê MCP đã kết nối. `LoadMcp({servers:[id,...]})` chỉ tải tool
của các MCP được chọn rõ ràng, không có thao tác load-all. Session công bố tool
ở Request kế tiếp; lỗi gốc được giữ trong kết quả và phát tới error banner.
