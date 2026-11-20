# Wave4 continuation — native Sessions V2 verification

## Scope and immutable reference

Assigned owner: `package/sessions_v2/**`; this report lives in
`docs/include-import-cleanup/wave4_results_cpp_sessions_v2.md`.
The **current** immutable continuation baseline, separate from the previous
Wave4 batch's older 424/1329 starting point, is:

- `.verify-audit/include-import-only-baseline-20261107-wave4.json`: **323** original direct include/import-only findings; **27** in `package/sessions_v2`.
- `.verify-audit/include-import-strict-baseline-20261107-wave4.json`: **1193** full strict findings.

Every comparison used an exact full-data multiset key
`[rule,file,data]`; line numbers and changing absolute paths did not count
as a new signature. This is a read-only checker run against the live authored
sources, not a baseline rewrite.

## Final owner result

The final inspected source preserves **two already-present original direct
removals** relative to the frozen continuation baseline:

1. `src/session/streaming_turn.cpp` no longer includes
   `tool/execute_batch.h`.
2. `src/tool/computer_resident.cpp` no longer includes
   `tool_worker.packet.h`.

These two owner edits were already in the shared worktree at worker-7's initial
read; **worker-7 claims zero additional accepted reductions**. Owner original
direct findings: **27 → 25**. At the last audit snapshot, the whole tree had
**21 original narrow witnesses removed** (323 → 302 originals still present);
this global figure includes other concurrent owners and is not worker credit.

One tentative consolidation moved terminal stream callback methods from
`src/tool/terminal/io.cpp` into their `TerminalProcess` implementation
`process.cpp`, with a single Base64 implementation. It was **rejected and
fully restored**: strict analysis found newly introduced lexical Event Port
references, and `tests/terminal_test.cpp` directly includes the existing
`tool/terminal/encoding.h` contract. A second, narrower Base64-only move was
also restored because retaining that header without its matching implementation
would introduce an orphan pairing. The original `io.cpp`, `process.cpp`,
`encoding.h`, `encoding.cpp` and CMake source registration remain present.
No rename-as-role, forwarding alias, duplicate implementation, Linux edit,
test/checker edit, or frozen-baseline edit was retained.

## Strict gate and cross-owner blocker

At the final source comparison, `sessions_v2` introduced **zero new strict
signatures**, including no new `CPP_UNDECLARED_SOURCE_REFERENCE` from the
brief request/streaming-turn trial. The live full-tree strict count was
**1165** versus frozen **1193**, but its exact full-data comparison had
**8 NEW external signatures** at that instant: seven under
`plugins/native-mcp/src/{computer_use_resident.public.cpp,visual_session.cpp,visual_session.h}`
via `lib/computer_use_v2`, and one under
`plugins/open-file/src/panel/embedded.ts` via
`package/desktop_protocol/src/plugin_language.public.ts`.
These files are **outside this worker's assigned scope** and were not altered.
The global zero-new requirement therefore cannot be certified at this
snapshot, even though owner zero-new is proven. Concurrent edits may change
later global totals.

The remaining **25** original owner direct edges include real Session state
types, terminal process/registry ownership, C++ event and stream parsing,
and source-pinned terminal contracts. They were not removed by guessing
function intent, creating fake Shared Leaf roles, or hiding dependencies.

## Verification

- Windows MSVC **19.29 (VS2019)**, `cmake --build build --config Debug
  --target sessions_v2 --parallel 1`: **PASS**, after restoring the native
  terminal source set and reconfiguring CMake.
- Targeted Debug test executable builds for
  `terminal_text_filter`, `terminal_reply_frames`, `request_payload`,
  `request_pause`, `runtime_requirements`, `session_timeout`: **PASS**.
- `ctest --test-dir build -C Debug -R
  '^sessions_v2_(runtime_requirements|session_timeout|request_payload|request_pause|terminal_reply_frames|terminal_text_filter)$'
  --output-on-failure --parallel 1`: **6/6 PASS**, zero failures (20.85 s).
- An earlier broader seven-test CTest invocation also passed
  `request_payload`, `request_pause`, and `runtime_requirements`, but
  **did not complete** at `tool_worker` during observation; it must not
  be reported as seven passing tests. The long-running test was not forcibly
  killed.
- `git diff --check -- package/sessions_v2`: **PASS**.

The owner source subset is compilable and verified against the frozen
diagnostics; full repo acceptance still requires the external strict
signatures to be reconciled by their actual owners.
