# Kế hoạch SessionConfig V2 — URL-driven protocol, reasoning effort

> **Trạng thái: ĐỀ XUẤT, CHƯA TRIỂN KHAI.** Tài liệu lập ngày 10/10/2026 sau khi đọc code trong repo. Không coi các JSON, API và cấu trúc trong phần “V2” là thứ đã hoạt động. Phạm vi lần này chỉ tạo tài liệu kế hoạch.

### Cập nhật triển khai SessionConfig V2 — 10/10/2026

**Đã triển khai bước cấu hình (chưa phải toàn bộ migration P1–P5):**

- Host gửi cấu hình nhóm `model`, `protocol`, `conversation`, `tools`, `context`, `runtime`.
- Session API chấp nhận V2 và giữ parser V1 trong giai đoạn chuyển tiếp. Native runtime parser nhận V2, định tuyến URL qua `configs/model_protocol.json`.
- `reasoning_effort` optional đi từ model setting tới `request_options`, theo path/allowed của JSON; request và compaction cùng nhận option. Giá trị thiếu thì omit; giá trị không hỗ trợ thì lỗi.
- Model list có thể xác định nhãn transport từ URL registry khi `provider` vắng mặt trong TOML; metadata `provider` của DB vẫn giữ nguyên.
- Có native test `sessions_config_v2`, plugin tests cho V2, config/manifest checker đã cập nhật.

**Trạng thái tại thời điểm chỉ hoàn thành SessionConfig V2 (trước bản cập nhật request/compaction bên dưới):** request `/responses` còn dùng `messages`, stream/content/usage chưa được chuyển, public C++ Session nội bộ còn `provider::Provider`. Các phần đó đã được xử lý **một phần** trong bản cập nhật tiếp theo; không được coi mọi mục P1–P5 là đã hoàn thành.

### Cập nhật request/compaction — 10/10/2026

- Request chính và request tóm tắt compaction **đã dùng chung** `model_protocol::endpoint_client::request()` thay cho `provider::request()`. Không có retry/HTTP provider hardcode trong transport mới.
- V2 dùng `model_protocol::history::convert()` với JSON rule đã nạp ở `parse_session_config()`. JSON registry xác định `messages`/ `input`, `system_message`/ `instructions`, tools Chat/Responses, stream options, event summary/content/reasoning và usage parent. V1 được giữ một builder legacy trong giai đoạn migration.
- Responses gửi `input`, tools function phẳng và `instructions`; Chat Completions gửi `messages`, tools dạng `function` lồng và stream options theo JSON. Tất cả vẫn chuyển `reasoning_effort` đã resolve.
- Compaction luôn gửi transcript-summary bằng **cùng endpoint và cùng transport**, nhận summary delta theo rule, giữ summary và current ở hai phần khác nhau; usage của request summary và request sau compaction được thu riêng từ SSE.
- Usage stream dùng `model_protocol::context_usage::evaluate()` và `usage_path` từ JSON, bao gồm Responses `response.usage` và Bonsai `timings`. Hiện tồn tại **adapter về `provider::RequestUsage`** để không đổi API checkpoint/DB; việc thay public usage type vẫn là bước migration riêng.
- Native mock HTTP test `sessions_compaction_request` kiểm tra Chat Completions, Responses và Bonsai, cả compact và không compact. `sessions_config_v2` kiểm tra body/history/tool và routing.

**Phần còn lại:** xóa dần API/session provider enum cũ khi đủ regression coverage; hợp nhất registry tool stream với registry chung; kiểm chứng end-to-end tool approval/resume/compaction dưới Responses bằng mock Session Runtime. Không coi request migration là đã xóa mọi legacy provider use khỏi repo.

## 1. Mục tiêu và giới hạn

