# Wave 3 — `package/tools` owner (worker 6)

**Disposition: one real dependency-ownership fix accepted and verified; 1 worker-owned direct finding removed; zero new direct/strict signatures from that fix.** The shared worktree also received concurrent edits to `edit_file` and `todowrite` **not authored or accepted by this worker**. Those foreign edits caused 4 new strict indirect witnesses and a source-path test failure, which are explicitly excluded from this worker's accepted reduction.

## Scope, baseline and checkpoints

- Authorized: `package/tools/**` and `docs/include-import-cleanup/wave3_results_package_tools.md` only; Windows only. Read `docs/ENGINEERING_RULES.md` and `docs/include-import-cleanup/results_package_tools.md` before editing.
- Immutable narrow `.verify-audit/include-import-only-baseline-20261107-wave3.json`: root **524 direct / 47 pairing / 3 literal cycles / 252 resolution blockers**, owner **30 direct**, **0 pair**, **0 blocker**.
- Immutable broad `.verify-audit/include-import-strict-baseline-20261107-wave3.json`: root **1469 strict**, owner **33 strict**.
- After each worker-owned group, compared exact diagnostic **multisets** by `[rule,file,data.target,data.specifier,data.kind,data.reason]`, preserving duplicate counts and checking both direct/naming/blockers and broad strict witnesses, not mere numeric totals. Both checkers and reference baselines were read-only.

| Checkpoint | Narrow owner direct | Strict owner | New owner witnesses | Attribution |
| --- | ---: | ---: | ---: | --- |
| Immutable frozen Wave 3 | **30** | **33** | — | Baseline |
| Before worker changes, two stale rejected contract imports reappeared in local checkout | **30**, 2 old removed + 2 new | **35**, 4 new (direct and indirect) | **2 narrow / 4 strict** | Previous/concurrent dirty-tree state; not accepted |
| After restoring the two imports to their documented, frozen shared owner | **30** | **33** | **0** | Restored frozen type import paths |
| **After only worker's accepted decoder extraction** | **29** | **32** | **0 narrow / 0 strict** | **Actual worker contribution: −1** |
| Later shared checkout, **foreign concurrent Public `edit_file` / `todowrite` moves** | **22** | **27** | **0 narrow / 4 strict indirect** | **Not worker-owned; do NOT count additional −7** |

The last strict owner snapshot added these exact **four foreign** `INDIRECT_SOURCE_BOUNDARY` witnesses relative to the frozen baseline, with the path `.../index.ts → .../*.public.ts`:

1. `src/registry/registry.public.ts → src/edit_file/edit_file.public.ts` through `src/edit_file/index.ts`.
2. `src/registry/registry.public.ts → src/todowrite/todowrite.public.ts` through `src/todowrite/index.ts`.
3. `src/tools.public.ts → src/edit_file/edit_file.public.ts` through `src/edit_file/index.ts`.
4. `src/tools.public.ts → src/todowrite/todowrite.public.ts` through `src/todowrite/index.ts`.

At that later snapshot, global narrow owner counts were root **524 → 426** direct, **47 → 26** pair, **252 → 251** blockers, **3 → 3** cycles. The global strict checker was **1469 → 1334** with the above four new owner strict witnesses and a separate unrelated `CPP_AMBIGUOUS_SYMBOL run_platform` at `package/tool_runtime/src/tool_runtime/process/execution.process.support_public.cpp`. **The global gates do not pass a zero-new check at that shared-tree snapshot.** This worker never attributed the concurrent reduction or new witnesses to its accepted fix.

## One accepted real source-ownership correction — canonical tool-host response decoder

Accepted worker-authored source paths:

1. `src/_shared/tool_error.shared_leaf.ts`
2. `src/_shared/tool_host_response.ts`
3. `src/_shared/openai_typescript_tool.ts`

Physically moved the **entire original** `decodeToolHostResponse` implementation (the JSON decoder, strict successful result/content/image validators, read-files type validation, call-id correlation and failure branch checking recursive six-field HHError) from the single-purpose private `tool_host_response.ts` leaf **into the existing canonical `tool_error.shared_leaf.ts`**. That shared primitive already owns the sole `isHHError` runtime validator, so the exact original implementation now validates child responses *in the same owner* as the established cross-process HHError contract, without importing another implementation leaf or duplicating any validator.

`openai_typescript_tool.ts`, the parent-process tool adapter, now consumes that canonical shared decoder directly rather than importing another private leaf. The original, tested path `tool_host_response.ts` remains an export-only compatibility entry for `decodeToolHostResponse`, **the identical function object**, without another implementation or hidden state. Its retained path is required by existing tests and source consumers. This is a source-implementation relocation, not a role-only rename, duplicate decoder, fake tool operation, test exception or loose type definition.

