# Include/import-only wave 2 — results

## Frozen source-only baseline

The immutable start is `.verify-audit/include-import-only-baseline-20261107-wave2.json` (**545 direct, 65 header/pair, three literal cycles, 258 parse/resolution blockers**). The final independently rerun gate snapshot is **`.verify-audit/include-import-only-final-wave2-20261107.json`**. The live `.verify-audit/include-import-only.json` is overwritten on every run, so all delta comparisons use the frozen and named final snapshots.

| Narrow selected metric | Baseline | Final | Removed | Added |
| --- | ---: | ---: | ---: | ---: |
| Literal include/import wrong-role diagnostics | **545** | **536** | **9** | **0** |
| C++ own-header/implementation-pair/naming diagnostics | **65** | **65** | 0 | **0** |
| Literal include/import cycles (no C++ call inference) | **3** | **3** | 0 | 0 |
| Parse or dependency-resolution blockers | **258** | **258** | 0 | 0 |

The exact multiset key was `[rule,file,data.target,data.specifier,data.kind,data.reason,data.analysis]` for the independent final check, excluding line numbers; adding `data.analysis` does not change any of these nine removed signatures. No baseline finding was exchanged for a different newly introduced diagnostic. The strict broader audit independently moved **1,514 → 1,505**, exactly **9 removed and 0 newly added signatures** (crosscheck `.verify-audit/include-import-full-strict-wave2-20261107.json`). It remains FAIL, as does the narrow gate.

## Owner reports

- [Host Desktop](wave2_results_host_desktop.md): three genuine direct imports removed, **39→36**, zero new. Typecheck PASS, JavaScript build PASS after first group, focused owner tests **8 PASS**; `extension-runtime.test.ts` has a separately reproduced process-fixture failure in `managed_worker.mjs` and is not counted as PASS.
- [Chat Workspace package](wave2_results_package_chat_workspace.md): **119→116**, three original direct edges removed, zero new. Physically moved the pure Node/Bun portable graph journal codec into one justified Shared Leaf while keeping the original export identity; separated one data-only native Session event shape guard from Desktop public request logic, reused by history leaves. Dispatcher typecheck/build PASS, focused journal format **3/3 PASS** and history/config/model/summary **20/20 PASS**. A real attachment-store extraction was **reverted** because it introduced a new forbidden Shared Leaf→error-contract edge and two full strict diagnostics, despite focused tests passing. Full main package tests **135 PASS, 16 FAIL, seven errors**; full internal dispatcher tests **36 PASS, nine FAIL**. These errors were not proven pre-existing, and full suite PASS is **not** claimed.
- [Chat Workspace plugin](wave2_results_plugins_chat_workspace.md): **80→77**, three direct edges removed with zero new. Terminal bridge now owns its one-use request push adapter instead of importing the buffer's implementation; TUI terminal index exports its already-existing Public buffer API directly; Session worker response decoder no longer depends on another Shared Leaf. Runtime typecheck + production typecheck PASS; CLI full tests **127 PASS/11 SKIP**, TUI full direct-runner tests **78 PASS/1 SKIP**, focused 9 PASS/3 SKIP, Bun CLI/TUI builds PASS (62/52 modules). The preexisting TUI `bun run test` script has malformed invocation; the correct direct full runner passed instead.

## Acceptance rules

- Only *direct* literal import/include and own-header/pair findings count for this requested gate; no C++ symbol/call inferences or strict-only edges are counted as improvements.
- Still cross-check the pre-wave broader strict inventory `.verify-audit/include-import-full-crosscheck-final-20261107.json`, so direct-edge improvements do not silently create additional indirect source-boundary violations.
- Keep global parse/resolution blockers separate as uncertain. Do not call them all architecture violations.
- Preserve original six-field error propagation, runtime identities, tests and approximately 1,954 initially dirty worktree entries. No Linux-only source, checker, baseline, role classifier or expected assertion edit.

## Final verification

- Final global source-only checker: EXIT **1** (expected, 536 genuine direct findings plus remaining pairs/cycles/blockers). Its result JSON was persisted and compared against the immutable wave baseline.
- Final broader source checker: EXIT **1** (expected, **1,505** existing findings; nine original diagnostics removed and **zero added** compared with the strict pre-wave inventory).
- Root `npm run verify:quick`: **17/17 PASS** including **37/37 guardrail tests**, after all source changes were retained.
- `node scripts/architecture/source_boundary_selfcheck.mjs`: **55/55 PASS**.
- `git diff --check -- host/desktop package/chat-workspace plugins/chat-workspace docs/include-import-cleanup`: **PASS** (pre-existing CRLF warnings in some modified files).
- Owner tests/builds: detailed with exact commands, passes, skips, and known failures in each of the three owner reports. Production native executable and Electron release installation were **not** rebuilt; no live browser/Desktop E2E is claimed.

**Exactly nine direct edges removed:** Host Desktop (3), Chat Workspace package (3), Chat Workspace CLI/TUI plugin (3). No other owner gains or changes to the global pairing/cycle/blocker counts are credited. The next highest priority remains real Public/leaf composition in Chat Workspace and Desktop; blocked lines and failure constraints are recorded in [wave2_BLOCKED_RISK.md](wave2_BLOCKED_RISK.md).