1. Giữ Session làm **owner duy nhất của orchestration**: request loop, request ID, công cụ, approval, sandbox, timeout, compaction, checkpoint và event lifecycle.
2. Dùng **URL đầy đủ** để chọn giao thức của endpoint qua registry JSON. Bỏ khai báo trùng lặp `provider` và `endpoint_type` trong SessionConfig cuối cùng.
3. Dùng JSON DSL cho cách dựng request, chuyển history, đọc reasoning/content/tool/usage; không thêm chuỗi `if (vendor == ...)` vào Session.
4. **Có tùy chọn `reasoning_effort`**; phải được truyền thực sự đến request model bằng mapping JSON, không chỉ lưu trong TOML.
5. **Giữ nguyên chuẩn hóa và kiểm tra tool call theo tool definition**, approval trước thực thi, cơ chế stream snapshot tuần tự và HHError sáu trường.
6. Giữ nguyên nguyên tắc `Libraries never depend`: `lib/model_protocol` chỉ cung cấp primitive công khai; Session compose chúng, không import implementation nội bộ; tool runtime không phụ thuộc ngược Session.
7. Không thay đổi dữ liệu DB, semantics compaction hoặc API bên ngoài chỉ để “đồng bộ tên field” nếu chưa có kế hoạch chuyển đổi và kiểm thử tương ứng.

## 2. Các thực tế đã kiểm tra trong code

| Vị trí                                                                                | Hiện trạng                                                                                                                      | Hệ quả cần xử lý                                                                      |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `package/sessions/include/session`: `SessionConfig`                                   | Phẳng; `provider::Provider provider`, `endpoint`, `model_id`, `history`, `session_current`, `tool_definitions`, policy, timeout | Thay wire schema phải đồng bộ public C++, internal state và executable                |
| `package/sessions/excutable/runtime/config_parser.cpp`                                | Bắt buộc `provider` và `endpoint`                                                                                               | Chưa nhận schema URL-only hay reasoning effort                                        |
| `host/cli/src/lib/session-config-api.ts`                                              | Dựng config với `model.provider` và `model.active_endpoint`, kiểm tra provider của `session_current`                            | `settings.toml` hiện không có `provider`; Host còn chặn khi chạy                      |
| `plugins/session-api/src/static_config.ts`                                            | Cũng bắt buộc `model.provider`, xuất `endpoint`; test fixture vẫn cũ                                                            | Phải chuyển đồng bộ mapper, type và fixture nếu plugin này còn được dùng              |
| `configs/settings.toml`                                                               | Có `active_endpoint`; các model tương thích có `reasoning_effort`                                                               | Chưa truyền `reasoning_effort` xuống C++ và HTTP                                      |
| `package/sessions/src/util/history.cpp`                                               | `build_request_body()` luôn dựng `messages` + `stream`, `stream_options` phụ thuộc provider enum                                | `/responses` phải được dựng theo `input` và quy tắc request của endpoint              |
| `package/sessions/src/request/turn.cpp` và `request/compaction.cpp`                   | Nhận content/reasoning/summary vẫn theo `choices[].delta` và format Chat Completions                                            | Cần khai báo cách trích xuất SSE Responses và hoàn tất snapshot                       |
| `package/sessions/src/tool/tool_stream_parser.cpp`                                    | Đã đọc stream rule JSON; vẫn cần giữ logic index, ready, duplicate, snapshot                                                    | Không viết lại phần normalize theo tool def                                           |
| `package/sessions/src/tool/tool_stream_rule.cpp`                                      | URL routing hiện đọc `lib/model_protocol/src/tools_use/url_routes.json` qua đường source CMake                                  | Cần registry chung, snapshot bất biến theo Session và đường dẫn hoạt động khi deploy  |
| `package/sessions/src/context/context.cpp`                                            | Vẫn tính exact usage qua `provider::RequestUsage` và nhánh variant                                                              | Cần kết nối `model_protocol::context_usage` nhưng giữ budget/checkpoint               |
| `lib/model_protocol/include/model_protocol`                                           | Đã có `endpoint_client::request`, `history::convert_file`, `context_usage::evaluate_file`                                       | Primitive nền tảng có sẵn; **chưa có** full request/response DSL interpreter tích hợp |
| `lib/model_protocol/src/vendor/*/*.json`                                              | Mô tả field/schema cho endpoint                                                                                                 | Hiện là metadata, **không được nhầm** với interpreter có thể dựng/parse request       |
| `lib/model_protocol/src/history/deepseek.json`                                        | Đang có rule Chat Completions; thiếu rule `responses`                                                                           | Bắt buộc bổ sung trước khi bật Responses DeepSeek                                     |
| `plugins/database/src/message_body.ts` và `host/cli/src/package/chat-orchestrator.ts` | DB user message vẫn lưu/đọc metadata `provider`                                                                                 | Không được xóa metadata DB khi chỉ xóa `provider` khỏi SessionConfig                  |
| `scripts/contracts/check_config.mjs`                                                  | Còn kiểm định theo field config cũ                                                                                              | Hiện 18 vi phạm với 6 model trong `settings.toml`                                     |

