# Terminal capability

Independent low-level terminal library. `package/sessions` composes the public
`<terminal>` header, and does not import implementation headers or sources.

```text
lib/terminal/
  include/terminal              public facade (one request/response)
  src/client.cpp                facade implementation
  src/channel.h                 private framed IPC
  src/terminal_pty.h            private PTY resource
  src/pty.cpp                   output buffer and formatting
  src/windows/                  native Windows IPC / ConPTY
  src/linux/                    native Linux IPC / PTY
  executables/terminal_session.cpp
  CMakeLists.txt
```

The standalone `terminal_session` executable belongs to this library, analogous
to `lib/filesystems/executables/edit_file.cpp`. The executable and its private
IPC/PTY implementation have no dependency on Session, sandbox, tool runtime or
Host. Session coordinates permissions and the detached launch via the public
`sandbox` capability, and communicates with the worker through `<terminal>`.

There is **no implicit terminal result timeout, retry, or reconnect policy**.
Session's configured `tool_result_timeout_ms` is the sole tool-result deadline;
`-1` means no deadline. The current Terminal IPC implementation still requires
end-to-end sandbox verification before interactive operation can be considered
complete.

`run` submits its first command inside the detached worker; `write` acknowledges
the PTY input operation, not the command's execution or completion.
`write(stopBefore=true)` sends Ctrl+C (`0x03`) as PTY input before the new
command, without inspecting, terminating or waiting for any process. Ctrl+C
may terminate the shell itself; the tool does not manage that outcome.
`kill` requests
terminal termination and sends its acknowledgement before PTY teardown.
`read` returns buffered output immediately at the native PTY layer; `status`
does not wait for process exit. The IPC transport itself currently uses
synchronous OS reads/writes: a stalled worker or blocked IPC transaction can
still delay a tool result. These guarantees must not be confused.

On Windows, Session reads `runtime.terminal_history_file.path` from
`configs/runtime.toml`. It creates the parent directory and history file if
needed, registers **read_write on that directory only**, and binds the
capability to the detached Terminal worker. The `executable` directory remains
read-only; the regular PowerShell user's AppData history file is untouched.
For PowerShell 7 (`pwsh`), the worker configures PSReadLine's `HistorySavePath`
at startup. In the sandbox, Windows PowerShell 5.1 may be unable to import
PSReadLine, and attempting to configure it through startup `-NoExit -Command`
can leave its child process suspended. For `powershell.exe`, the worker instead
appends each accepted command to the **same Session-authorized repo history
file** directly, without invoking PSReadLine or reading the user's default
history. No global history suppression or user-profile ACL change is made.

## Model-facing tool names

The agent advertises six independent function tools: `TerminalRun`,
`TerminalWrite`, `TerminalRead`, `TerminalStatus`, `TerminalResize`, and
`TerminalKill`. Each schema contains only the parameters for that operation,
with no model-provided `action` field. `TerminalWrite` alone supports
`stopBefore` (runtime default `true`); these function definitions explicitly
set `strict: false` so optional arguments remain optional on Responses APIs.

`package/tool_runtime` maps each function name to the existing native action
before validation and constructs the same `terminal_run` / `terminal_command`
plans as before. Session and the detached worker continue to own one persistent
terminal identified by `terminalId`; no extra native worker or PTY is created
for an operation. Historical DB rows carrying the older combined `Terminal`
function remain renderable by Host/TUI. The older name is no longer advertised
to models or registered in the TypeScript public tool collection.
