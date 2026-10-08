# User Requirements

> Chỉ ghi nhận và tổng hợp yêu cầu của người dùng. Không triển khai code cho đến khi người dùng yêu cầu rõ ràng.

## Apply access: bằng chứng hiện tại và ý định host

### Bằng chứng từ code hiện tại

1. `package/sessions/src/session/session.cpp`
   - `register_session(...)` gọi trực tiếp `sandbox::apply_access(config.workspace_path, config.filesystem_access, config.apply, config.workspace_registry_mode)` cho workspace.
   - Nếu `workspace_access.error` tồn tại thì `sandbox_failure(...)` được gọi ngay và ném lỗi; luồng không đi tiếp tới event success.
   - Sau khi workspace `apply_access` thành công, Session còn chạy `prepare_runtime_permissions(...)`.
   - Chỉ sau khi cả workspace access và runtime permissions đều chuẩn bị thành công, Session gọi `emit_workspace_access_ready(...)`.
   - `emit_workspace_access_ready(...)` emit EventPort event:
     - `source = "sessions"`
     - `level = info`
     - `type = "workspace_access_ready"`
     - `data.workspace_path`
     - `data.filesystem_access`
     - `data.apply`
     - `data.registry_mode`
   - Vì vậy `workspace_access_ready` là bằng chứng dương rằng bước apply access của lúc register Session đã vượt qua thành công; nó không được emit nếu `apply_access` workspace thất bại.

2. `plugins/session-api/src/events.ts`
   - Event `source = "sessions"`, `type = "workspace_access_ready"` được normalize thành `kind = "workspace_access_ready"`.
   - Parser bắt buộc payload phải có `workspace_path`, `filesystem_access`, `apply`, `registry_mode`, sau đó expose trực tiếp các field này trên `RuntimeEvent`.
   - Do đó host có thể đọc event đã normalize thay vì tự parse raw EventPort payload.

3. `tests/stress/stress.ts`
   - `WorkspaceAccessGate.markReady(...)` đang dùng chính `event.kind === "workspace_access_ready"` làm tín hiệu access đã ready.
   - Test còn đối chiếu `workspace_path` và `filesystem_access`, chứng minh event này hiện đã được dùng như một lifecycle signal chứ không chỉ là log trang trí.

4. Đường thất bại trong session runtime
   - `package/sessions/excutable/runtime/runtime_session.cpp`: command `register_session` gọi `sessions::register_session(...)`.
   - `package/sessions/excutable/runtime/runtime.cpp`: mọi exception từ `register_session` bị `Runtime::execute(...)` bắt và chuyển thành `emit_failed(...)`.
   - `package/sessions/excutable/runtime/runtime_event.cpp`: `emit_failed(...)` emit event `source = "session_runtime"`, `level = error`, `type = "command_failed"`, kèm `command_id`, command/opcode, state và HHError trong `data.error`.
   - `package/sessions/tests/error_boundary_test.cpp` có test xác nhận lỗi của command `register_session` đi ra EventPort dưới dạng `command_failed` và giữ nguyên metadata/error.
   - Vì vậy failure của apply access xảy ra trong lúc register Session không có `workspace_access_ready`; tín hiệu failure đáng tin cậy ở boundary hiện tại là `command_failed` của command `register_session`, với nguyên nhân gốc nằm trong HHError/causes.

### Ý định thiết kế của người dùng

- `repo.json` có thể tạm thời chuyển access sang `pending` trước lúc Session thực sự apply quyền.
- Host sẽ đọc lifecycle event từ Session/session runtime để biết bước apply quyền đã kết thúc.
- Trường hợp thành công: khi nhận `workspace_access_ready` tương ứng với workspace/session đang xử lý, host coi bước apply access đã hoàn tất.
- Trường hợp thất bại: khi command `register_session` thất bại (`command_failed`), host cũng coi lần apply đã kết thúc thất bại; lỗi vẫn được giữ/hiển thị theo HHError hiện có.
- **Dù apply thành công hay thất bại, sau khi host đã nhận được trạng thái kết thúc tương ứng, host phải ghi `repo.json` từ `pending` trở về quyền ban đầu đã chọn trước khi apply.**
- Quyền ban đầu là giá trị cần restore; `pending` chỉ là trạng thái khóa/lifecycle tạm thời, không phải quyền bền vững của conversation.
- Trong toàn bộ khoảng thời gian `repo.json` đang ở trạng thái `pending`, host phải giữ **mutex/lock độc quyền trên chính file `repo.json` đó**.
- Mutex phải được acquire trước khi chuyển file sang `pending` và được giữ xuyên suốt toàn bộ quá trình Session apply access.
- Không được release mutex giữa chừng sau khi đã ghi `pending`; mục đích là ngăn luồng/process/session khác đọc-sửa-ghi chồng trạng thái quyền trong khi apply đang diễn ra.
- Chỉ release mutex sau khi host đã nhận được trạng thái kết thúc tương ứng và đã ghi `repo.json` trở lại quyền ban đầu, áp dụng cho cả nhánh success (`workspace_access_ready`) và failure (`command_failed` của `register_session`).
- Thứ tự lifecycle dự kiến: `lock repo.json -> lưu quyền ban đầu -> ghi pending -> Session apply -> nhận success/failure event -> restore quyền ban đầu -> flush/ghi hoàn tất -> unlock repo.json`.
- Không suy đoán thành công dựa trên việc process còn sống, timeout, hay absence of error. Success phải dựa trên `workspace_access_ready`; failure phải dựa trên event lỗi của đúng command/lifecycle register Session.
- Khi triển khai sau này cần correlate đúng conversation/workspace/request/command đang sở hữu trạng thái `pending`, tránh một event của session khác làm restore nhầm `repo.json`.

## Streaming snapshots: bằng chứng hiện tại và ý định persistence vào database

### Bằng chứng từ Session hiện tại

1. Reasoning snapshot
   - `package/sessions/src/request/turn.cpp` có `ResponseAccumulator` giữ `reasoning` và `content` tích lũy trong suốt stream.
   - Mỗi provider delta có `reasoning_content` hoặc fallback `reasoning` sẽ được **nối thêm** vào `context.response.reasoning`.
   - Khi checkpoint reasoning cần publish, Session emit event provider:
     - `source = "provider"`
     - `type = "reasoning_snapshot"`
     - `data.response = "reasoning"`
     - `data.reasoning = <toàn bộ reasoning đã tích lũy đến checkpoint đó>`
   - Đây là snapshot đầy đủ tại checkpoint, không phải một mảnh delta riêng lẻ.

