# Codex OAuth gateway plugin for HH

Standalone opt-in plugin exposing a single localhost Responses endpoint and a
single shared local API key. The plugin owns a multi-account encrypted OAuth vault, manual account selection, refresh and request shaping;
HH owns its existing Session, Responses protocol parsing, tools and database.

## Cài mới: bắt đầu từ số 0

Mở panel **OpenAI Codex** → menu **ba chấm** ở header → **+ Thêm tài khoản** để đăng nhập OAuth. Plugin tự chuẩn bị khóa DPAPI, đồng bộ `codex-gateway/local` và khởi chạy gateway trong tiến trình plugin do Host giám sát. Hoàn tất đăng nhập rồi nhấn **Làm mới** để thấy tài khoản mới. **OAuth chỉ lưu account, không tự kích hoạt**: nhấn **Kết nối** tại đúng tài khoản muốn dùng. **Ngắt kết nối** chỉ bỏ lựa chọn đang hoạt động nhưng giữ nguyên phiên OAuth mã hóa; **Đổi tên** sửa nhãn hiển thị; **Xóa** (cần xác nhận) xóa phiên OAuth của riêng account đó khỏi plugin. Có thể kết nối lại bất kỳ account đã lưu mà không đăng nhập lại. Quota 5 giờ/tuần chỉ là số liệu của từng account, không được chặn đăng nhập thêm account khác; mọi lỗi quota gắn trên thẻ account. Không tự chọn lại account khác khi xóa/ngắt kết nối; không có quota router hay tự chuyển account. Không cần Terminal, MCP hay tunnel. Host không xử lý đăng nhập hay lưu OAuth.

Nút **+ Thêm tài khoản** chỉ tạo OAuth URL; panel nhờ API HTTPS mở ngoài **dùng chung** của Electron Host để gọi trình duyệt mặc định. Không gọi `explorer.exe` trực tiếp từ worker và không nhận `spawn` thành công là bằng chứng một cửa sổ đã mở. URL OAuth thật luôn có trong ô chỉ đọc và nút **Sao chép liên kết**; nếu mở trình duyệt thất bại, người dùng có thể dán link vào Chrome/Edge để hoàn tất phiên. **Làm mới** chỉ cập nhật danh sách account. Menu ba chấm ở header có **+ Thêm tài khoản / Đọc lại tất cả hạn mức**; menu ba chấm ở card có **Kết nối / Ngắt kết nối / Đổi tên / Xóa**. Mỗi card chỉ hiển thị những chu kỳ quota OpenAI thực sự trả về (ví dụ Free một chu kỳ 30 ngày), không tạo 5 giờ/tuần giả. Không tự kiểm tra quota khi thêm/chọn tài khoản và không hiển thị quota trong lúc tạo OAuth. Đổi tên mở ô nhập trong card; Xóa phải xác nhận ngay trong card.

Khi gateway cục bộ đang chạy ở **tiến trình khác**, panel chuyển yêu cầu OAuth/chọn/đổi tên/xóa/ngắt kết nối tới chính credential owner đó qua loopback API có Bearer khóa cục bộ. Tiến trình gateway cũ phải được cập nhật phiên bản mới hỗ trợ các đường `/v1/accounts/*`; panel không được tự chiếm cổng hoặc kill tiến trình cũ. Nếu trình duyệt tự chọn lại tài khoản OpenAI trước đó, chọn account khác trong trang đăng nhập hoặc dùng hồ sơ/cửa sổ riêng tư. Không lưu cookie đăng nhập web trong plugin.

Tài liệu [START_HERE.md](./START_HERE.md) mô tả cách kết nối nhanh và cách
chạy CLI khi muốn tự quản lý gateway. Trạng thái đã kết nối chỉ xác nhận
gateway/OAuth cục bộ; quyền gọi model và quota phụ thuộc OpenAI.
Plugin không tự gửi prompt thử hoặc thay đổi credential hiện có.

Để chẩn đoán cache prefix qua các phiên Session V2, có thể đặt
`CODEX_GATEWAY_TRACE_CONTINUATION=1`. Chỉ ghi mã hội thoại và hash
SHA-256 của prefix tĩnh, không ghi prompt, history, nội dung tool, mật khẩu
hay OAuth token. Mặc định tắt.

