# Include/import-only technical debt — 2026-11-07

## Scope and immutable baseline

The user-selected profile is **strictly lexical import/include role and pairing**, without C++ function/call/symbol inference. The unchanged read-only checker is `node .verify-audit/run-include-import-only.mjs` and its report is `.verify-audit/include-import-only.json`. The starting immutable copy is `.verify-audit/include-import-only-baseline-20261107.json`; final immutable result is `.verify-audit/include-import-only-final-20261107.json`. **Final result: direct 559→545 (14 removed, 0 new); C++ header/pair 66→65 (1 removed, 0 new); cycles 3→3; blockers 258→258.** Exactly seven of the fourteen direct removals are attributable to concurrent `package/chat-workspace` work outside this batch.

| Narrow metric | Baseline |
| --- | ---: |
| Direct literal include/import role violations | **559** |
| File role naming / C++ own-header or implementation-pair issues | **66** |
| Cycles derived only from literal include/import graph | **3** |
| Parse/dependency-resolution blockers (not confirmed architecture edges) | **258** |

The full strict source checker and its findings are a separate, broader gate. No checker, parser, rule map, baseline or test expectation was modified for score reduction.

## Autonomous owner reports

- [MicroTalk plugin — promising import-cycle trial reverted due source policy](results_microtalk.md)
- [ChatGPT Web — real credential-read source boundary](results_chatgpt_web.md)
- [Filesystems C++ — Windows include ownership](results_cpp_filesystems.md)
- [Tools SDK — three risky migrations reverted](results_package_tools.md)
- [Message Hub C++ — deferred after worker startup failure](results_cpp_message_hub.md)

Final multiset comparisons across the exact `directDiagnostics`, `fileRoleNamingOrPairDiagnostics`, `parseOrResolutionBlockers` and `cycles` categories are recorded in [BATCH_RESULT.md](BATCH_RESULT.md). Reverted trials and unresolved risk are in [BLOCKED_RISK.md](BLOCKED_RISK.md).
