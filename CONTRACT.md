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
- [`lib/provider/include/provider`](lib/provider/include/provider)
- [`lib/sandbox/include/sandbox`](lib/sandbox/include/sandbox)
- [`lib/secrets/include/secrets`](lib/secrets/include/secrets)
- [`lib/ipc/include/ipc`](lib/ipc/include/ipc)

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
- [`lib/provider/src/error/error.h`](lib/provider/src/error/error.h)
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
- Provider được chọn từ SessionConfig. `provider_types.json` khai báo profile
  tool stream có version, selector, identity, field mapping/merge và completion.
  Codegen kiểm tra schema rồi sinh rule C++ có kiểu; không parse schema khi chạy.
  Các provider được phép tham chiếu cùng profile. Provider giải mã và ghép call
  qua public facade `ToolCallStream`; không biết Session, approval hay tool runtime.
- Schema chi tiết: [`docs/PROVIDER_TOOL_PROTOCOL.md`](docs/PROVIDER_TOOL_PROTOCOL.md)
  và [`tool_stream.schema.json`](lib/provider/src/tool/tool_stream.schema.json).
- Session chỉ nhận snapshot chuẩn `{tool_index, tool_call, ready}` từ Provider
  và sở hữu hàng đợi, event, approval, context và vòng đời tiến trình tool.
- Một call với id/type/name đầy đủ và arguments là JSON object/array hoàn chỉnh
  được chốt theo `complete_json`, hoặc chờ rule end khi dùng `explicit_end`. Sau khi chốt, thay đổi call
  là protocol error; whitespace arguments không thay đổi semantic. Mỗi call
  chỉ được đưa vào trạng thái ready một lần. Call sai schema còn lại chỉ được
  chốt khi stream kết thúc để runtime trả tool result lỗi qua cùng contract.
- Request đang chạy sở hữu snapshot input. Tool result mới được ghi ngay theo
  từng tool, đúng call id, vào context của lượt kế tiếp; không sửa input đã gửi.
- Usage thực của Provider là checkpoint; phần tool result mới là estimate.
  Khi checkpoint về, thay baseline và tính lại estimate của toàn bộ result đã
  thu, không reset result và không cộng checkpoint nhiều lần.
- `complete_request` chỉ thành công khi model đã xong và tất cả tool đã được
  cấp phép, nhận result. Sau đó mới được gửi request tiếp theo.
- State công khai chỉ gồm `request`, `streaming`, `finished`, `closed`.
- Runtime protocol version là 2.
- Caller IPC chờ `stream_event` bằng blocking read; `tool_ready`,
  `request_finished` hoặc `request_failed` đánh thức caller. `request_status`
  chỉ đọc snapshot khi cần xử lý, không được gọi định kỳ để chờ thay đổi.
  `request_failed` mang `{turn_id, error}` với nguyên Error sáu field và causes.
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
