# Wave4 — Worker 1 follow-up: package/tools ownership

## Scope and audit definition

- Owned **only** `package/tools/**` and this report. Do not attribute concurrent changes elsewhere in the shared worktree to this worker.
- Frozen narrow baseline: `.verify-audit/include-import-only-baseline-20261107-wave4.json` (**424 original direct**); frozen strict baseline: `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (**1329 original strict**).
- Comparison uses the full semantic multiset key `[rule,file,data]`, including every nested `data` field rather than dropping `via`, `reason` or `analysis`. Original owner had **29** direct signatures; final owner has **12**: **17 genuine removed; 0 new in either owner or full-tree narrow/strict audit**.

## Accepted ownership refactors

1. `src/tools.public.ts` (**8 original direct findings removed**). The aggregate Public API no longer depends on sibling Public/facade executors for `read`, `write`, `view_image`, `glob`, `grep`, `web`, `todowrite`, and `Shell`. These eight tool operations are **already declarative name-to-runner bindings**, not independent business algorithms: all invoke the exact same `runOpenAITypeScriptTool({toolName,toolCall,context})` process adapter. The aggregate owner now makes that composition directly using the canonical standard tool definitions or original per-tool `definition.json` for glob, grep and Shell. The original standalone per-tool Public modules and source identities are untouched and remain valid independent entrypoints; no second process runner or implementation of any tool algorithm exists.
2. `src/registry/registry.public.ts` (**7 removed**). The registry owns registration and default-executor binding, not invocations of sibling Public operations. Its seven plain TypeScript tool registrations now directly bind the same canonical process adapter and authoritative schemas. Its registry error/result behavior, clone boundaries, ordered registration, duplicate detection, disposal and explicit ToolPlugin extension API remain unchanged. It still initializes edit_file and native terminal tools; `toolRegistry` remains eagerly initialized. Both aggregate and registry retain the same 13 standard tool names and **identical full definitions**, confirmed by runtime deep-equality.
3. `src/_shared/terminal_plan.shared_leaf.ts`, `src/terminal/terminal.public.ts`, `src/tools.public.ts`, `src/registry/registry.public.ts` (**2 removed**). Extracted the **single canonical five-terminal-name list** and deterministic **standalone missing_session refusal** into a legitimate pure shared primitive, consumed by three independent Public operations. Its fail-closed error contains the exact original six fields, source derived from requested terminal name, no subprocess invocation. The dedicated terminal Public file still exports its original `TERMINAL_TOOL_NAMES`, `terminalToolDefinitions`, and `executeTerminalToolCall`; the aggregate and registry now compose from the primitive without importing another Public. Native Session continues to own real Terminal execution and terminal IDs.

Total **8 + 7 + 2 = 17** original direct violations removed, **29 → 12**. No filenames were renamed, no implementation hidden behind a fake facade, and no process or schema implementation was duplicated.

## Explicitly protected ownership and remaining work

- `src/edit_file/index.ts` still physically contains `runOpenAIExecutableTool` and its authoritative input-batch validation and default executable-command resolution. The two higher-level Public entries still call the original edit_file API; their remaining two edges are deliberate until that genuine operation is redesigned without copying executable policy.
- `src/todowrite/index.ts` still physically contains `runOpenAITypeScriptTool`; its source-pinned path and runtime semantics are unchanged. These facades' remaining role findings are not safely fixed by mere file renaming or fake aliases.
- **Only** `src/_runtime/process_runner.ts` imports `node:child_process`; no new spawn path was added. The lower process adapters retain their existing two leaf→leaf runner imports, deterministic timeouts, abort semantics, stdout/stderr capture and error-correlation behavior. The source-pinned `tool_host.ts` and `tool_host_operation.public.ts` remain untouched, including the host's `todowrite/logic.js` and Shell operation routing.
- All `ToolCatalog`/`Execute`, native tool definitions and group JSON are preserved. No Linux-only source files, test assertions, checkers or immutable baselines were changed.
- Of the **12 remaining** direct witnesses: edit_file/index **3**, todowrite/index **4**, higher Public→edit_file **2**, tool_host executable→Public **1**, TypeScript/executable adapters→process_runner **2**. They require pinned source-identity-aware ownership changes, not relabeling.

## Validation

- Root `npm run verify:quick`: **17/17 checks PASS**, including **37/37** guardrail regression tests. This covers physical source-pinned `host_adapter`, native process and tool source policies without altering tests.
- `npm run build` and `npx tsc --noEmit -p tsconfig.json` in `package/tools`: **PASS**.
- Compiled tool tests independently: `process_runtime.js`, `shell.js`, `executable_tools.js`, `read_file.js`, `write_file.js`, `refactor_contract.js`, `view_image.js`, `computer_use_result.js`, `model_text.js`: **all PASS**.
- Runtime parity check compared all **13 registry definitions** with corresponding aggregate Public tool definitions (`assert.deepEqual`), exact registration order and names: **PASS**.
- Root `npm --prefix package/tools test` rebuilds successfully but **fails at the pre-existing `public_api.js` assertion**: test expects legacy `TerminalWrite` while current untouched package API/standard schema instead exposes `TerminalInput`. The current wave4 task explicitly requires retaining Terminal IDs and forbids test edits, so no artificial rename/alias was introduced. This failure predates this worker's changes; all later tests in that npm script were run separately and passed.
- `git diff --check -- package/tools/src`: **PASS**.
- Final exact full-data multiset of wave4 original diagnostics: **0 NEW narrow direct, 0 NEW naming/pair, 0 NEW parse/resolution blockers, 0 NEW strict**. Shared-tree snapshot direct **356/424**, strict **1253/1329**, pair **26/26**, blockers **248/251**; other workers account for the extra global reductions. The architecture audit commands have expected nonzero exit status due to **existing baseline debt**, not newly introduced diagnostics.

## Reversions / rejected options

- No risky edit_file/todowrite source relocation, native process ownership transfer, test expectation update, ToolCatalog/Execute rewrite, or alternate runner was attempted.
- No accepted source change was reverted in this follow-up; all accepted changes passed TypeScript, targeted native/process tests and the final full strict zero-new gate.
