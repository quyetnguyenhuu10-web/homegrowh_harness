---
name: add-vendor
description: Quy trình thêm hoặc cập nhật vendor/model provider trong Homegrowh Harness: gateway chuẩn hóa request, tool definitions, tool results, response và usage; đăng ký model, protocol và các JSON DSL của model_protocol; kiểm thử đầy đủ mà không tự sửa Session/C++.
---

# Skill: Thêm vendor cho Homegrowh Harness

Áp dụng khi thêm một vendor/model provider mới, đổi API/endpoint của vendor hoặc hoàn thiện tương thích tool, streaming, history, token/cache cho vendor đang có. Hai phần chính là **(1) gateway/adapter** và **(2) Harness DSL**. Một vendor dùng trực tiếp API tương thích có thể không cần gateway; khi có gateway thì gateway chịu trách nhiệm chuẩn hóa trước khi dữ liệu đến provider và trước khi dữ liệu trả về Harness.

## Quy tắc làm việc

1. Đọc `AGENTS.md`, `CONTRACT.md`, `docs/ENGINEERING_RULES.md`, `docs/ERROR_SCHEMA.md` và các README/JSON DSL liên quan. Đối chiếu code đang chạy và payload thực tế, không suy đoán field hoặc khả năng hỗ trợ.
2. **Ưu tiên JSON DSL và adapter của vendor**. Không tự thêm router, trường cấu hình, backend, transport, lớp C++ hoặc thay Session chỉ vì muốn vendor có file riêng. Nếu xác định DSL hiện tại không diễn đạt được trường hợp thực tế: chứng minh bằng payload + test tái hiện, nêu giới hạn hiện có trước khi đề xuất thay contract.
3. Mỗi vendor có file DSL `history/<vendor>.json`, `tools_use/<vendor>.json` và `context_usage/<vendor>.json` **riêng**, kể cả nội dung ban đầu trùng vendor khác. Không ép mọi vendor dùng chung DSL chỉ vì tương thích OpenAI.
4. Không làm mất thông tin upstream một cách im lặng: các token/cache/reasoning, ID, chữ ký thought, trạng thái tool, nội dung lỗi, metadata hữu ích cần được ánh xạ hoặc giữ dưới trường mở rộng thích hợp. Không thay `missing` bằng `0`, không phát completion thành công nếu upstream thất bại.
5. Không xóa, ghi đè, hoàn tác thay đổi của công việc khác. Không dùng Git reset/revert để “dọn”. Chỉ sửa tệp thuộc nhiệm vụ được giao; giữ nguyên cấu hình runtime/build/deploy nếu không được yêu cầu.

## 0. Khảo sát và chốt contract trước khi sửa

Đọc mẫu gần nhất: `plugins/antigravity/` (gateway/extension), `configs/model_protocol.json`, `configs/settings.toml`, `lib/model_protocol/src/{history,tools_use,context_usage}/`. Xác định:

- Vendor ID, model IDs thực tế, endpoint upstream, giao thức trực tiếp hay qua gateway, các giới hạn modality/context và reasoning effort.
- Hình dạng request/response **thực tế**: JSON, streaming SSE, cách báo kết thúc, lỗi, tool definitions, tool call, tool result, usage; giữ fixture có dữ liệu gốc đã được loại bỏ bí mật.
- Auth do ai sở hữu (provider, gateway/extension hay Host credential), loại token/OAuth, refresh và scope; không gán trách nhiệm xác thực cho Harness nếu gateway/vendor là owner.
- Giao diện **Harness-facing** định dùng: ví dụ OpenAI Responses (`/v1/responses`) hoặc Chat Completions. Một khi đã chọn, mọi request và event gateway phát ra phải tuân thủ contract này; `provider_id`, `protocol_id`, `transport_provider` là các trường khác nhau.
- So sánh fixture từng bước và lập bản đồ field: **Harness request → upstream request → upstream stream → Harness stream → Session history/tool/usage**.

## 1. Gateway / adapter

