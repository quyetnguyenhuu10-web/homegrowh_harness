# API Reference

Tài liệu này chỉ mô tả **public API** của `homegrowh_harness`.
Implementation trong `src/`, `detail`, `platform`, executable internals, codegen và test
không thuộc contract public và không được xem là API ổn định.

## 1. Public surface

### C++

| Module | Include | Namespace | CMake target |
| --- | --- | --- | --- |
| Umbrella | `<homegrowh_harness>` | nhiều namespace | `homegrowh_harness::homegrowh_harness` |
| Context usage | `<context_usage>` | `context_usage` | `context_usage` |
| Event port | `<event_port>` | `event_port` | `event_port` |
| IPC | `<ipc>` | `ipc` | `ipc` |
| Model protocol | `<model_protocol>` | `model_protocol` | `model_protocol` |
| Provider | `<provider>` | `provider` | `provider` |
| Secrets | `<secrets>` | `secrets` | `secrets` |
| Filesystems | `<fsystem>` | `fsystem` | `filesystems` |
| Sandbox | `<sandbox>` | `sandbox` | `sandbox` |
| Sessions | `<session>` | `sessions` | `sessions` |

Umbrella include:

```cpp
#include <homegrowh_harness>
```

`model_protocol::tool_results::validate(json)` và `project(json, content)` kiểm
tra/thực thi rule JSON cho tool results, trả `Result<void>` và
`Result<std::string>`. Mọi payload field/index nằm trong JSON; Session nạp file
`tool_results` từ protocol registry vào `request_protocol.tool_result_rules`.
Xem [grammar, lỗi và giới hạn chứng minh](../lib/model_protocol/src/tool_results/README.md).

### TypeScript

| Package | Public entry |
| --- | --- |
| IPC client | `@hh/ipc-client` |
| Tools | `@hh/tools` |
| Plugin loader | `@hh/plugin-loader` |

### Plugin API

Plugin public contract nằm trong `plugin.json`. Host gọi API theo `id`/`name` và
schema `input`/`output`; không phụ thuộc implementation file của plugin.

Plugin hiện có public contract đáng chú ý:

- `package/plugin_loader/plugin.json`
- `plugins/session-api/plugin.json`

## 2. Error và Result

Các module mới dùng cùng envelope lỗi:

```text
Error / HHError
  source: string
  operation: string
  type: string
  message: string
  data: array
  causes: Error[]
```

Pattern `Result<T>`:

```text
success: value có giá trị, error rỗng/null
failure: value rỗng/null, error chứa Error
```

`event_port`, `provider`, `sandbox`, `secrets`, `ipc-client` và `plugin-loader`
đều expose lỗi theo contract này. `ipc` C++ dùng các result struct riêng nhưng
vẫn chứa `std::optional<ipc::Error>`.

Không suy diễn lỗi từ message nếu `error`, `data` hoặc `causes` đã cung cấp dữ
liệu gốc.

---

## 3. `context_usage`

```cpp
#include <context_usage>

std::uint64_t context_usage::estimate(const nlohmann::json& body);

std::uint64_t context_usage::openai(
    std::uint64_t prompt_tokens,
    std::uint64_t completion_tokens);

std::uint64_t context_usage::deepseek(
    std::uint64_t prompt_cache_hit_tokens,
    std::uint64_t prompt_cache_miss_tokens,
    std::uint64_t completion_tokens);

std::uint64_t context_usage::bonsai(
    std::uint64_t cache_n,
    std::uint64_t prompt_n,
    std::uint64_t predicted_n);
```

`estimate()` là ước lượng nhanh từ JSON. Ba hàm còn lại tính tổng usage từ số
liệu provider đã trả về.

---

## 4. `event_port`

```cpp
#include <event_port>
```

Public operation:

```cpp
template <typename Operation>
auto event_port::port(Operation&& operation);
```

Các operation hợp lệ:

