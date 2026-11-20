# Wave 3 follow-up — `package/tools` strict regression fix (worker 6)

**Result: SUCCESS for the requested regression.** Restored the **two existing, source-pinned tool implementations** from rejected Public facade moves back into their original `index.ts` module paths, removed the two now-unreferenced Public trial files, and eliminated **all four newly introduced `INDIRECT_SOURCE_BOUNDARY` witnesses** from the shared worktree. The full strict and narrow gates show **zero new semantic signatures compared to the frozen Wave 3 baselines**, while retaining the previous valid shared decoder cleanup. No test/checker/baseline, native root C++, tool schema, terminal or Linux change was made.

## Authorization, source ownership and preservation

- Only source scope: `package/tools/**`; only report: `docs/include-import-cleanup/wave3_regression_fix_package_tools.md`.
- Frozen narrow: `.verify-audit/include-import-only-baseline-20261107-wave3.json` (**524** direct, **47** pairing/naming, **3** cycles, **252** parse/resolution blockers; owner `package/tools/**` **30** direct).
- Frozen strict: `.verify-audit/include-import-strict-baseline-20261107-wave3.json` (**1469** root, **33** owner strict).
- Additional pre-regression-fix snapshot: `.verify-audit/include-import-strict-final-20261107-wave3.json` (**1327** root, **27** owner strict), which still contained four new indirect signatures involving `edit_file.public.ts` and `todowrite.public.ts`.
- Prior report: `docs/include-import-cleanup/wave3_results_package_tools.md`. Followed its documented rejection of the prior Public moves, especially the source-path assertion in `tests/process_runtime.ts`.
- The valid previous fix in `src/_shared/tool_error.shared_leaf.ts`, `src/_shared/tool_host_response.ts`, and `src/_shared/openai_typescript_tool.ts` remains **untouched**: one shared canonical child-response validator, exact six-field HHError, and stable original decoder import identity.

## Actual source repairs

| Path | Final action | Rationale |
| --- | --- | --- |
| `package/tools/src/edit_file/index.ts` | Restored the complete original `EDIT_FILE_*` definitions, `executeEditFileToolCall` validation and *actual* `runOpenAIExecutableTool` invocation | Makes the originally source-pinned native command executor live at its documented module identity again |
| `package/tools/src/todowrite/index.ts` | Restored the complete original TypeScript tool definition and *actual* `runOpenAITypeScriptTool` call | Preserves the original process adapter invocation and package export path |
| `package/tools/src/edit_file/edit_file.public.ts` | Deleted after confirming zero remaining production references | Rejected, single-purpose Public compatibility trial; no second native executor implementation remains |
| `package/tools/src/todowrite/todowrite.public.ts` | Deleted after confirming zero remaining production references | Same rejected Public trial; no duplicate TypeScript dispatcher remains |

Both restored `index.ts` bodies were checked **textually identical (after trimming surrounding whitespace)** to their immediately preceding Public implementation bodies **after only restoring** `ToolExecutionContext`'s import from `../_shared/native_tool.contract.js` to the original `../_shared/native_tool.shared_leaf.js`. This preserves the frozen source-role dependency graph instead of adding the previously rejected facade → contract edge. Original per-tool `moduleUrl: import.meta.url` is again evaluated in the actual original `edit_file/index.ts` module, preserving executable discovery/path identity. `todowrite` retains its original child-host load and call behavior. Did not change `tool_definitions.json`, `ToolCatalog`, `Execute`, native process runner, terminal ID behavior, `TerminalInput`, toolhost IPC, error envelopes or tool ordering.

No current/unrecognized edits were overwritten. The two trial Public files were inspected before removal, matched the restored implementation bodies, and were verified to have **no remaining `package/tools/src` references** after restoration. The patch completed normally; **no Windows mapped-file write refusal** occurred on this follow-up, and no process was killed or forced.

## Exact checker outcomes

Ran `node .verify-audit/run-include-import-only.mjs` and `node scripts/architecture/check_source_boundaries.mjs --language all --format json --max-diagnostics 0`, comparing frozen diagnostics as **multisets**. Narrow signature key: `[rule,file,data.target,data.specifier,data.kind,data.reason]`; strict signature: `[rule,file,data]` (including indirect `via` chain). Repeated diagnostics count separately. No checker, frozen reference JSON or test fixtures were edited.

