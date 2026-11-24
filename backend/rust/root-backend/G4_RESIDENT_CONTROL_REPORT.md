# G4 resident runtime pool and cancellation

Implemented resident_pool.rs with one exclusive Send lease per trusted
conversation and configured runtime policy. Owner/policy are checked again
on RegisterSession. Startup, active, idle and fenced ownership are distinct;
dropped or ambiguous leases cannot admit replacement Sessions. Reuse retains
the actual Native process and monotonic command counter, requires a known
idle Session, drained event buffer, no unresolved commands and live child.
Each lease installs a fresh bounded cancellation handle; retired handles
cannot submit to another Send.

NativeRuntime services Cancel requests between bounded EventPort receives,
including while waiting for an ordinary command result. The same sole
command allocator sends opcode 13. The submit receipt is transport evidence,
not close proof. The owner continues consuming original EventPort events,
requires matching cancel_finished and command_finished (closed,
cancel_requested=true), and only then permits reuse. The interrupted ordinary
command must also settle. RequestLifecycle updates its phase from actual
cancellation evidence; await_cancel drains cancellation submitted between
commands. No second competing EventPort reader.

Graceful resident shutdown uses the original empty application payload
sentinel, requires its delivered receipt and a real successful child exit.
Force termination is still cleanup only. Pool admission is fenced on drain;
busy/uncertain owners cannot be silently retired.

## Actual execution

Three real Native Request fixtures use the pool. Ordinary and batch-tool
fixtures close and register the next Session on the same PID; the new
fixture blocks inside real Native ApproveTool, sends Cancel after receiving
the actual tool request, and sends no fabricated tool result.
The cancellation fixture observed 34 durable events, cancel_finished,
closed state, rejected stale control handle, and re-registration on PID
39924 starting at command ID 12. Graceful process exit passed.
All five targeted real Native tests passed. The first cancellation fixture
run had passed the cancellation itself but failed its test-only active-row
assertion because cancellation finished before the live flush timer; an
explicit live prefix flush was added to the fixture.

Final check with HH_G4_NATIVE_EXE set: 140 unit + 6 integration tests passed;
cargo fmt --check, clippy --all-targets -- -D warnings and cargo build
--bin hh-root-transport-g4 passed. 29 Rust source files. Worktree Native
process count zero. No production cutover or G2/G3 restart.

## Remaining composition

Cancellation is supported while the command/receive owner is pumping;
pause/resume, input enqueue/inclusion, retry and the full Send coordinator
still need wiring. The resident pool is not yet installed in the partial
HTTP listener. Chat executor preparation/release, PTY producer binding,
SSE, finalization/seal and remaining public routes must be joined without
manufacturing evidence. This is not a claim of full production parity.