```cpp
struct Register {
    std::string package;
    References references;
};

struct Read {
    Registration& registration;
};

struct Emit {
    std::string package;
    Level level = Level::info;
    std::string type;
    References references;
    nlohmann::json data;
};

struct Close {
    Registration& registration;
};
```

Kết quả:

```text
port(Register) -> Result<Registration>
port(Read)     -> Result<EventPtr>
port(Emit)     -> Result<EventPtr>
port(Close)    -> Result<void>
```

Kiểu public chính:

```cpp
enum class Level { trace, debug, info, warning, error, critical };

struct Reference {
    std::string type;
    std::string value;
};

using References = std::deque<Reference>;
using EventPtr = std::shared_ptr<const Event>;

struct Event {
    std::uint64_t sequence;
    std::chrono::system_clock::time_point timestamp;
    std::string package;
    Level level;
    std::string type;
    References references;
    nlohmann::json data;
};
```

`Registration` là move-only. `Read` block tới khi có event phù hợp hoặc
registration đóng. `Close` là graceful close; destructor của `Registration` là
cleanup cuối cùng. Mỗi registration giữ một pending event nên producer có
backpressure khi consumer chưa đọc.

---

## 5. `ipc`

```cpp
#include <ipc>
```

```cpp
ipc::server_result listen(const std::string& name);
ipc::connection_result accept(ipc::server& listener);
ipc::connection_result connect(const std::string& name);

ipc::write_result write(
    ipc::connection& target,
    std::span<const std::uint8_t> data);

ipc::read_result read(ipc::connection& source);
```

`server` và `connection` là move-only owner.

```cpp
struct server_result {
    server value;
    std::optional<Error> error;
};

struct connection_result {
    connection value;
    std::optional<Error> error;
};

struct write_result {
    std::optional<Error> error;
};

struct read_result {
    std::vector<std::uint8_t> data;
    bool closed = false;
    std::optional<Error> error;
};
```

Chỉ dùng `value`/`data` khi `error == std::nullopt`.

---

## 6. `provider` (archived API, removed 2026-10-11)

**Không còn là public API của repo.** Toàn bộ `lib/provider` đã được xóa.
Session hiện sở hữu các kiểu `sessions::TransportProvider`,
`sessions::RequestUsage`, `sessions::EventSink`, `sessions::Result` và
`sessions::Error` trong `package/sessions/include/session_contract.h`.
HTTP/SSE V2 dùng `model_protocol::endpoint_client::request()`.
Phần mô tả phía dưới chỉ giữ để tra cứu lịch sử, không dùng để tích hợp mới.

```cpp
#include <provider>
```

### Provider và usage

Public types gồm:

```cpp
provider::Provider
provider::RequestUsage
provider::UsageState
provider::OpenAIUsage
provider::DeepSeekUsage
provider::BonsaiUsage
```

Parser:

```cpp
provider::Result<provider::Provider> provider::provider_from_name(
    const std::string& provider_name);

provider::Result<std::optional<nlohmann::json>> provider::usage_from_event(
    Provider provider,
    const nlohmann::json& event);

provider::Result<RequestUsage> provider::parse_usage(
    Provider provider,
    const nlohmann::json& usage);
```

### Request

```cpp
using EventHandler = Result<void> (*)(void*, std::string&&);
using FinishedHandler = Result<void> (*)(void*);

struct EventSink {
    void* context = nullptr;
    EventHandler on_event = nullptr;
    FinishedHandler on_finished = nullptr;
};

Result<RequestUsage> request(
    Provider provider,
    const std::string& url,
    std::string_view api_key,
    const nlohmann::json& body,
    EventSink sink = {});
```

`EventSink` nhận raw event đã được provider transport tách hoàn chỉnh. Lỗi HTTP,
transport, callback và parse được trả qua `Result`.

### Stream

```cpp
class Stream {
public:
    Stream(
        Provider provider,
        const std::string& url,
        const std::string& api_key,
        const nlohmann::json& body);

    Result<std::reference_wrapper<const RequestUsage>> usage() const;
    Result<void> write(std::ostream& output);
    const std::optional<Error>& error() const noexcept;
};

std::ostream& operator<<(std::ostream& output, Stream& stream);
```

