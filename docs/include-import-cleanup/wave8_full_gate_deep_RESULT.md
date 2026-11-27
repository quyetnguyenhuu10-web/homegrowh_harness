# Wave 8 — Deeper source-boundary cleanup, preserve intermediate behavior

## Authorization and exact starting checkpoint

User allowed substantive ownership and internal composition redesign if **final behavior, intermediate step order, resource lifecycle/identity, state transitions, error propagation, and externally visible API** remain equivalent. We did not treat gate totals alone as evidence of equivalence.

The Windows worktree already contained many unrelated dirty edits. Before Wave8 work, the actual strict gate had **1,073** diagnostics and the direct include/import gate **260**; these were saved as immutable observations at `.verify-audit/wave8-start-strict.json` and `.verify-audit/wave8-start-narrow.json`. The preceding Wave7 final checkpoint was 1,062/255. Those 11 strict and 5 direct new-by-Wave7-checkpoint errors were already present at the Wave8 start and are not Wave8 regressions; all occur within Host/Chat Workspace files recently modified by other activity.

Accepted changes were tested against the entire **exact full-data multiset** [rule, file, data] with multiplicity. No checker, frozen baseline, old bug masking, module-role filename gaming or duplicated implementation was accepted.

## Accepted physical owner and dependency changes

**Host Desktop composition (worker 2):** In `host/renderer/src/extension_workspace.owner.ts`, removed two actual forbidden leaf/owner-to-other-owner direct imports of tabs and notifications. The true Host orchestrator `host/desktop/src/desktop_preload.public.ts` now constructs/injects the original unchanged factory functions `createExtensionTabs` and `createExtensionNotifications` and the original exported `EXTENSION_STORE_ID`. Neutral type-only constructor port declarations in `host/renderer/src/extension_workspace.contract.ts` preserve type constraints. Factory invocation still happens at the exact original points in Workspace creation. There are no new awaits, extra state owner, changed tab key, altered disposer order, changes in DOM retention or event order. Five source-pinned Chromium test fixtures use the same real workspace source path, and pass exactly the same canonical factory functions. This worker removed **two original direct** violations. A concurrent four direct Host edge reduction had already happened outside this worker's change; it is not attributed to the Worker 2 DI refactor.

**Session V2 native Request contract (worker 1):** Physically relocated the sole actual `CompactionResponse`, `CompactionResult`, `request`, and `compact_history` declarations from private `package/sessions_v2/src/request/request.h` to a new authoritative public `package/sessions_v2/include/session_request.contract.h`. The old private header remains as a direct include of the real contract for 10+ source-pinned consumers; `package/sessions_v2/src/request/turn.h` now consumes the public contract rather than another private leaf header. One original direct leaf→leaf finding removed. No implementation, default arguments, type layout, Windows native resource lifetime, IPC state, terminal lease, compaction workflow, retry/cancel stage ordering, or six-field HHError semantics were changed.

All remaining numerical reductions are disjoint concurrent source edits and are not retroactively credited to these two accepted clusters.

## Counted final full-repo audit

| Exact gate category | Actual Wave8 start | Final checkpoint | NEW signatures vs Wave8 start |
| --- | ---: | ---: | ---: |
| Direct literal include/import role violations | **260** | **253** | **0** |
| Broad strict full-source diagnostics | **1,073** | **1,066** | **0** |
| C++ file/header role/pair problems | 26 | 26 | 0 |
| Parse/resolution blockers | 247 | 247 | 0 |
| Literal cycles | 1 | 1 | 0 |

Full diagnostic snapshots: `.verify-audit/wave8-checkpoint-narrow.json` and `.verify-audit/wave8-checkpoint-strict.json`. There remain **253 direct** and **1,066 strict** diagnostics, so **neither gate is globally green**. Compare with the Wave8 start, not the historical Wave4 frozen checkpoint, because external changes before Wave8 already caused additional diagnostics.

## Validation

- Root `npm run verify:quick`: **16/16 PASS**, including ownership, packages, syntax and SDK isolation; 28/28 regression guardrails PASS.
- `npm --prefix package/plugin test`: **49/49 PASS**.
- `npm --prefix lib/conversation-store test`: **94/94 PASS**, including persisted SQLite ordering, compaction, native event projection and HHError.
- `npm --prefix lib/session-runtime-v2 run typecheck`: **PASS**.
- `npm --prefix package/tools run typecheck`, `run build` and targeted `node package/tools/dist/tests/process_runtime.js`: **PASS**. Full `package/tools` aggregate remains **FAIL** at the known existing `TerminalInput` actual versus `TerminalWrite` expected in public_api, not introduced by Wave8.
- Host Desktop TypeScript typecheck and `build:js`: **PASS**.
- Chromium Browser `extension-switch`, `extension-retained-lifecycle` (21 switches and 10 hide/reopen cycles), and Overview panel tests: **PASS**.
- Host browser `extension-tab-lifecycle` and `extension-conversation-reuse` historical fixtures **FAIL**: the former lacks `contributions.ownsView`; the latter declares two catalog entries but asserts three actions. One unchanged CSS literal fixture expects absent `#171717` whereas CSS contains it. Neither fixture/stylesheet was silently changed to claim green.
- Native MSVC Debug `sessions_v2` static library full compilation: **PASS**. Focused native CTest **7/7 PASS**, covering request payload, model text, pause, intervention, retry, tool pairing/compaction, and turn snapshot.
- Relevant source `git diff --check`: **PASS** (existing Windows CRLF normalization warning is nonfatal).

## Rejected/deferred redesigns

1. Moving `lib/conversation-store/src/canonical_event.ts` to a Shared Leaf introduced two NEW forbidden Shared→Shared dependencies on canonical protocol projection/JSON object, so the trial was completely reverted.
2. Moving `package/tools/src/tool_definitions.ts` to Shared Leaf introduced forbidden facade→Shared imports from the two index facades; completely reverted.
3. Moving `package/tools/src/todowrite/index.ts` implementation to a Public owner encountered a Windows mapped-file write denial; the unused new file was removed. Original source and tests remain intact. No process was killed to force the change.
4. Repositioning `src/computer_use_v2/visual_session.h` behind a private header called contract merely relocated the direct error and created NEW strict header-pair/indirect edges. Fully reverted; the overlay cursor RAII dependency is unchanged. A true Public UI ownership redesign would be necessary.
5. The first native `Session V2` Shared Leaf extraction temporarily produced 7 new native `CPP_UNDECLARED_SOURCE_REFERENCE` errors. It was rolled back/replaced by the genuine public Request contract above; final strict comparison confirmed zero new.
6. Remaining Linux-only unverified filesystems/sandbox/secrets and deep persistent DB/session/UI workflows require separate behavior+platform test migrations, not score-only reshuffling.

## Disjoint detailed reports

- `docs/include-import-cleanup/wave8_native_deep.md`
- `docs/include-import-cleanup/wave8_ui_plugin_deep.md`

The wave closes with a provable non-regressive full diagnostic set and meaningful owner redesign, not a claim that all historical architecture debt is resolved.