**Exact accepted direct removal:** `SOURCE_ROLE_BOUNDARY` from `src/_shared/openai_typescript_tool.ts` to `src/_shared/tool_host_response.ts` (`./tool_host_response.js`, kind `import`); no new direct/indirect source witness in either gate at the independently verified checkpoint (owner narrow **30 → 29**, broad strict **33 → 32**). The remaining 29 frozen-owner direct source roles were explicitly deferred.

## Rejected/restoration and concurrent edits — provenance

- **Previous-work recovery:** on entering this owner, `edit_file/index.ts` and `todowrite/index.ts` had `ToolExecutionContext` type imports pointing to `../_shared/native_tool.contract.js`, exactly the rejected Trial 3 from `results_package_tools.md`; these produced **two newly introduced direct** and **two additional strict indirect** witnesses. Restored those two imports to `../_shared/native_tool.shared_leaf.js` to reproduce the frozen baseline, before implementing the independent decoder fix. No test changed. Subsequently, **another session replaced the whole two files** with Public reexports, superseding these lines; those later moves are foreign and were not accepted by this worker.
- **Foreign Public moves:** during final review, the shared files were concurrently changed to facade reexports of `edit_file.public.ts` and `todowrite.public.ts`; those modules had not existed at earlier checkout inspection. This worker did **not** request, implement or count that previously rejected architecture. Prime instructed preservation of these concurrent changes. An attempted restoration was **blocked by Windows mapped-file locks on both `index.ts` files**, so neither source index was overwritten. The same interrupted command transiently removed two foreign Public trial files; they were **immediately recreated with their exact prior observed implementation and import paths** from a read taken before the attempt, and typecheck/build subsequently passed. No intentional modification to either foreign Public/index implementation is retained by this worker. Further changes to those files were stopped on prime's instruction.
- **Own reverted source trials:** none. The only accepted worker code is the three decoder paths listed above. No generated artifacts were checked in, no checker/baseline/test/manifest/terminal schema or native executable source path was edited by worker 6.

## Validation and exact failures

| Command / evidence | Result and timing |
| --- | --- |
| `npm run typecheck` | **PASS** after canonical decoder extraction and again after concurrent edits |
| `npm run build` | **PASS** after decoder extraction and again after concurrent edits; standard ignored `dist` generated by existing build |
| Independently run `node dist/tests/process_runtime.js`, `executable_tools.js`, `refactor_contract.js`, `view_image.js`, `computer_use_result.js`, `model_text.js` | **6/6 PASS** before external Public changes |
| Independently run `node dist/tests/shell.js`, `read_file.js`, `write_file.js` | **3/3 PASS** before external Public changes; **9/9 compiled non-public-api test modules passed** at the worker-owned stable checkpoint |
| Direct runtime identity assertion `decodeToolHostResponse` from the original path === canonical shared implementation; parse actual six-field HHError | **PASS** |
| `npm test` package script | **FAIL** at the unchanged **first** `dist/tests/public_api.js` test, expected provider-facing `TerminalWrite`, actual `TerminalInput`; package script stops before remaining files. Pre-existing documented fixture mismatch, not from decoder extraction |
| Rebuilt and reran `node dist/tests/view_image.js` + `computer_use_result.js` **after** foreign Public edits | **2/2 PASS**: image bytes, decoded content and correlated tool-host result unchanged |
| Rebuilt and reran `node dist/tests/process_runtime.js` **after** foreign Public edits | **FAIL**, newly reintroduced source-identity mismatch: `edit_file/index.ts` no longer physically contains `runOpenAIExecutableTool`, exactly the previous report's rejected Public move |
| `git diff --check -- package/tools` | **PASS** |

No independent authenticated provider session, actual TerminalWrite/TerminalInput schema migration or live device/browser/terminal run was claimed. Linux implementation was left alone.

## Remaining `BLOCKED_RISK`

The earlier tools report's substantive blockers remain: source-pinned `edit_file/index.ts` and `todowrite/index.ts` paths and native command adapters; Public tool registry and tool catalog importing per-tool Public implementations (19 originally frozen direct links); `_runtime/tool_host.ts` stable spawned entry invoking its owning Public operation; two private process adapters needing the only `process_runner.ts` source that is allowed by the literal `process_runtime` test to import `node:child_process`. Moving or cloning runner spawn/timeout/cancellation risks native toolhost, terminal IDs, Session execution and output framing. Do **not** count a swapped source prefix, a role alias or a facade re-export as a fix if strict indirect witnesses appear. Preserve six-field HHError, ToolCatalog/Execute and `TerminalInput` source identity.

**Baton to prime:** count only **1 validated worker-owned finding removed** from this owner toward the user's global 100-finding goal. The two foreign Public moves are awaiting their own owner's resolution because they add 4 strict indirect violations and fail a source-identity regression test. The shared worktree's arithmetic is not a substitute for exact zero-new gating of each accepted group.