### Compaction

```cpp
struct CompactionResponse {
    RequestUsage usage = UsageState::unavailable;
};

struct CompactionResult {
    nlohmann::json messages;
    RequestUsage usage = UsageState::unavailable;
};

Result<CompactionResult> compaction(
    Provider selected_provider,
    const std::string& endpoint,
    const std::string& model_id,
    std::string_view api_key,
    std::string_view compaction_prompt,
    const nlohmann::json& session_current,
    const nlohmann::json& tool_definitions,
    const nlohmann::json& history = {},
    EventSink response_sink = {},
    bool compact = false,
    EventSink summary_sink = {},
    CompactionResponse* compaction_response = nullptr);
```

---

## 7. `secrets`

```cpp
#include <secrets>
```

```cpp
SecureSecretResult secure_string_from(std::string& value);

SecretResult get(const std::string& signature);
SecretResult resolve(const std::string& signature);
SecureSecretResult resolve_secure(const std::string& signature);
SecureSecretResult resolve_secure_session(const std::string& signature);

SecretOperationResult set(
    const std::string& signature,
    const std::string& value);

SecretOperationResult set_session(
    const std::string& signature,
    const std::string& value);

SecretOperationResult erase(const std::string& signature);
SecretOperationResult erase_session(const std::string& signature);
```

### `credential` executable

`credential` là one-shot process adapter cho persistent credential. Nó chỉ gọi
public facade `<secrets>` và không tham gia Session orchestration.

Input là đúng một JSON object qua stdin:

```json
{"operation":"set","signature":"openai/default","value":"<secret>"}
```

Operation public:

```text
set     -> { operation, signature, value }
erase   -> { operation, signature }
exists  -> { operation, signature }
```

Executable cố ý không có `get`: raw secret không được trả về host/TypeScript.

Stdout luôn dùng Result contract đối xứng:

```json
{"value":true,"error":null}
```

hoặc:

```json
{"value":null,"error":{"source":"secrets","operation":"set","type":"...","message":"...","data":[],"causes":[]}}
```

Lỗi do `<secrets>` trả về được forward nguyên sáu field. Chỉ lỗi ở process
boundary như stdin, JSON/schema hoặc stdout mới có `source = "credential_runtime"`.
`exists` chuyển duy nhất lỗi `not_found` thành success `false`; mọi lỗi khác vẫn
được forward. Secret nhận từ stdin được wipe khỏi raw input buffer và JSON value
buffer trước khi process kết thúc.

`SecureString` là move-only và expose:

```cpp
bool empty() const noexcept;
std::size_t size() const noexcept;
std::string_view view() const noexcept;
```

---

## 8. `fsystem`

```cpp
#include <fsystem>
```

### Edit

```cpp
EditResults edit(const EditRequests& requests);

EditResult edit(
    const std::filesystem::path& path,
    const std::string& old_data,
    const std::string& new_data);
```

```cpp
enum class EditNote {
    none,
    old_data_not_found,
    old_data_appears_more_than_once,
    file_changed,
    old_data_occurrences_overlap,
    timeout,
};

struct EditResult {
    std::filesystem::path path;
    std::uint32_t error = 0;
    EditNote note = EditNote::none;
    bool replace_attempted = false;
};
```

`error` là mã lỗi OS; `note` là kết quả logic của edit.

### Watcher

```cpp
WatcherResult watcher(
    const std::filesystem::path& path,
    int timeout_f);
```

```cpp
enum class EventStatus { None, HasEvent, NoEvent };

struct WatcherResult {
    EventStatus event_status = EventStatus::None;
    std::uint32_t error = 0;
};
```

---

## 9. `sandbox`

```cpp
#include <sandbox>
```

### Config

