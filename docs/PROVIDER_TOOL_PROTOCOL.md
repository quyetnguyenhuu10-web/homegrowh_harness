# Tool stream được sinh từ JSON

Nguồn cấu hình là `lib/provider/src/request/provider_types.json`.
Phần tool stream tuân theo `lib/provider/src/tool/tool_stream.schema.json`.
Codegen cũng kiểm tra reference giữa provider/profile, đường dẫn, merge operation,
required fields và rule end trước khi ghi các file sinh.

Mỗi provider chọn một profile qua `tool_stream_protocol` (string). OpenAI,
DeepSeek và Bonsai hiện cùng chọn `chat_delta`. Không có fallback sang format khác.

~~~text
provider_types.json -> validator -> C++ typed rules -> provider::ToolCallStream
                                                      -> Session queue/approval
~~~

Các rule/profile sinh vào build tree; không sửa file generated bằng tay.
CMake theo dõi JSON và executable codegen. Sửa JSON rồi build lại sẽ tự sinh code.
Decoder không đọc file cấu hình hay parse JSON schema trong lúc request chạy.

Build lại runtime sau khi sửa profile:

~~~text
cmake --build build --config Release --target harness_all
~~~

## Profile version 1

~~~json
{
  "version": 1,
  "ignore": ["", "[DONE]"],
  "order": "index",
  "rules": [{
    "select": ["choices", "*", "delta", "tool_calls", "*"],
    "identity": { "path": ["index"] },
    "fields": {
      "id":        { "path": ["id"], "merge": "set_once" },
      "type":      { "path": ["type"], "merge": "set_once" },
      "name":      { "path": ["function", "name"], "merge": "append" },
      "arguments": { "path": ["function", "arguments"], "merge": "append" }
    }
  }],
  "completion": {
    "policy": "complete_json",
    "required": ["id", "type", "name", "arguments"]
  },
  "malformed_call": "defer_to_eof"
}
~~~

- Path là array: string chọn object key, integer không âm chọn array index.
  `*` chỉ dùng trong selector, duyệt các phần tử array. Path rỗng chọn chính node.
- `select` bắt đầu từ JSON event. `identity.path` và field path bắt đầu từ node
  đã được chọn. `when.path` bắt đầu từ JSON event; rule chỉ chạy khi bằng `equals`.
- Field dùng đúng một trong `path` hoặc `value`. `value` là hằng JSON, ví dụ
  `{"value":"function","merge":"set_once"}` cho provider không gửi type.
  Field thiếu hoặc null không cập nhật call.
- `set_once` nhận giá trị đầu tiên, cho phép lặp cùng giá trị và từ chối thay đổi.
  `replace` thay giá trị. `append` nối string fragment; giá trị đầu tiên được
  giữ nguyên kiểu để arguments có thể là JSON object/array. Fragment sau phải
  phù hợp với merge operation.
- `merge_object` áp dụng JSON Merge Patch cho object: key null bị xóa, nested
  object được ghép. Để tránh chốt arguments object quá sớm, thường dùng với
  `explicit_end`.
- `order:index` dùng identity số nguyên không âm làm tool_index và giữ gap
  trong lúc stream. `order:first_seen` nhận identity string không rỗng hoặc số
  nguyên không âm và cấp tool_index liên tục theo lần xuất hiện đầu tiên.
  Các rule begin/patch/end phải dùng cùng identity cho cùng call.
- `complete_json` chốt khi id/name là string không rỗng, type là function và
  arguments là object/array hoặc string JSON hoàn chỉnh.
- `explicit_end` yêu cầu thêm rule `end:true` cho identity đó. Model EOF không
  thay thế end của một call hợp lệ; thiếu end là protocol error.
- Canonical required fields luôn gồm id, type, name, arguments. Sau khi ready,
  thay đổi semantic của call là protocol error; whitespace arguments vẫn hợp lệ.
- Call sai shape/missing identity và arguments chưa hợp lệ được giữ tới EOF
  để Session cấp phép và tool runtime trả error result. Fragment gốc của call
  indexed chưa hợp lệ nằm trong `provider_fragments` để giữ dữ liệu chẩn đoán.
  Update mâu thuẫn với merge operation là lỗi protocol, không được bỏ qua.

Rule end có thể không có fields:

~~~json
{
  "select": ["data"],
  "identity": { "path": ["key"] },
  "when": { "path": ["kind"], "equals": "end" },
  "end": true
}
~~~

`lib/provider/tests/tool_protocol_fixture.json` là ví dụ được build/test với
selector khác, constant field, replace/append, string identity, begin/patch/end
và object merge. Fixture sinh decoder cho các provider id hiện có trong một
target riêng; không thêm provider test vào runtime sản phẩm.

## Public facade và Session

~~~cpp
auto created = provider::ToolCallStream::create(selected);
if (created.error) { /* forward Error sáu field */ }
auto stream = std::move(*created.value);
auto accepted = stream.append(raw_event);
auto snapshot = stream.snapshot();   // Result<json> array
auto final = stream.snapshot(true);  // EOF; không nhận thêm fragment
auto calls = stream.finish();        // consume assembled calls
~~~

Facade move-only, mỗi instance do một caller điều khiển tuần tự. Moved/consumed
instance trả state_error. Lỗi decode được giữ nguyên cho lần gọi sau; JSON parse
error giữ native id/byte và event gốc.

Snapshot giữ wire shape `{tool_index, tool_call, ready}`; tool_call dùng
`{id,type,function:{name,arguments}}`. Arguments string chưa bị thay trong
call trả về; bản JSON đã parse chỉ dùng để so sánh semantic/freeze.

Session chỉ compose public provider API và chuyển Error nguyên schema.
Session sở hữu queue, tool_ready/request_finished/request_failed, approval,
context usage và tiến trình tool. Decoder không import Session, sandbox,
event_port hoặc tool_runtime và không chạy tool. Không có polling.

Phạm vi cấu hình này là tool call trong JSON event đã được transport giải mã.
Request, usage, framing HTTP/SSE và text/summary có contract riêng. Cơ chế parse
mới cần phép ngoài version 1 thì phải bổ sung phép và validator/codegen tương ứng.