**Lưu ý:** CMake/native build đã được khôi phục trong lượt trước, nhưng build thành công không có nghĩa luồng `/responses` đang chạy đúng. Các vấn đề ở bảng này cần được giải quyết theo thứ tự, không coi code đã chuyển sang JSON là đã tích hợp đủ.

## 3. Schema SessionConfig V2 đề xuất

Đầu vào wire từ Host tới Session Runtime là JSON có nhóm; C++ có thể dùng struct typed tương ứng sau khi validate. Không đưa metadata UI/DB thuần túy (`repo_json_path`...) vào public `SessionConfig`.

```json
{
  "model": {
    "id": "deepseek-flash",
    "url": "https://api.deepseek.com/responses",
    "credential_signature": "deepseek/default",
    "reasoning_effort": "high"
  },
  "protocol": {
    "registry_path": "D:/homegrowh_harness/configs/model_protocol.json"
  },
  "conversation": {
    "history": [],
    "current": {"messages": []},
    "context_prompt": "...",
    "compaction_prompt": "..."
  },
  "tools": {
    "definitions": [],
    "result_timeout_ms": -1
  },
  "context": {
    "limit_tokens": 1000000,
    "compact_threshold_tokens": 800000
  },
  "runtime": {
    "settings_path": "D:/homegrowh_harness/configs/runtime.toml",
    "workspace_path": "D:/workspace",
    "filesystem_access": "read_write",
    "network_access": "none",
    "apply": true,
    "workspace_registry_mode": "reconcile",
    "session_timeout_ms": -1
  }
}
```

### Ngữ nghĩa bắt buộc của trường

- `model.id`: model ID gửi API, **không dùng làm khóa suy đoán vendor**.
- `model.url`: URL thực hiện HTTP và khóa tra route protocol; thay tên `endpoint` của V1 nhưng không thêm `endpoint_type` cạnh nó.
- `model.credential_signature`: khóa tra secret, không chứa API key raw; **không suy đoán vendor từ signature** (cùng signature có thể đi qua proxy hoặc nhiều model).
- `model.reasoning_effort`: **optional** string; nếu thiếu hoặc là `null` thì **không gửi field** để server dùng default. Không gán ngầm `medium`. Nếu có nhưng protocol/model không hỗ trợ, **fail-fast** trước HTTP.
- `protocol.registry_path`: một con đường rõ ràng cho các rule. Host/runtime phải xác minh file có thể đọc tại thời điểm khởi tạo. Không đưa absolute source-path do CMake nhúng vào runtime production.
- `conversation.history`/`current`: snapshot do caller lấy từ DB; giữ sự phân biệt history với current, đừng đẩy truy vấn DB vào lib.
- `tools.definitions`: danh sách tool definition gốc cần để chuẩn hóa/validate input trước khi chạy; **không dùng tool definition để suy đoán đường trích xuất tool call**.
- `context.*`, `runtime.*`: giữ nguyên semantic timeout `-1`, compaction threshold, permission/apply/registry mode và close/stop token nội bộ.
- Không đặt `provider`/`response_format`/`tool_stream_mode` song song trong SessionConfig. Các đặc tả đó phải lấy từ registry; các metadata khác có thể vẫn tồn tại trong DB/UI vì có vai trò riêng.

**Quyết định chưa triển khai:** `reasoning_effort` dùng cùng giá trị cho mọi model request trong Session, bao gồm request sau tool. Compaction nên nhận cùng giá trị nếu endpoint hỗ trợ; nếu muốn khác đi, thêm override **tường minh** (`compaction.reasoning_effort`) và có test riêng, không âm thầm đổi sang một mức khác. Không làm dynamic per-request override trong V2 đầu tiên để giữ bất biến Session đơn giản.

