# Wave 3 follow-up — resolve `tool_runtime` cross-platform `run_platform` ownership

## Scope and original regression

- **Owner**: `package/tool_runtime/**` plus this report only; no edits to Linux source, native checker, test expectations, immutable baselines or external package/SDK files.
- **Immutable baselines**: `.verify-audit/include-import-strict-baseline-20261107-wave3.json` and `.verify-audit/include-import-only-baseline-20261107-wave3.json`.
- **New strict finding addressed**: `CPP_AMBIGUOUS_SYMBOL` in `package/tool_runtime/src/tool_runtime/process/execution.process.support_public.cpp`, originally at the unqualified call `run_platform(...)`. The strict lexical symbol index found two possible implementations for that same name in `process/windows/run_platform.cpp:332` and `process/linux/run_platform.cpp:281`. Actual CMake selects only the current platform, but both physical source files were inspected by the cross-platform strict audit.

## Accepted changes — single real cross-platform ownership fix

1. `package/tool_runtime/src/tool_runtime/process/windows/run_platform.h`: changed the Windows **operation declaration** from `run_platform(...)` to `run_platform_windows(...)` with exactly the same arguments and result type.
2. `package/tool_runtime/src/tool_runtime/process/windows/run_platform.cpp`: changed the Windows **physical implementation definition** to `run_platform_windows(...)`. The full implementation body was left untouched: `CreateProcessW`, handle/pipe ownership, cancellation, stdin/stdout/stderr pumping, timeout, exit code, truncation, `GetLastError`, Win32 error metadata and RAII cleanup are unchanged.
3. `package/tool_runtime/src/tool_runtime/process/execution.process.support_public.cpp`: at the existing post-validation dispatch, explicitly call `run_platform_windows(...)` for `_WIN32`, and leave `run_platform(...)` for `__linux__`, using the same preprocessor conditions already used for platform-specific includes. The surrounding validation, result copying, error context path and six-field error propagation are unchanged.

The platform function now has a **distinct, genuinely Windows-specific callable identity**, not a wrapper/alias or a file-role rename. No duplicated helpers, no new source files, no moved implementation, no alternate execution/error branch. `CMakeLists.txt` remains unchanged and already adds only the Windows source under `WIN32`, only the Linux source under `CMAKE_SYSTEM_NAME STREQUAL Linux`. The API exposed to callers is still `tool_runtime::detail::process::run(...)` and the existing public `tool_runtime` headers and CLI/wire schema are unchanged. Only the private platform-operation linkage name changed; the public ABI was not altered. **Neither `process/linux/run_platform.cpp` nor `process/linux/run_platform.h` was edited by this worker**.

Both Windows header and common process support implementation were **already untracked in the large shared dirty worktree** before this follow-up; they were not newly fabricated as a workaround, and no tracked or untracked foreign-owner paths were reset. The Windows `.cpp` file was also already modified before this task. This worker only made the three surgical changes above.

## Regression gates — exact frozen-baseline comparison

Final strict audit from `node scripts/architecture/check_source_boundaries.mjs --format json`, compared as a multiset by `[rule, file, full data]`, not line number:

| Strict scope | Frozen baseline | Final | New semantic signatures |
| --- | ---: | ---: | ---: |
| Whole shared tree | 1,469 | **1,329** | **0** |
| `package/tool_runtime/**` | 29 | **17** | **0** |

Importantly, the final strict report has **zero occurrences of `CPP_AMBIGUOUS_SYMBOL` within `package/tool_runtime/**`**. The previous new `run_platform` diagnostic has been removed. Counts for other findings may have changed concurrently with other workers; this worker claims only the one regression removal.

Final read-only narrow gate execution (`node .verify-audit/run-include-import-only.mjs`) compared against the frozen Wave 3 narrow multiset key `[rule, file, data.target, data.specifier, data.kind, data.reason]`:

| Narrow category | Frozen baseline | Final | New exact signatures |
| --- | ---: | ---: | ---: |
| Direct import/include, whole tree | 524 | **424** | **0** |
| Direct import/include, `package/tool_runtime/**` | 2 | **0** | **0** |
| Naming/C++ pairing, whole tree | 47 | **26** | **0** |
| Parse/resolution blockers, whole tree | 252 | **251** | **0** |
| Include/import-only cycles | 3 | **3** | **0** (cycle objects compared exactly) |

Global changes outside the three touched process files are concurrent and not credited to this task. The exit status of both architecture gate runners is nonzero because their reports still contain historical baseline findings; exact **new finding delta** is zero.

## MSVC build and focused native test evidence

- **PASS**, Visual Studio 2019 / MSVC CMake targeted build (no native source/test/checker edits beyond three named source files):
  `cmake --build build --config Release --target tool_runtime_core tool_runtime tool_runtime_tests tool_runtime_process_fixture --parallel 2` (exit **0**). `tool_runtime_core.lib`, `tool_runtime.exe`, `tool_runtime_tests.exe` and process fixture were built/rebuilt using existing output layout.
- **PASS 4/4**, native CTest:
  `ctest --test-dir build -C Release -R '^tool_runtime_' --output-on-failure` (exit **0**, **100% passed**, 18.40 seconds total):
  - `tool_runtime_view_image_psec` PASS;
  - `tool_runtime_errors` PASS;
  - `tool_runtime_leaf_architecture` PASS;
  - `tool_runtime_protocol` PASS.
- `git diff --check` for the modified tracked Windows `run_platform.cpp` file: **PASS**.

## Reversions and blockers

- **Reverted trials**: none. The initial direct platform-identity correction passed the audit and build gates without fallback or test adjustments.
- **Windows file locks**: none blocked this task. No processes were stopped, no application executables were killed, no forced replacement of mapped files was used.
- **Existing debt**: the strict and narrow gates still fail globally on their frozen historical findings, despite zero new semantic signatures. The shared worktree contains numerous pre-existing dirty files including platform sources; these were not changed or reset by this worker. Linux compilation/tests were deliberately **not** run, as this task was specifically Windows scoped and prohibited Linux edits.

**Outcome**: the one new cross-platform strict regression is removed in code, Windows native build and all four targeted CTest cases pass, and both semantic gates show zero new signatures.
