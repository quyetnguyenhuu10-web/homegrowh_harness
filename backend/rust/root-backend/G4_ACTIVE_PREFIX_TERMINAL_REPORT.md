# G4 active prefix and terminal persistence

- Active persistence follows dispatcher.public.ts provenThrough/persistedThrough
  semantics, with the host user-message boundary and Native model_response_started
  proof. Same projected delivery ID for live and final commit. 128-event chunks,
  1500ms delay, immediate threshold at 128, bounded queue. Retains original
  snapshots until final immutable journal acknowledgement.
- RequestLifecycle drives the prefix pump at event/command boundaries and
  during command waits via bounded EventPort receive ticks. Storage failures
  remain observable separately from Native command results and retry after 2s.
  No additional asynchronous SQLite writer.
- Native terminal snapshot/start/result ownership tracker, exact batch-index
  identity and completion state. Trusted inbox batch validates conversation,
  cursor and original binary payload and commits before producer ACK. Unlike
  the TS RAM-only inbox ACK, Rust requires the actual durable receipt first.
- SQLite terminal output and history operations implemented and wired through
  the Catalog-backed partial HTTP listener. Original binary bytes, canonical
  Base64, duplicate receipt semantics, 2048-chunk/512 KiB history window.
- No external PTY producer connection or live process termination performed by
  this module. The composing Send owner must supply the trusted inbox and
  retain terminal ownership through resident cleanup.

## Executed results

HH_G4_NATIVE_EXE was set to the actual worktree Native executable.
Native loopback Request: 16 active + 3 final = 19 events.
Native single and batch tool Request: 50 active + 3 final = 53 events.
Both preserve exact durable row counts without duplicating prefix events.
The test executor remains a fixture; terminal inbox test uses original
event shapes and binary bytes, not a real spawned PTY.

136 unit + 6 integration tests passed, cargo clippy --all-targets
-- -D warnings, cargo build --bin hh-root-transport-g4, and cargo fmt
--check succeeded. G2/G3 remain closed. No production cutover or Send seal.

Next: authoritative history reconstruction, resident runtime pool and
independent control/cancellation, then full HTTP Send orchestration.
