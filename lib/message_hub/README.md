# Message Hub — binary-only IPC

Addressed IPC over Windows Named Pipes or Linux Unix Domain Sockets. This
library does not depend on any other Homegrowh Harness library, and it does
not parse, encode or interpret its callers' payloads.

## Ownership and API

- `Server(Config)` starts the listener, delivery workers, per-address queues
  and ACK timeout handling. `stop()` joins its owned threads.
- `Client::connect(endpoint)`, `register_address(address)`,
  `send(address, std::span<const uint8_t>, reply_address?)`,
  `receive(handle, timeout_ms)`, `unregister(handle)` and `close()`
  are the public client operations.
- Public payload and `Message::payload` are opaque bytes
  (`std::span<const uint8_t>` input, `std::vector<uint8_t>` output).
  The caller may put CBOR, terminal bytes or any other binary format inside
  without involving the Message Hub codec.
- Each address has exactly one owner/connection and a stable delivery worker.
  Receipts (`accepted`, `delivered`, `unconfirmed`, `failed`) only describe
  transport state; `delivered` does not mean business-operation completion.
- ACK and receipts are not themselves acknowledged. No hidden retry,
  reconnect, persistent storage or application workflow.

## TypeScript bridge entry

Local Bun/bundler consumers use `@hh/message-hub/channel` for `HubChannel` and
`HubMessage`; the entry re-exports the existing bridge, without another wrapper.
The caller still supplies executable/endpoint and owns `close()`. This source-TS
entry does not promise vanilla Node can execute uncompiled parameter properties.
Native transport declarations are paired beside their Windows/Linux implementations
in `src/<platform>/transport_*.h/.cpp`; Public selects those headers directly.

## Binary frame protocol v1

Both native IPC and the resident executable's stdin/stdout use the same
length-prefixed framing. No JSON, JSONL, Base64, or UTF-8 interpretation of
message payloads occurs at this boundary.

```text
uint32_le body_size          // 1..16 MiB
uint8     version            // 1
uint8     kind               // 1 command, 2 result, 3 data, 4 receipt, 5 ready
uint8     operation          // 0 none, 1 register, 2 send, 3 unregister,
                            // 4 ACK, 5 receive, 6 close
uint8     ok                 // 0 failure, 1 success
uint64_le request_id         // correlated across asynchronous stdout results
bytes     address            // uint32_le length + UTF-8 string bytes
bytes     handle             // uint32_le length + UTF-8 string bytes
bytes     reply_address      // uint32_le length + UTF-8 string bytes
bytes     message_id         // uint32_le length + UTF-8 string bytes
bytes     status             // uint32_le length + UTF-8 string bytes
int64_le  timeout_ms         // -1 = infinite
uint32_le workers            // server ready frame
bytes     payload            // uint32_le length + opaque bytes
uint8     has_error          // 0 or 1
Error     error              // only when has_error = 1; see below
```

Structured Error preserves the six-field Homegrowh contract: four
length-prefixed strings `source/operation/type/message`, a LE32 count of
arbitrary typed `data[]` values, then a LE32 count of nested `causes[]`
recursively encoded the same way. Each data value starts with an 8-bit tag:

| Tag | Value |
| --- | --- |
| 0 | null |
| 1 | length-prefixed UTF-8 string |
| 2 | signed LE64 integer |
| 3 | 8-bit boolean (0/1) |
| 4 | IEEE-754 binary64, little-endian |
| 5 | length-prefixed opaque bytes |
| 6 | LE32 count followed by array elements |
| 7 | LE32 count followed by UTF-8 keys and object values |

Encoding limits nested causes to depth 16, values to depth 32, and container
element counts. The error schema remains open to arbitrary nested arrays,
objects and scalar values without involving a JSON parser.
All framing integers are little-endian. A missing or malformed field is a
`protocol_error`; native transport errors retain their native code in the
diagnostic data.

The byte layout above is shared by C++ native IPC and both executable roles.
`src/wire_frame.shared_leaf.{h,cpp}` owns that one codec. Individual
Windows/Linux transport leaves handle byte I/O only.

## Resident executable

```powershell
homegrowth_harness.exe -- message_hub_server '\\.\pipe\hh_hub' 4
homegrowth_harness.exe -- message_hub_client '\\.\pipe\hh_hub'
```

Server and Client each write a binary `ready` frame at startup, including
a complete Error on startup failure. The client then accepts `command`
frames on stdin. Its output contains:

| Command | Success output |
| --- | --- |
| register | kind=result, handle + address |
| send | kind=result, message_id |
| receive | kind=data + opaque payload, or kind=receipt + status, correlated by request_id |
| unregister | kind=result, success |
| close | kind=result, success, then process exit |

One asynchronous `receive` may be outstanding; duplicate pending receives
return `state_error`. Responses may be out of request order. On failure,
the client emits kind=result, ok=0, with an Error.

The global multicall `--stdin` *launcher* still accepts an optional JSON
bootstrap header for all roles; this is **not** part of Message Hub.
Use direct `-- message_hub_client <endpoint>` to keep its entire stdin/stdout
interface binary.

## Build and verification

```powershell
cmake -S lib/message_hub -B build/message-hub-isolated
cmake --build build/message-hub-isolated --config Debug
ctest --test-dir build/message-hub-isolated -C Debug --output-on-failure
```

Owner tests cover arbitrary binary bytes (including invalid UTF-8), address
registration, ordered delivery, ACK receipts, timeout, error paths and process
cleanup. Windows multicall builds link both `message_hub_server` and
`message_hub_client` entrypoints without writing over the production binary.

Session V2, Host and resident Terminal now use Message Hub. The former
standalone IPC and IPC client libraries have been retired; the Terminal
library's own PTY transport is separate and remains in use.