## 4. Protocol registry V2 (một lần route URL)

Đề xuất `configs/model_protocol.json` làm entrypoint duy nhất. Ví dụ minh họa, **không coi đây là config được triển khai**:

```json
{
  "routes": [
    {
      "host": "api.openai.com",
      "path_suffix": "/responses",
      "protocol": "openai_responses"
    },
    {
      "host": "api.deepseek.com",
      "path_suffix": "/responses",
      "protocol": "deepseek_responses"
    },
    {
      "url": "https://example-proxy.invalid/v1/chat/completions",
      "protocol": "bonsai_chat"
    }
  ],
  "protocols": {
    "openai_responses": {
      "endpoint_key": "responses",
      "request": "request/openai.json",
      "history": "history/openai.json",
      "stream": "stream/openai.json",
      "tools": "tools_use/openai.json",
      "usage": "context_usage/openai.json"
    }
  }
}
```

Rule-file paths được resolve tương đối từ **root protocol directory được cấu hình rõ ràng** (cần thống nhất layout trước khi code), không tương đối với current working directory. Cho phép route URL chính xác cho proxy/ngrok khi hostname không mô tả vendor; không dùng mặc định OpenAI cho host lạ. URL phải được parse hợp lệ (scheme, authority/port, path, query) rồi match duy nhất; route trùng nhau phải lỗi.

`register_session()` chọn một route, nạp/validate tất cả file rule liên quan và tạo **`ResolvedProtocol` bất biến** cho toàn Session. Mỗi request dùng snapshot đó, tránh sửa file JSON giữa lúc đang nhận stream khiến hai request trong cùng Session dùng hai luật khác nhau. Session mới được phép đọc phiên bản JSON mới.

Registry tham chiếu các **rule thực thi** (mapping/interpreter), không dùng những file `src/vendor/*/*.json` có chức năng mô tả field làm giả “request DSL”. Nếu chưa có rule cho một endpoint thì phải báo không hỗ trợ, không fallback sang Chat Completions.

## 5. `reasoning_effort` — yêu cầu chức năng cốt lõi

V2 truyền cùng một option nội bộ `model.reasoning_effort` nhưng **cách biểu diễn khi gửi HTTP nằm trong JSON**:

```json
{
  "request_options": {
    "reasoning_effort": {
      "path": ["reasoning", "effort"],
      "allowed": ["low", "medium", "high"]
    }
  }
}
```

Đây **chỉ là ví dụ** rule cho endpoint dùng `reasoning.effort`. Endpoint khác có thể dùng `["reasoning_effort"]` hoặc không hỗ trợ. Tập `allowed` cần ràng buộc theo endpoint **và model cụ thể** (cấu hình capability/model), không giả định mọi model của một vendor hỗ trợ tất cả mức; riêng các giá trị trong `settings.toml` phải được test với rule phù hợp trước khi gửi.

Interpreter chung thực hiện: đọc option; nếu absent/null thì bỏ qua; nếu có thì kiểm tra capability + mapping, dựng object trung gian theo selector path; nếu không hỗ trợ thì trả HHError `configuration_error`, không tự chuyển giá trị, không bỏ qua và không thử request dự phòng. Tránh ghi đè các field do một option khác đã gán; lỗi va chạm phải có path rõ ràng.

Kiểm thử tối thiểu:

1. Chat Completions có mapping `["reasoning_effort"]` phải sinh đúng key cấp cao nhất.
2. Responses có mapping `["reasoning","effort"]` phải sinh đúng object lồng nhau.
3. Không có option (hoặc `null`) phải **không sinh** key reasoning, không sinh `reasoning: null`.
4. Giá trị `0`/`none`/`medium`/`high`/`xhigh`/`max` chỉ hợp lệ khi model+endpoint khai báo rõ ràng; **không có bảng global cố định** trong C++.
5. Mức không hỗ trợ, mapping thiếu và type sai đều fail trước HTTP với lỗi có data/causes chuẩn.
6. Request sau tool và compaction phải duy trì policy đã quyết định, không bị mất `reasoning_effort`.