## Upstream HTTP/SSE (mặc định) và WebSocket (tùy chọn)

**Mặc định, Gateway kết nối Codex qua HTTP/SSE**:

- Harness → Gateway: `POST http://127.0.0.1:20128/v1/responses` (HTTP/SSE).
- Gateway → Codex: `POST https://chatgpt.com/backend-api/codex/responses` (HTTP/SSE).
- Khi bật WebSocket bằng biến môi trường, Gateway → Codex sử dụng
  `wss://chatgpt.com/backend-api/codex/responses` với OAuth đã chọn và
  `responses_websockets=2026-02-06`.

### Khi bật WebSocket

Trước **mỗi request mới**, Gateway kiểm tra tuổi socket từ lúc handshake:
socket đủ **30 phút** sẽ được loại bỏ. Nếu socket vẫn `OPEN`, Gateway gửi
WebSocket ping và chờ pong tối đa **5 giây** để xác minh kết nối còn phản hồi;
socket đã đóng, không trả pong hoặc lỗi ping đều bị thay. Kết nối mới prewarm
full DSL history trước khi gửi generation; không phát lại request đã bắt đầu.
Không ngắt giữa chừng một generation đang chạy chỉ vì quá tuổi.

Gateway chuyển Responses events về SSE cho Harness theo thứ tự mà không
tạo lại event/tool call. WebSocket được giữ giữa các request cùng hội thoại.
Khi mở socket mới, gateway dùng `response.create(generate=false)` để prewarm,
rồi gửi request thật; chỉ sử dụng `previous_response_id` và delta nếu input
history khớp chính xác. Session V2 vẫn cung cấp history đầy đủ bao gồm
encrypted reasoning, tool_call/tool_result và phase, kể cả sau khi mở lại app.
Baseline continuation của Gateway thu thập `response.output_item.done` rồi đối chiếu
`response.completed.output`, giữ nguyên native/opaque fields và thứ tự output.
Snapshot terminal rỗng/thiếu field không làm gửi lại output cũ trong delta. Nếu
vị trí output thiếu hoặc mâu thuẫn, request kế tiếp dùng history đầy đủ thay vì
đoán delta; không sửa event SSE hay lịch sử canonical.

Các header upstream `session-id`, `thread-id`, `x-client-request-id` và body
`prompt_cache_key` dùng conversation ID
đáng tin cậy. Developer instructions của Full và Lite, cùng tools prefix của
Lite, dùng ID UUIDv5 ổn định theo hội thoại và nội dung wire copy. Khi app
khởi động lại, Gateway gửi lại history từ DSL; cache hit do upstream quyết
định, không dựa vào một WebSocket session đã biến mất.

### Lỗi/crash không phải cache invalidation

Gateway không đổi conversation ID, `session-id` hay `prompt_cache_key` chỉ vì
request/socket lỗi. Gateway không giữ và không replay hai cookie định tuyến
`__oailb`/`__cflb` trong cả HTTP/SSE lẫn WebSocket reconnect; response
`Set-Cookie` từ upstream không được lưu. Header account và token
`x-codex-turn-state` vẫn được xử lý độc lập.

Token `x-codex-turn-state` thuộc user turn, không thuộc socket: reconnect/retry
cùng turn giữ token; user turn mới hoặc auth owner khác tạo routing state mới.
HTTP/SSE và WS dùng chung owner của token. HTTP nhận token từ response header;
WS gửi lại token cả ở handshake reconnect và `response.create.client_metadata`.
Token đầu tiên của lượt có ưu tiên như `OnceLock` trong upstream; response sau
không được thay nó. Gateway từ chối request đồng thời trên cùng conversation
(HTTP 409) trước khi lấy credential để tránh tranh chấp owner/routing state.
Upstream đã completed thì baseline được commit trước khi giao SSE về client;
lỗi giao kết quả không được làm mất socket/baseline đã hoàn tất. Nếu client chưa
lưu output đó, lần gửi lại vẫn phải khớp history thực; không tự thêm output vào DB.

