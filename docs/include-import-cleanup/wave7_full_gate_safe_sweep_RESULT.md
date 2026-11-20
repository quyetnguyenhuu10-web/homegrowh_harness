# Wave 7 — One-pass full import/include safe sweep (8 November 2026)

## Contract
User authorized one exhaustive **safe-first** pass over source-role include/import gate and the broader authored-source strict gate. Goal is to remove every diagnosis with a justified local fix, not hit an arbitrary score. Preserve all previously dirty foreign changes; do not alter source gate checker, immutable baselines, existing tests or source-pinned contract expectations; do not rename file roles, use fake aliases/shared leaves, suppress excluded source, duplicate a canonical implementation, or ignore new full-data diagnostic signatures. Keep risk-bearing Linux, RAII, IPC, Session/terminal, UI/lifecycle and public package boundaries unchanged unless a real targeted build/test proves safety.

Frozen Wave 4 reference:
- `.verify-audit/include-import-only-baseline-20261107-wave4.json`: 323 original direct literal diagnostics.
- `.verify-audit/include-import-strict-baseline-20261107-wave4.json`: 1,193 strict source diagnostics.

**Actual live start** before Wave7 changes:
- `.verify-audit/wave7-start-narrow.json`: 257 direct, 26 header/pair, 247 resolution blockers, 1 cycle.
- `.verify-audit/wave7-start-strict.json`: 1,096 broad strict.
- 18 strict and 14 narrow *non-direct* blocker signatures had already appeared since frozen Wave4 in newly authored/generated `plugins/codex_gateway/src/backend` resets and worker `.mts/.mjs` source pairs. These are **pre-existing to Wave7** and are not counted as newly introduced by this pass.

## Final, full-root exact semantic scan

| Gate | Wave7 live start | Final Wave7 checkpoint | Wave7 reduction | New vs Wave7 start |
| --- | ---: | ---: | ---: | ---: |
| Direct literal include/import `SOURCE_ROLE_BOUNDARY` | 257 | **255** | **2** | **0** |
| C++ header/implementation/pair diagnostics | 26 | **26** | 0 | **0** |
| Narrow resolution / parser blockers | 247 | **247** | 0 | **0** |
| Literal include/import cycles | 1 | **1** | 0 | **0** |
| Full strict source diagnostics | 1,096 | **1,062** | **34** | **0** |

Reproducible checkpoint files: `.verify-audit/wave7-checkpoint-narrow.json` and `.verify-audit/wave7-checkpoint-strict.json`. Both were produced by the existing unmodified checker. The comparison uses the complete semantic diagnostic multiset `[rule,file,full data]`, preserving duplicate counts rather than comparing totals or ignoring new paths. Wave4 original direct reductions cumulatively amount to **323→255 = 68**, including prior waves; **this Wave7 contributes 2**. Broad strict net is 1,193→1,062, but **18 preexisting new** exact signatures from Codex remain relative to Wave4. **Do not claim zero new relative to Wave4.** The source gate remains non-green overall because many verified risky findings remain.

## Accepted real ownership corrections

1. **Event Port public C++ error contract**. `lib/event_port/include/event_port` no longer includes the private `src/error/error.shared_leaf.h`. Original canonical six-field `event_port::Error`, `Result<T>`, `Result<void>`, and `to_json` definitions were physically moved *unchanged* into new `lib/event_port/include/event_port_error.contract.h`. Internal `error.shared_leaf.h` now owns only exception/native error translation and imports that public contract. The CMake target explicitly lists the new public header. The exact original direct include violation is removed with no runtime duplication/alias/ABI change. Native MSVC Debug target builds and EventPort/error schema tests passed.
2. **Chat Workspace published protocol declaration dependency**. `plugins/chat-workspace/src/production_web/bridge.ts` now imports only the official `@hh/desktop-protocol/types` declaration entry, rather than reaching into `package/desktop_protocol/src/protocol.public.ts`. The plugin declares the actual local package dependency in `package.json`, with corresponding `bun.lock` update. Plugin typecheck and full build passed; no UI/CSS/scroll/Session behavior changed. This removes the second original direct source-identity violation.
3. **Sixteen truthful native Shared Leaf justifications**. Twelve existing actual C++ primitives in account sandbox, Computer Use, File Lock, Message Hub, model protocol, and terminal acquired `@shared-leaf-reason` and `@shared-leaf-alternatives` without runtime changes; the other four are in `package/tool_runtime` error, path-text, process-result and runtime passive-type headers. All required reasons justify a real common primitive and explain why Public-only orchestration or duplicated representations would be worse. The strict gate confirms those missing-justification diagnostics have been removed. No role suffix was renamed.

## Rejected and rolled back
- `package/tools/src/todowrite/index.ts` physical Public extraction temporarily reduced 2 direct and 3 strict diagnostics with no new static findings, but source-pinned `tests/process_runtime.ts` explicitly requires the adapter call to remain in that exact file. The extraction and newly added file were completely rolled back; the rebuilt `process_runtime` test passed. **Do not credit** the temporary reductions.
- Open File FileIcon/Public or package-export moves, plugin alias/default registry/loader source moves and mapped Windows source rewrites were not accepted without preserving the original strict full-data contract, standalone caller paths and test/build guarantees.

