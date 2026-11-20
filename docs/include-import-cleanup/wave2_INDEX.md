# Include/import-only wave 2 — 2026-11-07

**Baseline:** `.verify-audit/include-import-only-baseline-20261107-wave2.json`. The selected read-only gate is `node .verify-audit/run-include-import-only.mjs`. Direct import/include violations **545**, C++ own-header/pair **65**, literal dependency cycles **3**, parse/resolution blockers **258**. No C++ function/symbol/call inference is included.

**Final:** `.verify-audit/include-import-only-final-wave2-20261107.json`: **545→536 direct (−9, zero new); header/pair 65→65; cycles 3→3; blockers 258→258**. Wider regression guard: **1,514→1,505, zero new strict findings**. Root `verify:quick` **17/17 PASS**.

| Owner | Baseline direct | Scope and report |
| --- | ---: | --- |
| `host/desktop/**` | 39 | [Desktop Host](wave2_results_host_desktop.md) — ownership ports, Overview and Plugin API result |
| `package/chat-workspace/**` | 119 | [Chat Workspace package](wave2_results_package_chat_workspace.md) |
| `plugins/chat-workspace/**` | 80 | [Chat Workspace plugin CLI/TUI](wave2_results_plugins_chat_workspace.md) |

Independent owner checks compare the exact multiset of `[rule,file,data.target,data.specifier,data.kind,data.reason]` for direct, naming and blocker arrays. A reduction is not accepted if it adds a different role violation, a full-source strict regression, a test failure attributable to the edit, a fake role rename or an incompatible public source path. No checker, test expectation or baseline was changed to pass. Linux-only C++ source is skipped.

See [wave2_BATCH_RESULT.md](wave2_BATCH_RESULT.md) for final whole-tree comparison, accepted/reverted paths and test limitations, and [wave2_BLOCKED_RISK.md](wave2_BLOCKED_RISK.md) for deferred dependencies and failures.