2. Content snapshot
   - Provider delta có `content` được nối thêm vào `context.response.content`.
   - Khi checkpoint content được publish/flush, Session emit:
     - `source = "provider"`
     - `type = "content_snapshot"`
     - `data.response = "content"`
     - `data.content = <toàn bộ content đã tích lũy đến checkpoint đó>`
   - Đây cũng là snapshot đầy đủ tại checkpoint, không phải delta.
   - `package/sessions/tests/turn_snapshot_test.cpp` xác nhận rõ:
     - hai delta reasoning `"think " + "more"` tạo `reasoning_snapshot.reasoning = "think more"`;
     - hai delta content `"reply " + "done"` tạo `content_snapshot.content = "reply done"`.

3. Tool-call snapshot
   - `package/sessions/src/session/streaming_turn.cpp::observe(...)` theo dõi snapshot từ `ToolStreamParser`.
   - Mỗi khi tool call ở một `tool_index` thay đổi, Session emit:
     - `source = "sessions"`
     - `type = "tool_snapshot"`
     - `data.turn_id`
     - `data.tool_index`
     - `data.tool_call = <tool call hiện tại đã được ghép đến thời điểm đó>`
     - `data.ready`
   - Khi tool call trở nên ready, Session còn emit `tool_ready`.
   - Sau khi tool thực sự được xử lý/canonicalize, `ToolCallHandler::finish(...)` còn emit `tool_call`, rồi `tool_result`.
   - Vì vậy `tool_snapshot`, `tool_ready`, `tool_call`, `tool_result` là các event khác nhau trong lifecycle; `tool_snapshot` chính là event đại diện trạng thái tool call trong lúc đang stream.

4. Raw provider delta vẫn tồn tại
   - Trong `receive_provider_event(...)`, Session vẫn emit từng provider packet dưới dạng event `source = "provider"`, `type = "data"`, với `data.raw` và `delta_sequence`.
   - Snapshot không thay thế việc Session phát raw delta trên EventPort; nó là một lớp event tích lũy thêm để consumer dùng trạng thái hoàn chỉnh hơn.

### Bằng chứng database hiện tại chưa theo rule mới

- `plugins/database/src/message_body.ts` hiện vẫn parse các event provider `data` ở phase `request` và cộng dồn `content`, `reasoning`, `reasoning_content` từ `data.raw`.
- Cùng file này hiện lấy tool call từ event `source = "sessions"`, `type = "tool_call"`, không phải `tool_snapshot`.
- `plugins/database/src/store.ts` cũng đang coi provider raw `data` chứa assistant/content/reasoning/tool_calls và các event `tool_snapshot`, `tool_ready`, `tool_call` là dấu hiệu liên quan tới session-current.
- Do đó implementation database hiện tại chưa phản ánh ý định persistence mới dưới đây.

### Ý định thiết kế của người dùng

- Trong lúc Session đang stream event về UI, database vẫn append event theo luồng bình thường, **ngoại trừ bốn loại dữ liệu streaming đặc biệt: reasoning, tool call, content và summary**.
- Với bốn loại dữ liệu đặc biệt này, database chỉ lấy/persist phiên bản **snapshot**, không persist/reconstruct chúng từ các delta trung gian.
- Các event snapshot làm nguồn persistence cho bốn loại dữ liệu này là:
  1. reasoning -> `reasoning_snapshot`
  2. tool call -> `tool_snapshot`
  3. content -> `content_snapshot`
  4. summary -> `summary_snapshot`
- Provider raw `data` delta vẫn được dùng cho UI/live streaming nếu cần, nhưng không phải nguồn để append reasoning/content vào database theo thiết kế mới.
- Đối với tool call trong giai đoạn streaming, `tool_snapshot` là nguồn database cho trạng thái tool call; không dùng các fragment tool call nằm trong provider raw delta làm nguồn persistence.
- **Mọi event khác ngoài bốn trường hợp reasoning/tool-call/content/summary nói trên vẫn append vào database bình thường theo event mà Session/runtime phát ra.** Không mở rộng cơ chế snapshot-only sang các event lifecycle khác.
- Nói cách khác, rule đặc biệt chỉ là bộ bốn:
  - reasoning: snapshot-only;
  - tool call: snapshot-only;
  - content: snapshot-only.
  - summary: snapshot-only.
  Các event còn lại giữ nguyên semantics append hiện tại.
- `summary_snapshot` hiện đã được xác nhận trong `package/sessions/src/request/turn.cpp`: khi `phase == "summary"`, Session tích lũy `context.response.content` và emit `type = "summary_snapshot"`, `data.response = "summary"`, `data.content = <summary tích lũy hoàn chỉnh>`.

## Event text extraction: dùng API event-normalizer như một nhánh độc lập

### Bằng chứng API hiện tại

- `plugins/event-normalizer/src/response-text.ts` đã có hàm public:
  - `extractResponseText(event: SessionEvent): Result<string | null>`.
- Hàm nhận **toàn bộ một SessionEvent**, sau đó đọc `event.data`.
- Hàm không hard-code theo tên/type của event để quyết định field nào cần lấy.
- Nó đọc danh sách alias từ `plugins/event-normalizer/src/event_alias.json`:
  - alias `content` hiện là `["content"]`;
  - alias `reasoning` hiện là `["reasoning"]`.
- Logic hiện tại:
  1. tìm string theo alias `content`;
  2. nếu không có thì tìm string theo alias `reasoning`;
  3. nếu không có cả hai thì trả `null`;
  4. schema/alias lỗi thì trả HHError `source = "event-normalizer"`, `operation = "extract_response_text"`.
- `plugins/event-normalizer/src/index.ts` đã expose hàm này cả dưới dạng export trực tiếp và qua plugin invoke:
  - `Api.extractResponseText = 4`;
  - khi `request.api === 4`, plugin gọi `extractResponseText(request.input as SessionEvent)`.

### Ý định thiết kế của người dùng