| Gate | Frozen Wave 3 | Current after repair | New vs frozen |
| --- | ---: | ---: | ---: |
| Root narrow direct | **524** | **425** | **0** |
| Root narrow pairing/naming | **47** | **26** | **0** |
| Root narrow parse/resolution blockers | **252** | **251** | **0** |
| Root narrow cycles | **3** | **3** | No cycle added |
| `package/tools` narrow direct | **30** | **29** | **0** |
| `package/tools` narrow pairing/blockers | **0 / 0** | **0 / 0** | **0 / 0** |
| Root strict | **1469** | **1329** | **0** |
| `package/tools` strict | **33** | **32** | **0** |

**The sole old exact owner signature still removed from frozen baseline** is the previous valid decoder source relocation: `SOURCE_ROLE_BOUNDARY`, `package/tools/src/_shared/openai_typescript_tool.ts → package/tools/src/_shared/tool_host_response.ts`, kind `import`. This follow-up **does not claim** the seven additional narrow reductions from the rejected Public facades; those dependencies are original frozen debt and were intentionally restored to honor source identity.

**Specific requested four strict regressions eliminated**, versus the immutable pre-repair strict *final* snapshot:

1. `src/registry/registry.public.ts → src/edit_file/edit_file.public.ts` through `src/edit_file/index.ts`.
2. `src/registry/registry.public.ts → src/todowrite/todowrite.public.ts` through `src/todowrite/index.ts`.
3. `src/tools.public.ts → src/edit_file/edit_file.public.ts` through `src/edit_file/index.ts`.
4. `src/tools.public.ts → src/todowrite/todowrite.public.ts` through `src/todowrite/index.ts`.

Compared with the previously written strict *final* snapshot, root strict went **1327 → 1329** and owner **27 → 32**. This is expected and **not regression** relative to the frozen source-role baseline: the four newly introduced indirect witnesses were eliminated, while earlier original/frozen `index.ts` role and implementation findings reappeared. The exact frozen multiset comparison is authoritative; no new root/owner strict witness remains at this checked point.

## Build and regression tests

| Validation | Outcome |
| --- | --- |
| `npm run typecheck` in `package/tools` | **PASS** |
| `npm run build` | **PASS** |
| `node dist/tests/process_runtime.js` | **PASS**: original source-pinned `runOpenAIExecutableTool`, `runOpenAITypeScriptTool`, one `process_runner.ts` importing `node:child_process`, and original spawned child entry assertions restored |
| All 9 individually executed compiled test entrypoints (`process_runtime`, `shell`, `executable_tools`, `read_file`, `write_file`, `refactor_contract`, `view_image`, `computer_use_result`, `model_text`) | **9/9 PASS** |
| `npm test` (rebuild then sequential full package test script) | **FAIL at existing first `public_api.js` fixture** only: expected old `TerminalWrite`, actual package export is `TerminalInput`; script stops at that assertion, so cannot report the full script passing |
| `git diff --check -- package/tools` | **PASS** |

The known `TerminalWrite` / `TerminalInput` fixture mismatch existed before this follow-up; test expectations, public tool exports and terminal names were not modified to mask it. The nine independently executed test entrypoints establish coverage despite the early stop in the umbrella `npm test` script.

## BLOCKED_RISK and handoff

Original frozen role violations remain for `edit_file/index.ts`, `todowrite/index.ts`, the real Public registry/tool catalog composition, the source-pinned native process adapter and process host. Eliminating those without source-path test updates or redesigned ownership requires a separate approved workflow, not a fake Public role alias, bypass or duplicated helper. **No risky trial was retained; no new checker/test/baseline artifacts were authored.**

**Prime handoff:** the four new strict indirect violations from the rejected shared-tree Public moves are **all eliminated**, both source-path assertions are restored, the previous single true decoder source improvement remains, and exact narrow and strict frozen-baseline multisets have **0 new diagnostics** at the tested checkpoint. Count this task as **regression repair**, not four new gross cleanup wins, and do not count the old debt reintroduced to match the frozen baseline as new strict violations.