## Risk retained deliberately
- **Codex Gateway**: 14 non-direct narrow blockers and 18 broad strict exact signatures not in frozen Wave4, concentrated in source-pinned new `resets.mts`, `resets.worker.mts`, generated `.mjs` siblings, `gateway` and `setup-panel` resolution ambiguity. Cleaning by deleting, renaming or hiding the runtime source would break current tests/packaging without a coordinated generation redesign.
- **C++ native**: Linux-only file system/sandbox/secrets leaf-to-leaf includes (cannot cross-platform verify safely on Windows), Windows ConPTY/terminal broker request and state headers, error/event native adapters, Public-to-Public lexical symbol references, compiler-dependent branches, and orphan private headers that require actual source ownership surgery. Keep ABI, RAII, concurrency, leases and event delivery correct; don't erase a needed include for score.
- **SDKs, Host, TUI, plugins**: source-pinned Public-to-Public React composition; private leaf facades retaining historical entry paths; Loader/Service/discovery and error-contract/runtime export identity; terminal/Session DB/cache and retry/restore; icon SDK sharing across two standalone plugins; deliberate dynamic imports/loaders. A mere transitive alias, duplicate implementation or direct role-file suffix rename does not remove architectural debt.
- **Other strict-only source anomalies**: pre-existing Bun-only migration script `bun:sqlite`, false-positive lexical `Function.prototype.toString.call` in tool-status error capture, genuine plain-JS compatibility plugin entries, source/export ambiguity in MCP Workspace's two real entries, demo template npm package identity and canonical shared Error-contract runtime/declaration root exports. Preserve until an isolated migration can retain tests and built artifact identity.

Detailed scope reports:
- `docs/include-import-cleanup/wave7_native_safe_sweep.md`
- `docs/include-import-cleanup/wave7_ui_plugin_safe_sweep.md`
- `docs/include-import-cleanup/wave7_core_sdks_safe_sweep.md`

## Validation and known unrelated failures
- **MSVC 2019 Debug**: seven native libraries, post-split EventPort, full `sessions_v2` library and five focused test binaries built PASS; **CTest 6/6 PASS**, including EventPort schema, Message Hub binary, ModelProtocol estimate, terminal output and account_sandbox error schema.
- `npm run verify:quick` final rerun: **16/16 PASS**, guardrail regression **28/28 PASS**; a separate overlapping scan temporarily reported **15/16** because `check_ownership` read a disappearing React SDK `.test-artifacts` file, not a stable source diagnostic. Final validated rerun succeeded without editing the checker.
- Source checker in-memory selfcheck **55/55 PASS**.
- `npm --prefix package/plugin test`: **49/49 PASS**; `npm --prefix lib/conversation-store test`: **94/94 PASS**; `npm --prefix lib/session-runtime-v2 run typecheck`: **PASS**.
- UI/SDK owner typechecks and full Chat Workspace plugin build PASS; ChatUI React full suite **14/14 PASS**; GitHub **4/4**, Open File **6/6**, Codex **28/28**.
- `npm --prefix package/tools run typecheck` and build PASS, `process_runtime` targeted PASS after trial rollback. Its entire test script still fails at a **pre-existing** public API assertion expecting `TerminalWrite` although source currently publishes `TerminalInput`; source/test contract left unchanged here.
- Preview-focused suite **4 PASS / 1 FAIL** on pre-existing Todo/Approval DOM ordering, unrelated to import-only changes.
- Scoped `git diff --check` for authored changes PASS; no baseline or checker files edited.

**Result:** full repository scanned, locally safe fixes accepted only with evidence, all risk-bearing edges explicitly retained. The user-requested safe pass is complete; neither direct nor strict gate has been claimed globally green.

## Post-wave follow-up: Computer Use CLI compile regression corrected

A separate full `homegrowth_harness_cli` build exposed Wave6's erroneous assumption that `src/computer_use_v2/main.cpp` did not need the private `lib/computer_use_v2/src/session_state.h` include: it calls `detail::enter_resident_session_mode()` in two resident entry paths. Removing the include without supplying a declaration caused C2653/C3861 errors at those calls. Fixed with **one canonical public declaration** in `lib/computer_use_v2/include/computer_use_v2_resident.contract.h`; the private session header includes the contract, and the application entry includes the public contract instead of importing private library internals. `lib/computer_use_v2/CMakeLists.txt` lists the new header. No process-local registration behavior, error envelope or implementation logic changed. This is a required exported resident bootstrap contract, not an invented alias or duplicate definition.

Validation: `cmake --build build --config Debug --target homegrowth_harness_cli --parallel 4` compiled all sources including `main.cpp` with **no C2653/C3861** but could not overwrite the **in-use installed** `C:\\Users\\HP\\AppData\\Local\\Programs\\Homegrowh Harness\\bin\\homegrowth_harness.exe` (`LNK1104`). A second build using an isolated MSBuild `/p:OutDir=D:\\homegrowh_harness\\build\\verify_cli_import_fix\\ /p:BuildProjectReferences=false` completed **compile and link PASS (exit 0)** to `build/verify_cli_import_fix/homegrowth_harness.exe`; `--help` smoke test exit **0**. Installed running app not killed or overwritten. Full literal direct diagnostics stayed **255→255**, full strict **1062→1062**, exact zero new `[rule,file,full data]` signatures compared to Wave7 final checkpoint; `git diff --check` PASS.
