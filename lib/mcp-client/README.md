# Independent MCP Client (C++20)

This is a **transport-capable C++ library**, not an MCP plugin, agent, Host
service, or Message Hub worker. It owns one external connection per
`mcp_client::Connection`, has no global state, and does not link to any other
Homegrowh library. The caller (later: a process owner composed outside
`lib/`) owns its lifetime and IPC address.

## Public contract

- `parse_server_config(id, entry)`: read one common `mcpServers` entry,
  without guessing credentials or silently rewriting its transport.
- `load_server_configs(path)`: read a TOML file's `[mcpServers]` table,
  convert and validate every entry atomically; it does not open connections.
- `connect_from_toml(path, id)`: open exactly one named server from that TOML
  file using the existing `Connection` object; no background manager.
- `connect(config)`: start a stdio child, prepare Streamable HTTP, or open
  an explicitly configured legacy SSE transport. It does not perform an
  MCP handshake or retry.
- `initialize(id, name, version)`: explicitly perform the 2024-11-05 or 2025-11-25
  initialize/initialized exchange. Fails if the server replies with the
  wrong version or malformed capabilities.
- `discover(id, name, version)`: explicitly request 2026-07-28
  `server/discover` with the mandatory request `_meta`; no fallback.
- `initialized()`: tells whether either explicit operation completed.
- `send(jsonrpc_message)`: write an entire JSON-RPC 2.0 message. HTTP POST
  handles `application/json`, `text/event-stream` and HTTP 202.
- `receive()`: return the next JSON-RPC message, whether notification,
  server-initiated request (legacy), or correlated response.
- `request_with_mrtr(initial_jsonrpc_request, answer_input, next_request_id,
  max_rounds = 8)`: execute caller-directed 2026-07-28 multi-round-trip
  requests. `answer_input(key, input_request)` supplies authorized input
  responses; `next_request_id(old_id, round)` allocates new IDs. No input is
  answered or request retried without the caller's explicit choice.
- `subscribe_http_notifications(last_event_id = {})`: explicitly open the
  2025-11-25 Streamable HTTP standalone GET/SSE notification stream **after**
  initialization, retaining its negotiated `Mcp-Session-Id`. Use
  `receive()` to consume unsolicited messages, and
  `unsubscribe_http_notifications()` to close it.
- `subscription_last_event_id()`: read the active 2024 legacy or 2025
  Streamable HTTP SSE cursor. The caller chooses any reconnect;
  2026-07-28 does not allow legacy GET subscriptions or resumption.
- `disconnect()`: close the owned connection; for stdio, stop the child.

Server ID, JSON-RPC request ID, and the *legacy* HTTP MCP session ID are
distinct identities. A duplicate outstanding request ID is rejected. A
response for an unknown ID is reported as a protocol error. Transport errors
are preserved in `Error.causes[]` with the six-field HHError schema.
`Result<void>` uses the same mutually exclusive optional value/error branches
as the other C++ Result types. `mcp_client::Error` has strict six-field
JSON serialization/deserialization with nested `causes[]` preserved.
Native failures retain the operating-system API, `category` and `code` in
`data[]`; HTTP failures retain the original `status_code`, `status_line`,
`content_type` and response `body`. JSON-RPC `error` responses received from
a server remain MCP protocol messages until the caller interprets them; they
are not silently relabeled as internal HHErrors.

The public API is intentionally transport-neutral. Streamable HTTP `send()`
currently consumes each POST's complete response and queues decoded JSON or
finite SSE messages for `receive()`. A `type = "sse"` connection is an
**explicit legacy transport** with its separate server-sent-event subscription
and server-advertised POST endpoint. The HTTP POST path itself remains a
synchronous exchange; it does not create a background subscription.
For Streamable HTTP 2025-11-25, the independent GET stream can be started
explicitly using `subscribe_http_notifications()`. A server rejecting
that GET (for example HTTP 405) reports an error without changing the POST
transport. Legacy `type = "sse"` keeps a GET stream active while each JSON-RPC
request is POSTed to its same-origin, server-announced endpoint.

## Server configuration

For direct TOML connections (without Host or Message Hub), create an `mcp.toml`:

```toml
[mcpServers.codebase-memory-mcp]
type = "stdio"
command = "codebase-memory-mcp"
args = []
cwd = "D:/codebase-memory-mcp"
protocol_version = "2025-11-25"
timeout_ms = 30000

[mcpServers.remote]
type = "http"
url = "https://example.com/mcp"
protocol_version = "2026-07-28"

[mcpServers.legacy]
type = "sse"
url = "https://legacy.example.com/sse"
protocol_version = "2024-11-05"

[mcpServers.custom-tunnel]
type = "http"
tunnel_id = "vendor-connection-123"
tunnel_url_template = "https://mcp.vendor.example/connect/{tunnel_id}"
protocol_version = "2025-11-25"
```

The TOML shape mirrors the common JSON `mcpServers` map:

```json
{
  "mcpServers": {
    "files": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:/Projects"]
    },
    "remote": {
      "type": "http",
      "url": "https://example.com/mcp"
    }
  }
}
```

