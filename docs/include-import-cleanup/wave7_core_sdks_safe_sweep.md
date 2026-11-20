# Wave 7 — Core SDK and script import/include safe-sweep

## Scope and acceptance
Owner review: `package/tools/**`, `package/plugin/**`, `lib/conversation-store/**`, `lib/session-runtime-v2/**`, and independent source scripts `scripts/demo-hot-extension/**`. Native source and desktop/other plugins are reviewed in separate disjoint Wave 7 reports. The wave begins from the **actual live** immutable-observation checkpoint `.verify-audit/wave7-start-narrow.json` (257 literal direct diagnostics) and `.verify-audit/wave7-start-strict.json` (1,096 strict diagnostics); the earlier frozen Wave4 reference is 323 direct/1,193 strict. Distinguish the 18 pre-existing new strict signatures in current Codex Gateway generated source from newly introduced diagnostic regressions.

The gate uses filename roles and **literal** imports/includes. Acceptance compares exact `[rule,file,full data]` diagnostic multisets, not only total counts. Do not edit existing tests, checker, frozen baselines, or use aliases, source role suffix changes, runtime-lazy loaders or duplicate implementations to manufacture a reduction.

## Retained edits and source-pinned trial
**No prime-owned executable/runtime logic edits retained.** An apparently good physical move of the standalone Todowrite operation out of `package/tools/src/todowrite/index.ts` into a new `todowrite.public.ts` initially reduced two direct `SOURCE_ROLE_BOUNDARY` edges and three strict diagnostics, with zero new semantic gate findings and TypeScript build/typecheck passing. However `package/tools/tests/process_runtime.ts` explicitly checks that `todowrite/index.ts` itself directly invokes the TypeScript subprocess adapter. The targeted `process_runtime` test failed on the moved implementation. Both files were **fully restored** to their original checkout state; the temporary Public file was deleted. Rebuilt and reran the pinned test: `PROCESS_RUNTIME_RECHECK=0`. The temporary reductions **do not count**.

The separate `npm --prefix package/tools test` aggregate reaches a pre-existing first assertion failure in `dist/tests/public_api.js`: the published runtime exports `TerminalInput`, whereas that test expects `TerminalWrite`. No tool/API or test expectation was changed to hide that unrelated mismatch. In the temporary trial, targeted `model_text` and `executable_tools` tests independently passed; after rollback, `process_runtime` passed.

## Accepted Tool Runtime strict-only fixes

Four already-existing Shared Leaf units lacked truthful documentation of their primitive ownership and rejected alternatives. Their passive or canonical implementations were preserved byte-for-byte; only the required `@shared-leaf-reason` and `@shared-leaf-alternatives` comments were added to their actual private headers:

- `package/tool_runtime/src/tool_runtime/error/error.shared_leaf.h` — one six-field causal error converter for independent native/JSON boundaries.
- `package/tool_runtime/src/tool_runtime/platform/path_text.shared_leaf.h` — one platform-correct UTF-8 native filesystem path projection.
- `package/tool_runtime/src/tool_runtime/process/process_types.shared_leaf.h` — shared passive process-exit/truncation/error result layout.
- `package/tool_runtime/src/tool_runtime/runtime/runtime_types.shared_leaf.h` — passive transport/plan/result record shapes shared by independent runtime steps.

The full strict checker now reports **zero remaining `SHARED_LEAF_REQUIRES_JUSTIFICATION` in `package/tool_runtime/**`**: four existing strict signatures removed, zero new exact signatures against Wave7 start. The narrow import/include count is unchanged by these four comment-only edits. No implementation, ABI, exported module or checker was changed.

## Remaining boundary groups and risk

