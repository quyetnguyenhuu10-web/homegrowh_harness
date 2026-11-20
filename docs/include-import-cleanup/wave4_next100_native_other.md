# Wave 4 additional 100 — native entry, Sandbox, Account Sandbox and Filesystems (worker 9)

## Factual result: no accepted changes in this worker's source ownership

Assigned writable scope: `src/**`, `lib/sandbox/**`, `lib/account_sandbox/**`, `lib/filesystems/**` plus this report. The immutable frozen narrow baseline was `.verify-audit/include-import-only-baseline-20261107-wave4.json` (323 original global direct findings) and frozen broad strict was `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (1193 original global diagnostics). The worker **did not alter any source files** in this assignment: the Windows candidates did not meet the requested genuine-ownership, ABI and bounded-lifecycle safety conditions without touching explicitly disallowed owners or performing extensive rewrites to heavily dirty concurrently edited source. The number of newly removed original findings **attributable to this worker is 0**, not 1.

| Original owner | Frozen original direct | At initial inspection | Explanation |
| --- | ---: | ---: | --- |
| `lib/filesystems/**` | 14 | 14 | All fourteen originate under `src/platform/linux/**`; Linux edits expressly prohibited |
| `lib/sandbox/**` | 16 | 16 | Fifteen `src/linux/**` findings cannot be edited; one Windows process I/O type boundary remains |
| `lib/account_sandbox/**` | 1 | 0 | A **concurrent/pre-existing** edit had already replaced `windows/policy/create_semantics.h → policy/filesystem_policy.h` with the independent `policy/filesystem_policy.shared_leaf.h` implementation. Worker 9 did not perform or count it |
| `src/**` | 2 | 2 | Both in `src/computer_use_v2/main.cpp` and both require actual process/visual Session orchestration |
| **Total** | **33** | **32** | **0 reductions attributable to this worker** |

At the inspection checkpoint, narrow owner had **no NEW signatures** relative to frozen `[rule,file,data.target,data.specifier,data.kind,data.reason]`. The broad strict owner count was **168 → 167**, attributable to the above already-completed Account Sandbox edge; **no NEW strict signatures in this owner's scope**, compared by `[rule,file,full data]`. The repository-wide broad strict comparison did show **four NEW diagnostics in concurrently changed `package/tools/src/edit_file/index.ts` and `package/tools/src/todowrite/index.ts`** (two `SOURCE_ROLE_BOUNDARY` and two `INDIRECT_SOURCE_BOUNDARY`). Those files are outside this assignment, were not edited, and were reported to prime. Global zero-new strict cannot honestly be asserted at that checkpoint; no new diagnostic was caused by this worker.

## Blocked Windows candidates and concrete dependency constraints

1. **`src/computer_use_v2/main.cpp → src/computer_use_v2/visual_session.h`** (`#include "visual_session.h"`). The executable dispatch and resident-channel entrypoint retains a local `VisualSession` RAII owner across requests. The C++ class in `visual_session.h/.cpp` owns an overlay subprocess, a native `CursorShapeScope`, hot-scheme refresh, an exit watchdog, mutex and cleanup. The caller starts visuals *only after* native registration succeeds; a startup failure cancels the registered Session, and cancellation/ESC must restore the cursor before the resident process dies. Merely changing the include path or declaring an opaque callback would hide a real dependency; moving the class into the 800+ line entry would require changing existing CMake source membership and risking overlay/watchdog semantics. Root build/targets are outside this worker's source-write scope; no such move was made.
2. **`src/computer_use_v2/main.cpp → lib/computer_use_v2/src/session_state.h`** (`#include "../../lib/computer_use_v2/src/session_state.h"`). The function `computer_use_v2::detail::enter_resident_session_mode()` in this private lib header changes two atomic process-local registration flags, without the file-based legacy parent-PID registration path. The executable must call it **before** resident stdin or Hub loop. Moving this capability to a public protocol needs a genuine API/ABI migration in `lib/computer_use_v2/**`, which is specifically **outside** this worker's ownership. Removing the call or replacing it with `register_session()` could activate computer control too early and cross Session trust boundaries; including the header indirectly would simply hide the same debt. Left intact.
3. **`lib/sandbox/src/windows/process/process_io.h → lib/sandbox/src/process/io_failure.h`** (`#include "../../process/io_failure.h"`). `process_io.h` includes the template because the actual `read_pipe`, `write_pipe`, and `collect_io_errors` signatures carry `sandbox::detail::io_failure<DWORD>`. The Public-owned `process.windows.support_public.cpp` constructs three such atomic failure states and checks them concurrently while waiting for the child. The implementation preserves worker-thread native OS codes, callback errors, multi-cause `HHError`, timeout and termination behavior. A forward declaration, type alias, superficial `.shared_leaf` move, or transitive import through another header would not change this ownership relationship; splitting the I/O transaction into a new RAII owner would be an invasive, multi-file redesign requiring explicit regression coverage. Left intact.

The 29 Linux-only frozen findings (14 filesystems + 15 sandbox) are excluded by explicit instruction, not falsely reported as fixed. No Linux source was changed. Existing adjacent `lib/filesystems` Windows implementation deletions and many other dirtied files predate this worker and were not reset or rewritten.

## Validations — unmodified source compatibility

The worker ran the following with existing MSVC 2019 (MSBuild **16.11.6**) and CMake build tree:

| Check | Observed result |
| --- | --- |
| `cmake --build build --config Release --target account_sandbox_create_semantics_tests sandbox computer_use_v2_cli --parallel 2` | **PASS**: Account Sandbox semantics target, Sandbox static library, and Computer Use V2 CLI target all built |
| `Debug/account_sandbox_create_semantics_tests.exe` | **PASS**, `WINDOWS_IRP_CREATE_SEMANTICS_CHECKS=37 PASS` |
| `ctest --test-dir build -C Release --output-on-failure -R '^sandbox_process$'` | **PASS**, 1/1 tests |
| `node .verify-audit/run-include-import-only.mjs` | Existing global diagnostics persist (non-zero exit); scope 33 frozen → 32 already-preexisting-concurrent; **zero new owner** |
| `node scripts/architecture/check_source_boundaries.mjs --language all --format json --max-diagnostics 0` | Existing global baseline diagnostics persist; **zero new owner**, **four foreign global new** at checkpoint |

The targeted `computer_use_v2_cli` target compiles the library's CLI, **not a complete rebuild of the running root `homegrowth_harness.exe`**; it does not independently prove the unmapped root `src/computer_use_v2/main.cpp` production executable. The worker intentionally did not rebuild/overwrite the potentially mapped production executable, kill running processes or run graphical visual lifecycle tests that would alter the global Windows cursor theme.

## Reverted, accepted, and handoff

- **Accepted source changes:** none.
- **Trial edits reverted:** none; no risky trial writes were made.
- **Other-owner changes counted:** none. A pre-existing Account Sandbox removal was observed, but deliberately not credited to this worker.
- **Required further work:** a coordinated owner-approved API contract for the resident transition in `lib/computer_use_v2`, validated RAII re-ownership for visual presentation and Sandbox I/O transaction, or explicit authorization to refactor/test Linux sources. Such changes must preserve cursor/watchdog behavior, process-handle cleanup, six-field errors, and source-identity regression tests. They cannot be replaced with role suffix changes, fake aliases, hidden dependencies or direct-audit cosmetic edits.

**Worker 9 contribution to this wave's additional-100 goal: exactly zero confirmed original direct removals.**