- Khi event delta/stream event từ Session đi về host/UI và consumer cần lấy phần text `content` hoặc `reasoning`, dùng API `event-normalizer.extractResponseText(...)` để lấy text cho gọn thay vì mỗi consumer tự đọc field/alias.
- Đây là **một nhánh xử lý riêng hoàn toàn chỉ để extract text**.
- Nhánh extraction này **không được quyết định event có được ghi database hay không**.
- Nhánh extraction này **không được consume, drop, replace hoặc làm mất event gốc**.
- Event gốc vẫn phải tiếp tục đi qua các nhánh khác theo lifecycle/routing hiện có, bao gồm nhánh persistence database riêng.
- Việc một event trả về text qua `extractResponseText(...)` không có nghĩa event đó được phép ghi DB, không được ghi DB, hoặc đã được xử lý xong.
- Rule persistence snapshot-only cho `reasoning_snapshot`, `tool_snapshot`, `content_snapshot`, `summary_snapshot` vẫn là rule riêng, độc lập hoàn toàn với text extraction.
- Có thể hình dung fan-out logic dự kiến:
  - `Session event -> nhánh UI/text extraction (extractResponseText)`;
  - `Session event -> nhánh database persistence`;
  - `Session event -> các nhánh lifecycle/state khác nếu có`.
  Các nhánh không được làm mất dữ liệu đầu vào của nhau.

## Event state normalization: một nhánh riêng để render thanh trạng thái UI

### Bằng chứng plugin hiện tại

`plugins/event-normalizer` hiện có tổng cộng **7 trạng thái chuẩn hóa** liên quan trực tiếp đến response/tool lifecycle:

#### 1. Response state: 3 trạng thái

Trong `src/response-state.ts`:

- `dang_suy_nghi`
  - UI label trong test: `Thinking`.
  - Được nhận diện khi provider raw delta chứa reasoning field.
  - Các field reasoning được cấu hình trong `status_response.json`:
    - `reasoning_content`
    - `reasoning`

- `dang_tra_loi`
  - UI label trong test: `Replying`.
  - Được nhận diện khi provider raw delta chứa `content` có payload.
  - Nếu cùng một delta có cả content và reasoning thì **content thắng**, nghĩa là state chuyển sang reply phase.

- `da_xay_ra_loi`
  - UI label trong test: `Request failed`.
  - Được set khi nhận event `request_failed`.

Behavior lifecycle của `updateResponseState(event)`:

- `request_start` -> reset checkpoint về `null`.
- provider `data` ở `phase = request` -> parse `data.raw`, tìm reasoning/content và update checkpoint.
- `request_finished` -> giữ/trả state checkpoint cuối cùng, không tự tạo state mới.
- `request_failed` -> set `da_xay_ra_loi`.
- event không liên quan -> trả checkpoint hiện tại, không phá state.

#### 2. Tool state: 4 trạng thái

Trong `src/tool-state.ts`, mapping event -> state là cố định:

- `tool_snapshot` -> `dang_gui_yeu_cau`
  - UI label: `Sending tool request to runtime`.

- `tool_ready` -> `da_gui_yeu_cau`
  - UI label: `Tool request sent to runtime`.

- `tool_call` -> `da_tiep_nhan`
  - UI label: `Runtime accepted tool request`.

- `tool_result` -> `da_xu_ly_va_tra_ket_qua`
  - UI label: `Tool completed and returned result`.

`updateToolState(event)` chỉ chấp nhận `source = "sessions"` và bốn event tool nói trên; event không hợp lệ trả HHError schema.

### Bằng chứng hành vi thanh UI từ test CLI

`plugins/event-normalizer/tests/cli.ts` có `StatusBar` và `applyEvent(...)` mô tả behavior dự kiến:

- Ban đầu spinner hiển thị `Starting request`.
- `request_start` -> thanh status là `Starting request`.
- `updateResponseState(...)` trả:
  - `dang_suy_nghi` -> status `Thinking`;
  - `dang_tra_loi` -> status `Replying`;
  - `da_xay_ra_loi` -> status `Request failed`.
- Khi nhận response snapshot:
  - `reasoning_snapshot` -> in/push reasoning text thành dòng hoàn chỉnh, sau đó status chuyển thành `Waiting for response`;
  - `content_snapshot` -> in/push content text, sau đó status chuyển thành `Waiting for request completion`;
  - `summary_snapshot` -> push summary text, sau đó status `Waiting for response`.
- Tool lifecycle được render như **một live line**:
  - `tool_snapshot` / `dang_gui_yeu_cau` -> `beginLiveLine(...)`;
  - `tool_ready` / `da_gui_yeu_cau` -> update cùng live line;
  - `tool_call` / `da_tiep_nhan` -> tiếp tục update cùng live line;
  - `tool_result` / `da_xu_ly_va_tra_ket_qua` -> `finishLiveLine(...)`, thay trạng thái bằng full tool text/canonical tool call đã nhớ.
- `request_finished` -> status `Request finished`.

### Ý định thiết kế của người dùng

- Tạo/giữ **một nhánh xử lý riêng hoàn toàn** dành cho trạng thái UI.
- Mỗi Session event đi vào nhánh này sẽ được đưa qua API normalizer tương ứng:
  - event response -> `updateResponseState(event)`;
  - event tool -> `updateToolState(event)`.
- Giá trị state trả về chỉ dùng để render/thay đổi thanh trạng thái UI theo behavior đã được thể hiện trong test CLI hiện tại.
- Nhánh state này độc lập với nhánh text extraction và độc lập với nhánh database persistence.
- Nhánh state **không được quyết định event có được ghi DB hay không**.
- Nhánh state **không được consume/drop/replace event gốc** và không được làm mất event đối với các consumer khác.
- Một event có thể đồng thời fan-out sang nhiều nhánh:
  - state normalization -> render status bar;
  - text extraction -> lấy text cho UI;
  - database persistence -> áp dụng rule persistence riêng;
  - lifecycle logic khác.
- Các nhánh này không được phụ thuộc vào kết quả của nhau để quyết định event còn tồn tại hay không.
- Khi triển khai UI sau này, test CLI của `event-normalizer` là reference behavior cho cách thanh status đổi trạng thái và cách live tool line bắt đầu/update/kết thúc.

### Điều chỉnh ý định mới: state thuần trước, UI stream sau

Người dùng chốt lại flow mong muốn cho nhánh UI/state như sau:

`event -> cập nhật trạng thái thuần -> stream chính event/token đó ra UI`

Đây là một vòng xử lý lặp lại cho từng event/delta đi về từ Session.