```cpp
enum class network_access : std::uint32_t {
    none = 0,
    internet_client = 1,
};

enum class filesystem_access : std::uint8_t {
    none = 0,
    read_only = 1,
    read_write = 2,
};

class config {
public:
    config() = default;
    config(std::filesystem::path path, filesystem_access access);

    Result<void> add(std::filesystem::path path, filesystem_access access);
    const std::optional<Error>& error() const noexcept;
    Result<void> use(const registry_result& registration);
    bool requests(const std::filesystem::path& path, filesystem_access access) const;
    bool filesystem_bound() const noexcept;
};
```

`filesystem_access::read_only` và `read_write` áp dụng cho root thư mục và toàn bộ
cây bên dưới. `none` biểu diễn không có filesystem access.
Truyền một file riêng bị từ chối khi registration với `unsupported_path` và
`reason = not_directory`, trước khi sửa ACL hoặc tạo process.

Ví dụ:

```cpp
sandbox::config policy{
    workspace,
    sandbox::filesystem_access::read_write,
};
```

### Filesystem modes

```cpp
enum class registry_mode : std::uint8_t { refresh, reconcile };
registry_result registry(const registry_request& request, registry_mode mode);
```

Windows `refresh` áp ACL mỗi object; `reconcile` đọc native metadata/DACL,
bỏ qua policy chính xác và sửa policy thiếu/lệch. `updated_objects` đếm số
object thực sự ghi ACL. Symbolic link, junction/reparse point và hard link
bị từ chối theo path, không theo hoặc sửa ACL đích. Lỗi OS giữ nguyên theo path; không lưu state,
cache, journal, pending marker hoặc disk lock.

Linux registry kiểm tra cây bằng `lstat`, từ chối link và giữ handle directory
native qua RAII. Process dùng handle để vào domain Landlock; không mở hoặc kiểm
tra lại path, không thay đổi quyền host. `registry_result::registered` chứa một resource thành công;
caller gắn resource vào config bằng `config::use(registry_result)`. `config::use(registry_result)` chọn quyền đã có cho config
khác bằng path/access, không báo lỗi nếu thiếu registration.
`requests(path, access)` so khớp exact filesystem declaration;
`filesystem_bound` đọc filesystem binding trong bộ nhớ cho caller điều phối. Các
query này không kiểm tra OS; process không dùng chúng.

### Process

```cpp
struct process_request {
    std::filesystem::path executable;
    std::filesystem::path working_directory;
    sandbox::config config;
    sandbox::config runtime_config;
    sandbox::network_access network = sandbox::network_access::none;
    std::string stdin_data;
    std::chrono::milliseconds timeout{120000};
    process_results results;
};

Result<void> process(process_request& request);
```

Kết quả nằm trong `request.results`:

```cpp
struct process_results {
    process_final_state state;
    std::string stdout_text;
    std::string stderr_text;
};
```

`process_final_state` công khai trạng thái started/timeout/termination/exit code,
lỗi OS và lỗi cuối cùng. `config`/`runtime_config` chọn quyền dùng. Process không
đăng ký quyền, quét cây, sửa ACL hoặc xác minh registration. Lỗi theo path của
đăng ký chỉ nằm trong `registry_result`; thiếu quyền dẫn tới ACCESS_DENIED/EACCES
từ child/tool results.

---

## 10. `sessions`

```cpp
#include <session>
```

### Config và lifecycle

```cpp
struct SessionConfig {
    std::string credential_signature;
    nlohmann::json history;
    nlohmann::json session_current;
    nlohmann::json tool_definitions;
    provider::Provider provider;
    std::string endpoint;
    std::string model_id;
    std::uint64_t context_limit;
    std::uint64_t compact_threshold;
    int tool_result_timeout_ms;
    int session_timeout_ms;
    std::string compaction_prompt;
    std::filesystem::path workspace_path;
    std::filesystem::path settings_path;
    sandbox::config sandbox_config;
    sandbox::config runtime_config;
    std::stop_token close_token;
    std::optional<std::uint64_t> session_id;
};

struct WorkspaceConfig {
    std::filesystem::path path;
    sandbox::filesystem_access filesystem_access;
    sandbox::registry_mode registry_mode;
};
struct SessionRuntimeConfig {
    std::vector<SessionConfig> sessions;
    std::vector<WorkspaceConfig> workspaces;
};

Session register_session(SessionConfig&& config);
void register_runtime_permissions(SessionConfig& config);
SessionResult close_session(Session&& session);
```

