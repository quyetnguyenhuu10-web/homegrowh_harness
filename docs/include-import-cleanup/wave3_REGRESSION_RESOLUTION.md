# Wave 3 continuation — eliminate strict regressions and preserve 100 direct fixes

This continuation uses the **original immutable** narrow baseline `.verify-audit/include-import-only-baseline-20261107-wave3.json` and original strict baseline `.verify-audit/include-import-strict-baseline-20261107-wave3.json`. We do not reset or overwrite the concurrent source worktree, and do not change architecture checker rules, role names, test assertions or Linux-specific implementations to improve counts.

## Exact, independently rerun result

| Category | Wave 3 start | Continuation snapshot | Original witnesses removed | New |
| --- | ---: | ---: | ---: | ---: |
| Literal include/import role violations | **524** | **424** | **100** | **0** |
| C++ own header / pairing | **47** | **26** | **21** | **0** |
| Literal include/import cycles | **3** | **3** | 0 | 0 |
| Parse/resolution blockers | **252** | **251** | 1 | 0 |
| Broader strict structural diagnostics | **1,469** | **1,329** | **140** | **0** |

The independently finalized, frozen continuation diagnostics are **`.verify-audit/include-import-only-final-20261107-wave3-resolved.json`** and **`.verify-audit/include-import-strict-final-20261107-wave3-resolved.json`**. All comparisons count a multiset of `[rule,file,data.target,data.specifier,data.kind,data.reason,data.analysis]` and retain all other original debt honestly. The broad gate still **FAILS** with 1,329 existing findings, but its **zero-new regression** condition now passes.

## Repaired previously reported five strict new findings

- **Four Tools SDK indirect Public dependencies:** original `package/tools/src/edit_file/index.ts` and `src/todowrite/index.ts` had been replaced in concurrent work by facades to `*.public.ts`. Those four indirect links from `registry.public.ts` and `tools.public.ts` were not genuine ownership fixes and were accompanied by an existing direct source-path regression test failure. The Tools owner restored the original authoritative implementation paths after checking the actual source identity, not by modifying tests or hiding indirect audit witnesses. Scope/testing details: [Wave3 Tools regression owner](wave3_regression_fix_package_tools.md).
- **One native cross-platform ambiguity:** `package/tool_runtime/src/tool_runtime/process/execution.process.support_public.cpp` had an unqualified `run_platform` symbol whose name also existed independently in Windows and Linux implementations. Windows is now explicitly dispatched through a **Windows-owned** callable `run_platform_windows` under `_WIN32`; the Linux path remains its original function under `__linux__`. No Linux implementation edited, no platform retry/timeout/Win32 pipe or error semantics duplicated. Scope/MSVC testing: [Wave3 Tool Runtime owner](wave3_regression_fix_tool_runtime.md).

## Two additional true role corrections preserve the exact 100 target

- **Windows executable stdin entry contract:** `src/include/homegrowth_stdin_dispatch.h` physically owns the existing declaration of the one-line stdin JSON dispatch data/interface. `src/stdin_dispatch.h` retains the original implementation-own-header path via reexport include; top-level `src/main.cpp` now includes the public contract rather than another leaf. This removes **one original entry→leaf import**, adds zero new narrow or broad strict diagnostics and preserves the buffering and ABI.
- **Browser build source policy:** `plugins/browser/scripts/check-source.shared_leaf.ts` physically owns the **same** TypeScript-only source traversal that both `scripts/check-source.ts` CLI and `scripts/build.ts` use. Both call the one implementation directly; the original CLI source path and build semantics remain intact, no duplicate validator. This removes **one original build leaf→checker leaf import**. `npm --prefix plugins/browser run typecheck`, build and complete plugin suite **6/6 PASS**.

## Verification and limitations

- Browser build and full **6/6 tests PASS**; standalone independent source checker API and build preserve their entrypoints.
- Native source six-field error-schema and public-header Debug targets compiled under MSVC and focused CTest **2/2 PASS** after extracting the stdin contract.
- Windows Tool Runtime Release MSVC targets `tool_runtime_core`, `tool_runtime`, `tool_runtime_tests` and `tool_runtime_process_fixture` **PASS**; targeted native CTest **4/4 PASS**, covering error handling, byte-level protocols, leaf ownership and view-image security.
- Tools SDK typecheck/build PASS, source-pinned process runtime regression PASS, nine separately executed package tests **9/9 PASS**.
- Native root Visual Studio 2019 `homegrowth_harness_cli.vcxproj /t:ClCompile` PASS after stdin contract extraction, without forcing the external executable link.
- Final root `npm run verify:quick`: **17/17 PASS**, including **37/37 guardrail regression tests**; separate `source_boundary_selfcheck.mjs` **55/55 PASS**, and `git diff --check` on affected owner paths **PASS**.
- Tools SDK full package suite retains an **unmodified** earlier TerminalWrite/TerminalInput source fixture mismatch. The C++ full native executable link was previously blocked by a locked `job_owner.exe`, independent of contract compilation. Neither unresolved condition is described as passing.

**Source counts are from the complete shared worktree.** Some earlier Wave 3 direct removals came from parallel sessions and were not necessarily authored by this agent family. No such concurrent source ownership is silently attributed to the fixes above.
