# Include/import-only wave 3 — target 100 confirmed findings

## Immutable start

The user requested removal of 100 genuine findings under the *narrow* role-by-filename literal include/import-only gate, without C++ call/symbol inference. Starting immutable report: `.verify-audit/include-import-only-baseline-20261107-wave3.json` (**524 direct role edges, 47 C++ own-header/pair findings, 3 literal include/import cycles, 252 parse/resolution blockers**). The unrelated full structural source check is retained only as a regression guard, immutable starting snapshot `.verify-audit/include-import-strict-baseline-20261107-wave3.json` (**1,469 strict findings**).

The repository had external concurrent edits even before wave 3, hence its lower starting narrow count compared with wave 2's prior 536. **Only exact baseline diagnostics removed by accepted, controlled changes are credited to this wave.** Owner and whole-repo multiset keys are `[rule,file,data.target,data.specifier,data.kind,data.reason]`. Newly introduced different findings are failures even if a net count decreases. The 252 blockers are not automatically architectural defects.

## Source ownership / independent reviews

- [Prime — native executable public error contract, Plugin Loader, Chat Client, Tool Status, ChatGPT Web one-consumer setup operation](wave3_results_prime.md)
- [Chat Workspace package — native Session/DB/Host composition](wave3_results_package_chat_workspace.md)
- [Chat Workspace CLI/TUI runtime — transport/worker/renderer ownership](wave3_results_plugins_chat_workspace.md)
- [GitHub plugin — audited and deferred UI source boundaries](wave3_results_plugins_github.md)
- [ChatGPT Web backend — non-setup Web plugin sources](wave3_results_chatgpt_web_worker.md)
- [Desktop Host — final role cleanup and port review](wave3_results_host_desktop.md)

**Resolved continuation:** [wave3_REGRESSION_RESOLUTION.md](wave3_REGRESSION_RESOLUTION.md) supersedes the initial end-of-wave regression snapshot: **524→424 genuine direct edges (−100, zero new), 47→26 C++ header/pairs, and wider strict 1,469→1,329 with zero new findings**. The later fix restored original Tools SDK source identities and corrected Windows-specific process dispatch. Exact final JSON snapshots are linked from the continuation report.

Final accepted and reverted scores and full test caveats are in [wave3_BATCH_RESULT.md](wave3_BATCH_RESULT.md); unresolved mapped source, lifecycle and original debt are in [wave3_BLOCKED_RISK.md](wave3_BLOCKED_RISK.md). No checker, expected test assertion, baseline or Linux-specific source was changed to reduce counts.