### Cancel qua runtime / Host CLI

Host nhận `/cancel` ngoài hàng đợi Send và gọi API plugin hiện có
`cancel_session(runtime_id, command_id)` (id 29). Kết quả `{ submitted: true }`
chỉ xác nhận gửi lệnh, không xác nhận đóng phiên. IPC reader gửi stop ngay
trước khi đưa command vào executor; không chờ lượt tool/provider kết thúc.
Trên Windows, stop callback ngắt job của cây tool thuộc Session; HTTP đang chờ
được đánh thức bằng `curl_multi_wakeup`. Kiểm tra token trong vòng lặp chỉ bảo vệ
race, không phải đường điều khiển chính từ Host.

EventPort hiện có truyền các event `source: "sessions"`, với `data.command_id`
và reference `command_id` để tương quan:

- `cancel_started`: đã bắt đầu hủy/đóng.
- `cancel_finished`: `close_session` đã hoàn tất và giải phóng Session.
- `cancel_failed`: `data.error` chứa HHError gốc, đủ sáu field và nguyên causes.

Host ghi event vào Database trước khi dựng/cập nhật dòng tool `cancel`; TUI sở
hữu ba trạng thái hiển thị. Khôi phục và phân trang tương quan start/result từ
DB, giữ ID dòng start. Cancel không được thêm vào model-facing tool history.
Không có Session đang hoạt động: Host lưu `host_failure` với operation `cancel`,
type `state_error`; TUI dựng một dòng Cancel thất bại, không tạo Session mới.

Kiểm thử xuyên suốt dùng worker/native/SQLite thật (Windows, sau khi build
`session_runtime`): tại `host/cli`, đặt `HH_SESSION_RUNTIME_INTEGRATION=1` rồi chạy
`bun test --preload @opentui/solid/preload test/cancel-native-integration.test.ts`.
Fixture chỉ dùng HTTP cục bộ, không apply ACL và tự xóa credential giả của nó.

`Session` là move-only. `SessionConfig::settings_path` trỏ tới file runtime TOML
(`configs/runtime.toml` trong repo), độc lập với cấu hình model/app ở
`configs/settings.toml`.

Session runtime nhận `SessionRuntimeConfig`: `sessions` không rỗng, `workspaces`
có thể rỗng. Luồng registrar của Session gọi `sandbox::registry` tuần tự từng
workspace. Dependency lấy từ `sandbox_config` theo đúng path + filesystem access;
RO và RW khác nhau. Runtime bind kết quả vào config, đủ mọi root mới publish
Session khi filesystem dependency đã satisfied, không chờ workspace độc lập.
Requirement chưa có kết quả tương ứng giữ pending tới close/cancel. Lỗi chỉ ảnh
hưởng đúng Session phụ thuộc capability của workspace; workspace không có Session
phụ thuộc lỗi thì phát `workspace_registration_failed` nonfatal.
Network không đi qua registry. `SessionConfig::network_access` được chuyển thẳng
thành `process_request::network` và được enforce lúc tạo child process.
`workspace_path` chỉ chọn workspace làm việc; tool worker không đăng ký quyền.
Registrar/bootstrap gọi `register_runtime_permissions(config)` riêng để đăng ký
runtime executable/config directories từ TOML và chuẩn bị `runtime_config` native.
`register_session` chỉ consume config/quyền đã chuẩn bị, không gọi registry.
`runtime_config`, `close_token` và `session_id` được runtime chuẩn bị ở phía C++;
JSON caller vẫn gửi Session config theo protocol 4. `sandbox_config.use(result)`
gắn kết quả đăng ký trước khi tạo Session.

