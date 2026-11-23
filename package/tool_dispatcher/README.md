# Native tool dispatcher (Windows)

`tool_dispatcher` is a resident JSONL worker with two launch forms:

* `Debug/tool_dispatcher.exe` (standalone diagnostics)
* `homegrowth_harness.exe -- tool_dispatcher` (installed multicall process)

The parent Session provides the **trusted** policy snapshot and the exact
`tool_definitions` array in the first `init` packet. This package loads
`runtimev2.toml`, applies the supplied workspace permissions, and constructs
its own native `ToolCallHandler` with `publish_results=false`. All native
executor sources are compiled into `tool_dispatcher_native`; neither its
standalone executable nor multicall entrypoint links or imports Session code.
It rejects execute calls whose `function.name` was not advertised by `init`.
This is an admission check at the process boundary; provider canonicalization,
MCP route verification, tool-group composition and approval belong to Session.

## JSONL protocol (version 1)

Send one JSON object per UTF-8 line on stdin. Every response is a complete
JSON object on one flushed stdout line. The first request is:

```json
{"version":1,"operation":"init","workspace_path":"D:/project","runtime_path":"D:/project/configs/runtimev2.toml","network_access":"none","workspace_read_only":false,"host_loopback":false,"write_paths":[],"filesystem_permissions":[],"tool_definitions":[],"tool_result_timeout_ms":30000,"terminal_owner_id":"","conversation_id":"","terminal_delta_endpoint":"","terminal_delta_address":""}
```

The response is `{"version":1,"operation":"ready","error":null}`. Errors
in this or any other request use the exact six fields `source, operation, type,
message, data[], causes[]`. A failed init leaves the worker uninitialized.

Terminal log storage is **not supplied over JSONL or Message Hub IPC**. The
resident Terminal Runtime resolves `chat-workspace.toml` from the trusted
`runtime_path` parent directory (normally `configs/chat-workspace.toml`)
for every terminal operation. The configuration must contain:

```toml
[storage]
workspace_db_directory = "D:/hhdatabase1-workspace"
```

The selected `terminal_owner_id` (matching the daemon's trusted
`owner_id` / conversation ID) must correspond to an **existing, real**
`workspace_db_directory/<owner_id>` directory. Owner IDs cannot contain path
separators or traversal components; the configured root must be absolute,
and neither the root's ancestors nor the owner's directory may be a symlink
or other Windows reparse point. Terminal logs are written exclusively to
`workspace_db_directory/<owner_id>/terminal_logs/<terminalId>/terminal.log`.
A missing or invalid storage config fails closed; it never falls back to the
flat Root conversation DB. Once a resident owner is initialized, changing
the configured directory causes an ownership error instead of redirecting
existing terminal logs. Explicit `terminal_shutdown` always uses the
already-pinned owner registry and can still terminate the native workers if
the storage configuration was removed or changed. Legacy init or daemon fields
`conversation_db_path` and `terminal_log_directory` are rejected.

* `{"version":1,"id":"request-id","operation":"execute","call":{"type":"function","id":"original-call-id","function":{"name":"AdvertisedTool","arguments":"{}"}},"trusted_unsandboxed":false}` responds with `{"version":1,"id":"request-id","result":{"tool_call":{...},"result_message":{...}},"error":null}`. The model tool-call ID is never replaced by the transport correlation ID.
* `{"version":1,"id":"request-id","operation":"mcp","request":{"method":"list","conversation_id":"..."},"mcp_endpoint":"...","mcp_address":"...","timeout_ms":30000}` responds with `result:{"value":...,"error":null}` on MCP success or `result:{"value":null,"error":{six-field HHError}}` when the remote MCP Hub fails. The outer error reports protocol or local broker failures.
* `{"version":1,"id":"request-id","operation":"reconfigure","network_access":"none","workspace_read_only":false,"host_loopback":false,"write_paths":[],"filesystem_permissions":[],"tool_definitions":[]}` updates the executor policy in place through `reconfigure_tool_executor`. A successful response is `{"version":1,"id":"request-id","operation":"reconfigured","error":null}`. The existing Terminal and Computer Use resident owners stay alive, and the broker updates its admitted tool names after successful reconfiguration. Errors are returned as a six-field `error` with the matching request ID. No new process or `ToolExecutor` is created.
* `{"version":1,"operation":"finish"}` calls `ToolCallHandler::finish_worker()` and responds with `operation:"finished"`. This closes the ordinary Tool Runtime worker but preserves resident Terminal and Computer Use state.
* `{"version":1,"operation":"close"}` destroys the handler and responds with `operation:"closed"`, then exits. EOF also destroys it.

`finish` and `close` may carry a nonempty string `id`; their acknowledgments echo
that ID for correlation by the Session client's asynchronous response reader.

Policy updates require all six fields, including the full replacement
`tool_definitions` and filesystem grants. The broker validates the packet
before updating its in-process native executor and commits its local name list
only on success.

The Terminal broker emits events independently of a request's response. The
dispatcher writes `{"version":1,"operation":"event","event":{"package":"tool_dispatcher","level":"info","type":"terminal_exited","references":[],"data":{...}}}` with the real event payload. The parent must demultiplex these packets and re-emit the events through its EventPort, preserving event type, source, level and data; event sequence/timestamp are newly allocated by the parent EventPort. The broker does not emit duplicate tool_call/tool_result pairs.

## Current boundaries

The package owns copies of the original native ToolCallHandler, ToolWorker,
ComputerResident, TerminalBroker, TerminalRegistry/TerminalProcess, sandbox
process-request, runtime policy loader and MCP exchange implementation. It
links only native infrastructure libraries (`event_port`, `account_sandbox`,
`message_hub`, `terminal`, `tomlplusplus`, `secrets`, and JSON). The input loop handles execute
and MCP requests sequentially, while terminal lifecycle event callbacks can
emit concurrently. There is no JSONL command to cancel an already-running
execute/MCP request. Cancellation or forced process termination remains with
the Session process owner. The MCP request opens its own Message Hub client;
the dispatcher does not own MCP catalog admission, account credentials or
provider tokens.
