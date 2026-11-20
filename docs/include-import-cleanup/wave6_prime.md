# Wave 6 — Prime integration and C++ entry include cleanup

## Goal and immutable acceptance gates
Continue the original Wave 4 goal of removing 100 **original** literal import/include role-boundary findings without moving or suppressing the checker. Frozen source-only narrow baseline: `.verify-audit/include-import-only-baseline-20261107-wave4.json` (323 original direct). Frozen strict baseline: `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (1,193 original full-data diagnostics). The prior Wave 5 final snapshot had 258 direct and 1,079 strict. No baseline, checker, contracts, or test expectations were modified by the prime.

## Retained concrete edit
- `src/computer_use_v2/main.cpp`: removed the unused private header include `../../lib/computer_use_v2/src/session_state.h`. This CLI/resident entry references the public `<computer_use_v2>` API and its own `visual_session.h`, but does **not** refer to any `session_state.h` symbol. Thus the deleted direct dependency was unnecessary and not replaced by a facade, role suffix change, hidden alias, or another include.
- Existing independent uncommitted modification to `../runtime_argv.h` in that same file was preserved.

## Audit
After this edit, full strict source analysis decreased by one diagnostic with zero **new exact** signatures of `[rule,file,full data]` against frozen strict Wave 4. The narrow source-only checker likewise decreased by one original `SOURCE_ROLE_BOUNDARY` include finding. Final retained shared-tree numbers after all plugin trials were rolled back: 323 → 257 original direct and 1,193 → 1,078 strict, zero new semantic diagnoses; header/pair findings remained 26, blockers 233 and cycles 1. Wave 5 had ended at 258 direct / 1,079 strict, so this Wave 6 retains exactly **one** new original direct reduction. Temporary extra plugin reductions were invalidated by typecheck or strict-gate regressions and were fully reverted; never credit them. Do not attribute earlier aggregate reductions to this turn.

The known remaining debt requires real Public ownership/source consolidation; prior tests pin several module paths, and the existing C++ `<event_port>` contract is incorrectly resolved against the same-named internal header by the narrow source heuristic, so removing required imports to change a score is not acceptable.

`git diff --check -- src/computer_use_v2/main.cpp` exited zero. A Debug Visual Studio 2019 `homegrowth_harness_cli` build was invoked; the interactive terminal did not return a reliable completed build result, so **no passing compile claim is made here**.

Other disjoint Wave 6 worker reports: `wave6_package_chat_workspace.md`, `wave6_cli_ui.md`, and `wave6_other_plugins.md`. This document does not claim the 100-original-direct target is complete.