```cpp
enum class SessionState {
    request = 0,
    finished = 3,
    closed = 4,
    streaming = 5,
};

SessionState Session::state() const noexcept;
bool Session::finished() const noexcept;
```

### Request stage

```cpp
RequestStage declare_request(Session& session);
```

RequestStage là move-only, mang generation/token và thông tin request sắp gửi:
`compact()`, `context_usage()`, `context_limit()`, `model()`, `selected_provider()`.
`start_request` consume đúng stage đang active. Lỗi structured trong Session được
giữ qua `sessions::ErrorException`.

State flow duy nhất:

```text
request -> streaming -> request / finished
```

### Streaming API

Flow streaming dùng stage request được declare rồi trả quyền điều khiển cho
caller ngay khi Provider bắt đầu stream:

```cpp
std::uint64_t start_request(Session&, RequestStage&&);
StreamingRequestStatus request_status(Session&);
StreamingRequestStatus wait_request(Session&);
void approve_tool(Session&, std::uint64_t turn_id, std::uint64_t tool_index);
void complete_request(Session&, std::uint64_t turn_id);
```

`approve_tool` trả về sau khi nhận kết quả của đúng một tool. Provider tiếp tục
stream trên thread riêng. Caller C++ dùng `wait_request` để chờ condition
variable tới head ready, model kết thúc hoặc lỗi; `request_status` chỉ đọc
snapshot tức thời. Caller IPC chờ `stream_event`, không hỏi status định kỳ.
Các thao tác chờ/đọc này không cấp quyền chạy. Hết model và
hết result mới được `complete_request` để chuyển sang lượt kế tiếp.

### Default loop

```cpp
LoopResult loop(SessionConfig&& config);
```

`loop()` là caller tự động của cùng flow streaming: declare/start request, chờ
`wait_request` và gọi `approve_tool` riêng cho mỗi tool, rồi complete khi đủ kết quả.
Consumer cần approval riêng dùng trực tiếp Session API hoặc Session runtime IPC.

---

## 11. `@hh/ipc-client`

Public exports từ package root:

```ts
import {
  IpcConnection,
  IpcServer,
  connect,
  listen,
  type HHError,
  type Result,
} from "@hh/ipc-client";
```

```ts
function listen(name: string): Promise<Result<IpcServer>>;
function connect(name: string): Promise<Result<IpcConnection>>;

class IpcServer {
  accept(): Promise<Result<IpcConnection>>;
  close(): Promise<Result<void>>;
}

class IpcConnection {
  send(value: unknown): Promise<Result<void>>;
  receive(): Promise<Result<unknown | null>>;
  messages(): AsyncGenerator<Result<unknown>, void, void>;
  closeTransport(): Result<void>;
  destroyTransport(): Result<void>;
}
```

`receive()` trả `value: null` khi peer đóng sạch stream.

---

## 12. `@hh/tools`

Public facade chỉ gồm bảy callable:

```ts
import * as tools from "@hh/tools";

await tools.read(toolCall, context);
await tools.write(toolCall, context);
await tools.edit_file(toolCall, context);
await tools.glob(toolCall, context);
await tools.grep(toolCall, context);
await tools.webfetch(toolCall, context);
await tools.todowrite(toolCall, context);
```

Mỗi export có cùng contract:

```ts
type PublicTool = ((
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
) => Promise<OpenAIToolResultMessage>) & {
  readonly definition: OpenAIFunctionToolDefinition;
};
```

Schema của từng tool được lấy trực tiếp qua:

```ts
tools.read.definition
tools.write.definition
// ...
```

Consumer không cần import registry, worker hoặc helper trong `src/`.

---

## 13. `@hh/plugin-loader`

### Registry

```ts
import { PluginRegistry } from "@hh/plugin-loader";

const registry = new PluginRegistry(apiVersion?);

await registry.load(manifestPath);
await registry.loadAll(rootDirectory);
registry.list();
```

Signatures:

```ts
class PluginRegistry {
  constructor(apiVersion?: number);
  load(manifestPath: string): Promise<PluginResult<PluginHandle>>;
  loadAll(rootDirectory: string): Promise<PluginLoadAllResult>;
  list(): PluginHandle[];
}
```

