# Include/import-only follow-up: Wave 5 (8 November 2026)

## Exact frozen acceptance contract

The user requested further concrete cleanup, continuing the earlier **100 additional original direct source-role import/include findings** goal, from the immutable Wave 4 follow-up baseline:

- Narrow: `.verify-audit/include-import-only-baseline-20261107-wave4.json`, **323 direct**, 26 C++ header/naming, 2 literal cycles, 247 parser/resolution blockers.
- Broad strict: `.verify-audit/include-import-strict-baseline-20261107-wave4.json`, **1,193** source diagnostics.
- Count only the original literal import/include diagnostics; **not** lexical/symbol/call-graph C++ heuristics and **not** findings merely hidden behind a facade.
- Compare counted, complete diagnostic signatures `[rule, file, full data]` for both gates; **zero new exact signatures** in either gate or ancillary header/naming/parser diagnostics.
- Preserve original source-pinned tests, native Session/terminal/IPC behavior, canonical six-field errors, individual SDK independence and shared dirty worktree. No checker, frozen baseline or test expectation edits; no unsafe Linux refactor, role suffix rename, alias-only bypass, duplicated authority or force-unlock of mapped Windows files.

## Final independently audited checkpoint

Final shared-tree snapshot, taken *after* the Native C++ merge experiment was rolled back, all broad-strict regressions were removed and both disjoint plugin/SDK owners submitted their reports:

| Metric | Frozen start | Checkpoint | Exact old removed | Exact new |
| --- | ---: | ---: | ---: | ---: |
| Direct literal import/include boundary | 323 | **258** | **65** | **0** |
| C++ header/implementation/pairing | 26 | **26** | 0 | **0** |
| Literal cycles | 2 | **1** | 1 | **0** |
| Parser/resolution blockers | 247 | **233** | 14 | **0** |
| Full broad source strict | 1,193 | **1,079** | **114** | **0** |

Evidence: `.verify-audit/include-import-only-final-20261108-wave5.json` and `.verify-audit/include-import-strict-final-20261108-wave5.json`. The arithmetic is the exact original multiset subtraction; **65 of the requested 100 original signatures are absent**, meaning **35 more** are still required to reach the target of **223 direct**. The current 258 is aggregate shared-tree progress, **not** 65 original removals attributable to this one turn or one worker. The narrow and broad checkers still fail overall because preexisting findings remain.

## Source changes retained and reviewed

### Chat UI React SDK: pure token-stream floor (**2 original direct reductions in SDK scope before subsequent work**)

Actual implementation of `createTokenStreamHeight` and its height capture contract was physically extracted from `src/presentation/chat_container/token_stream_height.ts` into `token_stream_height.shared_leaf.ts`. The existing file retains cross-row layout batching and its original compatibility export. The independently mounted Thinking row uses the canonical per-row Shared Leaf directly instead of importing another private chat_container leaf. The source has no model/session/transport policy and retains the exact monotonic height reset/resize logic and React layout phase. The SDK typecheck **PASS**, complete SDK tests **14/14 PASS**, including installed and browser-React integration.

### Chat UI React SDK: independent tool-group scroll follower (**one additional original direct reduction**)

Physically extracted the canonical deterministic single-viewport scroll-follow algorithm from `tool_group_follow.ts` into `tool_group_follow.shared_leaf.ts`. Both the actual `tool_group_scroll.tsx` mounted component and the source-pinned legacy module consume the one implementation. No duplicated wheel/resize/anchor/follow policy; no DOM markup, CSS, spinner, user scroll behavior or render identity changes. SDK typecheck **PASS**, source-pinned TUI tool-group follow tests **8/8 PASS** (including resize-before-scroll, pointer, keyboard and independent groups), and root narrow/broad full-data audit **0 NEW**. SDK frozen owner direct **23→20**, including concurrent changes; see the exact frozen diagnostics for attribution.

### Other accepted work on disjoint scopes