### 1.1 Request từ Harness sang upstream

1. Nhận đúng request theo protocol đã công bố: `model`, context/instructions, history/input/messages, `tools`, `tool_choice`, reasoning, stream, image/multimodal và tham số hỗ trợ. Không để upstream nhận thẳng một payload “gần đúng”.
2. Chuyển ID model/effort sang mã upstream được tài liệu hoặc response thực xác nhận. Kiểm tra tham số theo từng model; unsupported phải fail-fast rõ ràng. Không tự bịa feature, nâng/hạ reasoning hoặc bỏ trường không tương thích mà không thông báo.
3. Chuyển **tool definitions** theo schema của vendor nếu khác Harness: function name, description, parameters/JSON Schema, required, enum, object/array, nested properties, union, `tool_choice`, parallel calls. Xử lý các JSON Schema keyword upstream không chấp nhận **đệ quy** và dựa vào contract upstream (ví dụ `uniqueItems` với Antigravity), không chỉ xóa keyword ở cấp ngoài.
4. Nếu transform làm thay đổi semantic tham số tool (ví dụ union, enum, tuple, required), phải có quy tắc chuyển hợp lệ kèm test; không được âm thầm cắt cấu trúc gây sai arguments. Không sửa file định nghĩa tool gốc của Harness chỉ để chiều một provider.
5. Chuẩn hóa nội dung lịch sử được replay: role, text/image parts, assistant tool calls, tool results, thứ tự cuộc gọi và cặp `call_id`, dữ liệu reasoning/thought signature khi upstream yêu cầu. Không tự tạo lịch sử thay Session hoặc đánh mất ID giữa hai lượt.
6. Đảm bảo identity và cache/session affinity theo đúng cơ chế provider: ID cuộc hội thoại nhất quán nếu vendor yêu cầu, không chia sẻ nhầm giữa tài khoản/phiên, không đoán cache hit chỉ từ việc request có cùng prompt.

### 1.2 Tool result tương thích upstream

- Tool thực thi và quyền vẫn do **Session/Host** sở hữu. Gateway chỉ chuyển **tool result khi gửi request tiếp theo lên provider** nếu định dạng vendor khác.
- So khớp tool call ↔ tool result bằng ID thật; giữ chính xác thứ tự, kết quả thành công/thất bại, văn bản, cấu trúc JSON và ảnh/multimodal khi hỗ trợ. Phân biệt output text với JSON string đã serialize; tránh serialize hai lần.
- Nếu provider yêu cầu dạng `functionResponse`, `tool_result`, `function_call_output` hay một role riêng, gateway chuyển đúng định dạng, không thay đổi Session để giả lập schema vendor.
- Nếu result hiện tại không tương thích, sửa **translator phía gateway** và tạo fixture lỗi; không xử lý bằng cách sửa bừa `configs/tool_results.json`. DSL đó chủ yếu xử lý phép chiếu nội dung **model-facing**, không phải API tool result của riêng provider.
- Khi không thể biểu diễn dữ liệu mà không làm mất semantic, trả structured error; không phát tool result giả hoặc tuyên bố tool thành công.

### 1.3 Response upstream về Harness

