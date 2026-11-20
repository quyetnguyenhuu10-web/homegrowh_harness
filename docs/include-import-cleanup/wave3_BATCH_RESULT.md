# Wave 3 — target 100 confirmed include/import-only findings

## Measurement contract

Immutable starting gate `.verify-audit/include-import-only-baseline-20261107-wave3.json`: **524 direct, 47 C++ header/implementation, three literal cycles, 252 parse/resolution blockers**. Broader structural regression baseline `.verify-audit/include-import-strict-baseline-20261107-wave3.json`: **1,469**.

Only removal of existing actual semantic witnesses `[rule,file,data.target,data.specifier,data.kind,data.reason]` counts. No C++ function or symbol inference belongs to this score. No false owner aliases, file suffix gaming, duplicate error authorities, checker/test edits, Linux changes or unsafe Windows mapped-file overwrites.

## Owner changes

| Owned scope | Start direct | Retained direct | Evidence |
| --- | ---: | ---: | --- |
| Root native executable `src/**` | 36 | 3 after continuation | [Prime](wave3_results_prime.md), [Continuation](wave3_REGRESSION_RESOLUTION.md) |
| Plugin Loader `package/plugin/**` | 25 | 23 | [Prime](wave3_results_prime.md) |
| Chat Client SDK `package/chat-client/**` | 1 | 0 | [Prime](wave3_results_prime.md) |
| Tool Status `lib/tool-status/**` | 1 | 0 | [Prime](wave3_results_prime.md) |
| ChatGPT Web prime + worker `plugins/chatgpt-web/**` | 33 | 29 | [Prime](wave3_results_prime.md), [Worker](wave3_results_chatgpt_web_worker.md) |
| Chat Workspace package `package/chat-workspace/**` | 116 | 92 | [Worker](wave3_results_package_chat_workspace.md) |
| Chat Workspace CLI/TUI `plugins/chat-workspace/**` | 77 | 73 | [Worker](wave3_results_plugins_chat_workspace.md) |
| GitHub plugin `plugins/github/**` | 16 | 16 (risk deferred) | [Worker](wave3_results_plugins_github.md) |
| Desktop Host `host/desktop/**` | 36 | 32 | [Worker](wave3_results_host_desktop.md) |
| Tool runtime SDK `package/tools/**` | 30 | 29 after regression rollback | [Worker](wave3_results_package_tools.md), [Regression fix](wave3_regression_fix_package_tools.md) |

Other owners in the live dirty worktree may change concurrently. Their reductions (notably C++ header/pair changes) must be itemized as **not attributable** to these owners. The user target is *100*, but any actual partial result and known errors must be reported without inflating credit.

## Historical end-of-wave snapshot before regression correction

Frozen baseline `.verify-audit/include-import-only-baseline-20261107-wave3.json` versus final `.verify-audit/include-import-only-final-20261107-wave3.json`, after **exact semantic multiset subtraction**:

| Narrow category | Baseline | Final | Removed | New |
| --- | ---: | ---: | ---: | ---: |
| Direct include/import roles | **524** | **419** | **105** | **0** |
| C++ own-header/implementation pairing | 47 | 26 | 21 | 0 |
| Parse/resolution blockers | 252 | 251 | 1 | 0 |
| Literal dependency cycles | 3 | 3 | 0 | 0 observed |

At this intermediate snapshot, the fixed target was **100 real direct findings**, and the shared source tree showed **105 fewer**, not 105 edits/renames. Counts are **not exclusively attributable to this Wave 3 worker family**: several other sessions concurrently changed `package/chat-workspace/**`, `package/chat-ui-react/**`, `lib/filesystems/**`, `lib/sandbox/**` and `package/tools/**`. Cross-session removals are counted by the snapshot but must not be falsely credited as worker output.

Broader strict source regression comparison: baseline **1,469** versus final **1,327**, **147 existing diagnostics removed** and **5 different diagnostics added**. These five are **outside the accepted owner groups**, at `package/tool_runtime/src/tool_runtime/process/execution.process.support_public.cpp` (`CPP_AMBIGUOUS_SYMBOL run_platform`, Windows/Linux implementations) and four `INDIRECT_SOURCE_BOUNDARY` witnesses caused by concurrent foreign `package/tools/src/edit_file/index.ts` / `todowrite/index.ts` Public moves. The previously rejected source moves additionally fail a source-path-identity test, as independently documented by the Tools worker. Thus the **strict global zero-new invariant does not pass**. Do not hide, rename or suppress these findings; reverting them requires the actual concurrent owner to reconcile their changes, not a blind reset of the dirty worktree.

## Continuation — superseding final state, regressions resolved

The above is a **historical snapshot**, not the current result. The new immutable final snapshots are:

- `.verify-audit/include-import-only-final-20261107-wave3-resolved.json`
- `.verify-audit/include-import-strict-final-20261107-wave3-resolved.json`

Against the **same original frozen baseline**, the final source-only audit is **524 → 424 direct** (**100 old exact signatures removed, zero new**), **47 → 26 header/implementation** (**21 removed, zero new**), **3 → 3 literal cycles**, **252 → 251 parser/dependency blockers** (one removed, zero new). The broader strict source audit is **1,469 → 1,329**, exactly **140 removed and zero newly introduced signatures**. Both gates still return nonzero status because real original debt remains, but the complete **zero-new** acceptance condition now passes.

The final change from the historical snapshot is deliberate:

- Tools SDK [regression repair](wave3_regression_fix_package_tools.md) restored original physical edit_file/todowrite index implementations and source identities, removing **four new indirect Public findings** but restoring seven old, honest literal findings. Its independently retained decoder Shared Leaf extraction continues to account for one verified removal (owner **30→29**).
- Native Tool Runtime [regression repair](wave3_regression_fix_tool_runtime.md) resolves actual Windows/Linux callable ambiguity without editing Linux implementation and without any new finding, removing the fifth strict regression.
- Prime additionally extracted authoritative [stdin dispatch public contract](wave3_REGRESSION_RESOLUTION.md), eliminating one original native root entry→leaf import (**36→3**), and moved Browser's one source-policy traversal to a genuine Shared Leaf (**one original Browser edge removed**). Browser typecheck/build/full tests **6/6 PASS**, native MSVC header tests/CTest **2/2 PASS**, multicall translation-unit `ClCompile` **PASS** without forcing the locked native link.

This continuation preserves **the exact 100 genuine direct-finding reduction** while repairing **all five previously reported new strict findings**. Full verification and surviving test/locked-binary limitations are documented in [wave3_REGRESSION_RESOLUTION.md](wave3_REGRESSION_RESOLUTION.md).

Completed validation: root `npm run verify:quick` **17/17 PASS**, guardrails **37/37 PASS**; native six-field `homegrowth_harness_error_schema_test` and public-contract header test both built under MSVC and CTest **2/2 PASS**. Windows Visual Studio 2019 target `homegrowth_harness_cli.vcxproj /t:ClCompile` **PASS with zero warnings/errors** after all native contract changes, covering the actual module entrypoint compilation. Full native executable link is blocked by external Windows `LNK1104` on in-use `job_owner.exe` during a broad dependent build; no forced close. Other owner test outcomes, including pre-existing failing full suites, are stated verbatim in their respective reports. No Linux-specific source or test/checker expectation changed.