- Bước **cập nhật trạng thái** chỉ làm nhiệm vụ xác định state hiện tại. Nó không tự render, không tự in text, không tự tạo live line và không được trộn hành vi terminal/UI vào trong API state.
- Sau khi state đã được cập nhật xong, **chính event/token vừa nhận** mới được stream ngay ra UI.
- Ví dụ reasoning:
  - nhận delta chứa token reasoning `a`;
  - đưa event vào state normalizer -> state trở thành `Thinking` / `dang_suy_nghi`;
  - sau đó stream ngay token `a` đó ra UI;
  - delta tiếp theo lại lặp đúng flow trên.
- Vì vậy state là metadata thuần đi kèm tiến trình stream; state không phải output UI và cũng không được giữ token lại chờ snapshot mới render.

### Tool-call lifecycle: mapping hiện tại đang sai pha

Bằng chứng từ Session:

- Trong `package/sessions/src/request/turn.cpp::receive_provider_event(...)`, raw provider packet được emit trước dưới dạng `source = "provider"`, `type = "data"`.
- Sau khi event raw đó đã được emit, chính `emitted->data.raw` mới được đưa tiếp vào `ToolStreamParser::append(...)`.
- Sau parser append, `tool_parser->snapshot()` mới được gọi và chuyển sang `StreamingTurn::observe(...)`.
- `StreamingTurn::observe(...)` chỉ emit `tool_snapshot` khi tool call đã được parser ghép thành trạng thái mới khác với snapshot trước đó.
- Khi parser đánh dấu item `ready = true`, Session emit `tool_ready`.
- Vì vậy raw tool-call delta tồn tại **trước** `tool_snapshot`; `tool_snapshot` không phải thời điểm bắt đầu gọi tool.

API `updateToolState(...)` hiện tại chưa phù hợp với lifecycle người dùng muốn:

- nó chỉ chấp nhận `source = "sessions"`;
- nó không đọc provider raw `data` có `delta.tool_calls`;
- mapping hiện tại là:
  - `tool_snapshot -> dang_gui_yeu_cau`;
  - `tool_ready -> da_gui_yeu_cau`;
  - `tool_call -> da_tiep_nhan`;
  - `tool_result -> da_xu_ly_va_tra_ket_qua`.
- Người dùng xác định mapping này đang sai nghĩa thời gian/lifecycle.

### Tool-call lifecycle mong muốn

State tool về sau phải có khả năng đọc **tool-call delta trong provider event** để nhận ra giai đoạn sớm nhất.

Ý nghĩa lifecycle người dùng muốn là:

1. **provider delta có `tool_calls`** -> `đang gọi tool`
   - đây là lúc tool call đang được model stream/hình thành từng phần;
   - state normalizer phải nhận ra trực tiếp từ delta, không chờ `tool_snapshot`.

2. **`tool_snapshot`** -> `đã gọi`
   - snapshot là trạng thái tool call đã được Session/ToolStreamParser ghép lại tại checkpoint hiện tại;
   - không được gọi đây là "đang gọi" nữa.

3. **`tool_ready`** -> `đang xử lý`
   - tool call đã đủ/ready và bước xử lý tool bắt đầu hoặc đang diễn ra.

4. **`tool_result`** -> `hoàn thành`
   - tool đã xử lý xong và có kết quả.

Event `tool_call` hiện tồn tại trong Session lifecycle, nhưng không được mặc định dùng để kéo lệch bốn mốc nghĩa ở trên. Khi triển khai cần đọc lại vai trò canonical/acceptance của `tool_call` và đặt nó sao cho không phá mapping người dùng đã chốt.

### Quan hệ giữa state API, text API và UI stream

Flow mong muốn cho mỗi event là fan-out nhưng có thứ tự trong nhánh UI:

1. nhận nguyên event từ Session;
2. đưa event vào state normalizer để cập nhật state thuần;
3. dùng `extractResponseText(event)` nếu event có text reasoning/content cần lấy gọn;
4. stream chính dữ liệu của event đó ra UI ngay, với state vừa cập nhật làm metadata/trạng thái thanh UI;
5. event gốc vẫn tiếp tục sang các nhánh độc lập khác như database persistence/lifecycle.

Ví dụ reasoning delta:

`provider data(reasoning token "a") -> updateResponseState = Thinking -> extract text "a" -> render token "a" ngay`

Ví dụ tool-call delta:

`provider data(delta.tool_calls fragment) -> updateToolState = đang gọi tool -> render/update tool UI ngay từ fragment đó`

Sau đó:

`tool_snapshot -> state = đã gọi -> render/update UI`

`tool_ready -> state = đang xử lý -> render/update UI`

`tool_result -> state = hoàn thành -> render kết quả/final tool line`

### Test hiện tại đang trộn responsibilities

- `plugins/event-normalizer/tests/cli.ts` hiện vừa gọi state APIs, vừa tự quyết định label, vừa `push` snapshot text, vừa begin/update/finish live tool line trong cùng `applyEvent(...)`.
- Vì vậy test này đang trộn:
  - state normalization;
  - event interpretation;
  - text rendering;
  - terminal/live-line behavior.
- Người dùng không coi cấu trúc test hiện tại là specification rõ ràng cho kiến trúc mới.
- Khi triển khai sau này cần tách rõ:
  - test state API: event vào -> state thuần ra;
  - test text extraction: event vào -> text/null ra;
  - test UI renderer: nhận event + state/text đã xác định -> render đúng;
  - test integration loop: `event -> state update -> immediate UI stream`.
- UI renderer không được nhét ngược logic nhận diện lifecycle vào trong component/render code; source of truth của state vẫn là normalizer API.

### Xác nhận đường tool delta từ Session: hiện không cần sửa Session

Sau khi đọc toàn bộ đường Session -> runtime -> session-api, kết luận là **Session hiện đã emit tool-call delta trước `tool_snapshot`**.

#### Bằng chứng thứ tự trong Session

Trong `package/sessions/src/request/turn.cpp::receive_provider_event(...)`:

1. raw provider packet được nhận;
2. Session tạo event provider với:
   - `source = "provider"`;
   - `type = "data"`;
   - `data.phase`;
   - `data.delta_sequence`;
   - `data.raw = <nguyên raw provider packet>`;
3. event `data` này được `publish_port_event(...)` emit ra EventPort **trước**;
4. chỉ sau đó Session mới lấy chính `emitted->data.raw` đưa vào `ToolStreamParser::append(...)`;
5. parser tạo snapshot;
6. callback `on_tools(...)` đi vào `StreamingTurn::observe(...)`;
7. `observe(...)` mới emit `tool_snapshot`;
8. nếu tool đủ `ready`, sau đó mới emit `tool_ready`.

