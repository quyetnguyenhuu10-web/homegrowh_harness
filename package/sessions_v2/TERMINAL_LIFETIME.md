# Independent native terminal lifetime (Windows)

## Owner boundaries

1. `session_runtime_v2.exe` owns **only** an ephemeral `TerminalBroker` client.
   It may close/cancel/restart without stopping any terminal.
2. `terminal_runtime_v2.exe` is a separate, resident native process, one per
   trusted conversation owner ID. Its `TerminalRegistry` owns PTY worker threads,
   per-command output log files, process handles and sandbox leases.
3. Each ConPTY/shell is launched through the existing
   `account_sandbox::run_native` path. The sandbox policy and network policy
   are frozen at terminal creation; a later Session cannot upgrade a running
   PTY's permissions.
4. The Host owns conversation identity; the model only supplies tool arguments.
   Owner ID is **never** accepted from a model-controlled plan.

## Protocol and persistence

`TerminalBroker` connects over the stable Windows named pipe
`hh-terminal-v2-<conversation-owner-id>`. If absent, it starts the deployed
`terminal_runtime_v2.exe` in a detached process. Named startup mutex serializes
concurrent starts. If launched from a Windows Job, the daemon must break away,
otherwise startup fails rather than silently inheriting Host shutdown.

Each connection sends one CBOR request with:
`{version,owner_id,workspace,runtime_path,timeout_ms,network,plan}`.
The daemon validates the immutable workspace/runtime policy for its owner and
returns `{ok,value,error}`; full HHError causes survive the IPC boundary.
An abandoned IPC client does not stop the runtime.

The first `terminal_list` from Host returns an empty list without claiming the
registry. Only `terminal_run` initializes its workspace/policy snapshot and
operation timeout. Subsequent connections must match the canonical workspace,
runtime config path, tool-runtime executable, and read/execute roots.
`timeout_ms` is an operational limit, **not** an ownership or sandbox policy:
it is not included in ownership checks. A policy rejection includes one
`{field:"..."}` record per mismatched security field in HHError.data.
The original timeout of the first TerminalRun remains in effect for native
operations owned by that registry until the owner explicitly shuts down.

Host reads `runtime.tool_result_timeout_ms` from the same runtimev2.toml
used by Session V2, with `-1` represented as `UINT32_MAX`. It must never
invent an unrelated 10-second terminal-owner timeout.

The daemon **does not exit** when a Session closes, when the Host process exits
normally or when a client disconnects. It stops only on explicit
`terminal_shutdown` for that owner or OS termination. Shutdown joins the
sandbox workers and releases their native leases before acknowledging.
The CLI V2 UI is connected through an independent TerminalBridge.

## Scope and caveats

- The model-facing native Terminal tool connects to this resident owner.
  Each command is appended to a file under the trusted conversation DB path.
  `TerminalManager` lists metadata; model reads output with `read`.
- The UI receives **live bytes**, without replay, through a distinct named
  pipe `hh-terminal-v2-<owner>-events`. Clients send
  `{version:1, operation:"subscribe", owner_id}` in CBOR, then receive
  `{kind:"connected"}`, `{kind:"output",terminalId,bytes}` and heartbeats.
- The TerminalRequestBuffer is separate from Send. Host routes
  `terminal_command/action=input/bytes=[0..255]` to raw PTY stdin, and
  `action=resize` changes the same ConPTY's dimensions.
- A 2 MiB *transient* IPC queue prevents a disconnected or slow UI from
  stalling ConPTY. Overflow is reported explicitly, not silently truncated.
- Terminal output is never inserted into conversation.db. Command logs live
  in `<conversation_db_path>/terminal_logs/<terminalId>/`. TerminalKill removes
  that terminal's complete directory after process termination.
- The service's IPC trust boundary is the Windows user plus the trusted
  conversation owner identifier. Do not expose this pipe to an untrusted user
  session without explicit ACL and authentication review.
- A fresh terminal screen after UI reconnect is intentional: no replay or UI
  scrollback persistence is promised. Command logs are independently readable.
- The Host has not yet connected the explicit owner shutdown contract to
  conversation deletion. Closing the Host must **never** issue shutdown.

## Validation

Build:

```powershell
cmake --build build --config Release --target session_runtime_v2 sessions_v2_terminal_resident_probe
```

The test probe (`executable/sessions_v2_terminal_resident_probe.exe`) can be
run in separate client processes with `list`, `start`, `status`, `manager`, `kill`,
and `cleanup` (test-only invocation of graceful `terminal_shutdown`). Use a unique fixture owner ID and
a disposable workspace. Never use `cleanup` against a user's active
conversation owner.
