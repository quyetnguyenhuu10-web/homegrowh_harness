# Wave 4 follow-up — Chat Workspace duplicate source-reference cleanup

Scope of this continuation: five source files within `package/chat-workspace/**`. Frozen comparisons: `.verify-audit/include-import-only-baseline-20261107-wave4.json` (424 original direct) and `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (1,329 strict). Other owners' concurrent work is excluded from attribution. No baseline, checker, production source naming, test expectation, or Linux source was modified.

## Accepted changes: seven original literal findings removed

| Source | Genuine change | Original direct findings removed |
| --- | --- | ---: |
| `src/backend/file_lock.ts` | Merge three identical native-file-lock module declarations/re-exports into one import; re-export the exact same imported type and runtime predicate locally. No change to opening, FIFO lease, contention, cleanup, or error normalization. | 3 |
| `src/backend/display_projection.ts` | Combine runtime parser and two type-only imports from the same tool-status module. | 1 |
| `src/ui/state.ts` | Combine duplicate imports from the same application's presentation adapter; same buffer and state constructors. | 1 |
| `src/ui/resync_controller.ts` | Combine runtime and type re-exports from the same headless Client SDK source. | 1 |
| `src/ui/send_owner.ts` | Re-export the already-imported RecoverableSend type rather than introducing a second import-from-source. Preserves the exact original type identity and send owner policy. | 1 |
| **Total** | No alias modules, copied implementations, public symbol changes, or hidden runtime dependencies. | **7** |

These are consolidation of repeated literal source references, not a claim that all remaining cross-owner boundaries have been fixed.

## Gate evidence

- Snapshot: `.verify-audit/include-import-wave4-followup.json`: narrow **333/424** direct, **26/26** C++ naming/header findings, **247/251** existing blockers; global exact `[rule,file,data]` semantic multiset **0 new** direct/naming/blocker.
- Snapshot: `.verify-audit/include-import-wave4-followup-strict.json`: strict **1,212/1,329**, **0 new** `[rule,file,data]` signatures.
- Original direct signatures removed globally at this checkpoint: **91**, with **7 attributable to these five edits**. Additional original removals belong to other workers/earlier continuation, not this owner. The global target 424 → 324 is **9 short** at this checkpoint.
- `npm --prefix package/chat-workspace run typecheck`: **PASS**, including source policy.
- `npm run verify:quick`: **17/17 PASS**, including guardrail regression **37/37 PASS**.
- Focused `bun test` on `repository-read-race`, `error-preservation`, `history-recovery`, `model-response-proof`, `unconfirmed-send`, and `file-changes-execute`: **51 PASS, 0 FAIL**.
- `git diff --check` over these five paths: **PASS**.
- Whole `package/chat-workspace` suite is **not green**: 133 passes, 18 failures, 7 module-loading errors; examples include original source-path fixture failures, terminal-batch command identity expectation, paused request fixture, loopback-disabled tests, and existing user-row metadata expectations. These were not altered or reclassified as passes.

No autoscroll, page-loading, Session lifecycle, database persistence, terminal identity, native execution or SDK public contract logic was changed by this follow-up.