Do provider raw packet vốn chứa `choices[].delta.tool_calls`, event `provider/data` đã chính là tool-call delta sớm nhất mà host cần.

#### Bằng chứng event không bị mất trên đường runtime

- `package/sessions/excutable/runtime/event_forwarder.cpp` đăng ký EventPort với source rỗng `""`, tức nhận toàn bộ event.
- Mỗi EventPort event được `encode_event(...)` rồi ghi thẳng qua IPC; forwarder không lọc riêng provider `data` hay tool delta.
- `plugins/session-api/src/runtime/reader.ts` nhận raw event, parse để validate nhưng vẫn `pushEvent(entry, received.value)` bằng **raw event gốc**.
- `plugins/session-api/src/events.ts::parseWireEvent(...)` giữ nguyên trường `data` trên `RuntimeEvent`; không strip `data.raw`.
- Vì vậy host/session-api có thể nhìn thấy nguyên provider `data.raw` chứa `delta.tool_calls` trước khi `tool_snapshot` tới.

#### Kết luận thiết kế

- **Không cần thêm một event mới ở Session chỉ để báo tool delta.** Session đã có dữ liệu cần thiết và emit đúng thứ tự.
- Không nên sửa Session nếu chỉ để duplicate `delta.tool_calls` thành một event mới, vì raw provider event hiện đã đầy đủ.
- Phần cần sửa sau này nên nằm gọn ở `plugins/event-normalizer/src/tool-state.ts`:
  - cho `updateToolState(...)` chấp nhận provider event `source = "provider"`, `type = "data"`;
  - đọc `data.raw`;
  - parse payload provider;
  - nếu có `choices[].delta.tool_calls` thì trả state `đang gọi tool`;
  - giữ mapping các mốc sau theo ý định đã chốt: `tool_snapshot = đã gọi`, `tool_ready = đang xử lý`, `tool_result = hoàn thành`.
- Chỉ nếu về sau có bằng chứng rằng một provider path cụ thể không đi qua `provider/data.raw` thì mới cân nhắc sửa Session; khi đó phải sửa **ngay tại `receive_provider_event(...)`**, vì đó là đúng điểm raw provider packet đã có đầy đủ, không lan logic sang nhiều file.

## Chat workspace scroll/render buffer: cơ chế chuẩn và queue của live stream

### Bằng chứng từ `plugins/chat_workspace/tests/render-buffer.ts`

Người dùng xác định file test này là reference cho **cơ chế scroll chuẩn**.

Cấu trúc chính hiện tại:

- `renderBuffer` chỉ chứa id của những row đang thực sự được render.
- `RENDER_PAGE = 120`.
- `MAX_RENDER_PAGES = 2`.
- Vì vậy UI chỉ giữ tối đa hai page trong render window thay vì render toàn bộ lịch sử.
- Dữ liệu cũ được mô phỏng bằng `databaseBuffer`.
- Page mới nhất được giữ riêng trong `latestPageBuffer` để live stream có thể tiếp tục cập nhật mà không cần toàn bộ history nằm trong UI.
- `sourceEntry(id)` chọn source theo vị trí:
  - id thuộc latest page -> đọc `latestPageBuffer`;
  - id cũ hơn -> đọc `databaseBuffer`.

#### Scroll older/newer

- Khi ở top và cần page cũ hơn, `loadOlder()` prepend page cũ vào `renderBuffer`.
- Nếu vượt quá 2 page thì cắt page mới hơn khỏi cuối buffer.
- Sau render lại, `scrollTop` được bù bằng số row vừa prepend để viewport không nhảy.
- Khi ở bottom và cần page mới hơn, `loadNewer()` append page mới hơn.
- Nếu vượt quá 2 page thì cắt page cũ khỏi đầu buffer.
- Sau render lại, `scrollTop` được trừ phần đã loại để tiếp tục giữ viewport ổn định.
- Đây là cơ chế windowed scrolling cần giữ nguyên về mặt hành vi.

#### Queue live event hiện tại

- Test có `eventBuffer` làm queue cho stream event.
- Mỗi token mới được `push(...)` vào queue rồi gọi `processEventBuffer()`.
- Với từng event, loop hiện tại làm theo thứ tự:
  1. kiểm tra có `pageLoadRequest` không;
  2. nếu có thì restore/load page source trước;
  3. tính `event.page_moi_nhat = renderEnd === TOTAL_SIZE`;
  4. `updateEvent(event)` luôn append token vào latest-page hot entry;
  5. chỉ update `TextRenderable` thật nếu `page_moi_nhat === true`;
  6. sau đó luôn `eventBuffer.shift()`.
- Nghĩa là khi người dùng scroll sang một render window không chứa page mới nhất, event vẫn bị consume khỏi queue dù latest page không còn đang render.

### Ý định queue thật trong chat workspace

Các dữ liệu live dùng để render hội thoại phải được append vào một queue chung/logic tương đương, bao gồm:

- reasoning text;
- reply/content text;
- summary text;
- tool-call stream/state cần render;
- tool result.

Flow mỗi live item vẫn theo nguyên tắc đã chốt trước đó:

`Session event -> cập nhật state thuần -> extract/chuẩn hóa phần cần render -> append vào live render queue -> stream ra UI khi window cho phép`

### Điều kiện đặc biệt khi paging rời page mới nhất

Cần thêm một điều kiện trước khi dequeue/consume live queue:

- Khi có request load page tiếp theo (`older` hoặc `newer`), phải xác định **render window sau page request đó có còn chứa page mới nhất hay không**.
- Nếu page/window sau request **vẫn chứa page mới nhất**:
  - live queue có thể tiếp tục được consume và stream trực tiếp ra UI như bình thường.
- Nếu page/window sau request **không chứa page mới nhất**:
  - không được coi các live item đang chờ là đã xử lý xong chỉ vì UI hiện không render latest page;
  - queue phải được **giữ lại**, không `shift()`/drop theo kiểu test hiện tại;
  - queue được giữ cho đến khi dữ liệu tương ứng đã có bản durable trong database.

Mục tiêu của rule này là tách rõ:

- **render visibility**: page mới nhất hiện có đang nằm trong `renderBuffer` hay không;
- **durability**: dữ liệu live mới nhất đã được snapshot/event ghi chắc chắn vào database hay chưa.

Scroll sang page cũ chỉ thay đổi visibility, không được làm mất live data chưa durable.

### Mốc durability để queue được phép nhả

Theo rule database đã chốt trước đó:

