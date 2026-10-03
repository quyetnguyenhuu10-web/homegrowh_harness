# Session API

This plugin uses the shared `HHError` and `Result<T>` types from
`@hh/ipc-client`. Native process failures are adapted into the same six-field
envelope: `source`, `operation`, `type`, `message`, `data`, `causes`.
Existing HHError values pass through by reference with their original source,
operation, payload, and cause tree.

Native messages, codes, errno, syscall, executable path, spawn arguments, stack,
and additional structured properties remain in `data`. Native `cause` and
`AggregateError.errors` become `causes`. Multiple independent startup or shutdown
failures have distinct causes; successful cleanup preserves the original failure.

All plugin APIs except `get_error` return:

```typescript
type Result<T> =
    | { value: T; error: null }
    | { value: null; error: HHError };
```

| API                                                                                                                           | Success value                                                 |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `register_session`, `close` | `{ command_id, state, result }`                               |
| `declare_request`, `start_request`, `request_status`, `approve_tool`, `complete_request` | `{ command_id, session_id, state, result }` |
| `open_runtime`                                                                                                                | `{ runtime_id }`                                              |
| `send`                                                                                                                        | `null`                                                        |
| `receive`                                                                                                                     | Parsed RuntimeEvent for one `session_id`, or `null` at EOF  |
| `close_runtime`                                                                                                               | `{ code, signal }` describing the observed process exit       |
| `parse_event`                                                                                                                 | Parsed RuntimeEvent                                           |
| `stream_event`                                                                                                                | Original seven-element EventPort wire event for one Session, or `null` at EOF |
| `stream_error`                                                                                                                | Original HHError for one Session, or `null` at EOF            |
| `map_static_config`                                                                                                           | Static `SessionConfig` fields except `history` and `session_current`, plus `workspace_registration` |
| `get_error`                                                                                                                   | A direct `HHError[]` array of queued API failures             |

`open_runtime` nhận `settings_path` trỏ tới file runtime riêng
(`configs/runtime.toml`) và đọc `runtime.session_runtime_executable.path`;
caller không truyền executable trực tiếp. `set_credential` và SessionConfig dùng
cùng file runtime này; `configs/settings.toml` chứa cấu hình model/app.

`map_static_config(workspace_path, runtime_config_path)` đọc `runtime.toml`, từ
`runtime.config_directory` lấy `settings.toml` và `conversation.toml`, rồi dựng
toàn bộ field tĩnh của SessionConfig và một `workspace_registration` riêng.
Caller tách registration ra, ghép thêm `history` và `session_current` vào config,
rồi chọn danh sách workspace sẽ đăng ký:

```typescript
const { workspace_registration, ...defaults } = mappedConfig;
const runtimeConfig: SessionRuntimeConfig = {
    sessions: [{ ...defaults, history, session_current }],
    workspaces: [workspace_registration],
};
// plugin.call("register_session", runtime_id, command_id, runtimeConfig)
```

`SessionRuntimeConfig.sessions` bắt buộc có ít nhất một SessionConfig;
`workspaces` là danh sách explicit và có thể rỗng. Mỗi registration có
`{path, filesystem_access: "read_only" | "read_write", network_access: "none" | "internet_client", registry_mode: "refresh" | "reconcile"}`.
`SessionConfig` giữ shape per-session; `sandbox_config` khai báo quyền session
yêu cầu, còn `workspace_path` mô tả workspace muốn làm việc. Mapper/builder
không suy ra registration từ các field này. Mapper chỉ đọc cấu hình, không đăng ký quyền.