| Owner | Original literal direct in Wave7 start | Main retained causes |
| --- | ---: | --- |
| `package/tools` | 9 | Source-pinned standalone `edit_file/index.ts`/`todowrite/index.ts` facades own actual tool definitions/adapters; two Public registry/composition modules consume the edit-file facade; subprocess adapter relies on a dedicated `process_runner.ts` source-pinned by tests |
| `package/plugin` | 16 | Single canonical six-field `@hh/error-contract` implementation and public type surface; pinned legacy Loader/Registry/module facades; Service discovery/default registry ownership; native Message Hub and source-to-dist SDK import; intentional dynamic module entry resolution |
| `lib/conversation-store` | 3 | Source-pinned `store.ts` and `history_ram.ts` compatibility API shims; `message_body.ts` needs canonical event projection for legacy standalone callers |
| `lib/session-runtime-v2` | 8 | Pinned runtime/credential/config source compatibility entries and real Public-to-Public persistent state, lease and credential ownership |
| `scripts/demo-hot-extension` | no literal direct accepted | Demo template package name intentionally matches a generated active extension; `src/index.mjs` is a real script/entry, not a pure facade. Renaming/repackaging alters deterministic deployment recording. Strict packaging findings retained as non-isolated risk |

Additional strict-only issues reviewed: `package/plugin/src/service/service.ts` imports its own `dist/index.js`; replacing that with a private Loader runtime edge creates a new leaf-to-leaf violation or breaks the Service default registry tested contract. The Plugin error runtime resolves to a declaration-first package identity (`RUNTIME_SOURCE_NOT_PROVEN`), requiring a canonical error implementation/export architecture migration; no private alias change is safe. `lib/conversation-store/src/failover.ts` and DB Public intentionally use dynamic imports for optional runtime dependencies and SQLite loading. One Bun-specific migration script imports `bun:sqlite`, a built-in that the general external-package scanner flags; rewriting it to a different driver changes migration semantics. None of these are hidden, patched around, or marked corrected.

## Validation
- `npm --prefix package/plugin test`: build PASS, **49 PASS / 0 FAIL**.
- `npm --prefix lib/conversation-store test`: build PASS, **94 PASS / 0 FAIL** (SQLite/compaction/terminal/HHError tests).
- `npm --prefix lib/session-runtime-v2 run typecheck`: **PASS**.
- `npm --prefix package/tools run typecheck` and `run build`: **PASS**.
- `package/tools/dist/tests/process_runtime.js`: **PASS after complete trial rollback**.
- `npm --prefix package/tools test`: **FAIL at pre-existing public_api TerminalWrite vs TerminalInput assertion**, not counted as suite success.
- Exhaustive TypeScript `--noUnusedLocals` probes in these four SDK owners produced **no removable unused import diagnostics**.

No frozen baseline, checker, test, or SDK runtime public contract was changed in this scope. See disjoint native/UI reports for their accepted changes, strict gate checkpoint and remaining risk.

## Additional small-owner audit (no safe isolated edits)
- `lib/mcp-workspace`: the package's root `index.ts` is an independently source-pinned public types facade; its `src/index.ts` is the actual Bun build entry to `dist/index.js`. Both are real and current export-source ambiguity cannot be removed by deleting one without breaking either build or direct tests.
- `lib/tool-status`: `TS_LOADER_ESCAPE` finds use of `Function.prototype.toString.call` for safe, non-invoking error metadata introspection. This is **not** dynamic code evaluation. Replacing it with obscure equivalent syntax merely to satisfy the lexical scanner would reduce transparency and is rejected.
- `package/desktop_protocol`: `plugin_language.static.browser.js` is a shipped plain-JS compatibility adapter for embedded panels; replacing it with a TS module requires a coordinated browser build/deployment change. The canonical `@hh/error-contract` library dependency is retained, not duplicated to satisfy an independent-library rule.
- `package/file-explorer-icons`: the currently exported icon resolver is classified as a private leaf; physical moves must preserve lazy UI and SVG serving paths in both Open File and GitHub. Wave6 verified that trivial owner moves create new strict signatures; retained without bypass.
- `package/error_contract`: runtime `error.mjs` and declaration `error.d.mts` are published together from the package root. The strict source resolver cannot prove the runtime identity under its TS source inventory; migrating canonical six-field normalization to authored TS requires coordinated consumers, so no isolated change.
- `scripts/demo-hot-extension/extension-template`: active generated plugin and fixture template intentionally share npm name during reproduction. Changing the template identity changes the generated artifact and cannot be safely justified as a mere cleanup.
- `package/mcp_runtime`, `lib/mcp-client`, `lib/model_protocol`, `lib/shell`: remaining C++ lexical symbol edges, branch-dependent native implementations and third-party header discovery are classified in the native wave report; no cross-platform include rewrite was attempted in this prime scope.
