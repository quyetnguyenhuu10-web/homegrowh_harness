# Verification baseline and migration backlog

This file records reproducible failures discovered when turning repository
policies into executable gates. **A failed test is not an allowed exception.**
Fix it or replace it with an equivalent or stronger regression test before
claiming the full suite is green.

## Host CLI legacy tests — migrated (2026-10-08)

Nine suites importing **deleted pre-refactor Host modules**, plus their unused
`helpers.ts`, have been removed after auditing the actual test responsibilities.
No deprecated `Home`/`ChatWorkspace`/`EventBus`/`SendApi`/`driveSession` API
was recreated merely to make test imports pass.

| Removed legacy suite | Current semantic owner and coverage |
| --- | --- |
| `app-input.test.tsx` | `plugins/tui/test/chat-container-input.test.tsx` and `host/cli/test/chat-orchestrator.test.ts` (selected model/access persisted before Send) |
| `chat-integration.test.ts` | `chat-orchestrator-errors.test.ts`, `session-runner-access.test.ts`, and Session native tests. Pre-refactor cancel/salvage strategy no longer applies to the current runner. |
| `chat-view.test.tsx` | `plugins/tui/test/chat-container-scroll.test.tsx`, `thinking-status.test.tsx` and `context-usage.test.tsx` |
| `event-bus.test.ts` | `host/cli/test/orchestrator-migration.test.ts` verifies ordered event persistence across delayed DB writes; the old single-dispatcher bus was deleted |
| `exit-shortcut.test.ts` | `main.tsx` delegates Ctrl+C to the OpenTUI renderer with `exitOnCtrlC: true`; there is no app-specific shortcut handler to test |
| `requirements.test.ts` | Current Host/TUI event, context, paging and native access tests; the native lock case is covered by `file-lock.test.ts` |
| `session-input.test.ts` | `orchestrator-migration.test.ts` now verifies the exact DB history/session_current envelopes for a failed prior request and a reasoning-only turn |
| `stream-failure.test.ts` | `chat-orchestrator-errors.test.ts`, `event-failure.test.ts`, `format-error.test.ts` and native IPC protocol tests |
| `turn.test.ts` | Request/tool lifecycle is now owned by C++ Session; Host event/DB/access integration is exercised by maintained Host tests |

The three new `orchestrator-migration.test.ts` tests pass against the **current**
Host boundary (no mocks of removed APIs). All 39 remaining Host tests pass.
Both `verify:semantic` and `verify:full` now run the **entire** Host test
directory, not a hardcoded subset. Legacy behavioral guarantees no longer
meaningful under the new ownership model are intentionally not reinstated.

## Native IPC timeout — no longer reproducible locally (2026-10-08)

An earlier run against an older local CMake build tree reported eight passes
and `ipc_protocol_test` timing out at **30 seconds**. Instrumentation after
rebuilding showed all phases completing, including the truncated-header
Overlapped I/O check; the instrumented version passed 10 consecutive runs.

`lib/ipc/test/protocol_test.cpp` contained an unnecessary blocking
`FlushFileBuffers()` between sending a deliberately truncated 2-byte header
and closing the synchronous Windows test peer. The fixture now writes the two
bytes and closes the peer, which makes EOF observable without adding a
flush/wait dependency. **The production `ipc::read()` implementation is
unchanged.** The three IPC tests passed; the protocol test passed **30/30**
repeat runs, and the original 9-test native selection passed **9/9**.

The original stalled call was not captured in a debugger, so the historical
timeout's *unique* root cause is **not proven**. The stale executable and the
unnecessary flush were both risk factors. Treat this as a locally verified
fixture simplification, not proof that the IPC library cannot deadlock under
other conditions.

## CI validation status

- Fast local guardrails: **7/7** checks passed, including deliberate-invalid
  fixtures.
- Maintained semantic local suites: **18/18** groups passed.
- Full TypeScript/Host/plugin verification: **19/19** groups passed after
  migrating the old Host tests and correcting the obsolete Session API
  credential fixture. The credential fixture now models a six-field
  `type: success` HHError returned by the native executable and verifies that
  the old `{value:true,error:null}` format is rejected as a protocol error.
- GitHub workflow files are added/updated locally. Remote GitHub Action runs
  have **not been observed yet**; do not claim they are green.

## Lint adoption (2026-10-08)

- Oxlint type-aware baseline: **290 existing diagnostics** after removing 20
  obsolete Host-test findings from the prior 310-diagnostic baseline. The full
  strict audit is intentionally nonzero;
  the gate rejects diagnostics not present in that explicit baseline.
- LLVM 21 and a separate Ninja `compile_commands.json` were installed/configured
  locally. Clang-Tidy on changed Windows C++ source found two translation units
  with failures: a possible uncaught exception escaping `main()` in the
  file-lock CLI and `bugprone-empty-catch` in the file-lock RAII destructor.
  These are review items, not compiler failures; **do not automatically remove
  the destructor cleanup or change error semantics**.
- Clang-Format found 6 changed C++ files requiring formatting (file-lock);
  no auto-format was applied. Native CI will remain red on these files until
  the author approves a formatting-only change.
- The existing LLVM 12 bundled with Visual Studio 2019 was unsuitable for
  semantic C++20/MSVC analysis and reported bogus `std::optional` errors;
  the repository now requires LLVM >=19 and pins LLVM 21 inside `build-lint/`.

## Migration order

1. Run `npm run verify:full` on both supported platforms;
   promote the full gate to mandatory PR checks only when it is reproducible.
2. Replace remaining regex-only C++ boundary coverage with compile-command
   include graphs if CMake exports are available; keep regression fixtures.