- reasoning -> durable khi `reasoning_snapshot` tương ứng đã append DB;
- reply/content -> durable khi `content_snapshot` tương ứng đã append DB;
- summary -> durable khi `summary_snapshot` tương ứng đã append DB;
- tool call -> durable khi `tool_snapshot` tương ứng đã append DB;
- tool result không thuộc snapshot-only; nó vẫn append database theo event bình thường, nên về mặt durability, event `tool_result` của chính nó phải đã append thành công trước khi phần queue tương ứng được coi là recoverable từ DB.

Vì vậy ý nghĩa của “giữ queue đến khi snapshot đã vào database” là: **không bỏ live representation cho tới khi database đã có đủ trạng thái durable để dựng lại latest page mà không cần dựa vào queue đó nữa**.

### Quan hệ với `render-buffer.ts`

Behavior chuẩn cần giữ từ test:

- tối đa 2 page trong `renderBuffer`;
- load source trước rồi render;
- giữ viewport ổn định khi prepend/remove hoặc append/remove page;
- latest page có source nóng riêng trong lúc stream;
- chỉ update visual row của latest stream khi latest page đang nằm trong render window.

Điểm cần thay đổi so với test hiện tại:

- hiện tại `processEventBuffer()` luôn `shift()` event sau `updateEvent()`;
- production logic phải có gate về **latest-page membership + DB durability** trước khi dequeue;
- nếu page request làm render window rời latest page và snapshot/event tương ứng chưa durable trong DB, queue phải còn nguyên để không mất live state;
- sau khi persistence xác nhận durable, queue cũ mới có thể compact/drop vì DB đã trở thành source có thể reload được.

### Mục đích của việc giữ queue khi scroll xa khỏi latest page

Mục tiêu chính không phải giữ queue vô thời hạn, mà là bảo đảm **khôi phục đúng latest page khi người dùng đã scroll xa rồi quay trở lại trong lúc stream vẫn đang chạy**.

Có hai trường hợp khi quay lại latest page:

#### Trường hợp 1: snapshot tương ứng **chưa kịp ghi vào database**

- Lúc người dùng đang xem page cũ, live event vẫn tiếp tục tới nhưng latest page không còn nằm trong render window.
- Những phần live chưa durable phải được giữ trong queue.
- Khi người dùng quay lại vùng latest page, **trước khi load/khôi phục page mới nhất từ source bình thường**, phải kiểm tra queue tồn đọng.
- Nếu database chưa có snapshot đủ mới để dựng lại phần live đó thì:
  1. lấy/rút phần queue tồn đọng cần thiết;
  2. dùng nó để khôi phục latest-page hot state mà DB còn thiếu;
  3. sau đó load/render latest page với trạng thái đã được bù đầy đủ;
  4. khi latest page đã trở lại render window, tiếp tục rút các event mới khỏi queue và stream bình thường theo thời gian thực.
- Queue trong trường hợp này chính là **nguồn phục hồi tạm thời cho phần dữ liệu chưa kịp snapshot vào DB**.

Flow ý nghĩa:

`scroll xa -> live event tích trong queue -> quay lại latest -> DB chưa có snapshot -> replay/rút queue tồn đọng để restore -> render latest page -> tiếp tục consume queue live bình thường`

#### Trường hợp 2: snapshot tương ứng **đã ghi thành công vào database**

- Khi người dùng quay lại latest page, database đã chứa trạng thái durable mới nhất cần thiết.
- Lúc này không cần dùng queue cũ để restore nữa, vì page có thể được dựng lại trực tiếp từ DB/snapshot.
- Queue tồn đọng tương ứng với dữ liệu đã durable có thể được bỏ/compact sau khi xác nhận DB đã chứa snapshot/event đó.
- Lý do không replay queue trong trường hợp này là để tránh dựng cùng một dữ liệu hai lần hoặc tạo duplicate; **DB đã trở thành source of truth cho phần đó**.

Flow ý nghĩa:

`scroll xa -> snapshot đã vào DB -> quay lại latest -> load từ DB -> không replay queue cũ đã durable -> tiếp tục stream event mới`

### Nguyên tắc source khi quay lại latest page

- Queue chỉ bù cho phần **DB chưa có**.
- DB luôn được ưu tiên khi snapshot/event tương ứng đã durable.
- Không được vừa restore cùng một phần từ DB vừa replay lại queue của chính phần đó.
- Sau khi latest page đã được khôi phục, loop quay lại flow bình thường:
  - event mới -> update state -> extract/render data -> consume queue -> stream UI;
  - persistence chạy ở nhánh độc lập như đã quy định.

### Database schema/persistence phải loại delta trung gian

- Database cần được sửa schema/contract persistence để **không nhận và không lưu các delta trung gian** của ba nhóm dữ liệu sau:
  - tool-call delta;
  - reply/content delta;
  - reasoning/thinking delta.
- Các raw provider delta này vẫn tồn tại trên event stream để phục vụ state update và live UI, nhưng không được coi là row persistence cho nội dung hội thoại.
- Database chỉ persist representation durable tương ứng:
  - reasoning/thinking -> `reasoning_snapshot`;
  - reply/content -> `content_snapshot`;
  - tool call -> `tool_snapshot`;
  - summary -> `summary_snapshot` như rule đã chốt trước đó.
- Vì vậy schema/query/reconstruction logic của DB không được phụ thuộc vào việc parse lại `provider/data.raw` để dựng reasoning/content/tool call.
- `provider/data` delta vẫn có thể tồn tại ngoài DB trong live pipeline, nhưng DB contract phải coi chúng là dữ liệu streaming tạm thời, không phải dữ liệu hội thoại durable.
- Các event khác không thuộc nhóm delta đặc biệt này vẫn append DB bình thường theo rule đã chốt.

## History API: lấy từ compaction hoàn tất gần nhất và phải đổi theo schema snapshot mới

### Bằng chứng API hiện tại

- Ở host, `host/cli/src/lib/database-api.ts` expose:
  - `history(directory, file)`
  - implementation gọi database plugin API `read_message_body`.
- `host/cli/src/send-api.ts` gọi `database.history(...)` ngay trước khi build Session config và truyền `history.messages` vào Session.
- Trong database plugin, `read_message_body` đi vào `plugins/database/src/store.ts::readMessageBody(...)`.
- `readMessageBody(...)`:
  1. tìm `session_current` hiện tại;
  2. lấy toàn bộ event **trước row_position của session_current**;
  3. truyền các event đó vào `messageBodyFromEvents(...)` để dựng message history cho Session.