Stream thực sự hỏng/dang dở vẫn bỏ predecessor của socket hỏng và gửi lại input
đầy đủ trên connection mới, không dùng response ID dở dang và không tự replay
model request đang chạy. Việc này không xóa prompt cache upstream. Nếu **process
Gateway chết hẳn**, socket cũ không thể tồn tại; chỉ routing token cùng turn được
nạp lại từ state mã hóa trên đĩa, không khôi phục cookie định tuyến.
Không dùng response ID socket cũ trên socket mới.
Tỉ lệ cache hit thực tế vẫn phải đo từ backend, không suy ra từ việc reconnect.
Trace `connection_opened` chỉ ghi `routingPinReused`/`turnRoutingReused` booleans,
không ghi giá trị cookie/token.

Không đặt biến môi trường hoặc đặt `CODEX_GATEWAY_UPSTREAM_TRANSPORT=http`
đều dùng HTTP/SSE: mỗi request HTTP gửi lại toàn bộ DSL history của
Session V2, giữ nguyên `session-id`, `thread-id`, `prompt_cache_key`.
Chỉ đặt `CODEX_GATEWAY_UPSTREAM_TRANSPORT=websocket` khi muốn bật WebSocket v2.
Nếu WebSocket không handshake được, Gateway có thể fallback sang HTTP/SSE
**trước** khi gửi model request; không replay request đang chạy qua transport
khác. Đổi transport hoặc build mới yêu cầu khởi động lại tiến trình Gateway.

### Durable cache state theo Database/hội thoại

Với request có conversation ID đáng tin qua URL/header hiện có, gateway tự tìm
thư mục **đã tồn tại** `Database/<project>/<conversation-id>/` và tạo file riêng
`codex-cache.sqlite`. Database root lấy từ `configs/conversation.toml` giống Host;
Host truyền đường dẫn `runtimev2.toml` qua `HH_RUNTIME_CONFIG_PATH`; Codex đọc
`conversation.toml` cùng thư mục đó, kể cả khi người dùng chọn database trên ổ
đĩa khác trong Setup. CLI độc lập cũng phải cung cấp đường dẫn runtime TOML này;
không dùng biến `CODEX_GATEWAY_DATABASE_ROOT` để bỏ qua lựa chọn của Setup.
Không sửa Session/Chat Workspace, không truy cập/ghi transcript database.
Không tìm thấy hoặc trùng ID giữa project thì báo lỗi, không đoán cwd/project.

State lưu: identity/cache key, full provider request và prefix fingerprint,
turn fingerprint + routing token, completed native
request/output snapshot. AES-256-GCM dùng key dẫn xuất từ local API key hiện có,
AAD ràng buộc account owner + conversation. Không lưu OAuth token hoặc auth cookie.
**Giữ nguyên local API key** để đọc lại state; sai khóa/file hỏng không được tự
xóa hay tạo lại state rỗng. Lỗi read/write/disk-full được trả HHError, không âm
thầm fallback sang memory-only/cold start.

SQLite `synchronous=FULL`, transaction `BEGIN IMMEDIATE` và append-only revisions:
stop, cancel, failed request, crash, hot reload không xóa revision đã commit.
Cập nhật chỉ thêm revision; patch mới giữ completed snapshot cũ nếu chưa có
completion mới. Revision cũ vẫn còn khi user đổi turn; không replay state sai
turn hoặc account. Các revision lịch sử có thể còn cookie định tuyến mã hóa từ
phiên bản trước; gateway không đọc lại chúng để định tuyến và không chép chúng
sang revision mới.
Không có cleanup/vacuum/reset tự động; file có thể tăng dung lượng theo lịch sử
request và cần được sao lưu cùng thư mục hội thoại + local key.

Process mới dùng routing token cùng turn hợp lệ để thiết lập socket mới và full replay
history do caller cung cấp. Completed snapshot trên đĩa là evidence/baseline,
**không** cho phép ghép output chưa lưu vào transcript hoặc revive predecessor
socket đã chết. Caller standalone không có trusted conversation ID giữ semantics
cũ, không tạo nhầm thư mục hội thoại. Test credential injection mặc định memory-only;
truyền `cacheDatabaseRoot` để chạy kiểm chứng persistence thật trong fixture.

