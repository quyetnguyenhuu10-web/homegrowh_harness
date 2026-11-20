# Wave 4 next-100 — package/tools worker 8

## Scope, baseline and accepted reduction

Only `package/tools/**` and this report were authorized. No changes to other owners, frozen baselines, source checker, source-pinned tests, native terminal runtime, ToolCatalog/Execute, Linux code, or file-role suffixes.

- Immutable narrow baseline: `.verify-audit/include-import-only-baseline-20261107-wave4.json` (**323** direct global, **12** in the surviving baseline SDK owner group of `package/tools`).
- Immutable strict baseline: `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (**1193** global, **15** SDK-owned direct/indirect diagnostics at this owner).
- Final shared-tree audit: **narrow 323 → 292 global; package/tools 12 → 9**, with **0 exact new signatures anywhere**. **Strict 1193 → 1145 global; package/tools 15 → 12**, with **0 exact new signatures anywhere**. The aggregate global reductions include concurrent work outside this owner; this worker claims **three** original, exact SDK direct removals.

Multiplicity-preserving comparisons: narrow `[rule,file,data.target,data.specifier,data.kind,data.reason]`; strict `[rule,file,full data]`. Both audit executables still exit nonzero because frozen pre-existing debt remains; zero-new is based on multiset deltas, not assuming a global clean pass.

## Three accepted source changes

Retained changes are restricted to two files:

1. `package/tools/src/edit_file/index.ts` — removed type-only import of `ToolExecutionContext` from `../_shared/native_tool.shared_leaf.js`; derive **the exact same context type** as `Parameters<typeof runOpenAIExecutableTool>[0]["context"]`. That executor was already called by this entry. This removes a redundant facade → shared runtime implementation dependency without creating a contract alias, a new executor, or any emitted JavaScript.
2. `package/tools/src/todowrite/index.ts` — removed the same redundant shared runtime `ToolExecutionContext` type import; derive from the actual canonical `runOpenAITypeScriptTool` parameter.
3. `package/tools/src/todowrite/index.ts` — removed the independent import of `OpenAIFunctionToolCall` / `OpenAIToolResultMessage` from `../_shared/tool_types.js`. Those types now come from the executor function's existing input and awaited output types, keeping the worker's declared protocol consistent with the actual invocation.

No runtime code, registration, schema, execution flags, terminal lifecycle or HHError fields were touched. Source symbol identity and the existing implementation paths remain intact. No wrapper, duplicate helper, synthetic role alias or additional dependency was introduced.

## Reverted attempts

- Tested replacing two facade type-only imports from `native_tool.shared_leaf.ts` with direct imports from `native_tool.contract.ts`. Despite TypeScript passing, the checker still recorded an **equally invalid facade → contract import**; this changes the exact signature instead of reducing the dependency. **Fully reverted** that attempt before retaining the executor-derived type approach. No new narrow or strict signature remains.
- No attempt to convert `edit_file/index.ts` or `todowrite/index.ts` into additional Public implementation files or re-export wrappers: that migration previously broke source-pinned tests and introduced indirect strict debt.

## Testing and reproducibility

| Check | Observed result |
| --- | --- |
| `npm --prefix package/tools run typecheck` | **PASS** |
| `npm --prefix package/tools run build` (also executed by `npm test`) | **PASS** |
| Nine independently run compiled suites: `process_runtime`, `shell`, `executable_tools`, `read_file`, `write_file`, `refactor_contract`, `view_image`, `computer_use_result`, `model_text` | **9/9 PASS**, each with exit code 0 |
| `npm --prefix package/tools test` (full chained test script) | **FAIL in first `public_api.js` check**: existing test expects `TerminalWrite` and no `TerminalInput`, while current package exports `TerminalInput` and not `TerminalWrite`. Build succeeded; test chain stops at first assertion. Not changed here. |
| Root `npm run verify:quick` | **17/17 PASS**, including regression guardrails **28 pass / 0 fail** |
| Frozen narrow multiset | **package/tools 12 → 9**, **0 global NEW** |
| Frozen strict multiset | **package/tools 15 → 12**, **0 global NEW** |
| `git diff --check` for the two retained source paths | **PASS** |

The test mismatch remains a real compatibility issue for the current terminal package boundary, but a role cleanup worker must not edit tests or change the published terminal contract to satisfy an outdated assertion.

## Remaining nine SDK direct findings and blockers

The remaining exact direct edges at this final snapshot are:

- `edit_file/index.ts → tool_definitions.ts` and `edit_file/index.ts → _shared/openai_executable_tool.ts`: current canonical native edit executor, tool definition and source-pinned legacy implementation; relocating into a new Public file or alias would churn real source identity / prior failing integration. The index must not duplicate tool definition validation or subprocess semantics.
- `registry/registry.public.ts → edit_file/index.ts` and `tools.public.ts → edit_file/index.ts`: owning Public composition currently consumes a legacy facade. Resolving both requires coordinating actual edit-file owner extraction and consumer migrations, not forwarding through another Public or duplicate executor.
- `todowrite/index.ts → tool_definitions.ts` and `todowrite/index.ts → _shared/openai_typescript_tool.ts`: the legacy index still owns its metadata/executor binding, so removing these real runtime imports without relocating the implementation would only hide debt or require duplicated policy.
- `_runtime/tool_host.ts → tool_host_operation.public.ts`: this exact CLI executable bootstrap path is source/deployment-pinned. The five-line bootstrap genuinely invokes the owning Public operation; removing it with string-based module lookup, a fake import, or changing executable path was rejected as a gate-only workaround.
- `_shared/openai_executable_tool.ts → _runtime/process_runner.ts` and `_shared/openai_typescript_tool.ts → _runtime/process_runner.ts`: both concrete adapters need the same canonical child-process lifetime/error/timeout implementation. Making independent duplicated spawn logic or merely renaming `process_runner.ts` to `*.shared_leaf.ts` conflicts with the role and no-duplication constraints. A true owner-level process operation refactor must preserve runtime error and cancellation semantics and coordinate both consumers.

The above were **left unchanged** rather than producing speculative, source-breaking changes. No mapped Windows file was forcibly rewritten, no processes killed, and no other-owner source was edited.