- Parse SSE từng frame, kể cả dữ liệu phân mảnh qua nhiều network chunks; xử lý `event:`, `data:`, `[DONE]`, EOF, cancel, timeout, backpressure theo contract. Không hiểu EOF lỗi là hoàn tất thành công.
- Chuẩn hóa event text/reasoning/tool call/tool arguments/finished item/terminal status sang format Harness đã chọn. Giữ **call ID**, tên, arguments hoàn chỉnh, nhiều tool calls và thứ tự. Không nhân đôi hoặc bỏ sót tool call vì upstream lặp snapshot.
- Chuyển nguyên nhân lỗi upstream sang HHError 6 trường `source, operation, type, message, data[], causes[]`; bảo toàn HTTP status, body, upstream code, headers hỗ trợ debug (không lộ secret). Không lặp request sau khi stream đã được chấp nhận, không đổi tài khoản OAuth ngầm.
- Chuyển usage đầy đủ: input/prompt, output/completion, cache-read/hit, cache-write/create, reasoning/thought, total và các breakdown nếu có. **Cache hit thường là tập con input**, không được cộng lại vào tổng context. `0` có báo cáo khác với field vắng mặt.
- Nếu dùng Responses: ví dụ `input_tokens_details.cached_tokens`, `output_tokens_details.reasoning_tokens`; giữ metadata gốc hữu ích trong trường mở rộng ổn định (ví dụ `response.usage_metadata`) song song với số chuẩn hóa. Không tuyên bố “upstream không có cache” khi lỗi nằm ở gateway.
- Kiểm tra raw upstream → gateway SSE → Session usage trước khi kết luận cache hit/reasoning/metadata biến mất ở tầng nào.

### 1.4 Auth, vòng đời và an toàn

- Với extension, đọc thêm `skill/add_plugin/SKILL.md`. Cập nhật manifest, capability `models.register`, catalog, entrypoint và quyền network nếu cần; dùng credential/OAuth owner đúng contract. Không chèn token/cookie vào UI, model registration hoặc log.
- Gateway cần bind loopback hoặc tunnel theo cấu hình hợp lệ, xác thực phía local nếu có, xử lý đóng/cancel/lifecycle đúng owner. Không thêm cơ chế tunnel hoặc OAuth song song khi hệ thống đã có cơ chế được kiểm chứng.
- Chỉ build/restart/deploy đúng gói đã thay đổi. Build ở repo không mặc nhiên thay binary của app đã cài; xác minh đường dẫn runtime và phiên đang chạy trước khi nói thay đổi đã có hiệu lực.

## 2. Harness DSL — bắt buộc kiểm tra từng vị trí

Các file dưới `lib/model_protocol/src/` là DSL data-driven. **Đọc README tương ứng và JSON vendor hiện có trước khi tạo**. Tệp theo vendor độc lập; chỉ sửa quy tắc chung nếu có bằng chứng contract cần thay đổi chung. Tên JSON ở đây là quy ước tài liệu; kiểm tra tên/path thực trong registry.

### 2.1 Đăng ký model và protocol

**`configs/model_protocol.json`**:

- Trong `protocols`, thêm `<vendor>_responses` hoặc `<vendor>_chat`, là giá trị của `model.protocol_id`.
- `transport_provider`: chọn loại transport **đã được backend hỗ trợ** (ví dụ vendor dùng gateway tương thích OpenAI Responses thì có thể chọn `openai`); không hiểu nó là ID thương hiệu vendor.
- `request.endpoint`: `responses` hoặc `chat_completions`; `request.input` (`input`/`messages`), `request.context` (`instructions`/`system_message`), `request.tools`, `stream_content`, `stream_reasoning`, `summary_event`, `summary_delta`, `failure_events`, `usage_parent`, `stream_options` theo **wire protocol thật**. Trường không dùng thì bỏ, không copy mù quáng.
- `reasoning_effort.path` và `allowed` chỉ khai mức thật sự hỗ trợ. Nếu gateway map effort theo từng model thì kiểm tra thêm mapping của gateway.
- `history` → `../lib/model_protocol/src/history/<vendor>.json`; `tools_use` → `../lib/model_protocol/src/tools_use/<vendor>.json`; `usage` → `../lib/model_protocol/src/context_usage/<vendor>.json`. Registry giải đường dẫn tương đối theo thư mục `configs/`.
- `routes` ở mức gốc là định tuyến protocol theo `host + suffix` hoặc `url` hiện hỗ trợ. **Không tự tạo field mới hoặc gắn localhost port vào router**. Nếu model đăng ký explicit `protocol_id`, xác minh đường chọn hiện có trước khi thêm route gây trùng/ambiguity.
- `tool_results`, `output_images`, `database_events` ở mức gốc là registry của **DSL dùng chung**, không phải một file mới bắt buộc theo vendor.

