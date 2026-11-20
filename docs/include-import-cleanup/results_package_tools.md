# package/tools — narrow include/import-only cleanup

**Disposition: BLOCKED_RISK / no source refactor retained.** All attempted root-cause changes that reduced direct role diagnostics were reverted after independent test or semantic-gate review. No source paths were renamed, no checker/baseline/test assertions were edited, and no known executable/API behavior was sacrificed to reduce an audit count.

## Scope, frozen baseline and final metrics

- Owner: `package/tools/**` and this report only. Other workers/prime concurrently own other areas.
- Immutable reference: `.verify-audit/include-import-only-baseline-20261107.json`, profile `file-role-include-import`.
- Checker: `node .verify-audit/run-include-import-only.mjs` (invoked read-only; its normal generated JSON readout is used for comparison, **not** the baseline).
- Compared owner `directDiagnostics` by *multiset*, with exact key `[rule, file, data.target, data.specifier, data.kind, data.reason]`. This profile considers literal include/import/re-export/require references and file-named roles, **not C++ lexical function/call/symbol inference**.

| Owner metric | Frozen baseline | Final | Change |
| --- | ---: | ---: | ---: |
| Direct SOURCE_ROLE_BOUNDARY | **30** | **30** | **0** |
| NEW direct semantic signatures | — | **0** | — |
| File role/naming/pair diagnostics | **0** | **0** | **0** |
| Parser/resolution blockers | **0** | **0** | **0** |

**No new direct findings; no old findings suppressed.** The narrow repository checker still exits 1 overall because genuine findings remain elsewhere as well. Final `package/tools` owner direct baseline equals final **exactly**, not just in count.

## Trial 1 — physically moving the edit_file executor to its Public owner: REVERTED

**Trial paths (all reverted):**
- Restored original already-dirty `package/tools/src/edit_file/index.ts`.
- Created then deleted `package/tools/src/edit_file/edit_file.public.ts`.

The trial moved the **actual** edit argument validation, default native executable selection, definition construction and `runOpenAIExecutableTool` invocation to an independent `edit_file.public.ts`. The original `index.ts` became a stable direct re-export; the real native command and `import.meta.url` remained inside the same `edit_file/` directory, and no command/argument policy was intentionally changed. Narrow audit temporarily went **30 → 27**, with three source-role edges removed and zero added, and typecheck/build plus `executable_tools` and `refactor_contract` tests passed.

**Rejection reason:** `node dist/tests/process_runtime.js` expressly checks the *source text* of `src/edit_file/index.ts` for `runOpenAIExecutableTool` and failed with `edit_file must execute through the executable adapter`, even though the new Public owner still invoked the real adapter. Preserving a fake string/comment in the facade or changing test expectations to hide this mismatch is prohibited. Reverted without altering that test.

## Trial 2 — physically moving the todowrite TypeScript dispatcher to its Public owner: REVERTED

**Trial paths (all reverted):**
- Restored original already-dirty `package/tools/src/todowrite/index.ts`.
- Created then deleted `package/tools/src/todowrite/todowrite.public.ts`.

The trial moved the actual definition metadata initialization and `runOpenAITypeScriptTool` dispatch function into `todowrite.public.ts`, preserving the original `index.ts` exports as direct re-exports and leaving the child-host `todowrite/logic.ts` unmodified. During this trial the narrow audit temporarily reached **30 → 23** (7 total removed, 0 added). Typecheck/build and the targeted executable/refactor tests passed.

**Rejection reason:** the next test in `process_runtime` checks the literal source text of `src/todowrite/index.ts` for `runOpenAITypeScriptTool`; after separately reverting Trial 1, this test failed `todowrite must execute through the TypeScript process adapter`. The implementation did still call the adapter from the Public file, but the direct source-identity assertion is authoritative for this task. Reverted Trial 2, not the test.

## Trial 3 — switch type-only imports to canonical data contract: REVERTED

**Trial paths (restored exactly to previous dirty source state):**
- `package/tools/src/edit_file/index.ts`
- `package/tools/src/todowrite/index.ts`

Both original modules had imported `ToolExecutionContext` as a type via `_shared/native_tool.shared_leaf.ts`, even though that module re-exports the same type directly from the declaration-only `_shared/native_tool.contract.ts`. Changing these to import the contract directly passed typecheck/build, `process_runtime`, `executable_tools`, `refactor_contract` and `model_text` tests. However, because **a file named `index.ts` is a facade under the requested named-file role gate**, it classifies these contract imports as **new improper direct imports as well**:

- Removed old `index.ts → native_tool.shared_leaf.ts` imports: **2**.
- Added new `index.ts → native_tool.contract.ts` import diagnostics: **2**.
- Net total remained 30, but **zero-new-edge requirement was violated**. Both imports were restored immediately. No contract import renaming/alias was retained to game the gate.

## Final validation after complete reversion

All validation was performed within the package owner on Windows. The package `npm test` script builds and then stops on the first failed test; its failure must not be misrepresented as a full suite pass.

| Command / group | Result |
| --- | --- |
| `npm run typecheck` | **PASS** |
| `npm run build` | **PASS** |
| `node dist/tests/process_runtime.js` | **PASS** after reversion |
| Nine compiled package test entrypoints excluding `public_api` | **9/9 PASS** when run separately |
| `npm test` | **FAIL**, at known pre-existing `tests/public_api.ts` schema mismatch |
| Immutable owner multiset audit | **30 → 30; 0 removed; 0 added** |
| Owner naming diagnostics | **0 → 0** |
| Owner resolution blockers | **0 → 0** |

The nine individually passing test files were `process_runtime`, `shell`, `executable_tools`, `read_file`, `write_file`, `refactor_contract`, `view_image`, `computer_use_result` and `model_text`. They exercise subprocess timeouts, native executable adapter framing, tool dispatch, file read/write envelopes, Shell, view_image, computer-use results and recursive six-field errors.

**Known unchanged full-suite failure:** `tests/public_api.ts` expects `TerminalWrite` among the `@hh/tools` exports, whereas the actual current source exports `TerminalInput`. The current tests also refer to old TerminalWrite parameters. No public export/definition or test assertion was changed in this owner task, as instructed.

## BLOCKED_RISK and remaining 30 direct findings

Under the frozen literal-import-only owner view:

| Direct boundary cluster | Count | Reason no safe change was retained |
| --- | ---: | --- |
| `edit_file/index.ts` facade → runtime definitions/executor/types | **3** | Real native dispatch is source-pinned by `process_runtime`; physical relocation fails without changing tests or fabricating source matches |
| `todowrite/index.ts` facade → definition/TypeScript process executor/types | **4** | Same exact source-pinned assertion for `runOpenAITypeScriptTool` |
| `registry/registry.public.ts` → other tool Public or entry modules | **9** | Default registry simultaneously owns the real registration order, object identities, cloned definitions and disposal; injection or relocating its class/factory requires a cross-API refactor and proof, not speculative imports |
| `tools.public.ts` → other tool Public or entry modules | **10** | Package-wide `ToolCatalog`/dispatch composition currently directly obtains per-tool metadata and executors; moving/re-creating these would risk public surface and tool execution identity |
| `_runtime/tool_host.ts` → `tool_host_operation.public.ts` | **1** | Stable native child source path explicitly asserted by `process_runtime`; must still invoke `runToolHost()` and preserve stdin/stdout/worker boundary |
| `_shared/openai_executable_tool.ts` and `_shared/openai_typescript_tool.ts` → `_runtime/process_runner.ts` | **2** | Native process runner must remain the **only** source importing `node:child_process`, also asserted by `process_runtime`; copying spawn/timeout/abort behavior into adapters or moving it behind a facade violates the test or creates duplicate process policies |
| `_shared/openai_typescript_tool.ts` → `_shared/tool_host_response.ts` | **1** | Actual child JSON/HHError protocol decoding has direct tests importing `tool_host_response.ts`; duplicating its decoder or installing wrapper aliases would risk response correlation and violate anti-gaming constraints |
| **Total** | **30** | |

The `registry` and top-level `tools.public.ts` graph is not fixable by a trivial suffix rename: their current cross-Public imports are real composition dependencies. A broad factory/provider injection rewrite would touch the provider-visible schemas, default registry singleton, tool definitions, terminal tool names and potentially dynamic execution ordering—outside the safety budget here.

No `ToolCatalog`, `Execute`, terminal IDs, standard tool schema, native executable deployment path, process cancellation, timeout, output framing, six-field error, tool result, source gate, role checker, test expectation or Linux code was changed. All original dirty source edits from earlier work remain. **Retained source paths: none.** **Reverted trial paths: only those listed above.** The report is the sole retained artifact.

**Handoff:** Worker 3 correctly declined unproven reductions. Owner remains 30 direct findings with zero new signatures and an unchanged known full-test fixture failure. Prime owns any future decision to revise explicit source-identity test contracts or to authorize a broader registry/runner redesign; this worker did not touch those contracts.
