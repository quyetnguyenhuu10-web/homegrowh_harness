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
- [`lib/ipc/include/ipc`](lib/ipc/include/ipc)

### Native Session V2 filesystem execution

`package/sessions_v2` compose public API `account_sandbox::run_native`.
Child chạy với user Windows hiện tại, bị giới hạn bằng native PSEC bắt buộc.
Quyền đọc/chạy chỉ lấy từ `permissions.read_execute_roots` trong runtimev2;
workspace của Session là vùng ghi/sửa/xóa, các carveout vẫn chỉ đọc.
Session V2 không tạo account, đọc password account, cấp RX, sửa ACL hoặc quét
cây thư mục. API account riêng `account_sandbox::run` không phải fallback của V2.
Lỗi native giữ Error gốc; không chạy lại ngoài sandbox khi enforcement thất bại.
Native child chỉ nhận các biến hệ thống Windows cùng PATH/PATHEXT để tìm lệnh;
home/cache/temp được đặt trong workspace, không copy môi trường credential của host.
Terminal vẫn thuộc resident runtime/conversation và sống qua việc đóng Session.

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
- [`lib/ipc/include/ipc`](lib/ipc/include/ipc)
- [`package/sessions/include/session_contract.h`](package/sessions/include/session_contract.h)
- [`lib/sandbox/src/error/error.h`](lib/sandbox/src/error/error.h)
- [`lib/secrets/include/secrets`](lib/secrets/include/secrets)
- [`lib/ipc-client/src/error.ts`](lib/ipc-client/src/error.ts)
- [`package/plugin_loader/src/result.ts`](package/plugin_loader/src/result.ts)
- [`package/plugin_loader/src/error.ts`](package/plugin_loader/src/error.ts)
- [`plugins/session-api/src/error.ts`](plugins/session-api/src/error.ts)
- [`lib/ipc/test/error_test.cpp`](lib/ipc/test/error_test.cpp) — preservation/round-trip expectations.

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

Đọc chi tiết trước khi viết hoặc sửa plugin:

1. [`package/plugin_loader/src/plugin.schema.json`](package/plugin_loader/src/plugin.schema.json) — manifest schema chuẩn.
2. [`package/plugin_loader/src/plugin.ts`](package/plugin_loader/src/plugin.ts) — public TypeScript contract.
3. [`package/plugin_loader/src/loader/manifest.ts`](package/plugin_loader/src/loader/manifest.ts) — invariant loader bắt buộc.
4. [`package/plugin_loader/src/loader/invoke.ts`](package/plugin_loader/src/loader/invoke.ts) — input/output validation khi gọi API.
5. [`package/plugin_loader/plugin.json`](package/plugin_loader/plugin.json) — plugin tối thiểu tham chiếu.
6. [`plugins/session-api/plugin.json`](plugins/session-api/plugin.json) — plugin API đầy đủ tham chiếu.

## 4. Streaming request và cấp phép tool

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


