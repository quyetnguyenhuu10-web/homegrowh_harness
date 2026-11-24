# G4 Root Rust — Native Session CBOR, real Hub and EventPort bridge

**Date:** 2026-11-24 (Asia/Bangkok)
**Worktree:** `D:/homegrowh_harness/.local/worktrees/root-rust-migration`
**Branch:** `rust-root/rust-backend-target`; **base HEAD:** `cd414b3b2688504745a351319440041def02f8bc`.

## Verified source contracts

Read from the original TypeScript reference (`root-g2-dependencies-c006`) and source-built C++ in the migration tree:

- `lib/session-runtime-v2/src/runtime/hub-transport.ts` — CBOR via cbor-x default, Message Hub CLI binary framing, command/reply correlation, server/client processes, EventPort/CommandPort routing, receipt handling.
- `lib/session-runtime-v2/src/commands.ts` / `commands.contract.ts` — typed Native V2 command tuples and opcodes 1, 2, 8–13, 17–22, monotonic positive UInt64 IDs.
- `lib/session-runtime-v2/src/events.ts` / `events.contract.ts` — exact seven-element EventPort tuple, UInt64, typed references and six-field HHError, command_finished/failed parsing.
- `lib/session-runtime-v2/src/session_api.public.ts` — protocol version 5 ready handshake, optional PID peer validation, registered EventPort, source command events retained in stream while command waiters resolve.
- `package/sessions_v2/executable/runtime/{runtime_event.cpp,runtime.cpp,runtime_request.cpp}` — C++ ready event with process_id, Native CommandPort command handling and command_failed emitted for unregistered Session.
- `src/app_dispatch.public.cpp` — multicall `homegrowth_harness.exe -- session_runtime_v2 <ipc-endpoint>`.

## Real Rust modules written

### `src/native_cbor.rs`

Native CBOR encode/decode without an external runtime or added Cargo dependency; bounded 16 MiB payload, 64 levels, 200,000 items. Handles standard definite CBOR arrays, text-key maps, booleans, null, undefined, Float16/32/64, byte strings, cbor-x Uint8Array tag64, exact UInt64 and negative BigInt, tags2/3 up to 4096-byte magnitude. Typed JSON boundary markers for BigInt, bytes, undefined and negative-zero/nonfinite float preserve values that vanilla JSON cannot express. Rejects unknown/record/shared-reference tags, cycles, duplicate map keys, invalid UTF-8, indefinite CBOR and overflow rather than guessing. Unit tests include fixed cbor-x hex and an actual Node cbor-x encode/decode interop roundtrip; the original Node package was verified present.

### `src/native_session.rs`

Typed `SessionCommand` for 14 actual opcodes with grouped registration config validation, positive monotonic-capable command IDs and exact UInt64 tagged wire values. `parse_event` validates the original seven-element EventPort tuple, typed references, HHError nested data/causes, ready protocol 5, command result/failed state, exit code and cancel requirements. `NativeEvent::to_runtime_value` provides the validated Root Store projection boundary. No Native terminal close is inferred from a plain event, provider completion or transport EOF.

### `src/native_bridge.rs`

Real `NativeHubEndpoint` opens isolated UUID-named Message Hub C++ server and client executables, registers one EventPort address, and exchanges opaque CBOR via stdin/stdout IPC `NativeHubProcess`. Supports multicall or sibling executables, transport receipt distinctions, bounded receive timeouts and memory-capped receipt cache; failures/uncertainty do not grant Native completion. An opt-in integration test directly launched the source-built C++ `homegrowth_harness.exe`, used its actual Message Hub broker and verified original CBOR bytes delivered to the registered EventPort. Only the test-owned UUID CLI children were stopped.

### `src/native_runtime.rs`

Actual Root-owned Native Session V2 child process; spawns the source-built C++ multicall executable with its private pipe endpoint, decodes CBOR ready EventPort, verifies protocol version 5 and child PID, and retains stderr tail. `send_command` sends validated Rust commands through CBOR/Message Hub with strictly increasing command IDs; it returns only the Hub transport message ID. `next_event` parses typed Native EventPort frames. `execute_command` correlates actual `command_finished`/`command_failed` EventPort frames by UInt64 command ID while retaining ALL original events in a bounded FIFO for the dispatcher owner (8192 events / 32 MiB). A failure retains the original six-field HHError; fatal runtime events fail closed. `observed_process_exit` and `force_terminate_owned` are process observations / force termination, **not** authorized Native close proofs.