### Prompt cache sau khi mở lại app

Mặc định không ép TTL mới: Codex OAuth là endpoint khác với OpenAI Responses API
công khai và có thể từ chối tùy chọn caching mới. Khi backend/model hỗ trợ,
có thể **chủ động** cấu hình `CODEX_GATEWAY_PROMPT_CACHE_TTL=12h` (hoặc `30m`)
trước khi chạy gateway. Plugin chỉ đính kèm `prompt_cache_options: { ttl }`
cho model GPT-5.6+ và chỉ khi caller chưa cung cấp `prompt_cache_options`;
không áp dụng cho model cũ/không rõ. Một cấu hình TTL không hợp lệ báo lỗi ngay,
không tự thử lại request bị từ chối. TTL 12h có thể làm tăng giá cache write
trên OpenAI API; support/chi phí của Codex OAuth phải được xác minh riêng.

Để so sánh restart, bật `CODEX_GATEWAY_TRACE_CONTINUATION=1`: mỗi request ghi
`cache_prefix` với SHA-256 của developer/tool prefix và các thiết lập liên quan,
không ghi prompt. Hai hash giống nhau chỉ chứng minh
prefix tĩnh giống nhau, **không** chứng minh cache hit; phải dùng số liệu cache
thực tế, và cache server có thể đã hết hạn. Cả hai trace đều mặc định tắt.

Việc thay transport không tự đảm bảo giảm quota; hãy đo quota/task riêng.

## Model và credential trong Harness

Cài OpenAI Codex trong Extensions để Host đăng ký model `codex/` vào RAM.
Không thêm model thủ công vào `settings.toml`. Endpoint là
`http://127.0.0.1:20128/v1/responses`, credential `codex-gateway/local`.
Model RAM cũng khai báo `provider_id = codex-gateway`,
`protocol_id = mock_responses`, `transport_id = http_sse`; Host không định
tuyến theo hostname hay hậu tố URL. Credential và endpoint vẫn thuộc mỗi model.
Không đưa token OAuth hoặc API key vào settings. Model xuất hiện trong menu
không chứng minh tài khoản có quyền dùng model đó.

Khóa Windows được lưu tại
`%USERPROFILE%\.homegrowh\codex-gateway\local_key.dpapi`; khóa này ưu tiên hơn
biến môi trường cũ. Nếu thật sự cần xoay khóa: dừng gateway của mình trước,
chạy `node plugins/codex_gateway/dist/setup-local-key.mjs --rotate`, rồi chạy lại
và đăng nhập OAuth lại. Không dùng rotate như bước cài đặt thông thường.

The codex/ prefix is an HH-local model alias, removed by this gateway before
the upstream request. The picker deliberately excludes virtual [1m], review
and hidden model aliases; gateway parsing of older IDs remains backward
compatible for stored conversations. On 2026-10-21, the authenticated Codex
0.145.0 app-server model/list response showed only GPT-5.6 Sol/Terra/Luna as
picker-visible for this account. The four GPT-6 entries remain in HH at user
request but were not confirmed available by that official account catalog;
their presence in HH is not proof of access. Context limits in settings are
local compaction estimates, not a promise of server-side capacity.

The gateway process must be running when HH sends requests. This plugin does
not modify the host to start it automatically. Its manifest declares start,
begin_login, status, stop and get_error using the standard HH plugin contract.

## Compaction giữ context (`transcript = false`)

Tám model Codex do extension khai báo `transcript: false` trong
`src/backend/models.mts` (không thêm model extension vào settings.toml).
Model `codex/gpt_test_compaction` là alias thử nghiệm của GPT-5.6 Luna,
với `context_limit = 20000` và `compact_threshold = 16000`;
bảy model thông thường không đổi giới hạn ngữ cảnh.
Native Session tạo summary như request thường: cùng model, reasoning/options,
loop ID, tool definitions và context/system prompt. History/native output và
các tool results đã hoàn tất giữ nguyên; prompt compaction chỉ là **một tin
user ở cuối input**, không nằm trong developer/tools prefix hay instructions.
Gateway không đoán loại request qua nội dung prompt và không bỏ history.
WebSocket dùng predecessor + delta khi prefix khớp như mọi request khác.