Plugin handle:

```ts
interface PluginHandle {
  readonly manifest: PluginManifest;
  readonly apis: readonly PluginApiHandle[];
  call(name: string, ...args: unknown[]): Promise<PluginResult<unknown>>;
}

interface PluginApiHandle {
  readonly id: number;
  readonly name: string;
  readonly input: JsonSchema;
  readonly output: JsonSchema;
  invoke(input: unknown): Promise<PluginResult<unknown>>;
}
```

Plugin implementation contract:

```ts
type PluginRequest = {
  api: number;
  input?: unknown;
};

interface Plugin {
  invoke(request: PluginRequest): unknown | Promise<unknown>;
}

type PluginModule = {
  plugin: Plugin;
};
```

Manifest public fields:

```ts
type PluginManifest = {
  id: string;
  version: string;
  api_version: number;
  execution: PluginExecution;
  lifecycle: PluginLifecycle;
  sandbox: PluginSandbox;
  references: PluginReference[];
  apis: PluginApi[];
  data: unknown;
};
```

Error helpers được export ở package root:

```ts
get_error(input): HHError | null;
is_hh_error(value): value is HHError;
normalize_error(value, context): HHError;

class PluginErrorQueue {
  push(error, context?): HHError;
  drain(): HHError[];
  get size(): number;
}
```

---

## 14. `session-api` plugin

`plugins/session-api/plugin.json` là contract public chuẩn. Host nên resolve API
qua manifest thay vì import trực tiếp file trong `src/`.

| ID | API | Input chính |
| ---: | --- | --- |
| 1 | `register_session` | `runtime_id`, `command_id`, `config`, `apply` |
| 2 | `declare_request` | `runtime_id`, `command_id` |
| 8 | `close` | `runtime_id`, `command_id` |
| 9 | `open_runtime` | `settings_path` |
| 10 | `send` | `runtime_id`, `message` |
| 11 | `receive` | `runtime_id` |
| 12 | `close_runtime` | `runtime_id` |
| 13 | `parse_event` | `raw` |
| 14 | `stream_event` | `runtime_id` |
| 15 | `get_error` | `{}` |
| 16 | `stream_error` | `runtime_id` |
| 17 | `set_credential` | `settings_path`, `credential_signature`, `raw_api_key` |
| 18 | `start_request` | `runtime_id`, `command_id` |
| 19 | `request_status` | `runtime_id`, `command_id` |
| 20 | `approve_tool` | `runtime_id`, `command_id`, `turn_id`, `tool_index` |
| 21 | `complete_request` | `runtime_id`, `command_id`, `turn_id` |
| 22 | `map_static_config` | `workspace_path`, `runtime_config_path` |

Plugin version 3.0.0 dùng runtime protocol version 3. Một `runtime_id` ánh xạ tới
đúng một `session_runtime` process và process đó chứa đúng một Session. Không có
batch `SessionRuntimeConfig`, `WorkspaceConfig` hoặc selector `session_id`.

`SessionConfig` nhận trực tiếp `workspace_path`, `filesystem_access`
(`none|read_only|read_write`), `network_access` (`none|internet_client`) và
`workspace_registry_mode` (`refresh|reconcile`). `register_session` nhận thêm
`apply: boolean` ngoài config. Session chuyển bộ này vào
`sandbox::apply_access(workspace_path, filesystem_access, apply, mode)`. Network
được giữ riêng và áp ở process layer.

`apply=true` thực hiện registration/apply cho cả workspace permission và runtime
filesystem permissions (`executable_directory`, `config_directory`) của Session;
`apply=false` reuse toàn bộ permission đã tồn tại mà không gọi filesystem
registry/reconcile lại quyền OS. Plugin không tự quyết định `apply`; caller điều
phối giá trị này.

