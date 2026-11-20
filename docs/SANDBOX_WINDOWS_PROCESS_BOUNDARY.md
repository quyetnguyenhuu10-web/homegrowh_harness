# Sandbox Windows process boundary continuation

## Scope and ownership

This scoped continuation starts from `.verify-audit/source-sandbox-continuation-before.json`:
1,637 repository diagnostics, including 91 under `lib/sandbox`. These are fresh
source-only counts, not a continuation of the older 3,256/3,705 snapshots.
No checker, baseline, exclusion or Linux-specific implementation/test is changed.
The public umbrella, permission policy, process flags and six-field Error contract
are unchanged.

- `process.public.cpp` owns supervised execution through its existing
  `process.windows.support_public` group. `detached.public.cpp` now owns the
  previously unlabeled Windows detached workflow through
  `detached.windows.support_public`; it is not a second public API.
- Both Windows Public groups explicitly sequence attribute storage allocation,
  `appcontainer_security::apply`, then inherited-handle binding before
  `CreateProcessW`. Each failure stops dispatch and forwards the original Error.
  The launch leaf no longer accepts or calls an AppContainer leaf object.
- `process_launch.h` belongs to `process_launch.cpp` and contains only its launch
  storage/command/cleanup declarations. `process_io.h` belongs to
  `process_io.cpp` and contains pipe/worker declarations. The mixed Windows
  `process_internal.h` is removed. Common IO helpers remain existing debt; this
  batch does not claim to isolate the entire IO subsystem.
- Attribute storage has one move-only RAII owner in the Public operation.
  Security capability backing storage and inherited-handle arrays stay alive
  through `CreateProcessW`; pipe, Job and suspended-child cleanup order is retained.
- `native_resource.shared_leaf.h` contains the unchanged HANDLE, LocalAlloc and
  SID ownership primitives formerly in `raii.h`. Public sequencing cannot replace
  their move-only return/storage type identity. Merging pipe/Job/security operations
  or private copies would couple independent operations or duplicate deleter
  semantics. Its source records these alternatives; it contains no workflow and
  depends only on Windows SDK and the standard library.
- Authored CMake sources and the Windows test fixture include follow the new
  identities. No public package export or wire version changes.

## Source verification

| Scope/category | Before | After |
| --- | ---: | ---: |
| Whole repository | 1,637 | 1,612 |
| Sandbox owner | 91 | 66 |
| Sandbox direct role-boundary reports | 68 | 50 |
| Sandbox dependency cycles | 6 | 3 |
| Sandbox header/implementation pairs | 10 | 8 |
| Sandbox missing own headers | 5 | 3 |
| Sandbox unresolved references | 2 | 2 |

Net decrease: **25 diagnostics**. The gate remains **FAIL**, not a repository PASS.
After snapshot: `.verify-audit/source-sandbox-continuation-after.json`.
Some old reports relocate with their declarations/workflow. In particular the
lexical checker still associates local HANDLE variables named `process` with the
public `sandbox::process` function; those reports are retained for analyzer review,
not suppressed or renamed away. Native compilation/tests remain separate evidence.
The remaining common IO/permission and Linux dependencies are outside this scope.

Two source-structure regressions were run before implementation (2 FAIL) and
subsequently passed (2 PASS). They verify direct own headers and the explicit
allocation/security/inheritance ordering and failure gates in both Public owners.
IO implementation, AppContainer and Job headers differ from the pre-edit snapshot
only in includes. Native resource implementation is byte-for-byte unchanged before
any formatting-only normalization. Recorded checker file hashes are unchanged.
The checker in-memory selfcheck passed **55** probes, and root `verify:quick`
passed **17/17**. Scoped `git diff --check` passed.

## Native verification status

A new `sandbox_process_launch_test` exercises OS command-line round-trip quoting,
invalid UTF-8 native facts, attribute storage/handle binding, move-only handle
cleanup, preservation of the full original error tree plus independent cleanup
failure, and timeout conversion. Existing supervised/detached process tests cover
actual enforcement, streaming, cancellation and child lifetime.

The original `build/` regeneration was blocked by an attempted write to installed
`configs/runtimev2.toml` outside workspace permissions. No access grant or production
configuration change was attempted. A separate checkout-local tree was configured
at `.verify-audit/sandbox-native-build` using the repository's explicit
`HH_USE_REPOSITORY_EXECUTABLE_DIR=ON` option and the existing pinned dependency
sources. The original build cache was not retargeted.

### Final native results

All eight requested MSVC Debug test targets compiled successfully, including a
second build after formatting the newly authored headers/test. Scoped formatting
for `process_launch.h`, `process_io.h`, `native_resource.shared_leaf.h` and the
new native test passes. No claim is made about legacy whole-repository format debt.

Final CTest: **4 PASS / 4 FAIL**, with no skipped tests or assertion relaxation:

| Test | Result | Observed blocker |
| --- | --- | --- |
| `sandbox_error_schema` | PASS | — |
| `sandbox_process_launch` (new) | PASS | — |
| `sandbox_directory_scope` | PASS | — |
| `sandbox_registry_batch` | PASS | — |
| `sandbox_registry` | FAIL | `create_hard_link`, native code 5 |
| `sandbox_process` | FAIL | `CreateProcessW`, native code 5 |
| `sandbox_detached_process` | FAIL | launcher returns error |
| `sandbox_parent_only_exe` | FAIL | `CreateProcessW`, native code 87 |

The initial version of the new primitive test queried an already-closed HANDLE.
Under the active strict handle checks that raises `STATUS_INVALID_HANDLE`
(0xC0000008), rather than returning a normal failure. The fixture was corrected
to assert native process HANDLE counts before ownership, while owned, and after
release. It still proves move-only transfer and resource closure, without an
invalid OS call; production cleanup/enforcement was not changed.

An A/B check reused the same existing test object files, linked separately with
`build/lib/sandbox/Debug/sandbox.lib` dated before this refactor. All four failing
cases reproduced with that pre-existing library (same native APIs/codes for
registry, supervised process and parent-only execution; same detached launcher
failure). This is binary-level reproduction with an existing library, **not** a
fresh rebuild of the complete pre-edit source tree and not proof of the ultimate
OS/PSEC cause. Full process-enforcement/lifetime validation remains blocked in
this Session environment. No out-of-sandbox retry or permission expansion was used.
The first auxiliary MSBuild A/B attempt stalled without progress for over ten
minutes and its conversation-owned terminal was terminated; the comparison was
completed by directly linking the existing test objects with the native linker.

Evidence: `.verify-audit/sandbox-process-build-final.log`,
`.verify-audit/sandbox-process-final-ctest.log`, and
`.verify-audit/sandbox-ab/{process,detached,registry,parent_only}.log`.
Final source snapshot: `.verify-audit/source-sandbox-continuation-final.json`.
Diagnostics outside `lib/sandbox` match the baseline exactly. Root quick was
rerun after the fixture correction and passed **17/17**; source regressions
passed **2/2**. This C++-only sandbox change does not modify TS/Session/Host/plugin
or public wire contracts; the separate semantic profile was not run.
