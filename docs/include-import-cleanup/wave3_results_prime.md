# Prime — independently validated narrow-gate owner fixes

Baseline `.verify-audit/include-import-only-baseline-20261107-wave3.json`; broader strict `.verify-audit/include-import-strict-baseline-20261107-wave3.json`. Source changes only in scoped owners below. Each accepted removal is an existing exact literal include/import witness, with no replacement owner edge. The original approximately 1,954 dirty paths were never reset or cleaned.

## Plugin Loader — two sole-consumer validation implementations

- `package/plugin/src/loader/handles.ts`: physically owns the full former `invokeLoadedApi` validation/get_error/native-cause operation; deleted `src/loader/invoke.ts`, its sole prior caller. Existing error normalizer and JSON schema evaluator identities unchanged. Real API invocation still uses same positional argument mapping and stable result/error references.
- `package/plugin/src/loader/module.ts`: physically owns sole-use `compileApis` AJV schema compiling and stage-specific error operation; deleted `src/loader/schema.ts`, preserving one canonical pure `schema.shared_leaf.ts` validator constructor.
- Gate **25→23 direct**, **two removed, zero new**; owner full strict **59→55, four removed, zero added**.
- `npm --prefix package/plugin run typecheck` PASS; `npm --prefix package/plugin test` **49/49 PASS**, including native Electron plugin process ownership, installed services, strict six-field errors and compatible APIs.

## Chat Client SDK — MCP reference formatting belongs to Send

- `package/chat-client/src/send.public.ts` now owns exact original `attachMcpReferences` serializer (including native MCP reference identity and text separators), instead of importing the only-used private module. Original `src/mcp_references.ts` physically removed, `src/index.ts` facade reexports through existing canonical Send Public owner.
- Gate **1→0 direct**, zero new; broader strict 1→0, zero new.
- `npm --prefix package/chat-client run typecheck` PASS; `npm --prefix package/chat-client test` **26/26 PASS**, including independently installed offline tarball, strict TypeScript SDK build, recovery and native Session receipt isolation.

## ChatGPT Web setup — one genuine owner of OS resource launch

- `plugins/chatgpt-web/src/setup-panel.ts` now owns the original exact `openSystemResource` Win32 explorer.exe/macOS/Linux platform command and argument-vector validation; deleted its single-use `src/platform-open.ts`. This operation has one UI setup caller; no provider/control/Chrome identity, credential, shell escape or detached process semantic changed.
- Gate Web owner **33→32 direct**, no new; full strict 51→50, no new.
- Typecheck/build PASS. Complete Web tests **257 PASS/1 FAIL**: existing capability-map expectation lists eight APIs, current manifest includes additional `uninstall`; test expectation unchanged and failure not papered over.

## Tool Status Retry DSL — one published Public API

- Physically merged the exactly named `parseRetryEvent` parser from sole-exported `lib/tool-status/src/retry.public.ts` into the canonical `src/tool_status.public.ts`; `retry.contract.ts` remains type-only and browser/Session lifecycle semantics unchanged. Removed a Public→Public reexport and old extra Public implementation.
- Gate owner **1→0 direct**, no added. Focused runtime/retry tests **24/24 PASS**. `npm run typecheck` PASS. Full source package tests **38 PASS/1 FAIL**: isolation tarball fixture expects only 7 files, while current build includes pre-existing contract declaration outputs. Additional Lean proof-equivalence check could not run because `lean` executable is absent (ENOENT). No test source/fixture modified. Full PASS not claimed.

## Native root executable — executable-wide errors and dispatch interface are genuine public contracts