Model tĩnh cấu hình `transcript = false` tại từng `[[model]]` trong
`configs/settings.toml`; bỏ field hoặc đặt `true` để dùng render transcript cũ.
Cấu hình custom compaction prompt vẫn lấy từ `compaction_prompt_path`.
Sau khi summary thay history, request tiếp theo có thể cần full replay;
không suy ra cache hit/quota từ mock tests hay chỉ từ cùng loop ID.

## Native `loop_id` → Gateway

Gateway hiện nhận optional **`X-HH-Loop-Id`** trên authenticated localhost POST.
Giá trị là 1–160 ASCII letters/digits/`_`/`-`; invalid trả 400 trước upstream.
Header này chỉ chọn scope của `x-codex-turn-state`, **không** thay
`session-id`, `thread-id`, `prompt_cache_key`, developer-prefix IDs hay history.
Không forward header hoặc loop ID tới Codex, SSE, UI hoặc diagnostic trace.

**Native Session Runtime** cấp `loop_id` mới tại `register_session` bằng 128-bit
OS CSPRNG và gắn header này khi gửi HTTP tới gateway, gồm cả compaction. Không
sửa Chat Workspace. Một logical loop giữ ID qua provider Requests, tool execution
và queued user input; loop mới cấp ID mới dù user text giống nhau. Native request
lifecycle events phát `data.loop_id`; provider/summary events giữ reference cùng ID.
Native hiện không có API resume loop checkpoint: đăng ký sau restart là loop mới,
không phục hồi ID chỉ từ transcript hoặc gateway state.

`turn_id` trong
`sessions_v2::start_request()` là token của từng RequestStage, đổi qua tool loop,
không phải `loop_id`. Nó được phát trên IPC/EventPort, không có sẵn trên HTTP
body tới gateway. Tránh đổi nghĩa hoặc dùng trực tiếp giá trị đó.

Caller cũ chưa gửi header vẫn dùng last-user fingerprint có sẵn để tương thích;
fingerprint **không có bảo đảm** khi compaction/steering thay history. Native đã
nối header không đi qua nhánh suy đoán này. Test `sessions_v2_loop_gateway` chạy
Session C++ thật → localhost gateway thật, tool/steering/compaction và restart
native/gateway; upstream model được mock, không phát sinh request trả phí.

Upstream Codex là cơ sở cho stable session/cache identity, turn-scoped OnceLock
và socket-local continuation. SQLite mã hóa của Harness là extension persistence
của gateway, **không phải** bằng chứng Codex chính chủ lưu socket/token xuống đĩa.
Cả implementation đúng lẫn mock tests đều không bảo đảm provider cache hit.

## HTTP conversation identity contract

The local authenticated `POST /v1/responses` API accepts an optional
`?hh_conversation_id=<id>` URL parameter or an
`X-HH-Conversation-Id` header (1–160 ASCII letters, digits, `_` or `-`).
If present, the Codex Gateway uses **exactly this ID** for the upstream
`session-id` / `thread-id` headers and Responses `prompt_cache_key`. Repeated Sends and
tool-loop Requests with the same ID therefore have a stable Codex identity;
different conversation IDs stay isolated. A conflicting explicit
`prompt_cache_key` or invalid header is rejected with HTTP 400.

The ID is passed over the public HTTP boundary. Chat Workspace binds its
existing conversation ID to the local Codex endpoint URL; the native Session
transports the URL without accessing any Codex implementation. The Gateway
**never imports Chat Workspace, reads its database, or looks up conversation
state**. The URL parameter is optional: callers that do not send it continue
to work, including standalone clients and older callers.

Standalone clients may instead set the existing `prompt_cache_key` field.
Requests with neither identity remain isolated using a fresh per-request UUID,
never a gateway-process-wide ID. Session history still comes from explicit
Responses `input`, including original encrypted reasoning and phases; identity
does not replace history replay.