**Đăng ký model** tại `configs/settings.toml` (model cấu hình tĩnh) **hoặc** plugin `extension_models` (model động), không nhất thiết cả hai:

```toml
[[model]]
active_endpoint = "https://example.invalid/v1/responses"
model_id = "vendor/model"
provider_id = "vendor"
protocol_id = "vendor_responses"
transport_id = "http_sse"
credential_id = "vendor/account"
context_limit = 128000
compact_threshold = 102400
```

Ví dụ chỉ là cấu trúc: endpoint, credential, model và giới hạn phải lấy từ nguồn thực; `example.invalid` không phải endpoint để gọi.

### 2.2 `history/<vendor>.json` — lịch sử và tool result của những lượt trước

- Root chia theo endpoint `responses`/`chat_completions`; mỗi endpoint có `rules.user`, `rules.assistant`, `rules.tool` là **các mảng action**.
- Các expression phổ biến: `{"const":...}`, `{"path":[...]}` (bắt buộc), `{"optional_path":[...]}`, `{"object":{...}}`, `{"map_if_array":{...}}`; action có `emit`, `when_present`, `when_absent`, `each`. Các expression nâng cao (`choose`, `array`, `root_path`, `after`, `concat`, `hash64`, `when_type`) chỉ dùng đúng grammar hiện có trong `history/README.md`.
- `user`: chuyển role/content, hình ảnh và multimodal đúng format; `assistant`: giữ text, reasoning, nguyên gốc `response_item` khi cần replay opaque state; `tool`: chuyển output + `tool_call_id` thành item vendor hiểu.
- Ví dụ Responses tool result:

```json
{"tool":[{"emit":{"object":{
  "type":{"const":"function_call_output"},
  "call_id":{"path":["tool_call_id"]},
  "output":{"path":["content"]}
}}}]}
```

Đây là **đoạn `rules.tool`**, không phải nguyên file. Kiểm tra một vòng gồm hai tool calls, tool results, tool lỗi, replay reasoning/thought signature và multimodal; thiếu `call_id` phải lỗi, không tự sinh ID khác.

### 2.3 `tools_use/<vendor>.json` — phát hiện và ghép tool calls

- Root cũng chia theo endpoint. Khai `completed` cho payload response cuối và `stream` để đọc SSE; các selector như `items`, `where`, `event`, `item`, `id`, `name`, `arguments`, `call_key`, `finish_when` đều lấy theo **event shape thật**.
- Chat Completions delta thường dùng `stream.mode = "indexed_delta_batch"`, `items = ["choices",0,"delta","tool_calls"]`, `call_key = ["index"]`, `arguments_mode = "append"`, `finish_when` theo `finish_reason = "tool_calls"`.
- Responses completed-item thường dùng `stream.mode = "completed_item"`, event `response.output_item.done`, item `["item"]`, predicate `type = "function_call"`; ID ở `call_id`, tên `name`, arguments `arguments`.
- Parser cần thu được **đúng nhiều tool**, đúng JSON arguments, không duplicate khi event hoàn tất lặp; không sửa Session để nhận payload vendor chưa normalize.
- Đường chọn DSL hiện có: ưu tiên `protocols.<id>.tools_use` khi cấu hình; nếu không có thì parser dùng `tools_use/url_routes.json` dựa theo `vendors[].host/file` và `endpoints[].suffix/key`. File route đó **không có trường `url` cho vendor**, khác với root `routes` của `model_protocol.json`. Không nhầm hai cơ chế này.

### 2.4 `context_usage/<vendor>.json` — token/cache/context