Command #1 gửi `[command_id, 1, runtimeConfig]`. Kết quả có state `registering` và
`result.sessions = [{session_id, state}, ...]`; `session_id` là index từ 0 của
SessionConfig trong mảng, ban đầu có state `registering`. Luồng registrar gọi
sandbox registry từng workspace. Runtime bind kết quả vào các yêu cầu chính xác
`(path, filesystem access)` trong `sandbox_config`; RO và RW là hai capability
riêng. Session chỉ được publish khi tất cả filesystem dependency đã bind và
network dependency đã satisfied, dù workspace khác còn đang đăng ký. Yêu cầu chưa
có registration/policy tương ứng vẫn pending đến khi đủ quyền hoặc runtime bị
close/cancel. Không có barrier chờ toàn batch hoặc mapping theo index.
Network không có registry riêng. `network: "none"` không yêu cầu capability và
ready ngay; `network: "internet_client"` chỉ được satisfy bởi
`WorkspaceConfig` cùng `workspace_path` có
`network_access: "internet_client"` sau khi workspace đó prepare thành công.
Failure của workspace đó fail Session phụ thuộc network giống dependency filesystem.

Runtime phát `session_ready` với `{session_id, state: "request", workspace_path}`
hoặc `session_registration_failed` với `{session_id, error}`. Cả hai có reference
`session_id`; lỗi giữ nguyên sáu field và causes. Các lệnh request chọn đúng
session bằng `session_id` và chờ riêng Session đó; một workspace thất bại không
chặn Session yêu cầu capability độc lập. Session phụ thuộc filesystem hoặc network
capability của workspace thất bại nhận `session_registration_failed`.
`workspace_registration_failed` giữ Error gốc của workspace không có Session phụ
thuộc; event này không fail toàn runtime.
JSON struct không hợp lệ vẫn làm command #1 thất bại ngay;
lỗi đăng ký hoặc runtime TOML được báo qua notification và command của Session.
Command #8 `close` giữ tuple `[command_id, 8]`, đóng cả batch và trả state `closed`
cùng `result.sessions = [{session_id, history, usage}, ...]`.

Sandbox config không đọc từ workspace config riêng. Mapper lấy active conversation,
tìm `workspace_path` trong `internal_repo`/`external_repo`; entry `default` hoặc
không có entry dùng `access_defauls`. Mapping hiện tại: `full_access` -> read_write
+ internet_client; `approval_required` -> read_write + no network; `read_only` ->
read_only + no network. `conversation.<id>.sandbox.registry_mode` và quyền
filesystem tương ứng map vào `workspace_registration`.

SessionConfig mô tả quyền sandbox yêu cầu dùng để tạo process, không chứa mode đăng ký quyền.
`SandboxRegistryMode` chỉ có hai string `"refresh"` và `"reconcile"`.
`configs/runtime.toml` giữ
`[runtime].registry_mode` riêng cho runtime sandbox; conversation giữ mode riêng
cho workspace sandbox. Boolean cũ, `"reuse"`, trường bị thiếu và giá trị khác đều
trả HHError.

`refresh` áp dụng trực tiếp quyền native trên cây được yêu cầu. `reconcile`
kiểm tra từng mục bằng native OS, giữ nguyên mục đã đúng và sửa mục lệch hoặc
thiếu; lỗi native giữ path, API, code và cause tree. Sandbox không đọc/ghi
registry state, journal, pending hay file lock trên đĩa. Linux áp dụng Landlock
cho từng child. Registrar/bootstrap gọi bước native
`sessions::register_runtime_permissions(config)` explicit để chuẩn bị quyền cho
executable/config directories trước khi tạo Session. `sessions::register_session`
chỉ nhận config đã chuẩn bị, không gọi registry. Wire protocol 4 giữ nguyên;
workspace chỉ được đăng ký từ `workspaces`. `registry_mode` chỉ dùng trong pha
đăng ký filesystem. Process và tool calls dùng config đã
có, không tự đăng ký lại hoặc kiểm tra registry trước mỗi tool. Lỗi đăng ký theo
từng path được giữ nguyên trong cây Error/HHError.
Sandbox từ chối symbolic link, junction/reparse point và hard link theo path;
không theo link hoặc sửa quyền của đích link.

`get_error` retains the direct array return contract required by the current
plugin loader. Its schema additionally validates each entry as HHError, and
draining the queue returns the same objects reported by failed invocations.
The other output schemas in `plugin.json` validate both Result branches.
The existing loader adds its own result envelope around an invocation; its
successful `value` contains the plugin result, or the direct `get_error` array.

The direct runtime functions and command builders in `src/` also return Result.
Inspect `error` before reading `value`; a successful stream EOF has both
`value: null` and `error: null`.