- Created `src/include/homegrowth_error.h` as the **single authoritative declaration** of the original `homegrowth::HHError` alias (still `account_sandbox::Error`) and five error functions, preserving ABI, Win32 error codes, JSON six-field causes and exception types. `src/error.cpp` still owns the same implementation and includes its original own header. `src/error.h` remains a compatibility path forwarding to that public contract, preserving old C++ test includes.
- Updated the actual twelve native module `src/*/main.cpp`/top-level `src/main.cpp` and two raw input leaves `src/runtime_argv.cpp`, `src/stdin_dispatch.cpp` to include the public contract via their relative source path rather than a private `src/error.h` leaf. No original native entrypoint, CLI argument handling, OS terminal/message hub dispatch or error implementation changed.
- `src/include/homegrowth_role_dispatch.h` is the new declaration-only contract for the multicall executable's 13 existing role-entry functions, including both Message Hub roles. `src/main.cpp` now includes this single contract instead of including twelve independent submodule `main.h` entry headers: the root entry composes a public contract rather than reaching into each private module. The original module own-header source paths, local implementation declarations and C++ function names/arguments are unchanged; there are **no added forwarding implementations or duplicate dispatchers**. Each compiled binary still routes to the same symbol, and the C++ linker enforces their exact ABI.
- `src/include/homegrowth_runtime_argv.h` now declares the **one original wide-argv/UTF-8 bridge class**, shared by all native module entries that call it. `src/runtime_argv.cpp` retains the unchanged implementation and its original own-header `src/runtime_argv.h`, which now forwards to this authoritative contract for backwards-compatible local includes. Seven actual module entrypoint `main.cpp` files now directly include the contract instead of another private implementation leaf. No class body, data layout, ABI or exception/error behavior was reimplemented.
- `src/include/homegrowth_stdin_dispatch.h` now owns the *existing* stdin JSON dispatch interface and `stdin_dispatch` structure/class declarations shared with the multicall executable entry. `src/stdin_dispatch.h` remains the own-header of the unchanged `stdin_dispatch.cpp` implementation and forwards to the public contract, while `src/main.cpp` consumes the public contract directly. This removes the last root dispatcher→private stdin source edge without changing read buffering, JSON framing or argument ownership.
- Final exact narrow owner `src/**` direct **36→3**, **33 existing wrong-role includes removed, zero new**, header/pair and blocker unchanged. The extra removal after the preceding 36→4 checkpoint is the stdin dispatch entrypoint import; the full strict check also shows zero NEW findings from the native root owner.
- Native MSVC Debug `homegrowth_harness_error_schema_test` and `homegrowth_harness_public_header_test` both built after all changes; CTest `homegrowth_harness_error_schema` and `homegrowth_harness_public_header` **2/2 PASS**. The final Visual Studio 2019 `homegrowth_harness_cli.vcxproj /t:ClCompile /p:Configuration=Debug /p:Platform=x64` **PASS, zero warnings/errors**, after the last seven-import runtime-argv adjustment: compiler checked all original role `main.cpp` units, the new public error/argv/dispatcher contracts, `src/error.cpp`, `stdin_dispatch.cpp`, `runtime_argv.cpp` and `visual_session.cpp`. Original module header declarations were also compared to the new public dispatch contract: all **13 existing function signatures are identical**.
- The initial broad `homegrowth_harness_cli` *link/build* was stopped by an **external Windows LNK1104** when the `job_owner.exe` binary was in use, not by a code compiler error. **Full native link PASS is not claimed.**

## Continued verification — new stdin dispatch contract

The newly extracted public stdin dispatch contract preserved the original type signatures and compiled as part of native Debug header tests. After the change, `cmake --build build --config Debug --target homegrowth_harness_error_schema_test homegrowth_harness_public_header_test` and focused `ctest` **2/2 PASS**. The independent Visual Studio 2019 root `ClCompile` check was rerun without replacing the locked native executable; final outcome is recorded in the Wave 3 regression-resolution report.

## Rejected/provisional structural trials

- A trial to move the Desktop protocol `error/object` runtime primitive to a foreign Shared Leaf was fully reverted after narrow gate exchanged existing support→Public edges for new cross-owner Shared edges. Existing Desktop Protocol Public source/identity unchanged.
- A C++ `package/sessions_v2` Event Port/error normalization relocation hit a Windows user-mapped open source file at `src/request/turn.cpp`; a backup verified all 36 source/header/CMake files remained identical. The added Shared helper/include was fully restored. A later attempt to modify the error header itself was blocked by Windows file mapping; atomic patch rollback confirmed. Nothing from these trials is credited.
- A real `lib/event_port` public Error/Result header ownership relocation would have removed a private header from its public include contract, but Windows denied writing the mapped public header; atomic rollback reported. No source retained/no credit.
- An attempt at Host `desktop_host.agent_renderer.support_public.ts` wire factory dependency inversion was blocked by the Windows mapped source and atomically rolled back.

Full records and remaining native blockers: [wave3_BLOCKED_RISK.md](wave3_BLOCKED_RISK.md). Other owned code and tests were not edited.
