# Wave 4 — additional include/import-only cleanup

## Immutable new starting point

This is a **new** batch, not a recount of Wave 3's already verified 100 direct removals. The independently generated immutable Wave 4 starting snapshots are:

- `.verify-audit/include-import-only-baseline-20261107-wave4.json`: **424** direct literal role findings, **26** C++ own-header/pair findings, **251** blockers, **3** literal cycles.
- `.verify-audit/include-import-strict-baseline-20261107-wave4.json`: **1,329** broader structural diagnostics.

Target: 100 **additional** exact, original direct witnesses removed (424 → 324), with zero newly introduced narrow or strict signatures. Comparison key: `[rule,file,data.target,data.specifier,data.kind,data.reason,data.analysis]`, counted as a multiset; neither a lower total nor a renamed role alone proves success. All snapshots remain immutable. The shared checkout was already heavily dirty (2,051 paths when checked); do not reset it, alter checker/test expectations, or force mapped Windows files.

## Prime owner: Conversation Store history materialization

Accepted a real leaf-boundary correction in `lib/conversation-store/**`:

- `src/message_body.ts` is now the **single implementation owner** of the former `historyFromNormalizedEvents` algorithm, unchanged in event-ordering/deduplication behavior. The algorithm builds message bodies from canonical fragments and delegates to `messageBodyFromEvents` in that same module.
- `src/store_api.history.support_public.ts` and `src/store_api.database.support_public.ts` now import that operation directly from its rightful message-body owner.
- Removed `src/normalized_history.ts`, the former leaf that depended on another implementation leaf solely to assemble message bodies. No external entrypoint/test source imports this private normalized-history module.

First independent audit snapshot:

| Metric | Wave 4 baseline | First checked state | Removed | New |
| --- | ---: | ---: | ---: | ---: |
| Narrow direct role findings | 424 | **423** | **1** | **0** |
| C++ header/pair | 26 | 26 | 0 | 0 |
| Parse/resolution blockers | 251 | 251 | 0 | 0 |
| Broad strict findings | 1,329 | **1,328** | **1** | **0** |

Validated with `npm --prefix lib/conversation-store run typecheck` **PASS**, full Conversation Store suite **94/94 PASS**, `git diff --check -- lib/conversation-store/src` **PASS**, and root `npm run verify:quick` **17/17 PASS**, including guardrails **37/37 PASS**.

## Prime owner: native account-sandbox executable entry contract

The multicall executable previously included a private implementation header `lib/account_sandbox/src/windows/process/native_terminal_launcher_main.public.h` from `src/account_sandbox/main.cpp`. Added one genuine **declaration-only public include contract** `lib/account_sandbox/include/account_sandbox_native_terminal` declaring the same original `account_sandbox::detail::native_terminal_launcher_main(int, wchar_t**)` symbol. Both the executable and the original library implementation's own header now use this canonical declaration. There is **no second implementation, exported alias, dispatch change, altered launcher argument, process policy change or ABI change**. The dedicated native-launcher executable retains its original own-header path.

The exact old entry→foreign-private-header witness was removed with **zero newly introduced** narrow or strict signatures. The original library and executable's Windows C++ sources compiled under the existing Visual Studio 2019 Community project: `MSBuild.exe build/homegrowth_harness_cli.vcxproj /t:ClCompile /p:Configuration=Debug /p:Platform=x64 /m:1 /nologo /v:minimal` **PASS**, compiling `native_terminal_launcher_main.public.cpp`, standalone `native_terminal_launcher.cpp` and main.cpp, plus its normal dependent targets. No Linux implementation changed. Neither running executables nor OS file mappings were forcibly stopped.

The next shared-worktree audit checkpoint `.verify-audit/include-import-wave4-g2.json` versus immutable Wave 4 baseline measured **424→418 direct (six old removed, zero new)** and strict `.verify-audit/include-import-wave4-g2-strict.json` measured **1,329→1,318 (eleven old removed, zero new)**. **Only two of these six original direct removals are attributed to prime** (Conversation Store and native sandbox); four belong to concurrent workers and must pass their independent owner test/strict reviews before final acceptance.

