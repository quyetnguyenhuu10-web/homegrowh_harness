# G4 Root Rust — SSE transport replay owner slice

Date: 2026-11-24 (Asia/Bangkok).
Target: D:/homegrowh_harness/.local/worktrees/root-rust-migration
Branch: rust-root/rust-backend-target
Worktree HEAD at start: cd414b3b2688504745a351319440041def02f8bc

## Inputs, ownership and permitted scope

- Continued the existing hh-root-backend crate and prior G4 HTTP contract implementation, without opening G2/G3 verifier rounds or modifying frozen evidence.
- Read pinned original source backend/src/root_event_stream.ts lines 1-73 and backend/src/root_http.ts lines 105-120 from the G2 original reference, existing public Session event-stream tests, backend/src/root_api_wire.contract.ts, and migration knowledge.root.v1/v4.
- The normative constraints are CONTRACT.md, AGENTS.md, docs/ENGINEERING_RULES.md, docs/ERROR_SCHEMA.md, and G4-go decision. SSE is Root-owned transport projection, not Native Session completion, tool execution, Chat executor authority, or durable SQLite history.
- Before modifications, cargo fmt --check, cargo test --offline (22/22), and cargo clippy --offline --all-targets -- -D warnings returned exit 0.

## Modified files

- src/lib.rs: exports the new sse module; clarifies that this crate has HTTP/SSE wire-contract code but no actual TCP/TLS listener.
- src/sse.rs: real Rust replay buffer and subscriber state owner, with OS-backed UUIDv4 epoch. Windows BCryptGenRandom uses system-preferred RNG; Unix uses /dev/urandom. Failure returns six-field HHError, preserving available OS/API code.
- G4_SSE_REPORT.md: bounded scope, evidence, deferred verification and ownership record.

## Implemented contracts

- One process-scoped EventStream for multiple concurrent conversation/Send event sources. The owner, not the client, generates the epoch.
- UTF-8 wire frames use exact canonical id: epoch.sequence and data payload line. The caller supplies already serialized single-line JSON; this code validates it and does NOT reorder object keys, convert numbers, synthesize business data, or introduce additional event metadata.
- FIFO replay holds at most 8192 frames AND at most 32 MiB of complete UTF-8 wire bytes. A single frame exceeding 32 MiB is rejected before sequence increment, push, or eviction.
- Cursor: omitted starts at current tail; exact 0 means absolute beginning and is rejected after eviction; epoch.suffix requires canonical decimal 0 or nonzero digits, JavaScript safe integer range, retained range and no future position. Cursor validity is checked before an HTTP adapter may send SSE headers.
- Subscription count limit 32, with explicit subscribe, unsubscribe, and shutdown. The HTTP owner must call unsubscribe for connection close/cancel and close all returned subscriptions on shutdown.
- Pump accepts a sink callback with explicit Accepted versus AcceptedBackpressured. Both advance the event position once; backpressured subscriptions pause until actual drain. Sink failure retains the original HHError and closes subscription state. A subscriber that falls behind a replay eviction is removed and reports invalid_cursor; the adapter must close its already-started SSE socket without an HTTP JSON error after headers.
- Heartbeat interval is 15 seconds; heartbeat write never consumes event sequence and is suppressed during backpressure or while frames are pending. The HTTP transport owner is responsible for scheduling and releasing the timer; no unmanaged task or live socket is launched here.
- Closing the stream fences any new event publication or subscriptions, and returns subscription identities for transport resource cleanup.

## Executed proof

Working directory: backend/rust/root-backend

| Exact command | Result |
| --- | --- |
| cargo fmt --check | EXIT 0 |
| cargo test --offline | EXIT 0; 39/39 unit tests PASS, 0 failed |
| cargo clippy --offline --all-targets -- -D warnings | EXIT 0 |

17 new SSE tests include OS-backed epoch format/freshness, exact UTF-8 event bytes and shared ordering, JSON line-injection rejection, omitted/zero/canonical/reconnect cursor behavior, invalid/stale/future/unsafe cursor, frame-count FIFO eviction, full UTF-8 byte accounting and eviction, oversized frame preserving sequence, 32 subscriptions and capacity reclaim, accepted-but-backpressured exactly-once frame tracking, heartbeat pause and no overtake, stale stalled subscriber closure, original sink error preservation, safe integer sequence rollover, and shutdown fencing.

## Ownership limitations / remaining work

- This is a working SSE domain/transport state implementation, not a running SSE server. There is no TCP accept, actual response.write, TLS >=1.2 handshake, OS socket error observation, drain/timer event loop, integration with HTTP authentication, or wire-level differential test. The future HTTP adapter must ensure request authentication, Last-Event-ID handling and subscription cursor rejection happen before SSE headers, plus cancellation/shutdown RAII cleanup.
- The queued JSON is validated by serde_json, which may reject JSON exceeding its default parser nesting depth. Exact source-stringifier parity must be tested at the future serialization/transport boundary; do not claim full Root event projection parity.
- Serialized RootEvent identity, Native EventPort ordering, true Native close authority and SQLite proof still depend on separately implemented owners. A replay frame is not authority for tool execution or release of an executor lease.
- The already recorded G3 negative unknown Native closure remains a named residual risk; this G4 slice neither reruns nor reclassifies it.
- Next DAG slice: real Rust HTTP listener/connection lifecycle with authenticated SSE integration or Root persistence boundary; later add catalog/SQLite, Native IPC, operational routes and G5 differential/G6 cutover proof. No production cutover is performed.