### Xác nhận mốc compaction

Trong `plugins/database/src/message_body.ts`:

- `messageBodyFromEvents(...)` gọi `latestCompletedCompaction(events)`.
- `latestCompletedCompaction(...)` scan các event theo thứ tự và luôn giữ compaction summary hoàn tất mới nhất.
- Một compaction chỉ được coi là hoàn tất khi gặp provider event:
  - `source = "provider"`;
  - `type = "finished"`;
  - `data.phase = "summary"`.
- Nếu có compaction hoàn tất:
  - history khởi đầu bằng một message `{ role: "user", content: compaction.summary }`;
  - `startIndex` được đặt ngay **sau event finished của compaction gần nhất**;
  - chỉ các event sau mốc đó mới được reconstruct thêm vào history.
- Nếu chưa từng có completed compaction thì history được dựng từ đầu.

Vì vậy, về bản chất API `read_message_body` / `database.history()` hiện đúng là API dựng **history từ compaction hoàn tất gần nhất trở đi** (hoặc từ đầu nếu chưa có compaction).

### Điểm implementation hiện tại không còn phù hợp với schema mới

`latestCompletedCompaction(...)` hiện đang dựng summary bằng cách:

- đọc provider event `data` có `phase = "summary"`;
- parse lại `data.raw` bằng `parseProviderDelta(...)`;
- nối `parsed.content` thành summary;
- đến event provider `finished/summary` mới chốt summary đó là completed compaction.

Phần reconstruct request sau compaction cũng hiện đang:

- parse provider `data.raw` để dựng `content`, `reasoning`, `reasoning_content`;
- lấy canonical tool call từ `tool_call`.

Điều này xung đột trực tiếp với schema/persistence mới đã chốt, vì database sẽ không còn nhận/persist các raw delta của reasoning/content/tool call.

### Ý định thiết kế của người dùng

- API `read_message_body` / `database.history()` vẫn giữ semantics **lấy history từ completed compaction gần nhất**.
- Nhưng query/reconstruction của API này phải được sửa để đọc theo schema durable mới, không dựa vào provider raw delta nữa.
- Summary của compaction phải được lấy từ `summary_snapshot` đã persist trong DB, kết hợp với lifecycle event xác nhận compaction đã hoàn tất nếu vẫn cần mốc completion.
- History sau compaction phải reconstruct từ các representation durable:
  - reasoning -> `reasoning_snapshot`;
  - content/reply -> `content_snapshot`;
  - tool call -> `tool_snapshot`;
  - tool result -> `tool_result` event persisted bình thường;
  - user message và các event durable khác -> theo schema tương ứng.
- Không được parse `provider/data.raw` trong history API để phục dựng reasoning/content/tool call nữa, vì raw delta sẽ không thuộc database schema mới.
- Mốc chọn compaction phải vẫn là **compaction hoàn tất gần nhất**, không đơn giản chọn `summary_snapshot` mới nhất nếu summary đó chưa đi tới completion event.
- Nói cách khác cần tách hai ý:
  - `summary_snapshot` cung cấp **nội dung summary durable**;
  - lifecycle `finished` của phase summary cung cấp **bằng chứng compaction đã hoàn tất**.
- Sau khi chọn được completed compaction gần nhất, history API lấy summary snapshot của đúng compaction/stream đó rồi reconstruct các message durable sau boundary theo schema mới.

## Host cancel/session shutdown: chốt live tail thành snapshot trước khi đóng

### Bằng chứng lifecycle hiện tại

- Session C++ đã có `close_session(Session&&)` trong `package/sessions/src/session/session.cpp`.
- `close_session(...)` hiện:
  - cancel session timeout;
  - cancel tool worker;
  - reset streaming turn;
  - chuyển state sang `closed`;
  - trả `SessionResult` gồm history + usage.
- Session runtime đã có command `close` trong `package/sessions/excutable/runtime/runtime_session.cpp`:
  - gọi `request_close()`;
  - reset pending request stage;
  - gọi `sessions::close_session(...)`;
  - trả history/usage.
- Các host tests hiện đã có khái niệm `cancel()`/`shutdown()` và kiểm tra cleanup/persistence được join khi cancel.
- Test `host/cli/test/turn.test.ts` cũng đã có contract giữ cả lỗi chính và lỗi persistence cleanup, tức cleanup failure không được nuốt mất lỗi gốc.

### Ý định thiết kế: cancel session ở host

- Host cần có hành vi **cancel active Session**.
- Cancel ở host phải đi qua close lifecycle thật của Session/runtime, không chỉ dừng render/UI hoặc bỏ reader.
- Trước khi gửi/hoàn tất `close`, host phải cố gắng **chốt phần live tail chưa có snapshot durable** vào database.

### Live tail là gì

Live tail là các delta/event streaming nằm **sau snapshot durable gần nhất** của cùng response/tool/summary stream.

Ví dụ:

- DB đã có `reasoning_snapshot = "abc"`;
- sau đó UI nhận thêm reasoning delta `"d"`, `"e"`;
- Session bị cancel trước khi snapshot tiếp theo được emit/persist;
- live tail là `"d" + "e"`;
- trước khi close, host phải đóng gói lại thành snapshot hoàn chỉnh `"abcde"` và ghi snapshot đó vào DB.

Không được chỉ ghi riêng `"de"`, vì schema snapshot là trạng thái hoàn chỉnh/cumulative tại checkpoint.

### Các loại cần final snapshot khi cancel

Áp dụng cho các loại snapshot-only đã chốt:

- reasoning/thinking:
  - base = `reasoning_snapshot` durable gần nhất;
  - append reasoning delta phía sau snapshot đó;
  - persist một `reasoning_snapshot` hoàn chỉnh cuối cùng.

- reply/content:
  - base = `content_snapshot` durable gần nhất;
  - append content delta phía sau;
  - persist `content_snapshot` hoàn chỉnh cuối cùng.

- summary:
  - base = `summary_snapshot` durable gần nhất;
  - append summary delta phía sau;
  - persist `summary_snapshot` hoàn chỉnh cuối cùng.

- tool call:
  - base = `tool_snapshot` durable gần nhất của đúng `tool_index`/tool stream;
  - merge các `delta.tool_calls` phía sau snapshot đó;
  - persist `tool_snapshot` hoàn chỉnh cuối cùng.

