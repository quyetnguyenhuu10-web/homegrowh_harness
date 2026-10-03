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
| `register_session`, `declare_request`, `start_request`, `request_status`, `approve_tool`, `complete_request`, `close` | `{ command_id, state, result }`                               |
| `open_runtime`                                                                                                                | `{ runtime_id }`                                              |
| `send`                                                                                                                        | `null`                                                        |
| `receive`                                                                                                                     | Parsed RuntimeEvent, or `null` at EOF                         |
| `close_runtime`                                                                                                               | `{ code, signal }` describing the observed process exit       |
| `parse_event`                                                                                                                 | Parsed RuntimeEvent                                           |
| `stream_event`                                                                                                                | Original seven-element EventPort wire event, or `null` at EOF |
| `stream_error`                                                                                                                | Original HHError from an error event, or `null` at EOF        |
| `get_error`                                                                                                                   | A direct `HHError[]` array of queued API failures             |

`open_runtime` nhận `settings_path` trỏ tới file runtime riêng
(`configs/runtime.toml`) và đọc `runtime.session_runtime_executable.path`;
caller không truyền executable trực tiếp. `set_credential` và SessionConfig dùng
cùng file runtime này; `configs/settings.toml` chứa cấu hình model/app.

SessionConfig giữ tên `refresh_workspace` và nhận `SandboxRegistryMode`, chỉ có
hai string `"refresh"` và `"reconcile"`. `configs/runtime.toml` giữ trường
`[runtime].refresh` và nhận cùng hai string. Boolean cũ, `"reuse"`, trường bị
thiếu và giá trị khác đều trả HHError. Command builder và config loader giữ
field/value trong `data`; manifest validation giữ `schema_errors` của loader.
CLI mặc định `refresh_workspace` là `"reconcile"` khi bỏ qua trường tùy chọn.

`refresh` áp dụng trực tiếp quyền native trên cây được yêu cầu. `reconcile`
kiểm tra từng mục bằng native OS, giữ nguyên mục đã đúng và sửa mục lệch hoặc
thiếu; lỗi native giữ path, API, code và cause tree. Sandbox không đọc/ghi
registry state, journal, pending hay file lock trên đĩa. Linux áp dụng Landlock
cho từng child. Những worker sau worker đầu dùng `reconcile` theo policy Session.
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

Event and error streams are independent. Reading `stream_error` leaves the
original event available to `stream_event`/`receive`, including its lifecycle
metadata. Terminal command failures fail their corresponding command waiter
with the original HHError. Fatal runtime/protocol events fail all command
waiters; parser, IPC, and native process failures also finish pending stream
consumers with Result errors. Late process error listeners remain active until
the process closes.

Shutdown gathers transport, process, reader, and listener failures. If the OS
refuses destruction or process termination, the failed close returns promptly
and retains the runtime entry so cleanup can be retried. All successfully
released runtimes are removed from the registry.

Run `npm run typecheck` and `npm test` in this directory. Tests include validation,
cause preservation, process and stream lifecycle failures, the existing plugin
loader's schema checks, and a mock Node child process communicating over IPC.
Tests using native executables are opt-in: after rebuilding the runtime and loop
executables, set `HH_SESSION_RUNTIME_INTEGRATION=1` and run `npm test`.

Version 3.0.0 keeps the streaming Session flow and changes registry modes to
strings. The native Session runtime reports protocol version 3. `open_runtime`
waits for that exact ready handshake before returning an id; other versions,
missing versions and malformed handshakes return HHError and clean up startup.
The original ready event remains available through `receive`/`stream_event`.
The tool runtime stream protocol remains version 1. The C++ `loop()` driver uses this same flow and
issues a separate API permit for each tool automatically.

Streaming requests use `declare_request`, then `start_request` (API 18), which
returns `{turn_id}` immediately. Keep a `stream_event` reader active: it blocks
until an event arrives. Session events `tool_ready`, `request_finished`, and
`request_failed` wake the caller without status polling. `request_failed`
carries `{turn_id, error}` with the original six-field error and cause tree.
`request_status` (19) reads the current head and its readiness when the caller
needs a snapshot. Ignore command-completion events as change notifications.
The existing IPC opcodes remain unchanged. `approve_tool` (20) takes
`runtime_id, command_id, turn_id, tool_index` and executes exactly that head
tool. Every tool requires a separate permit. `complete_request` (21) takes
`runtime_id, command_id, turn_id` and succeeds only after the model stream and
all approved tool results have finished. One `tool_runtime` process stays alive
from the first permit to completion, waiting between commands. Its dispatched
tool workers retain their existing lifetime.

`context_usage` updates after each result. `checkpoint_exact` describes the
provider checkpoint; pending result tokens remain estimates. The provider
checkpoint replaces the earlier baseline when it arrives without discarding
results already collected.

`tests/session_runtime_cli.ts` uses this flow. Run its existing three-argument
command, then type `approve` and Enter for each waiting tool. To let this test
driver issue permits automatically, set `HH_TEST_AUTO_APPROVE_TOOLS=1` in its
environment. This setting affects the caller; Session still requires every
individual IPC permit.