**Actual Native Session smoke:** From the real source-built C++ executable, Rust opened a Native V2 process, received and parsed ready version 5 with matching child PID, sent actual CBOR `request_status` opcode10 with id1 before registration (intentionally invalid), received the original `command_failed` and retained its HHError plus EventPort frame for the dispatcher. No provider/model work was initiated, and only the test-owned runtime process was force-terminated. This verifies binary roundtrip + real Native process startup and event correlation, not a complete Send.

### Additional integration

- `src/lib.rs` now exports `native_bridge`, `native_cbor`, `native_session`, `native_runtime`.
- Existing `native_ipc.rs`, protocol projection, staging, journal and EventStore were reused; the current slice introduced **no new Cargo dependencies** and changed no TypeScript or C++ source.

## Final Windows evidence

Working directory: `backend/rust/root-backend`.

| Execution | Result |
| --- | --- |
| `cargo fmt --check` | PASS / exit 0 |
| `HH_G4_NATIVE_EXE=<source-built homegrowth_harness.exe>; cargo test --quiet` | **PASS, 132/132 tests** (126 library, 1 Node journal fixture, 5 Message Hub integration); both opt-in *real C++* smoke tests ran |
| `cargo clippy --all-targets -- -D warnings` | PASS / exit 0 |
| `cargo build --bin hh-root-transport-g4` | PASS / exit 0 |

One initial `native_cbor.rs` test fixture had a Rust slice type error; corrected before the final test run. Clippy identified four style simplifications in `native_session.rs`; corrected and final lint passed. No G2/G3 frozen tests or existing Native stress test were run.

The source-built Native executable was `D:/homegrowh_harness/.local/worktrees/root-rust-migration/executable/homegrowth_harness.exe`, size 24,140,800 bytes, SHA-256 `75D6EDC202C2D85A91577E7991D01215AFD884A60CA3A2FC2647E1FC025E01BB`. A post-smoke read-only process check returned **zero** running processes from that exact worktree executable. Unrelated running Native processes were not stopped.

### Observed final SHA-256

| File | SHA-256 |
| --- | --- |
| `src/native_bridge.rs` | `4D0049B13469EDE02C058DD9C98AFF6A8214D4391B3167FD42AE3AF5256AC72C` |
| `src/native_cbor.rs` | `71A1B3C222C586C617D3C5691FC72F85361CDE5C8E9244C73024A056AEF56A71` |
| `src/native_session.rs` | `A38899D6402BFB3B62F2D91D6BD19F9964E827E418940143E56D9C47ECF38868` |
| `src/native_runtime.rs` | `3409E4F5780B00DDA9A1D8E7F0751FBE075CD012C62A5653A7A5F8133C4A0B9C` |
| `src/lib.rs` | `B9183FA41417EC27C39868A658B457A8923238DD91D85824DD42E6D92DC20121` |
| `target/debug/hh-root-transport-g4.exe` | `737BD5B74ACBBCEDA2C75503F4A81EF3548BB0EAC32242AD52D95986571F715B` |

## Explicit outstanding work / authority boundaries

1. Rust has **not yet successfully registered a fully configured Native Session** with model/provider credentials, conversation history, tool executor IPC or valid ToolPort lifecycle. The command_failed smoke is deliberately pre-registration.
2. Rust NativeEvent → protocol projection → durable portable journal → dispatcher SQLite flush/checkpoint is **not wired as a continuous production event pipeline** yet. The separate library pieces exist and are verified, but there is no fake dispatch ACK.
3. Actual Native terminal closure, exhaustive shutdown/termination observation, dispatcher final flush acknowledgment and legitimate `seal_send` persistence remain **unimplemented**. A Hub receipt, command_finished, runtime ready or forced child process termination cannot satisfy them.
4. CBOR map/graph extensions not understood by this bounded subset remain fail-closed rather than silently converting. Full original cbor-x behavior and all edge-case JSON/BigInt parity are not yet claimed.
5. `/v1/session/send` and other ownerless Native routes remain 503. The Rust Windows transport executable is still a partial backend; G4 overall, G5 differential verification and G6 cutover are pending.

Only `backend/rust/root-backend/**` was modified. Frozen G2/G3 verifiers, TypeScript Root, original C++ source, cutover and deployment were not touched. `backend/rust/` and previous `backend/migration/` remain untracked; no `git reset` or `git clean` was performed.