## Security

- Binds only to 127.0.0.1, requires local API key, rejects browser Origin
  headers, imposes request size limit, and forwards only /v1/responses to
  a fixed upstream URL.
- OAuth credentials are AES-256-GCM encrypted at rest using a key derived
  from the single API key. Changing that API key makes saved OAuth credentials
  unreadable. Local login state expires after five minutes.
- Rotated refresh tokens are atomically persisted; concurrent refresh is
  serialized. No retry of model requests or tool execution in the plugin.
- In-memory OAuth credentials can still be accessed by code running under
  the same OS user. Keep the API key private and protect the local user profile.

The gateway supports both ordinary Responses and the Responses Lite developer
input prefix used by gpt-6.1-sol, gpt-6-sol, and gpt-6-luna models (including
their extended-context aliases). This follows 9Router's documented-in-code
transport convention, but has only been verified with mocked upstream tests.
Codex OAuth is an undocumented service backend; 9Router conventions can change
or stop working.
Honor the relevant account permissions and terms.

## Image generation: Auto (default)

The gateway offers `image_generation` with `action: "auto"` on ordinary Codex
requests, letting the model choose when to draw without a user-facing toggle.
It respects `tool_choice: "none"` and never duplicates or changes an explicitly
supplied image tool. Responses Lite carries these tools in its developer
`additional_tools` prefix; Full Responses uses top-level `tools`.

**Codex OAuth compatibility (November 2026):** the hosted image path currently
uses `gpt-image-2-codex`, which rejects image `complexity` inherited from the
outer `reasoning.effort`. To avoid that upstream image-generation failure, the
gateway omits **only the provider-wire copy** of `reasoning.effort` while it
offers auto image generation. The text model therefore uses the provider's
default reasoning level on those turns, **not necessarily the user's selected
effort**; the gateway does not silently retry or claim that the custom effort
was honored. The original caller request, other reasoning fields and
`reasoning.encrypted_content` continuity are preserved. Requests with
`tool_choice: "none"` preserve explicit reasoning effort as before. This is a
temporary provider-compatibility constraint, not a claim that all Codex models
or accounts can generate images. Full configured effort and automatic hosted
images cannot both be guaranteed on the currently observed Codex route.

Chat Workspace owns generated image asset storage and rendering. Availability
of the hosted image tool depends on the selected Codex OAuth model/account and
the upstream service. Mocked tests verify request shaping and SSE forwarding,
not real entitlement or live image generation; failures are not hidden.

## Quota trên cùng một panel Codex

Panel Codex dùng header 36px như Open File, hiển thị tên account được chọn và danh sách tài khoản dạng grid, không có tiêu đề mục riêng. Khi mở panel, khung xương hiển thị trước; plugin tự đọc quota từng account **tuần tự**, mỗi card xuất kết quả ngay sau khi request của chính nó hoàn tất. Nếu gateway đang dừng, panel gọi action `start` để sẵn sàng đọc quota, **không** gọi `select` và không thay đổi account dùng model. Dấu ✓ cạnh tên chỉ rõ account được chọn thủ công. Nút icon **Đọc lại quota** nằm dưới hạn mức mỗi card, có đồng xu ở giữa, cùng màu nét icon và chỉ đọc card đó, **Đọc lại tất cả hạn mức** đọc mọi account; **Làm mới** ở header chỉ tải lại danh sách account. Usage được đọc từ `https://chatgpt.com/backend-api/wham/usage` theo đúng account ID. Card hiện tên gói và các chu kỳ hạn mức API thực trả về cùng phần trăm còn lại, không hiện progress, Credits hoặc Manage usage. Quota lỗi ở một card không chặn các card sau; khi refresh thất bại vẫn giữ snapshot gần nhất với cảnh báo dữ liệu cũ.

The panel's instance-scoped localhost endpoint requires its random URL prefix
and exact renderer Origin. Its bounded worker requests quota through the
authenticated local gateway GET /v1/usage endpoint; it never decrypts OAuth
or rotates refresh tokens independently. The gateway owns the active account,
refreshes expired OAuth through the same credential manager used for Responses,
and only an allowlisted quota summary crosses to the renderer. Closing the
panel terminates its worker without restarting the gateway or sending a prompt.
An externally managed gateway must support GET /v1/usage; update/restart an
older gateway instance before using the new Usage panel. The upstream quota
API is undocumented and can return 401 despite a successful local gateway probe.