## Integration gate discovered pinned-source regressions (repair required)

The second full-root `npm run verify:quick` after worker source merges initially **FAILED 16/17** (guardrails 35/37) although lint, ownership, boundary, configuration and other checks all passed. The two failed tests were:

1. `scripts/verification/test/chat-workspace-install.test.mjs` physically reads `package/chat-workspace/src/ui/host_adapter.ts`, demands `window.desktopNative` in that source, and forbids that access in `ui/transport.ts`. Worker1 removed the original host adapter and placed that implementation into transport.
2. `scripts/verification/test/presentation-composer-sdk.test.mjs` physically reads `plugins/chat-workspace/cli/tui/src/chat_container/composer_validation.ts` and demands the explicit `allowEmptyModels:false` source policy. Worker2 removed this file during a single-consumer merge.

Both workers were told to restore compatible source ownership without modifying these tests/checker or hiding the regression. The corresponding removals are *provisional* and MUST be subtracted if rolled back. A new full-root verify and narrow+strict exact multiset comparison are required before final Wave4 totals.

An unrelated attempted `VisualSession` public-header move in `src/computer_use_v2/**` initially removed an old direct witness but created **two NEW `INDIRECT_SOURCE_BOUNDARY` strict witnesses** on the foreign GUI Public API. This trial was **fully reverted** (original header restored, new public header deleted, original entry include restored). Never credit it as a finding removed; subsequent strict checkpoint returned **zero new**.

## Rejected/blocked trial

Attempted to physically make the Store six-field error normalizer a genuine Shared Leaf used by failover and the public SQLite boundary, preserving a compatibility source path. Windows rejected writing `lib/conversation-store/src/failover.ts`; the atomic patch tool explicitly rolled **all files in that patch back**. No resulting source change, finding reduction, or test success is credited to this rejected attempt. Do not kill active apps, force-unmap, duplicate the normalizer, or rewrite test assertions just to make it pass.

## Worker scopes

Two disjoint workers were assigned `package/chat-workspace/** + package/plugin/**` and `plugins/chat-workspace/** + plugins/chatgpt-web/**` respectively, with separate worker reports `wave4_worker_package.md` and `wave4_worker_plugins.md`. Both completed final source-pinned compatibility corrections: Worker1 retained **one** real reduction, Worker2 retained **15**. No credit is given to their reverted trials.

## Early accepted Wave 4 checkpoint (superseded by continuation below)

Accepted source ownership at the early checkpoint, by original direct witness:

| Scope | Genuine Wave 4 removals |
| --- | ---: |
| Prime: `lib/conversation-store` | 1 |
| Prime: native `src/account_sandbox` + `lib/account_sandbox` | 1 |
| Worker1: `package/chat-workspace` | 1 |
| Worker2: `plugins/chat-workspace` TUI | 15 |
| **Total accepted** | **18** |

Early frozen baseline comparison, exact multiset based on full diagnostic `[rule,file,data]`, not merely net counts:

| Gate | Frozen Wave 4 | Final | Original signatures removed | **New signatures** |
| --- | ---: | ---: | ---: | ---: |
| Literal direct boundary | 424 | **406** | **18** | **0** |
| C++ header pairing/role naming | 26 | 26 | 0 | **0** |
| Resolution blockers | 251 | 251 | 0 | **0** |
| Strict all-source boundary | 1,329 | **1,306** | **23** | **0** |

The literal cycles remain at 3. Final audit snapshots: `.verify-audit/include-import-wave4-final-candidate.json` and `.verify-audit/include-import-wave4-strict-final-candidate.json`. The full-data strict compare performed after both source-pinned restorations confirms **0 new**.