Recognized transport keys are `type`, `command`, `args`, `cwd`, `env`,
`url`, `headers`, `tunnel_id`, `tunnel_url_template`; direct transport
can be inferred from exactly one of `command` or `url`. `http` also accepts
`streamable-http` and `streamable_http` aliases. `type = "sse"` explicitly
selects the legacy SSE transport and requires `protocol_version = "2024-11-05"`;
it rejects modern protocol versions. The `2024-11-05` protocol is not accepted for
stdio or Streamable HTTP.

### Provider-independent tunnel endpoint

A tunnel is not a distinct MCP transport. Supply an opaque `tunnel_id` and
the actual provider-supplied HTTPS MCP endpoint in `tunnel_url_template`.
The template must contain exactly one `{tunnel_id}` placeholder in its path.
The MCP client replaces that placeholder and uses ordinary Streamable HTTP:

```text
https://mcp.vendor.example/connect/{tunnel_id}
```

The client neither forces an OpenAI-specific ID format nor guesses a fixed URL
suffix. IDs are case-sensitive and use safe unescaped path characters
(letters, digits, `_`, `-`, `.`). A tunnel entry cannot also declare
`url` or `command`. HTTP headers remain caller-supplied.

Previously stored entries containing `hosted_tunnel_base_url` remain readable
through a **legacy OpenAI compatibility** path and retain their original
`/v1/mcp/<tunnel_id>` URL derivation. New MCP entries are created with
`tunnel_url_template` and are not tied to that legacy path.

This is the endpoint contacted by an MCP *client*, not the tunnel control
plane. A tunnel ID alone cannot be used to infer its network address.

Homegrowh-only connection options may be passed as
`protocol_version: "2025-11-25" | "2026-07-28"` (defaults to 2025) and
`timeout_ms`. They are not MCP-defined configuration-file fields and
should be kept separate by integrations that export configurations to
other clients.

Only caller-supplied `env` or `headers` are used. Credentials are **not**
read from files or stored; the owning application supplies them after its
own secure credential lookup. HTTP uses libcurl's default TLS certificate
verification and does not follow redirects.

On Windows, `stdio` starts native executables with `CreateProcessW`.
Common `.cmd` / `.bat` launchers (including `npx.cmd`) are resolved on
PATH and executed through the OS `cmd.exe` with shell metacharacters
rejected from arguments. No arbitrary text is handed directly to a shell.
Child stdout is exclusively JSON-RPC; diagnostic output belongs on stderr.

## Protocol versions / lifecycle

This library supplies transport and **explicit** 2025 handshake and 2026
discovery operations, **not automatic negotiation policy**. The caller
chooses `initialize` or `discover` based on its explicit configured
`protocol_version`. No implicit fallback or hidden retry is performed.
For modern HTTP it
generates `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` headers;
the caller supplies the required JSON-RPC `_meta`. For legacy HTTP it
retains the server-provided `Mcp-Session-Id` on subsequent POST requests.
HTTP SSE versus JSON response is selected from the server's
`Content-Type`, **not** from a second configuration transport.

The library does not implement OAuth discovery/refresh, implicit MRTR input
handling, an app-level IPC daemon, or an implicit HTTP SSE subscription.
Legacy SSE subscriptions and MRTR exchanges run only when their corresponding
transport or public operation is explicitly selected.

## Calling example

```cpp
#include <mcp_client>

mcp_client::Connection connection;
auto config = mcp_client::parse_server_config(
    "remote", {{"type", "http"}, {"url", "https://example.com/mcp"}});
if (!config) { /* propagate *config.error */ }
auto opened = connection.connect(*config.value);
if (!opened) { /* propagate *opened.error */ }
auto sent = connection.send({
    {"jsonrpc", "2.0"}, {"id", 1}, {"method", "initialize"},
    {"params", {{"protocolVersion", "2025-11-25"},
                {"capabilities", nlohmann::json::object()},
                {"clientInfo", {{"name", "homegrowh"}, {"version", "1"}}}}}
});
if (!sent) { /* propagate *sent.error */ }
auto received = connection.receive();
if (!received) { /* propagate *received.error */ }
// Process the initialization response, then explicitly send initialized.
auto closed = connection.disconnect();
```

## Build / test

Root CMake composes this independent target; the library links only the
third-party `nlohmann_json`, `CURL::libcurl` and `tomlplusplus`.

```powershell
cmake --build build --config Debug --target mcp_client_test mcp_client_fixture mcp_client_config_smoke
ctest --test-dir build -C Debug -R '^mcp_client_integration$' --output-on-failure
./Debug/mcp_client_config_smoke.exe ./lib/mcp-client/examples/codebase-memory.toml codebase-memory-mcp
```

The last command is an explicit opt-in against a real installed MCP server.
It takes only the TOML path and server ID, opens the connection, performs the
version-specific MCP readiness operation, requests `tools/list`, and exits.
It is a test caller, not an IPC daemon.

Automated tests exercise real Windows child pipes, a real `.cmd` launcher, HTTP
JSON / HTTP SSE / HTTP 202, version-specific headers, legacy session IDs,
correlation, ownership, tunnel URL and ID validation, explicit 2024 legacy SSE
GET/POST and 2025 GET subscriptions, multi-round MRTR, and native error propagation.