Sau khi workspace và runtime filesystem permissions đều apply/reuse thành công,
Session emit `sessions/workspace_access_ready` qua EventPort. Runtime forward
event này qua IPC trước `command_finished` của `register_session`. Payload gồm
`workspace_path`, `filesystem_access`, `apply`, `registry_mode`; `session-api`
parse thành `RuntimeEvent.kind = "workspace_access_ready"`.

`map_static_config` chỉ là helper resolve cấu hình tĩnh. Nó đọc
`runtime.toml` → `settings.toml` + `conversation.toml`, chọn active model, load
tool definitions/compaction prompt và map policy workspace thành
`filesystem_access`, `network_access`, `workspace_registry_mode`. Kết quả không
có `history`, `session_current` hoặc `apply`; caller ghép hai phần động rồi gọi
`register_session`.

`close` là đường kết thúc ưu tiên của Session runtime. IPC thread vẫn tiếp tục
đọc command trong khi command worker đang bận; khi nhận opcode `close`, runtime
phát stop signal xuống provider stream và tool sandbox đang chạy rồi hoàn tất
teardown Session hiện tại.

Flow streaming: `declare_request` → `start_request` → `request_status` /
`approve_tool` → `complete_request`. Runtime opcode tương ứng là 9, 10, 11, 12;
plugin API ID khác opcode. `start_request` trả `turn_id` và state `streaming`.
Status trả `model_finished`, `tools_seen`, `tools_completed`, `next_tool`
(`null` hoặc `{tool_index, tool_call, ready}`), `context_usage`, `context_limit`,
`checkpoint_exact`. Không gọi `approve_tool` thì tool không chạy, kể cả model
đã stream xong. Mỗi lệnh chỉ cấp phép tool đầu hàng đợi; phải dùng turn id hiện
tại và index đúng. `complete_request` chỉ thành công khi caller xử lý hết tool
và model xong, đóng worker rồi chuyển state `request` nếu có tool, `finished`
nếu không có tool.

`session-api` giữ một IPC reader cho mỗi runtime process. `receive`,
`stream_event` và `stream_error` chỉ nhận `runtime_id`. Ready handshake được
`open_runtime` consume trực tiếp; command completion/failure resolve theo
`command_id`; fatal runtime/transport failure đóng stream của runtime đó.

`stream_event` chờ event của đúng Session bằng blocking read. Event `sessions/tool_ready` chứa
`{turn_id, tool_index, tool_call}`; `sessions/request_finished` chứa `{turn_id}`;
`sessions/request_failed` chứa `{turn_id, error}` và giữ nguyên Error sáu field.
Caller nhận thông báo rồi inspect status hoặc cấp phép; event của command đọc
status không kích hoạt việc hỏi lại. API IPC hiện tại giữ nguyên opcode.
Event `sessions/context_usage` chứa checkpoint, cờ `checkpoint_exact`
và tổng `used` bao gồm estimate của các result mới. Cờ này chỉ nói checkpoint
là usage thực; token của tool result vẫn là estimate tới request tiếp theo.

Các API operation trả contract đã khai báo trong manifest; lỗi dùng `HHError`.
`get_error` drain hàng đợi lỗi của plugin. `stream_event` và `stream_error` là
hai luồng riêng của cùng runtime/Session.

Schema đầy đủ, required field, kiểu uint64 và output shape phải lấy trực tiếp từ
`plugins/session-api/plugin.json`; tài liệu này không lặp lại toàn bộ JSON Schema.

---

## 15. Không thuộc public API

Không dùng trực tiếp các path/symbol sau làm dependency:

- mọi file dưới `src/`, trừ khi được package root/header public re-export;
- namespace hoặc type trong `detail`;
- platform backend Windows/Linux;
- codegen và generated file path trong build tree;
- executable helper internals và tool-runtime dispatch internals;
- `dist/`, test helpers, benchmark;
- private registry/worker/helper chỉ tình cờ có `export` trong file nội bộ nhưng
  không được package root export.

Quy tắc consumer:

```text
C++        -> include facade header
TypeScript -> import package root
Plugin     -> đọc plugin.json và gọi API theo manifest
```