- Root chia theo endpoint; mỗi endpoint có `usage_path`, `fields`, `calculations.context`.
- `usage_path` trỏ tới object usage tương đối theo `request.usage_parent` trong registry (Responses thông dụng: `usage_parent=["response"]`, `usage_path=["usage"]`).
- `fields`: tên chuẩn `prompt`, `prompt_cache`, `prompt_cache_write`, `prompt_cache_miss` (nếu có), `completion`, `reasoning`, `total`. Mỗi trường có **danh sách đường dẫn ưu tiên** `[[...],[...]]`; đường đầu tiên thực sự tồn tại và khác null được dùng.
- `calculations.context` là bắt buộc và dùng AST JSON `ref`, `const`, `add`, `subtract`, `coalesce`. Không đổi công thức tùy tiện: hiểu rõ cache hit là subset của prompt hay được vendor báo tách rời. Không cộng cached tokens hai lần. Số `total` provider báo có thể khác `context` tính cho Session; giữ nguyên cả hai theo contract.
- Mẫu vendor có gateway **đã chuẩn hóa sang Responses**:

```json
{
  "responses": {
    "usage_path": ["usage"],
    "fields": {
      "prompt": [["input_tokens"]],
      "prompt_cache": [["input_tokens_details","cached_tokens"]],
      "prompt_cache_write": [["input_tokens_details","cache_write_tokens"]],
      "completion": [["output_tokens"]],
      "reasoning": [["output_tokens_details","reasoning_tokens"]],
      "total": [["total_tokens"]]
    },
    "calculations": {
      "context": {"add":[{"ref":"prompt"},{"ref":"completion"}]}
    }
  }
}
```

- **Quan trọng:** Nếu upstream có `cachedContentTokenCount` nhưng gateway chỉ phát `input_tokens` và `output_tokens`, thêm path vào DSL sẽ không cứu được cache hit. Kiểm tra raw upstream trước, sửa gateway phát `input_tokens_details.cached_tokens`, sau đó mới xác nhận DSL đọc đúng.
- Test ít nhất: có cache hit, cache hit = 0, field cache vắng mặt, cache write, reasoning, total, không double-count, response thiếu usage và phản hồi malformed. Không được gán số giả để Session trông như có usage thật.

### 2.5 `configs/tool_results.json` — quy tắc chung cho model-facing tool result

- Đây là DSL **toàn hệ thống**, được `configs/model_protocol.json.tool_results` trỏ tới; **không phải** file tool-return-format của từng vendor. Đọc `lib/model_protocol/src/tool_results/README.md`.
- `rules` có `when` (predicates với `path` và `equals|exists|type|length`), `text` (path tới string); rule khớp đầu tiên thắng. `remove_fields` và `format` (`concise_text_v1` hoặc `tagged_text_v1`) điều khiển cách chiếu text cho model.
- Chỉ thay file này khi **envelope tool nội bộ Harness** thực sự đổi hoặc cần quy tắc chiếu chung; không đổi để che lỗi một provider không nhận tool result. Trường hợp provider yêu cầu `functionResponse`/role khác là việc của gateway như §1.2.
- Không làm mất tool lỗi, output đa phần tử, ảnh đính kèm; không đổi native event/DB của tool chỉ để trình bày ngắn.

### 2.6 `output_images/rules.json` — ảnh tạo ra (tùy chọn)

- File chung `lib/model_protocol/src/output_images/rules.json` có `protocols: {"<protocol_id>":"<rule_set>"}` và `rule_sets`. Khi vendor xuất ảnh, thêm mapping protocol nếu wire events phù hợp; có thể dùng lại rule_set mà không nhân bản.
- `activity_cases` biểu diễn trạng thái tạo ảnh, `cases` có `event`, `items`, `item_when`, `exclude`, `payload`, `identity`, `encoding`. Hiện decoder hỗ trợ `base64`; không giả định URL ảnh được parser này giải mã.
- **Nhận ảnh đầu vào** không đồng nghĩa với **sinh ảnh đầu ra**. Không đăng ký output image nếu chỉ hỗ trợ vision.

### 2.7 `database/event_projection.json` — event/DB chung (thường giữ nguyên)

