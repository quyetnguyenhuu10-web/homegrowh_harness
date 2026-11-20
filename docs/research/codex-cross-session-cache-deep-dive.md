# Nghiên cứu sâu: giữ cache hit qua các Session V2 ngắn hạn

> Cập nhật sau nghiên cứu: hai chênh lệch đã được sửa trong workspace. Xem [bản sửa và kiểm chứng](codex-cache-fix-verification.md). Các quan sát lỗi/output bên dưới mô tả snapshot **trước sửa**, không phải trạng thái runtime mới.

## 1. Kết luận điều hành

**Không phải vấn đề “Session V2 dùng HTTP nên mất cache”.** Đường hiện tại là:

```text
Chat Workspace: Send A -> Session V2 A -- HTTP/SSE localhost --+
                                                            | Codex Gateway (host-scoped)
Chat Workspace: Send B -> Session V2 B -- HTTP/SSE localhost --+     |
                                                                  +-- Responses WebSocket v2 --> ChatGPT/Codex
                                                                  +-- HTTP/SSE nếu opt-out/handshake fallback
```

Một Session ngắn có thể kết thúc mà WebSocket phía gateway vẫn tồn tại. Codex chính chủ làm đúng mô hình tương tự ở tầng client: tạo `ModelClientSession` cho từng turn, nhưng trả WebSocket và continuation về `ModelClient` sống lâu hơn khi turn kết thúc.

Repo **đã có phần lớn nền tảng cần thiết**: conversation ID ổn định, gateway scope host, map giữ socket theo conversation, delta trên exact prefix, prewarm khi mở socket mới, reset routing token khi sang user turn, và full-history replay khi reconnect/restart.

Hai chênh lệch cụ thể được tái hiện bằng mock local trong lần nghiên cứu này:

1. **Header affinity sai tên so với chính chủ:** gateway gửi `session_id`/`thread_id`, trong khi Codex gửi `session-id`/`thread-id`. Chính chủ ghi rõ backend ChatGPT dùng **`session-id` để suy ra cache affinity**. `prompt_cache_key` đúng chưa có nghĩa header affinity đã đúng.
2. **Baseline continuation không thu thập `response.output_item.done`:** gateway chỉ lấy `response.completed.output`; nếu terminal snapshot rỗng/thiếu item đã stream trước đó, delta của request sau có thể gửi lại server output đã nằm trong predecessor. Probe đã tái hiện reasoning cũ bị gửi lại cùng `previous_response_id`.

**Mức chắc chắn:** hai khác biệt wire/baseline ở trên đã xác nhận local. Chưa đo mức cải thiện `cached_tokens` trên backend thật sau khi sửa, nên không khẳng định đây là toàn bộ nguyên nhân cache miss đang quan sát, cũng không cam kết một tỉ lệ hit cụ thể.

## 2. Nguồn và phạm vi

Đã clone shallow, không build/install dependencies upstream:

| Dự án | Thư mục | Commit được đọc |
|---|---|---|
| Codex chính chủ, `openai/codex` | `vendor/codex` | `67f0994b532b8740f14b5b738af7b7b2a915b1d6` |
| Dự án tích hợp Codex, `badlogic/pi-mono` | `vendor/pi-mono` | `83740ffa7a91d294cbc08569699ab6718631629a` |

Các số dòng bên dưới theo các commit này hoặc snapshot repo local lúc nghiên cứu. Nguồn chính là implementation và contract tests, không suy ra hành vi backend từ tiêu đề issue.

Nguồn ngoài:

- [Codex client, pinned](https://github.com/openai/codex/blob/67f0994b532b8740f14b5b738af7b7b2a915b1d6/codex-rs/core/src/client.rs).
- [Codex header builder, pinned](https://github.com/openai/codex/blob/67f0994b532b8740f14b5b738af7b7b2a915b1d6/codex-rs/codex-api/src/requests/headers.rs).
- [pi Codex adapter, pinned](https://github.com/badlogic/pi-mono/blob/83740ffa7a91d294cbc08569699ab6718631629a/packages/ai/src/api/openai-codex-responses.ts).
- [OpenAI public API prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching): chỉ dùng cho nguyên lý prefix/KV và phân biệt cache với session; không tự áp SLA/TTL của public API cho endpoint Codex OAuth.

Không gọi OAuth/model thật, không đọc credential thật, không sửa config runtime hay production code. Các “live results” trong tài liệu cũ của repo không được chạy lại trong lần này.

## 3. Phải tách năm loại state

| Loại | Chủ sở hữu/lifetime | Cần giữ qua Send mới? | Có thể khôi phục sau restart? |
|---|---|---|---|
| Lịch sử hội thoại canonical | DB/Chat Workspace | Có | Có, nếu lưu native items đủ |
| Cache affinity (`session-id`, `prompt_cache_key`) | Client/gateway cấp danh tính; backend dùng để routing | Có, với cùng conversation | Có, tính lại từ identity ổn định |
| Socket + predecessor response + baseline | Gateway hoặc `ModelClient` đang sống | Có nếu socket còn hợp lệ | Không khôi phục được **socket cũ** từ JSON; thiết lập baseline mới |
| `x-codex-turn-state` | Server cấp, client giữ trong một turn | **Không mang token turn cũ sang turn mới** | Không coi là persistent conversation identity |
| KV/prompt cache thật | Backend/model serving | Client không sở hữu | Có thể còn ở backend, nhưng client không bảo đảm vị trí/eviction |

`previous_response_id` là tham chiếu continuation/context; không phải bằng chứng có cache discount. Reuse socket cũng không phải bằng chứng hit. Ngược lại, full replay không đồng nghĩa chắc chắn miss: backend vẫn có thể tìm prefix cache.

## 4. Codex chính chủ giữ gì qua “phiên ngắn”?

### 4.1. Tên gọi có hai tầng, không đồng nhất máy móc

`core/src/client.rs:3-21,287-343` định nghĩa:

- `ModelClient`: sống theo Codex session/thread context dài hơn, chứa stable state.
- `ModelClientSession`: **turn-scoped**, phục vụ một hoặc nhiều Responses requests trong turn.

`core/src/session/turn.rs:177-213` lấy một client session mới cho vòng model/tool của turn.

Đối chiếu đúng là **một Send/Session V2 của Harness gần với một turn + `ModelClientSession`**, còn conversation/gateway owner gần với owner dài hạn. Không phải mọi struct có chữ `Session` trong upstream đều ngắn hạn.

### 4.2. Bàn giao socket khi session ngắn bị drop

Bằng chứng trực tiếp:

- `client.rs:209-230`: `ModelClientState.cached_websocket_session` nằm ở shared long-lived state.
- `client.rs:362-375`: bundle có connection, auth owner, connection key, last request, last response receiver, routing-related connection state.
- `client.rs:746-758`: `new_session()` **take** bundle từ cache; tạo `turn_state` mới.
- `client.rs:774-789`: thao tác take/store có owner rõ.
- `client.rs:1549-1554`: `Drop for ModelClientSession` trả bundle về client.

```text
ModelClient giữ cached WebsocketSession
    -> new_session(): chuyển quyền giữ bundle cho Turn A
    -> model/tool/model ...
    -> drop(Turn A): trả bundle về ModelClient
    -> new_session(): Turn B nhận lại bundle
                       nhưng nhận turn_state rỗng mới
```

`core/tests/suite/client_websockets.rs:1394-1453` tạo/destroy session ba lần, kiểm tra chỉ có **một handshake**, lượt hai tiếp từ `resp-1`, lượt ba tiếp từ `resp-2` với suffix tương ứng. Đây là contract test mô phỏng, không phải số liệu cache hit trên production.

### 4.3. Token routing reset nhưng continuation vẫn tiếp

`client.rs:325-341` cảnh báo reuse nguyên `ModelClientSession` qua các turn sẽ phát lại token turn cũ và có thể gây routing bug.

`core/tests/suite/turn_state.rs:92-200` chứng minh cùng socket qua prewarm, model request, tool follow-up, user turn tiếp theo:

```text
turn-state gửi đi: [null, null, "ts-1", null]
handshake count: 1
```

Vì vậy “giữ mọi state vô hạn để giữ cache” là sai. Phải giữ socket/baseline và reset đúng turn routing token.

### 4.4. Header affinity và identity không phải cùng một khái niệm

- `client.rs:709-740`: request-body cache-key policy độc lập với session header; comment: **“ChatGPT derives cache affinity from the Responses session-id header.”**
- `codex-api/src/requests/headers.rs:5-12`: emit chính xác `session-id`, `thread-id`.
- `client.rs:1511-1527`: WebSocket handshake cũng dùng builder đó; `x-client-request-id` lấy thread identity.
- `client.rs:1580-1608`: HTTP Responses dùng cùng cơ chế session/thread options.
- `core/src/thread_manager.rs:285-300`: policy `SessionDerived`, `Custom`, `Omit`; host phải reapply policy khi cold resume.

Điểm tinh tế: body custom cache key **không tự sửa routing header**. Root thread mặc định dùng stable session-derived routing; một số internal/subagent/fork có policy riêng, không nên sao chép bừa cho mọi conversation.

Ví dụ hỗ trợ cache qua fork có thật: `core/tests/suite/prompt_cache_key.rs:231-291` kiểm tra ephemeral fork dùng body cache key và routing `session-id` của parent, nhưng giữ session metadata và `thread-id` riêng của fork. Đây là chia sẻ affinity có chủ đích trên history chung, **không gộp hai hội thoại vào một storage identity**.

### 4.5. Điều kiện delta rất chặt

`client.rs:424-486,1622-1686`:

```text
baseline = previous full request.input + server output items của response đó
current input phải bắt đầu đúng bằng baseline
non-input properties phải tương thích
=> previous_response_id + phần suffix chưa gửi
ngược lại => full request
```

Model, tools, tool choice, parallel-tool setting, reasoning, include, service tier, cache key, text đều có kiểm tra. `client_metadata`, delivery stream options và per-response access programs không tự làm prefix nội dung thay đổi.

Đặc biệt, `client.rs:2705-2752` gom `OutputItemDone` thành `LastResponse.items_added`. Chính chủ không lấy baseline chỉ từ terminal `response.completed.output`.

### 4.6. Prewarm và reconnect

- `client.rs:2425-2485`: nếu connection đã prewarmed và chưa closed, không cần warmup lại; nếu cần, gửi `response.create(generate=false)`, chờ completed rồi mới generation.
- `client.rs:1777-1850`: kiểm tra connection/provider/auth/header/runtime compatibility, reset khi không phù hợp.
- `client.rs:513-524`: reset socket bundle xóa last request/response của connection cũ.

Không dùng response ID từ socket cũ như một durable session handle sau restart. Mở socket mới có thể full replay/prewarm lại; việc này khác với chuyện KV cache backend còn hay hết.

### 4.7. Prefix không bị viết lại chỉ vì có turn mới

- `client.rs:1051-1085`: các prefix items được dựng lại với UUIDv5 từ thread + visible payload, để retries và resumed sessions giữ identity.
- `core/tests/suite/prompt_caching.rs:379-468`: request sau giữ prefix trước và append user message mới.
- `prompt_caching.rs:474-593`: khi permissions/environment thay đổi, giữ lịch sử prefix cũ và append context update; cache key không đổi.
- `prompt_caching.rs:885-1014`: context không đổi thì không reinject environment message mới.
- `core/src/session/session.rs:938-1000`: resume khôi phục thread ID và root session ID từ saved history; không tạo root identity mới cho cùng resumed thread.

Bài học cho Harness: không cần kéo dài native Session; cần history/prefix/affinity ổn định ở owner sống lâu hơn. Không đóng băng quyền thật để chạy theo cache: nếu quyền đổi, phải thể hiện thay đổi đúng semantic.

## 5. Dự án tích hợp Codex: pi-mono

### 5.1. Stable session ID có tác dụng ở cả body và header

`packages/ai/src/api/openai-codex-responses.ts`:

- `280-305`: từ `options.sessionId` tính cache identity; `cacheRetention: none` bỏ stable affinity; cùng derived identity đi vào body và header.
- `570-580`: `store:false`, stream, replay messages, include encrypted reasoning, `prompt_cache_key`.
- `1681-1718`: cả SSE và WS dùng **`session-id`**, không phải underscore.
- `packages/ai/test/openai-codex-stream.test.ts:605-614`: test còn assert rõ **không có `session_id`**.

`packages/coding-agent/src/core/session-manager.ts:1085-1090` nạp lại `sessionId = header.id` từ history file; `core/sdk.ts:427` chuyển session manager ID cho agent.

### 5.2. Pool connection và baseline ở ngoài stream call

- `openai-codex-responses.ts:896-929`: cache module-level theo session, rồi theo account; mỗi entry giữ socket và continuation.
- `1170-1255`: acquire/release cho mỗi request, giữ socket khỏe cho request sau.
- `1455-1493`: exact baseline + non-input match mới dùng delta.
- `1534-1539`: `websocket-cached`/`auto` bật continuation; comment ghi backend Codex từ chối `store:true`, nhưng continuation connection-local vẫn hoạt động với `store:false`.

Pi cũng phân biệt rõ “reuse socket” với “gửi delta”; chỉ dùng transport WS không tự bảo đảm delta/cache hit.

### 5.3. Không lấy TTL của pool làm TTL prompt cache

`openai-codex-responses.ts:883-884,1069-1089` có idle pool TTL **5 phút** và max connection age **55 phút**. Đây là policy tài nguyên client của Pi, không phải thời hạn KV cache phía Codex. Harness không cần sao chép các con số đó để đạt hit.

Pi không phải bản sao đầy đủ của client chính chủ: khác logic prewarm/routing và pooling. Nguồn này hữu ích vì xác nhận độc lập đúng tên header và cách giữ state bên ngoài lần stream ngắn, không phải chuẩn giao thức thay thế cho upstream.

## 6. Repo hiện tại: phần đúng và chỗ cần sửa

### 6.1. Đã đúng về lifetime/transport

- `package/chat-workspace/internal/session/src/session.public.ts:95-99`: một Send một Session run.
- `session.public.ts:180-244`: đọc history committed, bind original conversation ID vào local Codex endpoint.
- `session.codex_endpoint.ts:1-13`: `hh_conversation_id` đi qua trusted localhost route.
- `plugins/codex_gateway/plugin.json:12-13`: lifecycle `host`.
- `src/backend/plugin.public.mts:24-33,91-118`: gateway không bị stop khi chỉ close panel; stop/uninstall là hành động riêng.
- `gateway.mts:110-141,179-208`: default WS auto; HTTP upstream là opt-out hoặc handshake fallback.
- `websocket.mts:127-174,344-365`: map socket state ngoài HTTP request; kết thúc thành công giữ socket, không có idle timeout tự đóng theo thời gian.
- `websocket.mts:197-207`: control ping khi idle; ping không phải model request và không phải KV cache refresh guarantee.

**Không cần đổi HTTP native Session sang WS để sửa những vấn đề tìm thấy.** Phần Codex-specific state đúng owner là gateway/plugin, không phải đẩy xuống generic lib hoặc kéo dài Session V2 orchestration.

### 6.2. Ưu tiên 1: sửa tên header affinity, kèm test theo upstream

Hiện tại:

```js
// gateway.mts:173-174
session_id: sessionId,
thread_id: sessionId,
// websocket.mts:179-184 tiếp tục spread headers và thêm thread_id
```

Đề xuất wire contract cho một root conversation `C`:

```js
{
  "session-id": C,
  "thread-id": C,
  "x-client-request-id": C
}
// JSON body:
{ prompt_cache_key: C }
```

HTTP header case-insensitive, nhưng **dấu `_` và `-` không tương đương**. Không có đoạn translate underscore sang hyphen trong đường gateway đã đọc. Không chứng minh được backend có/không chấp nhận alias nội bộ; điều chắc chắn là wire hiện không khớp implementation chính chủ.

Probe `codex-cache-affinity-probe.mjs` quan sát cả fetch options của HTTP upstream và handshake của WS server local:

```json
{
  "http": {
    "officialSessionHeaderMatches": false,
    "officialThreadHeaderMatches": false,
    "underscoreSessionHeaderPresent": true,
    "underscoreThreadHeaderPresent": true,
    "promptCacheKeyMatches": true
  },
  "websocket": {
    "officialSessionHeaderMatches": false,
    "officialThreadHeaderMatches": false,
    "underscoreSessionHeaderPresent": true,
    "underscoreThreadHeaderPresent": true,
    "promptCacheKeyMatches": true
  }
}
```

Các tests hiện khóa nhầm spelling: `tests/session_identity.test.mjs:44-47` và `tests/websocket.test.mjs:34-35` assert underscore. Vì thế pass không chứng minh khớp upstream.

Phạm vi patch nên nhỏ: owner gateway + WS handshake + assertions HTTP/WS + các diagnostic/live benchmark đang đọc underscore. Không đổi conversation DB identity; không dùng random Session ID cho affinity.

### 6.3. Ưu tiên 2: thống nhất output snapshot của gateway với stream thật

`websocket.mts:326-333` hiện chỉ lưu:

```js
state.response = { id: response.id, output: structuredClone(response.output) };
```

Trong khi `package/sessions_v2/src/request/turn.cpp:92-174` đã biết `response.completed.output` có thể rỗng/thiếu opaque fields; native Session gom `output_item.done` và reconcile snapshot.

Tái hiện local:

```text
Response 1:
  response.output_item.done: reasoning R
  response.completed: id=mock-response-1, output=[]
Session replay lượt sau: [user1, R, user2]

Gateway gửi request 2:
  previous_response_id = mock-response-1
  input = [R, user2]                 <-- sai baseline: R đã ở predecessor
Đúng theo baseline đầy đủ:
  input = [user2]
```

Output probe:

```json
{
  "continuesFromFirstResponse": true,
  "secondDeltaTypes": ["reasoning", "user"],
  "replaysAlreadyEmittedReasoningInDelta": true,
  "expectedDeltaTypesWithCompleteBaseline": ["user"]
}
```

Nếu terminal output chỉ thiếu field thay vì thiếu item, có thể rơi vào `input_mismatch` và full resend không cần thiết. Nếu thiếu item hoàn toàn, như probe, có thể gửi trùng server output trong delta. Chưa có phép đo provider thật để kết luận backend sẽ reject, de-duplicate hay render lại thế nào.

Đề xuất: gateway thu thập native `output_item.done` của từng response, giữ thứ tự và identity, reconcile terminal snapshot mà không làm mất encrypted content; chỉ commit continuation sau completed hợp lệ. Không sửa model history để ép match. Nếu không chắc baseline, ưu tiên full replay đúng nội dung thay vì đoán delta.

Regression cần có: completed output rỗng; thiếu encrypted_content; thiếu một item; item.done không có index; function call/result; canceled/failed stream không publish baseline thành công. Giữ nguyên event gửi downstream và error contract.

### 6.4. Ưu tiên tiếp theo: prefix và turn boundary

`request.mts` đã có deterministic wire serialization, stable UUIDv5 prefix, full native replay. Tuy nhiên fingerprint hiện tại chỉ chứng minh static prefix/settings, không chứng minh **toàn bộ lịch sử cũ** là prefix byte/semantic tương đương.

`websocket.mts:26-35,170-174` suy ra user-turn boundary từ user item cuối. Không giống upstream nhận turn identity explicit. Với luồng append user bình thường, tests đã có. Nếu cần xử lý steering, branch/retry cùng nội dung, hoặc lifecycle khác, nên truyền turn identity đáng tin qua local boundary thay vì đoán từ text; đây là cải tiến có thể cần đổi contract, không phải patch bắt buộc để sửa header.

Ghi diagnostic bounded về first mismatch item type/index và reason `model_changed/tools_changed/reasoning_changed` sẽ hữu ích hơn một `request_properties_changed` chung. Không log prompt, OAuth, encrypted payload hoặc full native items.

## 7. Thiết kế giữ cache xuyên các tình huống

### A. Send mới, cùng conversation, gateway còn sống

1. Giữ stable conversation ID `C`.
2. Bind `session-id=C`, `thread-id=C`, `prompt_cache_key=C`.
3. Gateway lấy lại socket/baseline cùng owner.
4. Reset token routing turn cũ, không reset predecessor chỉ vì có user turn mới.
5. Current full input phải bắt đầu bằng old full input + **đủ server output**.
6. Gửi delta + previous response ID khi hợp lệ; nếu không, full replay.

Đây là case gần nhất với ưu thế “phiên ngắn” của chính chủ mà người dùng lưu ý.

### B. Socket đóng, conversation/gateway còn sống

1. Không dùng predecessor của socket cũ.
2. Reconnect đúng auth/affinity identity.
3. Full replay/prewarm để tạo baseline của socket mới.
4. Tiếp tục incremental từ baseline mới.

Prompt cache upstream có thể tái dùng phần prefix; không cần giả vờ socket cũ còn sống.

### C. App/gateway restart

1. DB khôi phục conversation ID cũ, native history, context/tool configuration phù hợp.
2. Reapply cache affinity/header policy; không dùng ID process/runtime mới.
3. Socket mới + full replay/prewarm; không persist/replay old routing token như cache identity.
4. Sau completed đầu tiên trên socket mới mới tiếp continuation.

Không thể giữ nguyên connection-local context qua process exit chỉ bằng việc lưu `previous_response_id`. Nếu muốn gateway sống qua đóng UI, đó là thay đổi lifecycle riêng, cần owner/cleanup rõ; không cần để prompt cache backend có khả năng reuse.

### D. Hai conversation độc lập hoặc fork

Mặc định dùng identity khác. Nếu muốn chia sẻ cache cho static prefix giữa thread/fork, tách **cache-routing identity** khỏi **thread/history identity** và áp policy explicit theo account + shared-prefix scope. Upstream có tiền lệ ephemeral fork, nhưng không phải bằng chứng nên gom mọi chat vào một global session.

Không dùng chung continuation state/history chỉ vì cache key giống nhau. Với gateway hiện tại đang ràng buộc prompt_cache_key == conversation ID, thêm shared affinity cần thiết kế contract riêng, không chỉ thay chuỗi cho tiện.

## 8. Đo cache đúng: đừng để prewarm che cache miss

Gateway gửi full input trong `generate=false` trước generation trên socket mới. Nếu chỉ nhìn generation ngay sau đó thấy cached_tokens cao, **chưa biết đó là cache được giữ từ phiên cũ hay vừa được chuẩn bị bởi warmup**.

Cần ghi riêng:

- mỗi warmup: raw usage nếu backend có cung cấp; không coi thiếu usage là 0;
- mỗi generation: `response.completed.response.usage.input_tokens`, `input_tokens_details.cached_tokens`;
- số warmup/generation, full/delta, reconnect, time-to-first-event, model/reasoning/tools hash;
- tổng input/cache usage theo cả workflow, không bỏ warmup khỏi mẫu số nếu nó có accounting;
- prefix/history unchanged, same account, same affinity và elapsed time.

`websocket.mts:282-289` đã có `prewarm_cache_usage` opt-in diagnostic, nhưng không nên coi nó là dashboard/accounting end-to-end đầy đủ. Chính chủ mô tả warmup là connection setup, không inference; chi phí/usage thật phải đọc backend, không tự suy ra một warmup sẽ được tính phí bằng một generation.

Ma trận thực nghiệm đề xuất sau patch:

| Case | Identity | Connection | Điều phải chứng minh |
|---|---|---|---|
| Cold baseline | mới | mới | usage warmup và generation riêng |
| Tool follow-up | cùng C, cùng turn | reuse | chỉ suffix + replay token cùng turn |
| Send B | cùng C, turn mới | reuse | không token cũ, còn previous_response_id hợp lệ |
| Idle | cùng C | có thể reuse/reconnect | socket status và hit là hai biến độc lập |
| Gateway restart | cùng C + restored history | mới | cache ở **initial full/prewarm** và generation riêng |
| Desktop restart E2E | DB conversation cũ | mới | đi thật qua Session V2/DB, không chỉ gateway fixture |
| Account switch | C nhưng auth owner khác | mới | không reuse old owner's socket/token/baseline |
| Prefix/schema change | cùng C | bất kỳ | first mismatch và full-vs-delta đúng |

Không bật TTL/explicit breakpoint của public API lên route Codex OAuth chỉ vì tài liệu public API có hỗ trợ. Tài liệu cũ của repo báo model từng từ chối `prompt_cache_options`; lần này không kiểm chứng lại khả năng model. `request.mts:142-153` cũng coi TTL là explicit opt-in, không phải giải pháp mặc định.

## 9. Kiểm tra đã thực hiện

### Bộ test có sẵn: 22 pass, 0 fail

```powershell
node --test plugins/codex_gateway/tests/websocket.test.mjs plugins/codex_gateway/tests/session_identity.test.mjs plugins/codex_gateway/tests/cache-policy.test.mjs plugins/codex_gateway/tests/multi_turn_provider_trace.test.mjs package/chat-workspace/internal/session/tests/codex-endpoint.test.mjs
```

Chứng minh logic fixture HTTP/WS/identity/restart hiện có chạy được. **Không chứng minh cache hit provider thật**; spelling header sai vẫn được tests hiện tại chấp nhận.

### Hai probe quan sát mới: đều exit 0, tái hiện hai chênh lệch

```powershell
node docs/research/codex-cache-affinity-probe.mjs
node docs/research/codex-output-item-continuation-probe.mjs
```

Probe đầu ban đầu lỗi dependency resolution của `ws` khi đặt ngoài package plugin; đã sửa để resolve đúng dependency của `plugins/codex_gateway`, sau đó chạy lại thành công. Không cài thêm dependency.

Hai scripts là observation probes, không assert “cache hit” và không sửa production để PASS. Chỉ tạo HTTP/WS server loopback với mock credentials/model events.

Kiểm tra bổ sung: `node --check` cho cả hai probe thành công; `npm run verify:quick` **10/10 checks passed**, gồm 9 guardrail regression tests pass. Không chạy `verify:semantic` vì không thay TS/Session/Host/plugin production code.

Chưa chạy Rust tests upstream, chưa benchmark live, chưa GUI E2E resumed request, chưa thay production contract. Không thay đổi/ghi đè tài liệu cũ `docs/codex-cache-cross-session-2026-10-31.md` vốn đã tồn tại trong worktree.

## 10. Lưu ý về tài liệu cũ trong repo

Tài liệu cũ mô tả gateway default upstream HTTP/SSE. **Không còn đúng với code hiện tại đã đọc:** default là WS auto. Live benchmark cũ `tests/cache-restart-live.mjs:96` cố ý dùng `websocketMode:off`; vì vậy số liệu đó chỉ chứng minh đường HTTP benchmark của nó, không thay cho kiểm tra đường WS hiện tại.

Ngoài ra benchmark đó thao tác/kiểm tra underscore header (`session_id`), nên không đủ để khẳng định nó đã đồng bộ cache affinity đúng theo header contract upstream mới được đối chiếu.

Kết luận cuối: **giữ owner dài hạn ở gateway; sửa wire affinity và baseline trước, không kéo dài Session V2 hay đổi local HTTP transport chỉ để đuổi cache hit.** Sau hai patch nhỏ có regression rõ, đo lại workflow thật với warmup và generation tách riêng để định lượng hiệu quả.