- `plugins/chat-workspace/**`: one original direct edge removed by genuine Host-native Message Hub initialization, endpoint/config validation and registry creation composed in the existing Public chat orchestrator; CLI entry retains original independent TUI spawn/stderr/shutdown ownership and stable exports. Invalid React-peer Shared Leaf and protocol-contract bypass trials **fully reverted**, not counted. Source report: `wave5_plugins_chat_workspace.md`; focused CLI **38 PASS**. Separate long-standing TSC `splice` typed-buffer mismatch remains.
- `package/chat-workspace/**`: owner investigated all direct protocol/facade/SDK imports and direct-constructor tests; no additional source change survived due to canonical API/state and React type incompatibility. Source report: `wave5_package_chat_workspace.md`; typecheck and **77 focused tests PASS**. Concurrent preexisting reductions are not credited to this worker.
- `plugins/codex_gateway/**`: one real, single-consumer error-banner presentation implementation was physically moved intact into the UI runtime Public owner and the redundant source owner removed, without changing visual style, error six-field data, component hooks or renderer lifecycle. Frozen owner **3→2** direct, wide strict zero new; report `wave5_other_plugins.md`. Codex Gateway typecheck/build PASS and focused browser boundary/connection tests **25/25 PASS**. GitHub/OpenFile owners were conservatively left intact rather than performing source-pinned/alias-only rewrites.
- `package/plugin/**` and `lib/session-runtime-v2/**`: inspected by an independently assigned worker; no source edits retained. A potentially safe public-error reexport correction was blocked by normal Windows file write denial on `package/plugin/src/index.ts`; no forced write, locked-process shutdown, source alias, or role rename. Report `wave5_plugin_runtime_sdks.md`. Plugin full tests **49/49 PASS** and both SDK typechecks PASS. Session Runtime V2 full tests remain **48 PASS/7 prior FAIL/2 SKIP**, including stale model/tool expectations and BigInt test harness assertions.

## Native C++ attempt rejected and completely rolled back

An experimental physical merge of `tool/terminal/io.cpp` and `encoding.cpp` into `process.cpp` would have removed five narrow edges. It was **rejected** because the broad strict gate introduced a new *lexical-symbol-index* dependency `process.cpp→error/event_port.h` and the narrow C++ pairing gate found an orphaned `encoding.h`. Both implementation files were re-created from their exact original bodies; `CMakeLists.txt` sources restored. The trial MSVC 2019 Debug `sessions_v2` target build did PASS, but **that is not claimed as verification of a retained change**, and its five temporary removals **do not count**. A separate attempt to move event-port exception adapter into `error.shared_leaf.h` introduced a new shared→leaf include and was likewise rolled back. No tests/checker were adjusted.

## Other strict regression remediated

A concurrent new `plugins/native-mcp/src/model_text.shared_leaf.ts` formatter initially lacked required Shared Leaf semantic documentation. Its immutable pure text/media/error projection implementation was unchanged, but a truthful `@shared-leaf-reason` and `@shared-leaf-alternatives` was added describing cross-adapter formatting and rejected alternatives. This removed the previously observed new `SHARED_LEAF_REQUIRES_JUSTIFICATION` without adding a direct edge or changing tool output. The invalid React peers Shared Leaf in `plugins/chat-workspace/scripts` had also been fully reverted by that scope's worker. Both full strict gate and narrow gate now have **zero new semantic diagnostics** compared with frozen Wave 4.

## Remaining and release status

This is the **final verified checkpoint for this response, not a claim that the requested 100 are complete**. Root `npm run verify:quick` **16/16 PASS** including **28/28 regression guardrails**; source checker selfcheck **55/55 PASS**; Chat UI SDK full tests **14/14 PASS** after both primitive extractions; native MSVC 2019 Debug `sessions_v2` **build PASS after complete C++ trial rollback** (encoding.cpp and io.cpp recompiled and linked). Scoped `git diff --check` PASS, aside from existing Windows CRLF warnings. Most remaining edges represent actual Public-to-Public compositions, source-pinned facades and real Session/Terminal/DB type dependencies. No renaming, dynamic import shadowing, duplicated policy or additional ABI churn was used to manufacture an artificial count. The remaining **35** original direct diagnoses require genuinely safe architectural follow-up.
