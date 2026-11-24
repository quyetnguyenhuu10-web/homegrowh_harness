# G4 Tool broker and Native approvals

## Implementation

- New tool_broker.rs: per-Send actor forwarding original Native JSON packets
  through the Root tool_request event contract; authenticated HTTP-side
  result/progress handlers with exact conversation, Send, turn, index and
  call identity; independent Native reply and HTTP request IDs.
- Bounded pending transport and progress state. Each issued call ID and
  turn/index slot is fenced for the Send. Duplicate progress is accepted
  only for an identical prefix; final response must preserve that prefix
  and only its unseen suffix goes to Native. Root never emits tool_result.
- ToolBrokerRoutes: multi-Send route ownership, admission fence and removal
  of the exact stopped actor. Shared bounded result ledger supports identical
  final HTTP replay even after route retirement; changed or cross-owner
  replay fails. This owns local IPC, not the Chat executor lease.
- tool_port.rs: original nonterminal progress packets and bounded send
  deadline. Ambiguous I/O stops the private port, not the Native Session
  or Chat-owned executor.
- request_lifecycle.rs: opcode 11 and opcode 19 checked against original
  ready status and exact calls; batch excludes known special management
  and permission lanes. Opcode 13 sequential cancellation implemented.

## Native evidence

real_native_tool_broker_single_and_batch: real C++ Native with loopback
HTTP/SSE provider and synthetic Chat executor fixture. First Request
contains three tool calls; one approved singly, two approved as a batch.
Then a second Request returns normal text. Both progress and final
acknowledgment are deliberately repeated. Exactly 3 Native tool_result
rows and 3 fixture_progress rows committed; 53 durable events in the
targeted run. Final suite additionally verifies route retirement and
identical result replay, and rejects a changed result after retirement.
The executor fixture does not execute actual filesystem tools.

Final checks with HH_G4_NATIVE_EXE set: 134 unit + 6 integration tests
passed; cargo fmt --check, cargo clippy --all-targets -- -D warnings,
and cargo build --bin hh-root-transport-g4 all EXIT 0.
26 Rust source files; worktree Native executable process count zero.

## Remaining boundary

The HTTP adapter is implemented but not wired into the partial listener's
production composition. Real Chat executor preparation/release remains
Chat-owned. Concurrent cancellation during an outstanding Native
command, complete Native resident pool, active-prefix persistence and
PTY ownership, history reconstruction, and Send closure/seal composition
remain. No Send seal created, no production cutover, no G2/G3 restart.