- `tool_result` không phải snapshot-only delta stream; nếu event `tool_result` đã tới thì vẫn append bình thường theo rule persistence hiện có.

### Thứ tự cancel mong muốn

Flow logic:

`host cancel requested`
`-> ngừng nhận thêm user action cho Session này`
`-> xác định latest durable snapshot/checkpoint cho từng live stream`
`-> lấy các delta đã nhận phía sau checkpoint đó từ live buffer/queue`
`-> fold delta + base snapshot thành snapshot hoàn chỉnh`
`-> cố persist final snapshots vào DB`
`-> flush/join persistence`
`-> gọi Session/runtime close`
`-> hoàn tất cleanup`

Mục tiêu là sau cancel, DB vẫn đủ dữ liệu để resume/history/page reload không mất phần output đã stream tới người dùng ngay trước lúc cancel.

### Crash/error cũng phải best-effort finalization

- Cùng cơ chế finalization live tail phải chạy khi Session/request/runtime kết thúc do lỗi hoặc crash, không chỉ khi người dùng chủ động cancel.
- Khi lỗi xảy ra, host phải dùng **những event/delta đã thực sự nhận được trước thời điểm lỗi** để cố tạo final snapshot.
- Không được chờ thêm event từ Session đã crash để hoàn thành snapshot.
- Nếu transport/runtime vẫn còn close được thì sau khi cố persist tail, host vẫn gọi close/cleanup theo khả năng hiện có.
- Nếu runtime đã chết hoàn toàn thì vẫn phải cố flush snapshot từ live buffer phía host trước khi bỏ state in-memory.

### Error semantics

- Finalization là best-effort nhưng không được làm mất lỗi gốc.
- Nếu crash/request error là lỗi chính và việc đóng gói/persist/close cũng lỗi:
  - lỗi chính vẫn phải được giữ làm nguyên nhân chính;
  - lỗi finalization/DB/close phải được giữ thêm trong `causes` theo unified HHError, không được thay lỗi chính bằng lỗi cleanup nghèo thông tin hơn.
- Nếu cancel chủ động không có lỗi chính nhưng final snapshot persistence hoặc close thất bại thì lỗi cleanup đó phải được trả/báo rõ.

### Quan hệ với live queue và scroll

- Cơ chế này dùng cùng live queue/buffer đã được yêu cầu cho scroll recovery.
- Queue không chỉ giúp quay lại latest page khi snapshot chưa vào DB; nó còn là nguồn để **salvage live tail khi Session bị cancel/crash/error trước checkpoint kế tiếp**.
- Khi final snapshot đã persist thành công, phần queue tương ứng trở thành durable và có thể drop/compact.
- Nếu final snapshot persist thất bại, không được giả vờ dữ liệu đó đã durable; trạng thái lỗi phải phản ánh đúng việc salvage thất bại.

### Toàn bộ Session event phải có một nơi lưu trong RAM xuyên suốt lifecycle

- Để thực hiện đúng các yêu cầu state/UI, snapshot persistence, scroll recovery và salvage live tail khi cancel/crash/error, host phải có **một nơi lưu toàn bộ event mà Session đã stream về trong RAM** trong suốt lifetime của active Session.
- Đây phải là một nguồn event in-memory có thứ tự, giữ nguyên event gốc theo thứ tự nhận được; không chỉ giữ text đã extract hoặc state đã normalize.
- Mỗi event từ Session/runtime khi host nhận được phải được đưa vào in-memory event store/journal này trước hoặc đồng thời với việc fan-out sang các nhánh consumer khác.
- Event journal trong RAM phải tồn tại xuyên suốt toàn bộ active Session, không bị reset chỉ vì:
  - UI scroll sang page khác;
  - snapshot vừa được persist;
  - state UI thay đổi;
  - một consumer đã đọc event;
  - event đã được render ra màn hình.

Mục đích của journal này:

1. **State/UI loop**
   - event gốc được đưa vào state normalizer;
   - text extractor/UI dùng chính event đó;
   - không cần tái tạo event từ DB trong lúc Session đang chạy.

2. **Database persistence**
   - persistence branch có thể đọc đúng event gốc để áp dụng rule snapshot-only và append các event khác bình thường.

3. **Scroll recovery**
   - khi người dùng rời latest page, các live event chưa durable vẫn còn nguồn trong RAM để khôi phục latest page nếu DB chưa có snapshot mới.

4. **Cancel/crash/error salvage**
   - host có thể xác định snapshot durable gần nhất;
   - sau đó lấy chính các event/delta trong RAM nằm sau snapshot đó;
   - fold chúng thành final snapshot hoàn chỉnh;
   - persist trước khi close hoặc trước khi bỏ state runtime.

5. **Correlation/order**
   - journal phải giữ đủ metadata để phân biệt stream/request/tool/turn và giữ đúng thứ tự event;
   - không được chỉ lưu một chuỗi text chung vì reasoning/content/summary/tool-call có lifecycle và checkpoint riêng.

### Quan hệ giữa event journal và queue render

- In-memory Session event journal và live render queue là hai khái niệm khác nhau:
  - **event journal**: giữ toàn bộ event gốc của Session trong RAM để làm source cho logic/recovery/finalization;
  - **render queue**: giữ những phần dữ liệu đang chờ hoặc đang được stream/render ra UI.
- Render queue có thể được consume/compact theo visibility + DB durability rule.
- Event journal không được mất dữ liệu cần thiết cho salvage chỉ vì render queue đã consume một item.
- Sau khi một phần dữ liệu đã durable trong DB, implementation có thể compact journal nếu vẫn giữ được checkpoint cần thiết để biết phần nào đã durable và phần live tail nào chưa durable; nhưng về semantics phải luôn bảo đảm có thể reconstruct chính xác tail kể từ snapshot durable gần nhất.

### Lifecycle tổng quát mong muốn

`Session/runtime event`
`-> append vào in-memory Session event journal`
`-> fan-out sang state normalization / text extraction / UI render queue / DB persistence / lifecycle logic`

Khi Session kết thúc bình thường, cancel, error hoặc crash:

`event journal + durable snapshot checkpoints`
`-> xác định live tail chưa durable`
`-> final snapshot salvage nếu cần`
`-> flush DB`
`-> close/cleanup`

Không được thiết kế consumer theo kiểu đọc-xong-xóa event gốc ngay lập tức, vì như vậy host sẽ không còn đủ dữ liệu để thực hiện final snapshot requirement khi Session kết thúc bất thường.