## Ranh giới backend / UI và đường lỗi

Cấu trúc theo cùng hướng với `package/chat-workspace` (không phụ thuộc implementation của Chat Workspace):

```text
dist/index.mjs                       Loader entry tương thích
dist/cli.mjs, dist/setup-local-key.mjs  CLI entry tương thích
src/models.mts, dist/models.mjs      Facade TypeScript và runtime catalog
src/protocol.public.ts              Contract dữ liệu panel, Result<T>, HHError
dist/backend/plugin.public.mjs       Owner host-scoped: gateway, setup workflow, get_error
src/backend/ và dist/backend/        TypeScript nguồn và Node output cho OAuth, HTTP/SSE, workers
src/ui/embedded.public.ts           Đăng ký view / mount / dispose
src/ui/embedded.guide.support_public.ts  Interaction + snapshot hiển thị ngắn hạn
src/ui/embedded.navigation.support_public.ts  Điều hướng hội thoại của vendor
src/ui/transport.ts                 HTTP Result adapter; không điều phối setup
src/presentation/error_banner/      Banner, chi tiết JSON, sao chép, đóng
```

- UI chỉ gửi intent `add_account` hoặc `select`; backend điều phối tạo/tái dùng khóa → start/xác minh gateway → login hoặc chọn tài khoản. Không tự chiếm gateway do tiến trình khác sở hữu. Mount/refresh không login, chuyển tài khoản hay gửi prompt thử.
- Gateway/OAuth/selection là domain truth trong backend. Snapshot quota trong UI chỉ để hiển thị; refresh thất bại giữ snapshot trước và đánh dấu dữ liệu cũ.
- Worker chỉ trả `Result<T>`. `worker.mjs` sở hữu một worker/một task, kiểm tra envelope, giữ lỗi exit/timeout/cancel và terminate worker trước khi settle. Panel close hủy và đợi các quota worker của instance; không dừng gateway host-scoped. Một mutation đã được backend chấp nhận thuộc owner backend, không bị coi là thành công chỉ vì HTTP đã nhận request.
- Lỗi native được chuẩn hóa bằng implementation công khai `package/error_contract/error.mjs`; HHError hợp lệ được forward nguyên vẹn. Chỉ wrap khi bổ sung context và giữ nguyên lỗi dưới trong `causes[]`.

```text
OS / crypto / network
  → HHError (source, operation, type, message, data[], causes[])
  ├→ worker Result.error → panel HTTP Result.error → UI transport → banner (JSON đầy đủ)
  ├→ plugin Result.error
  └→ owner get_error (drain khi caller yêu cầu)
```

Panel HTTP failures và lỗi gateway bất đồng bộ được báo về owner `get_error`. Lỗi OAuth callback cũng có trong status để panel hiển thị khi Làm mới. Status/probe và phép thử Responses giữ các flag diagnostic cũ, kèm `errors: HHError[]`; không thay thế lỗi bằng `reason/message` rỗng metadata. Provider HTTP failures và lỗi transport SSE do gateway tạo dùng HHError; các sự kiện Responses upstream được relay theo protocol Responses hiện có, không sửa history/tool/session flow.

Banner giữ tối đa 5 lỗi, không tự ẩn lỗi, hỗ trợ mở chi tiết/sao chép toàn bộ cây nguyên nhân/đóng riêng từng lỗi; lỗi lặp lại đang hiển thị được gộp. Dispose abort request UI và chặn kết quả tới muộn. Clipboard thất bại có trạng thái riêng, không tạo unhandled rejection.

**Secret boundary:** không serialize token/API key/plaintext hoặc encrypted vault vào banner. DPAPI/credential executable và lỗi parse token/vault ghi rõ `redacted_fields`/`body_redacted` tại nơi phát sinh, vẫn giữ native code, exit status, API và path an toàn. Usage HTTP body không được gửi tới renderer. Không chạy OAuth thật, xoay khóa hoặc gọi model khi build/test mock.

