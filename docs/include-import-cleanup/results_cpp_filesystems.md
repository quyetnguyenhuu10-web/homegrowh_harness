# Include/import-only cleanup — C++ filesystems (worker-2)

**Scope:** `lib/filesystems/**` and this report only. **Immutable gate baseline:** `.verify-audit/include-import-only-baseline-20261107.json`, using `.verify-audit/run-include-import-only.mjs` exactly as written (direct literal `#include`/`import`, **no C++ call/symbol inference**).

**Result:** One substantive, Windows/common executable-owner consolidation removes **two separate gate findings** with **zero new semantic diagnostic signatures**. Owner direct role edges **19 → 18** (−1), owner file-role/pair diagnostics **7 → 6** (−1), owner parse/resolution blockers **1 → 1**. These remaining **18 direct role edges are all Linux-specific**, intentionally SKIPPED. The global narrow gate remains **FAIL**, and no normal strict-gate PASS is claimed.

## Read-only baseline and scope resolution

The baseline JSON has separate arrays `directDiagnostics`, `fileRoleNamingOrPairDiagnostics`, and `parseOrResolutionBlockers` (not a `diagnostics` property). Comparing those arrays separately is necessary for accurate counts.

**Windows/common direct edges at baseline:** exactly one, `executables/edit_file.cpp → executables/toolcall_protocol.h`. The other 18 direct role edges are all located in `src/platform/linux/**`, not touched.

**Windows/common naming/pair findings:** `executables/edit_file.cpp` own-header requirement, `executables/toolcall_protocol.h` header/implementation pair, `src/config/edit_config.h`, `src/fsystem/edit/edit.h`, and `src/fsystem/watcher/watcher.h`. **Linux-specific:** `detail/edit_context.h` and `detail/linux_handle.h` pair findings. **Blocker:** unresolved lexical `CLI/CLI.hpp` in `edit_file.cpp`, despite the installed CLI11 CMake target compiling successfully.

## Retained real owner consolidation: executable JSON toolcall parser and response wire

**Modified:** `lib/filesystems/executables/edit_file.cpp`, `lib/filesystems/CMakeLists.txt`.

**Removed:** `lib/filesystems/executables/toolcall_protocol.h`.

**Root cause:** the private `toolcall_protocol.h` was a full **218-line, header-only implementation**, not a declaration header for a separately compiled leaf. Its `Invocation`, request accumulation, envelope version/tool/call_id validation and JSON response/error encoding belong to the one executable operation that actually uses them. The only repository source include of that header was `executables/edit_file.cpp`. Keeping the non-public JSON parser in a separate, implementation-bearing header created both an illegal direct private-header import and an orphan header/pair finding.

The **original complete header implementation** (excluding `#pragma once`) was placed **verbatim** inside the existing `edit_file.cpp` translation unit at the former include site. The original `namespace toolcall_protocol`, `Invocation`, function names/signatures/bodies, `inline` definitions, JSON construction and `#if defined(HOMEGROWTH_MULTICALL_ENTRY)` branches are unchanged. Verified the complete normalized **5,799-character header body** matches a contiguous portion of the new executable source from the original `git show HEAD:lib/filesystems/executables/toolcall_protocol.h`; original header SHA-256 recorded at inspection: `B497689A65A3018D78927C9237BBAB60711D062320E4D0BBBCA3551C5B261A00`. Two comments explain the physical ownership.

Removed that header from the `add_executable(edit_file ...)` source list and deleted the now-unused file. **No new wrapper, alias, role suffix, fake matching `.cpp`, extra link target or duplicate parser was introduced.** The original `edit_file.cpp` entrypoint path remains intact. Its CMake compilation as a standalone `edit_file.exe` and the separately configured root **`homegrowth_edit_file_entry` OBJECT target with `main=homegrowth_edit_file_entry` and `HOMEGROWTH_MULTICALL_ENTRY=1`** both still compile the **same, unchanged, conditional function bodies** in their respective translation units. No root CMake source changes were needed.

**Invariants:** no change to `fsystem::edit`, filesystem path/security validation, native atomic replacement/rollback, OS error return values, chunk streaming, watcher locks, RAII or callback event order. For standalone CLI, legacy `error: {code,message}` remains; for multicall, the original six-field structured error branch `{source,operation,type,message,data,causes}` remains in the same source and compile-time macro branch. Header removal affects only this executable's private parsing implementation, not the library public `<fsystem>` ABI or the application/Session runtime.

## Exact narrow-gate multiset changes

Ran `node .verify-audit/run-include-import-only.mjs`, then compared **per-array multiset** signatures `[rule,file,data.target,data.specifier,data.kind,data.reason]` against the frozen JSON. Diagnostic line numbers were deliberately excluded; no C++ symbol/call inference entered the comparison.

| Owner category | Baseline | Final | Added | Removed |
| --- | ---: | ---: | ---: | ---: |
| `directDiagnostics` | **19** | **18** | **0** | **1** |
| `fileRoleNamingOrPairDiagnostics` | **7** | **6** | **0** | **1** |
| `parseOrResolutionBlockers` | **1** | **1** | **0** | **0** |
| **Combined findings** | **27** | **25** | **0** | **2** |

Exactly removed, no new semantic signatures:

1. `SOURCE_ROLE_BOUNDARY | lib/filesystems/executables/edit_file.cpp | lib/filesystems/executables/toolcall_protocol.h | toolcall_protocol.h | include`.
2. `CPP_HEADER_IMPLEMENTATION_PAIR | lib/filesystems/executables/toolcall_protocol.h`.

All **18 Linux source direct edges** and both Linux header pairs remain counted and untouched. The narrow gate's global checker exit stays nonzero because findings remain elsewhere; root totals are shared with concurrent workers and are not credited here.

## Build / CTest / CLI evidence

| Phase / command | Factual result |
| --- | --- |
| **Before edits:** `cmake --build build --config Debug --target filesystems edit_file homegrowth_edit_file_entry --parallel 3` | **PASS**, MSVC 2019 VS16 generator |
| **Before edits:** `ctest --test-dir build -C Debug -R '^(file_edit_test\|watch_file_test\|chunk_matcher_stress_test)$' --output-on-failure` | **PASS 3/3** |
| **After edit:** same CMake MSVC Debug build | **PASS**, including both standalone and multicall OBJ compilations; source project CMake regenerated successfully |
| **After edit:** same focused CTest | **PASS 3/3**, 0 failures |
| `node --test lib/filesystems/tests/boundaries.test.mjs` | **PASS 2/2**, native edit watcher/chunk matcher source invariants |
| `git diff --check -- lib/filesystems docs/include-import-cleanup/results_cpp_filesystems.md` | **PASS**, with pre-existing CRLF normalization warning for `edit_file.cpp` |
| Narrow gate + exact signature comparison | **19→18 direct, 7→6 naming, 1→1 blockers; +0 semantic diagnostics** |

Before and after the edit, invoked the **built** `Debug/edit_file.exe --toolcall-stdin` on four representative requests. Each produced identical JSON keys, string messages, values and **process exit code 2**:

1. Valid envelope, empty `requests`, `call_id=preflight`: `error.code=empty_requests`.
2. Wrong tool, `call_id=bad`: `error.code=invalid_toolcall` and the unchanged `expected edit_file, received other` message.
3. Unsupported number as `arguments`, `call_id=bad-arg`: unchanged `invalid_toolcall`/object-or-array validation message.
4. Literal `null` legacy input: unchanged `invalid_toolcall`, `call_id=null`.

**Multicall limitation:** the macro-specialized `homegrowth_edit_file_entry` OBJECT target was rebuilt successfully, and its error-envelope source branch matches the original header body verbatim. A separate **runtime invocation of the full multicall executable** was not performed here. Compilation and source equality support preservation of the six-field branch; do not represent that as a multicall end-to-end PASS.

**Dirty-tree caution:** roughly 1,946 pre-existing modified/untracked entries exist in the user's worktree. In `lib/filesystems`, earlier work had already removed/moved numerous Windows edit/watch sources and changed `CMakeLists.txt`. This worker **did not reset, rewrite or credit those prior changes**. The only retained delta authored in this task is the three paths listed above. Git's cumulative diff under the entire owner is not a task-specific patch. No test/checker/baseline/external owner source was edited.

## BLOCKED_RISK / explicitly rejected changes

1. **18 Linux-only direct edges:** include paths under `src/platform/linux/fsystem/edit/**` and `watcher/**` form the rest of the narrow owner direct count. Linux **SKIP** by task instruction: no Linux file/test/CMake branch edited or executed.
2. **`executables/edit_file.cpp` own-header diagnostic:** `CPP_OWN_HEADER_REQUIRED` remains **1**. It is an executable entrypoint containing `main()`, not an independent leaf API. Adding a dummy `edit_file.h` or declaration of `main()` solely for pairing would create a meaningless contract and violate the no-fake-pair rule. Keep explicitly blocked.
3. **Real header-only compile-time constants:** `src/config/edit_config.h` owns compile-time chunk size from a CMake definition, consumed by both Windows and Linux. Creating a dummy companion `edit_config.cpp` would not repair ownership, and moving the contract would require Linux changes. Remains `CPP_HEADER_IMPLEMENTATION_PAIR`.
4. **`src/fsystem/edit/edit.h` and `src/fsystem/watcher/watcher.h`:** existing header-only legacy compatibility includes of the public `<fsystem>` ABI; Linux backends and fork tests still reference them. Adding empty companion implementations, renaming roles or deleting these headers would be false fixes or break existing consumers. Both pair findings remain.
5. **Unresolved `CLI/CLI.hpp`:** included via legitimate third-party CLI11 CMake linkage, confirmed by successful MSVC builds. Gate's unresolved-source warning is about source model/provenance, not a real missing MSVC header. Rewriting include syntax, adding a fake local header or changing the checker was not attempted.
6. **Native Windows edit/watcher lifecycle:** prior Windows source consolidation already handled the IOCP state/loop and transactional editor. Reordering `ReplaceFileW`/Win32 error capture, lock/watcher cancellation or RAII solely to chase unsupported symbol-level findings would be inappropriate for this **direct-include-only** task. No additional risky implementation trial was opened.

**Reverted experiments:** none. The only implementation merge passed the direct/include audit with zero added signatures, MSVC builds of both entry variants and focused owner tests. **No Linux changes**, no role-only rename, no alias, no checker suppression and no test edits. Remaining owner findings are deliberately reported rather than hidden.
