# Terminal Runtime survives backend restart and rejects the new delta route

Status: Source fix implemented — blocked on native build/integration verification; not closed.
Observed: 2026-11-26, Windows; commit `0356f21879efa66d7f0302d7823ca0c3c3ece092`.

## Symptom

Terminal operation returns:

```json
{
  "causes": [],
  "data": [{ "field": "terminal_delta_address" }],
  "message": "Terminal owner, workspace or filesystem policy changed",
  "operation": "owner",
  "source": "terminal_runtime",
  "type": "permission_denied"
}
```

## Confirmed evidence

- Three `homegrowth_harness.exe -- terminal_runtime_v2` processes remained without their original parent processes: PID 32616 (24 Nov 14:08), 45420 (25 Nov 11:14), and 33532 (26 Nov 18:33), local time UTC+7.
- The current Workspace Backend started on 26 Nov at 19:17 and owned a new `hh-chat-hub-*` endpoint. Three old `hh-terminal-v2-*` named pipes remained open.
- All three orphan Terminal Runtime processes were terminated; subsequent process and pipe enumeration found none. The active Desktop, Vendor, Session Backend, Workspace Backend and Host Runtime remained running.
- A retry of TerminalRun after cleanup has not yet been verified.

## Root-cause investigation

`package/sessions_v2/executable/terminal_runtime/main.cpp` (around lines 332–376) pins `desktop_endpoint` and `desktop_address` when TerminalRun first establishes the registry. Later requests with a different endpoint **or** address fail closed with the field `terminal_delta_address`. The corresponding implementation in `package/tool_dispatcher/executable/terminal_runtime/main.cpp` performs the same check.

`package/sessions_v2/src/tool/terminal/broker.cpp` reuses the conversation-scoped terminal daemon pipe and launches a detached daemon. `workspace-backend/src/transport/workspace_transport.rs` registers a new local Hub/inbox on startup; `workspace-backend/src/tools/tool_dispatch_policy.rs` and `workspace-backend/src/terminal/terminal_command.rs` supply the route to native operations.

Likely failure chain: the daemon outlives its original backend generation, a new backend registers a different delta route, and a subsequent request reaches the old conversation daemon. The surviving processes and stale pipes are confirmed; the precise old/new route values for the rejected request and the reason the original shutdown failed still need instrumentation and a controlled reproduction.

## Required resolution and acceptance criteria

- Define explicit Terminal Runtime lifecycle ownership and generation identity. Normal shutdown must release owned terminal processes and named pipes, including detached descendants.
- On abnormal owner exit or restart, either safely reclaim an orphan or perform an authenticated, ordered handoff if terminal persistence is intentional. Never silently rebind a live terminal to an unauthorized owner or discard active work from another installation.
- Keep existing owner, workspace, filesystem and route checks fail-closed. No blanket bypass, indiscriminate process killing, or polling-based recovery.
- Add Windows integration tests: TerminalRun followed by graceful backend restart and same-conversation TerminalRun; abrupt backend exit and restart; unrelated live daemon isolation; unchanged owner/permission rejection; delta delivery and terminal command completion with no stale pipe or leaked child. Verify logs and cleanup receipts.
- Verify both native implementations if both remain supported. Include the production executable/configuration path, not only mock transport tests.

## Source fix (pending verification)

- Both native terminal Brokers scope resident pipe identity by conversation plus SHA-256 of the exact delta endpoint, NUL delimiter and address. A new backend route cannot accidentally attach to an old resident. Empty routes retain standalone CLI behavior.
- Both residents receive the local delta endpoint as an explicit startup argument. A private lifetime watcher obtains the actual pipe server PID from Windows, opens and pins its process HANDLE, then blocks on that handle or its own stop event. There is no PID supplied by a model, polling or blanket process termination.
- On Hub owner exit, the watcher signals a stop source and stops the resident's own Hub server. A stop callback only signals the registry's worker cancellation; actual registry mutation, process joins and log cleanup stay on the serialized executor. The watcher is joined before registry/client destruction. It does not race Client::close against send/ACK operations.
- Workspace Backend's direct terminal control now derives the same scoped pipe, including shutdown/finish controls. Existing owner, runtime, workspace and exact delta-route checks remain fail-closed.
- Contract documents the internal pipe/startup change. Deploy the rebuilt Broker/resident/multicall image and Workspace together. This does not hot-patch existing running executables, rebind old terminals or clean unrelated legacy daemons.

### Tests added (not yet run)

- Rust terminal control scope stability/isolation unit test and updated connector expectations.
- `sessions_v2_terminal_owner_probe` plus `terminal_owner_lifetime_test.py`: compares Native scope with Python SHA-256, runs a real native terminal command, observes durable log and delta completion, checks wrong route/workspace rejection, overlaps two generations, verifies graceful and abrupt Hub owner exit, checks pipe/log removal, and starts the same conversation again.
- The physical harness accepts an explicit rebuilt image and runtime config. `--multicall` exercises the production executable entry rather than the standalone daemon. All process termination in failure cleanup is limited to fixture-owned children.

### Verification blockers / remaining acceptance

- Existing `build/` uses Visual Studio 16 2019 at an installation no longer found; `cmake --build build --config Debug --target terminal_runtime_v2` failed before compilation.
- Subsequent TerminalRun (including the requested verification batch) cannot start: `terminal_runtime_start / permission_denied / Terminal daemon cannot be launched from writable workspace`. Configured image: `D:\\homegrowh_harness\\build\\release-native-vs2022\\runtime\\bin\\homegrowth_harness.exe`; writable workspace: `D:\\homegrowh_harness`. No check was bypassed and no runtime configuration was rewritten to evade it.
- Therefore Python syntax check, Rust tests, `verify:quick`, `verify:semantic`, Native compilation and physical tests are NOT reported PASS.
- Restore an explicitly configured trusted Native image outside the writable workspace, then build in a valid local toolchain. Run the physical harness against both supported implementations and the rebuilt production multicall image/configuration. Also run actual Workspace graceful/abrupt restart and long-running descendant cleanup tests; the current fixture uses the real local Hub boundary, not the full backend.
- Stopping pre-fix legacy orphan daemons remains a separate scoped operational cleanup. Do not close this issue until native evidence and remaining acceptance criteria are satisfied.