## 6. Các bước thay đổi sẽ thực hiện (chưa làm)

### P0 — Khóa contract và thêm test thất bại có chủ đích

- Chốt schema V2 như trên; viết schema validator cho JSON/TOML và đặc tả `ResolvedProtocol` typed.
- Chụp baseline các test `Session`, `Host`, `session-api`, `DB` và `tool_runtime`; giữ nguyên baseline debt, không sửa bừa các test kiến trúc.
- Chuẩn hóa quy tắc route URL; thử đủ 6 URL của `settings.toml`, đặc biệt ngrok Bonsai và local mock. Ghi lỗi thiếu rule thay vì đoán.

### P1 — Hoàn thiện `lib/model_protocol` thuần generic

- Giữ public `endpoint_client::request`, `history::convert` và `context_usage::evaluate`.
- Bổ sung **request-body interpreter**: model, converted history, tools, context prompt/instructions, stream options và generic request options (`reasoning_effort`).
- Bổ sung **response-stream interpreter** cho reasoning/content/usage/final/error của Chat Completions và Responses; vẫn giữ từng event tuần tự. Không đưa Session state, tool approval hay retry vào lib.
- Hợp nhất cách đọc selectors/tool rules từ `tools_use` trên một contract rõ ràng, tránh hai parser C++ độc lập có semantic lệch nhau; không làm tool runtime phụ thuộc model_protocol.
- Bổ sung rule history `responses` của DeepSeek; thêm route/rule Bonsai và local mock **chỉ khi đối chiếu được giao thức thực tế**.
- Kiểm thử parser và DSL trên fixture tốt/xấu và thay JSON không rebuild C++.

### P2 — Wire config từ Host và Session API

- Sửa `configs/settings.toml`/model settings mapper: truyền `active_endpoint` qua `model.url`, `credential_id` qua `model.credential_signature`, tùy chọn `reasoning_effort` giữ đúng giá trị/absence.
- Sửa `host/cli/src/lib/session-config-api.ts`, `plugins/session-api/src/static_config.ts`, TypeScript types, public plugin schema `plugins/session-api/plugin.json` và test fixture liên quan.
- Sửa `scripts/contracts/check_config.mjs` để hiểu field đang tồn tại thực tế và hợp đồng mới; bảo đảm không chấp nhận field lạ/lặp. Migrate kiểm tra mô hình duy nhất theo model ID + URL, không dùng provider để dựng SessionConfig.
- Tách metadata `provider` dùng cho DB user-message khỏi field quyết định transport. **Không xóa trường DB** trước khi xác định chiến lược tương thích dữ liệu cũ, `message_body.ts` và resume.
- Bỏ/di trú cách mapper thứ hai nếu chứng minh được không còn caller; tránh Host và plugin chứa hai contract khác nhau.

### P3 — C++ Session và request pipeline

- Sửa `package/sessions/include/session` (`SessionConfig`) và `excutable/runtime/config_parser.cpp` nhận V2 typed, validate fail-fast tại `register_session()`.
- Thay `SessionData.selected_provider` và các đường truyền `provider::Provider` bằng `ResolvedProtocol`; thay từng tầng `streaming.cpp`, `streaming_turn.cpp`, `request/request.cpp`, `request/turn.cpp`, `request/compaction.cpp`.
- Dựng request qua interpreter dùng route đã resolve, rồi dùng generic `model_protocol::endpoint_client::request`. Không để lib đoán vendor hoặc tự điều phối; transport nhận URL/auth/body explicit.
- Bảo đảm `reasoning_effort` được dựng vào **request thật** cả normal request và request sau tool. Chọn policy compaction rõ ràng.
- Không thay event ordering, request ID, pause/cancel/close và tool approval chỉ để thay đổi định dạng wire.

### P4 — Stream, tool call, summary và usage