EventPort error payloads must contain a valid HHError in `data.error`. Parsed
events retain that payload and keep level, sequence, timestamp, references, and
primary/secondary event semantics in the event envelope. Provider status, body,
path, code, exception, and stack are read from `data.error.data` and its causes.
These fields are no longer duplicated on parsed RuntimeEvent objects.
Legacy error payloads that lack HHError produce a structured protocol error
containing the original packet and the validation location.

Một runtime dùng đúng một IPC reader, nhưng plugin demultiplex event theo
`session_id` thành buffer riêng cho từng Session. `receive(runtime_id,
session_id)`, `stream_event(runtime_id, session_id)` và
`stream_error(runtime_id, session_id)` chỉ consume buffer của Session đó.
Event và error stream của cùng Session độc lập; đọc `stream_error` không lấy
event khỏi `stream_event`/`receive`. Terminal command completion vẫn đi trực
tiếp qua command waiter. Fatal runtime/protocol, parser, IPC và native process
failure fail mọi Session stream đang chờ và mọi command waiter; chúng không cần
một global event buffer. Late process error listeners remain active until the
process closes.

Shutdown gathers transport, process, reader, and listener failures. If the OS
refuses destruction or process termination, the failed close returns promptly
and retains the runtime entry so cleanup can be retried. All successfully
released runtimes are removed from the registry.

Run `npm run typecheck` and `npm test` in this directory. Tests include validation,
cause preservation, process and stream lifecycle failures, the existing plugin
loader's schema checks, and a mock Node child process communicating over IPC.
Tests using native executables are opt-in: after rebuilding the runtime and loop
executables, set `HH_SESSION_RUNTIME_INTEGRATION=1` and run `npm test`.

Version 4.0.0 registers batches of sessions with explicit workspace permissions.
The native Session runtime reports protocol version 4. `open_runtime`
waits for that exact ready handshake before returning an id; other versions,
missing versions and malformed handshakes return HHError and clean up startup.
Ready handshake được `open_runtime` consume trực tiếp và không được đưa vào
Session stream.
The tool runtime stream protocol remains version 1. The C++ `loop()` driver uses this same flow and
issues a separate API permit for each tool automatically.

Streaming requests use `declare_request`, then `start_request` (API 18), which
requires `session_id` and returns `{turn_id}` immediately. Keep one
`stream_event(runtime_id, session_id)` reader active per Session: mỗi call chỉ
block trên buffer của Session đó. Session events `tool_ready`, `request_finished`, and
`request_failed` wake the caller without status polling. Session/provider events
carry a `session_id` reference containing the decimal index; route notifications
to the matching session. Selected command events also preserve `data.session_id`.
`request_failed`
carries `{turn_id, error}` with the original six-field error and cause tree.
`request_status` (19) reads the current head and its readiness when the caller
needs a snapshot. Ignore command-completion events as change notifications.
The existing IPC opcodes remain unchanged. `approve_tool` (20) takes
`runtime_id, command_id, session_id, turn_id, tool_index` and executes exactly that head
tool. Every tool requires a separate permit. `complete_request` (21) takes
`runtime_id, command_id, session_id, turn_id` and succeeds only after the model stream and
all approved tool results have finished. One `tool_runtime` process stays alive
from the first permit to completion, waiting between commands. Its dispatched
tool workers retain their existing lifetime.

`context_usage` updates after each result. `checkpoint_exact` describes the
provider checkpoint; pending result tokens remain estimates. The provider
checkpoint replaces the earlier baseline when it arrives without discarding
results already collected.

`tests/session_runtime_cli.ts` reads `{runtime_config_path, sessions, workspaces}`
from `tests/session.json`. It registers the batch once, drives sessions in the order
their ready events arrive, and closes the entire batch once. It preserves per-session
registration failures while continuing the ready sessions. Run its existing three-argument
command, then type `approve` and Enter for each waiting tool. To let this test
driver issue permits automatically, set `HH_TEST_AUTO_APPROVE_TOOLS=1` in its
environment. This setting affects the caller; Session still requires every
individual IPC permit.