End-to-end tests after restorations: Worker2 ran root `npm run verify:quick`, **17/17 PASS**, including **37/37 guardrail PASS**. Prime independently ran the two previously failing source-pinned guardrail test files together, **14/14 PASS**. Worker1 ran `file_undo`/file-changes tests (**35 PASS**) and transport tests (**9 PASS**); Worker2 ran TUI suite (**78 PASS, one preexisting skip**) and focused composer/menu tests (**11 PASS**); prime Conversation Store **94/94 PASS** and Visual Studio native ClCompile **PASS**. See worker reports for details.

This was the **early 18-removal checkpoint**, not the end of the later user-directed continuation. Wave 3's earlier verified 100 are separate and unchanged.

## Final Wave 4 continuation — target achieved; source edits stopped

The user requested removing at least **100 additional** original Wave 4 direct include/import findings and **then stopping**. On 7 November 2026, after coordinated work in disjoint owners, the frozen Wave 4 semantic multiset showed **101** original direct witnesses eliminated. At this point all workers were directed to **stop production source edits**; only final test verification and this report were permitted.

The exact immutable comparisons are in:
- Narrow final snapshot: `.verify-audit/include-import-wave4-closer.json`.
- Broad strict final snapshot: `.verify-audit/include-import-wave4-closer-strict.json`.
- Immutable narrow original: `.verify-audit/include-import-only-baseline-20261107-wave4.json`.
- Immutable strict original: `.verify-audit/include-import-strict-baseline-20261107-wave4.json`.

Comparisons preserve duplicates and all diagnostic data fields, using full `[rule,file,data]` signatures, not merely net counts or line positions:

| Gate | Immutable Wave 4 baseline | Accepted final | Removed original witnesses | Newly introduced |
| --- | ---: | ---: | ---: | ---: |
| Direct literal role boundary | **424** | **323** | **101** | **0** |
| Header/implementation pair or naming | 26 | 26 | 0 | **0** |
| Parse/resolution blockers | 251 | 247 | 4 | **0** |
| Broad strict source audit | **1,329** | **1,193** | **136** | **0** |

Original direct reductions classified by file scope, each matching a distinct Wave 4 baseline signature (not new moved code):

| Original owner scope | Eliminated |
| --- | ---: |
| `plugins/chat-workspace` | 30 |
| `package/chat-workspace` | 17 |
| `package/tools` | 17 |
| `host/desktop` | 10 |
| `package/sessions_v2` | 7 |
| `package/chat-ui-react` | 5 |
| `plugins/chatgpt-web` | 5 |
| `package/plugin` | 4 |
| `plugins/open-file` | 3 |
| `lib/conversation-store` | 1 |
| `lib/session-runtime-v2` | 1 |
| `src/account_sandbox` | 1 |
| **Exact full-data total** | **101** |

Integration verification: root `npm run verify:quick` **17/17 PASS**, its embedded guardrail tests **37/37 PASS**; Chat UI SDK `npm --prefix package/chat-ui-react test` **14/14 PASS**, including packed UI integration; Open File `npm --prefix plugins/open-file test` **22/22 PASS** and typecheck pass; Conversation Store **94/94 PASS** from the initial batch; package/tools build/typecheck and nine focused compiled tests pass (the separate pre-existing source-pinned `public_api.ts` expects `TerminalWrite` despite `TerminalInput` API). Session Runtime V2 `npm --prefix lib/session-runtime-v2 test` compiled but finished **48 pass, 7 fail, 2 skipped**, failing expectations around historical ToolCatalog/Execute names, old model config, leaf source check, and BigInt logging; these results are disclosed and tests were not modified to manufacture a pass. See worker reports for the native MSVC verification and further package/chat-workspace testing.

Trial edits that created new strict diagnostics or broke original source-pinned tests were reverted and are **not** included in the 101 accepted reductions. No checker, test assertions, frozen audit baselines, Linux implementation, or active process mappings were forcibly modified for the count.

**End state:** Wave 4's user-requested target was exceeded by one: **101/100 original direct findings removed**, **323 original direct findings remain**, **zero new** narrow/strict semantic diagnostics. **Cleanup source edits stopped at this verified target.**