- Thay hardcode `choices[].delta.content/reasoning` bằng stream rule, phát snapshot theo đúng thứ tự event; giữ nguyên quy tắc reasoning snapshot hoàn tất trước content/tool tiếp theo.
- Dùng `tools_use/*.json` để ghép stream tool call; giữ `parse_tool_snapshot(tool_call, tool_definitions, index)`, `reserve/accept`, fail-fast trên duplicate/malformed call và thứ tự tool index.
- Đọc usage bằng `context_usage` JSON, thay `provider::RequestUsage` dần qua canonical usage object; không cộng cached tokens hai lần.
- Giữ estimate/checkpoint/context window/compaction, summary snapshot, HHError cause chain; không biến lỗi usage thành số không tùy tiện.

### P5 — Tích hợp, kiểm thử và cắt legacy

- Unit: registry/URL, request options, reasoning effort, history, SSE, multi-tool và usage.
- Native contract: stream snapshot, tool normalization by tool definition, tool approval, result timeout, compaction, cancel/close, reasoning/content ordering.
- Integration: mock provider trả Chat Completions và Responses, request → reasoning → tool_call → approve → tool_result → next request → final; kiểm chứng đúng body và usage; thử lỗi HTTP/SSE và thiếu config.
- Host+plugin: model switching, Session resume, user_message DB metadata, config checker, schema/manifests, permissions và process IPC.
- Build/test trên Windows, Linux (nếu toolchain/CI có), sau đó xóa các nhánh provider parser cũ **chỉ khi** test mới bao phủ và không còn caller.
- Không sửa `tool_runtime`/DB schema ngoài phạm vi cần thiết được chứng minh; tool runtime chỉ nhận canonical tool call và thực thi.

## 7. Tiêu chí hoàn thành (definition of done)

1. **Một URL** và một registry rule xác định duy nhất endpoint protocol; unknown proxy/URL trả lỗi có chứng cứ, không chọn fallback.
2. `reasoning_effort` từ `settings.toml` xuất hiện đúng field trong HTTP request của model hỗ trợ; model không hỗ trợ báo lỗi trước request; thiếu field là omit.
3. Normal request, tool continuation và compaction dùng request/body + response stream đúng endpoint; Responses không có body `messages` sai.
4. Tool calls qua stream vẫn được chuẩn hóa **theo tool definition** và chỉ thực thi sau approval, không sinh tool call hai lần.
5. `usage` và `checkpoint_exact` giữ đúng semantic, kể cả cache và reasoning.
6. Đổi request/history/stream/tool/usage selector cho provider mới trong phạm vi DSL chỉ cần **sửa JSON + route**, không biên dịch lại C++.
7. Không còn một phần Session yêu cầu `provider::Provider` để chọn parser/transport; metadata DB đã có policy tương thích riêng.
8. `cmake --build build --config Release --target harness_all` PASS; các native/integration tests và `npm run verify:quick`, `npm run verify:semantic` đạt baseline kỳ vọng **không có regression mới**; các lỗi legacy đang tồn tại phải được ghi riêng, không báo PASS giả.

## 8. Các giới hạn cần xác nhận bằng thực nghiệm, không đoán

- `api.deepseek.com/responses`, NanoGPT Responses và Bonsai proxy có thể khác về tập SSE event, reasoning options và usage; metadata `src/vendor` không đủ để xác nhận toàn bộ hành vi thực tế.
- Route theo hostname không đồng nghĩa biết model/capability phía sau. Với proxy, phải khai báo chính xác và thử response thực tế.
- JSON DSL hữu hạn chỉ mô tả được phép biến đổi trong bộ primitive đã triển khai; thay đổi cấu trúc vượt DSL sẽ cần mở rộng generic interpreter (một lần), không thể khẳng định “JSON xử lý mọi thay đổi”.
- Public API type `provider::RequestUsage`, `RequestStage.selected_provider()` và `SessionResult.usage` có caller; muốn xóa phải kiểm tra callers, thay typed contract và migration trước.

**Thứ tự ưu tiên thực thi:** P0 → P1 → P2 → P3 → P4 → P5. Ưu tiên khôi phục **request đúng format + reasoning_effort chạy thật**, sau đó stream/usage; chỉ xóa legacy khi đã chứng minh bằng test. Không triển khai bất kỳ bước nào trong tài liệu này trước yêu cầu code tiếp theo.
