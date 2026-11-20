# Wave 4 follow-up — additional 100 literal include/import findings target

## Frozen baseline and acceptance

The user requested **100 additional** confirmed direct import/include-only source-role findings beyond the completed earlier Wave 4. The new immutable baseline is `.verify-audit/include-import-only-baseline-20261107-wave4.json` (**323 direct, 26 C++ header/pair, 2 literal cycles, 247 parser/resolution blockers**) and the independent broad strict guard is `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (**1,193**).

Only exact old role boundary multiset removals count: `[rule,file,data.target,data.specifier,data.kind,data.reason]`, with all duplicates preserved; the strict regression gate compares `[rule,file,full data]`. C++ lexical function/call/symbol inference does **not** count toward direct removal. A reduction is rejected if it adds a different finding, breaks a source-pinned test, conceals a source dependency, renames a role suffix to game the classifier, duplicates a single authoritative implementation or alters runtime/Session/native/error behavior. Never overwrite concurrently owned dirty source or force Windows mapped-file changes.

## Current verified result

The final independent frozen snapshots are `.verify-audit/include-import-only-final-20261107-wave4-next100.json` and `.verify-audit/include-import-strict-final-20261107-wave4-next100.json`, after all disjoint owner work and tests completed:

| Category | Frozen start | Verified checkpoint | Old witnesses eliminated | New |
| --- | ---: | ---: | ---: | ---: |
| Direct literal include/import boundary | **323** | **289** | **34** | **0** |
| Own-header/role-pair | 26 | 26 | 0 | 0 |
| Literal include/import cycles | 2 | 2 | 0 | 0 |
| Parse/resolution blockers | 247 | 242 | 5 | 0 |
| Wider source strict | **1,193** | **1,141** | **52** | **0** |

The **100 target has not been met** in this run; the final current shared worktree is **34** direct signatures below frozen start, leaving **66** to the requested direct goal. Other sessions continuously edit this large worktree: these are aggregate *observed* reductions, **not 34 original edits automatically credited to the present prime**. Both audits still return nonzero because hundreds of old findings remain. Strict regression checks compare semantically complete diagnostics, not just aggregate totals.

## Validated owner work and acceptance caveats

- `package/plugin/**`: the Result Public owner now physically owns the original `PluginErrorQueue` with the existing shared FIFO buffer and the canonical six-field normalizer; legacy queue leaf removed; no duplicate state or error handling. Plugin Loader full **49/49 PASS**, TypeScript typecheck PASS, exact owner frozen **19→16** direct and **48→42** strict, zero owner new. A trial co-locating plugin registry, manifest validation and module loader failed typecheck or Node module import behavior and was fully rolled back. No code or test expectation was changed to claim a false pass.
- `plugins/chat-workspace/**`: Session endpoint and context prompt validation were refactored to independently reusable actual Shared Leaf primitives with one canonical implementation and an error callback that still emits the same six-field Host error; direct **43→39** at the checkpoint, strict **95→90**, zero owner new. Prompt/error focused tests **6 PASS**. The large CLI runtime aggregate typecheck **FAILS independently** on incompatible typed `splice` buffer-event unions between the older TUI and canonical `@hh/chat-presentation-core`; an attempted partial TUI type patch triggered further type mismatch and was **fully reverted**, without compromising the cleanup score.
- `package/chat-ui-react/**`: real facade type contracts and ErrorBanner Public exposure preserved; the earlier Public ToolHandle source move was reverted because it broke the original implementation source-pinned test. The corrected original path passes **14/14 focused ToolHandle/compaction/thinking** tests and SDK typecheck; 14/14 independent packed SDK tests from worker report PASS. Only the genuine one-original SDK direct correction remains credited, no source-path deception.
- `lib/account_sandbox/**`: one pure filesystem ACL decision contract is now truly shared by Windows create semantics and unchanged legacy test path; one original direct removed, zero strict new. Targeted native MSVC build PASS, Windows semantics checks PASS.
- `plugins/chatgpt-web/**`: the single bounded local Session HTTP relay was physically moved to an independently reusable Shared Leaf for both MCP adapters, preserving original preexisting test import path. Full Web typecheck/build PASS; complete Web suite **257 PASS/1 known capability-map FAIL**, no expectations changed.
- `package/tools/**`: three redundant type-only imports removed from actual executable/tool entry handlers using the existing canonical function-signature types instead of moving source implementations, typecheck/build + **nine separate focused suites PASS**. Full `public_api` fixture still expects TerminalWrite rather than actual TerminalInput and is not claimed PASS.
- `plugins/github/**`: three original direct findings removed through true single-consumer ownership of panel divider, changes explorer and a declaration-only contract. Typecheck/build and 23 focused tests PASS; full suite has preexisting foreign fixture gaps.
- `lib/session-runtime-v2/**`: one original type-only Public dependency replaced by existing canonical event contract, SDK typecheck/build PASS; full suite baseline **48 PASS/7 FAIL/2 SKIP** unchanged.
- `package/chat-workspace/**`: independent backend owner report [wave4_next100_chat_workspace_backend.md](wave4_next100_chat_workspace_backend.md) validates exactly **two original direct fixes authored in this follow-up**: reject untrusted extension-control payloads through explicit runtime validation without reaching into the Session leaf's private type source, and compose content-addressed image byte storage in Host Public using the same canonical writer/format/size policy rather than leaf→leaf imports. Owner frozen **75→69**; other four owner reductions were concurrent and are **not** credited to this worker. Package typecheck PASS, focused **43/43 PASS**, image byte round-trip PASS, installer **10/10 PASS**. Full package tests **137 PASS/16 FAIL with seven module-load errors**, not claimed green.
- `host/desktop/**`: independent Host review [wave4_next100_host_desktop.md](wave4_next100_host_desktop.md) retained **no additional changes** in this follow-up. Standalone source-pinned Electron browser fixtures directly call the original Workspace constructor and require its tab+notice owners; default dependency injection alone would break actual lifecycle. A type import shortcut produced a new strict indirect edge and was reverted. Host typecheck/build:js PASS, 22 focused PASS, full **73 PASS/5 FAIL** (existing fixtures/integration), no falsified test assertions.
- `package/sessions_v2/**`: earlier owner reports detail safe native changes while preserving binary/IPC/DB/authorization, six-field HHError and source-pinned C++ identities.
- `lib/conversation-store/**`: the actual database Store Public owner now injects its **one canonical six-field error normalizer** into the independently owned, serialized SQLite failover leaf. This removes the original failover→error leaf dependency while preserving exact transactional VACUUM/commit rollback, original root/cause references and per-directory operation ordering. Owner frozen **4→3**, strict owner **8→7**, no new. Typecheck/build, full Conversation Store suite **94/94 PASS** including recoverable SQLite migration and atomic replay.

## Reverted or unsafe alternatives

1. Relocating the browser build's React peer resolver to Shared Leaf traded two old import edges for **new strict TS opaque loader and undeclared external source diagnostics**; reverted fully, no credit.
2. Turning Desktop Protocol's plugin language into a synthetic package subpath hid a direct dependency behind an alias but created a new semantic boundary witness; reverted package exports/TS config/dependency and original panel import. Open File build and 23 tests had passed, but alias-only is not an architecture repair.
3. A broad Plugin Registry/Manifest/Loader physical merge moved `import.meta.dirname` and process module resolution and either broke Node Loader tests or exchanged role boundaries. Reverted; not counted.
4. Moving the native visual session RAII header behind another public wrapper created new strict source witnesses; reverted. No cursor or Win32 process behavior was copied.
5. Changing a pure Conversation Store error leaf's role suffix generated a new strict Shared Leaf/error-contract dependency even when narrow improved; reverted to original authoritative implementation.
6. One orphan native-mcp C++ Public→Entry strict edge was removed by **another native editor** deleting a genuinely unbuilt untracked file, after source owner verification; this is not credited as a direct finding or as source work performed by this owner.

## Remaining obligations

- Final root `npm run verify:quick` **17/17 PASS**, including **28/28 guardrail tests**. Source-only strict and narrow both have **zero new exact semantic signatures** compared to immutable original baseline; `git diff --check` on prime affected source paths PASS.
- Existing source-pinned module paths, independent OS/native lifetimes and SDK packaging limit aggressive role-only source moves. Several remaining findings are Linux-only and intentionally untouched.
- The requested further 100 was **not achieved**. A legitimate continuation needs to reach at most **223 direct** against this immutable baseline with zero new strict/narrow semantic signatures; substantial remaining source-pinned Public/leaf lifecycle and cross-owner contract debts require coordinated redesign, rather than renaming/import shuffling.

Owner-level reports: `wave4_results_*.md`, `wave4_next100_github.md`, `wave4_next100_native_other.md`, `wave4_next100_package_tools.md`, `wave4_results_chat_ui_react.md`, `wave4_next100_host_desktop.md`, `wave4_next100_chat_workspace_backend.md`.
