# K008 — additional dependency ZERO POLLING audit

K007's existing findings remain open. This record extends the source audit to retained Native peers; replacing TypeScript alone cannot satisfy the requirement.

| Source and locus | Observed behavior | Required replacement / acceptance evidence |
| --- | --- | --- |
| lib/message_hub/executable/client_cli.public.cpp:59–95 | receive in 100ms slices, repeat on timeout | Interruptible blocking receive with cancellation/real wake. Direct Rust client may eliminate this CLI loop, but not server polling. |
| lib/message_hub/executable/main.cpp:63 | 100ms sleep-based stop check | Signal-safe wake/EOF/shutdown event; actual exit, no periodic check. |
| lib/message_hub/src/server.delivery.support_public.cpp:60 | fixed 50ms wait and ACK expiration scan | Predicate wake on delivery/ACK/capacity/shutdown and nearest genuine message deadline; notify on state transitions. |
| lib/mcp-client/src/stdio_channel.cpp:412–419 | Windows PeekNamedPipe then 2ms sleep | Cancellable overlapped/blocking read or readiness event with explicit EOF/error/cancel. |
| lib/mcp-client/src/stdio_channel.cpp:503–509 | Linux waitpid WNOHANG then 5ms sleep | Actual exit notification (pidfd/SIGCHLD), deadline/kill if necessary, then reap. |
| package/sessions_v2/src/tool/terminal/broker.cpp:325–330 | retry-connect startup loop, 100 attempts with 50ms sleep | Actual ready instance event plus child exit/deadline; preserve single-owner launch mutex and missing-endpoint semantics. |
| package/sessions_v2/src/tool/computer_resident.cpp:309–317 | 20ms sleep-based startup probe | Ready instance handshake, process exit and real deadline; no periodic readiness query. |

The final item is on a conditional configured computer-tool path; it is not necessarily executed in every Chat session. Older package/tool_dispatcher terminal broker is not the actual multicall terminal role above.

## Cross-layer invariants
- Hub accepted means admission; delivered means receiver delivery ACK, not application durability. Neither permits synthesizing tool result persistence.
- Terminal stopped:true is producer shutdown, not proof of cross-Hub drained presentation and persistence. Remove K007 quiet-20ms drain only after a correlated final producer frontier and real consumer/inbox receipt contract exists.
- Preserve one immutable tool result across reconnect; do not execute the tool again. Remove K007 root.tool.result 250ms retry loop via a real event/replay/acknowledgment contract. An existing guarantee is not assumed.
- K007 SQLite busy_timeout/retry and test eventually loops remain forbidden and unresolved. Do not silently substitute a different timer loop.
- Blocking kernel readiness wait (including poll(fd,...,-1)), condition-variable predicate, cancellation wake and one genuine deadline are not periodic polling. A push heartbeat is distinct from checking peer state. Finite future cleanup triggered by actual incoming request is not an autonomous periodic task.

## Required verification
Observe real wake, EOF, close, cancellation, timeout, reconnect, ACK expiration, lost-receipt and shutdown ordering. Include process exit before ready, concurrent startup, duplicated/missing receipt and backpressure. No sleeps or eventually polling in acceptance harnesses. Inspect retained dependencies and dynamic configured tools as well as new Rust code.

This is a list of confirmed source loci and required designs, not proof of complete absence of other polling. No fixes or behavioral tests executed in K008; the global ZERO POLLING gate remains blocked.