- File `lib/model_protocol/src/database/event_projection.json` được `configs/model_protocol.json.database_events` trỏ tới. Định nghĩa `stream_deltas`, `native_snapshots`, `native_response`, `events` để dự phóng lịch sử từ event.
- Cách ưu tiên khi thêm vendor: gateway đưa về event canonical đã hỗ trợ → **không cần sửa DB DSL**. Chỉ thay rule chung nếu có event mới không thể chuẩn hóa và có yêu cầu thật; test tránh persist delta dang dở, nhầm snapshot và duplicate tool.
- Không tạo nhánh theo tên vendor trong DB hay tự chỉnh SQL/Session khi chỉ thêm một provider.

### 2.8 `vendor/<vendor>/*.json` — tài liệu hình dạng API (khi cần)

- `lib/model_protocol/src/vendor/{openai,deepseek,nanoGPT}/` hiện có các mô tả request/response của endpoint. Có thể thêm tài liệu tương ứng cho vendor mới **nếu dự án đang dùng chúng trong workflow liên quan**, nhưng không được coi đây là route/DSL được Session tự động nạp nếu chưa xác minh consumer.
- `package/tools/src/tool_groups/standard.json` và `configs/settings.toml.tool_definitions_path` là định nghĩa tool Harness, **không phải** JSON Schema upstream của vendor; gateway xử lý phép biến đổi vendor-specific.

## 3. Trình tự triển khai ít thay đổi nhất

1. **Khảo sát:** lấy tài liệu API và fixture raw hợp lệ/thất bại, tool calls, cache hit, reasoning. Đối chiếu với một vendor đang hoạt động.
2. **Gateway** (nếu cần): auth/endpoint, request cleaning + tool definitions, replay tool result, stream translator, full usage/error preservation. Thêm test sát wire contract.
3. **Harness JSON**: đăng ký model và protocol, tạo **ba DSL vendor riêng**, liên kết bằng đường dẫn hiện có; thêm output-images mapping chỉ nếu có tính năng. Không tự thay DSL chung.
4. **Kiểm chứng dữ liệu qua ranh giới**: kiểm tra request thực gửi upstream; stream event hoàn chỉnh; tool call + result vòng hai; usage/cache hit/reasoning từ raw đến Session; lỗi upstream được giữ. Với gateway OpenAI-compatible, xác nhận tương thích Responses/Chat Completions *thực*, không chỉ giống URL.
5. **Chạy test phù hợp**: `node scripts/contracts/check_config.mjs`, `node scripts/contracts/check_manifests.mjs` nếu có manifest; typecheck/test của plugin; focused protocol DSL tests; smoke test một phiên thực khi được phép. Khi thay đổi TS/Session/Host/plugin theo `AGENTS.md` chạy verify thích hợp; không sửa checker để PASS.
6. **Báo cáo**: file đã thêm/sửa, endpoint/protocol, mapping tool/schema/usage, test đã PASS/FAIL, dữ liệu nào chưa xác minh, có cần khởi động lại gateway hay không. Phân biệt **build thành công** với **đã triển khai vào runtime đang dùng**.

## 4. Điều kiện hoàn thành

- [ ] Model mới được chọn đúng `protocol_id`, endpoint, credential và transport.
- [ ] Có ba file JSON riêng: `history`, `tools_use`, `context_usage` và registry chỉ đúng path.
- [ ] Tool definition được upstream chấp nhận kể cả schema lồng sâu; khi không thể biểu diễn thì lỗi rõ ràng.
- [ ] Assistant tool call → Session thực thi → tool result gửi lại upstream → assistant tiếp tục, giữ nguyên call IDs; nhiều tool không mất kết quả.
- [ ] Streaming text/reasoning/tool/finish/failure được phân biệt; không có false success hoặc duplicate.
- [ ] Cache hit, cache write (nếu upstream báo), reasoning, input/output/total, metadata gốc không bị gateway nuốt; trường vắng mặt khác số 0.
- [ ] Không thay đổi C++/host/transport/DB/chung khi DSL + gateway đã giải quyết đủ.
- [ ] Tests có bằng chứng và bản triển khai thực tế được xác minh riêng.