Manifest entry, API IDs, model namespace `codex/`, endpoint, permissions, host/process lifecycle và CLI paths được giữ nguyên. Panel HTTP thêm intent nội bộ `add_account`; các method setup cũ vẫn được hỗ trợ. Không cần thay Host hoặc Chat Workspace.

## Tests

~~~powershell
npm --prefix plugins/codex_gateway run build
npm --prefix plugins/codex_gateway run typecheck
node --test plugins/codex_gateway/tests/*.test.mjs
~~~

Mock upstream tests do not perform a real OAuth login or paid model call.

### Multi-turn provider request trace

This is an **explicitly invoked** three-request diagnostic: forced
`sum_numbers(137, 248)` function call, function result `385`, and a second
user turn asking for `397`. It uses `createGateway()` on an **ephemeral port**
and never changes or stops the running desktop gateway.

~~~powershell
# Deterministic mock, no OAuth or provider traffic:
node plugins/codex_gateway/tests/multi_turn_provider_trace.mjs

# Real selected Codex account, actually sends three provider requests:
node plugins/codex_gateway/tests/multi_turn_provider_trace.mjs --live --model codex/gpt-5.6-sol --effort high

# Optional explicit output path (must not already exist):
node plugins/codex_gateway/tests/multi_turn_provider_trace.mjs --live --out C:\temp\codex-provider-trace.jsonl
~~~

The program prints the trace path and writes one JSONL record per actual
gateway-to-provider request and per provider reply. Each request record contains
the **exact outgoing JSON request body** as `raw_body`, plus HTTP method, URL,
stage, and headers with Authorization and ChatGPT-Account-ID redacted. Reply
records preserve provider output items (including encrypted reasoning, native
IDs and phases when provided) for checking history replay. Do not publish
real traces: they may contain user prompts, generated text and opaque reasoning
contents. `--effort` accepts low, medium, high or xhigh.


### Lượt đặt lại hạn mức (banked reset)

Hàng icon đáy mỗi card có nút **Lượt đặt lại hạn mức**, khác nút đọc lại quota. Bấm nút chỉ GET danh sách lượt khả dụng từ Codex server; chọn lượt để xem tên và hạn dùng, rồi bấm **Xác nhận dùng một lượt** mới POST tiêu hao lượt. Không chọn mặc định, không tự dùng và không tự retry. Nếu mất phản hồi khi dùng lượt, panel khóa xác nhận của lần đó và yêu cầu kiểm tra lại trạng thái trước khi tiếp tục.

Đường đi: panel → worker → gateway loopback có khóa → credential owner đang chạy → OAuth account tương ứng → WHAM `/rate-limit-reset-credits` và `/rate-limit-reset-credits/consume`. Request tiêu hao có `redeem_request_id` UUID và `credit_id`. Các kết quả `reset`, `already_redeemed`, `nothing_to_reset`, `no_credit` có thông báo riêng; sau phản hồi đọc lại quota server. Không đổi tài khoản model và không đưa OAuth token lên UI. Số lượt dùng `available_count`, không suy từ độ dài danh sách. Endpoint WHAM này được client Codex chính thức sử dụng nhưng không phải REST API có bảo đảm tương thích; tài khoản/server có thể từ chối tính năng.

Dòng **Lượt đặt lại** được đọc cùng quota khi mở panel, đọc lại một card hoặc đọc lại tất cả. Số lượt lấy từ `rate_limit_reset_credits.available_count` của `/wham/usage`; thiếu dữ liệu hiển thị **Chưa xác định**, không giả định bằng 0. Không cần mở bảng dùng lượt để đọc số dư.

Xác nhận **Xóa** và **Dùng lượt đặt lại** hiển thị trong native modal dialog ở giữa viewport, không chèn trong card. Có nền che, khóa tương tác nền và focus mặc định vào Hủy/Đóng; Escape đóng khi chưa gửi thao tác. Trong lúc đang gửi, không cho đóng hoặc bấm xác nhận lặp.
