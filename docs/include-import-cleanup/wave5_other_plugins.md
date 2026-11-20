# Wave 5 — GitHub, Open File and Codex Gateway plugins

## Scope and frozen baselines

Authorized source paths: `plugins/github/**`, `plugins/open-file/**`, `plugins/codex_gateway/**`; this report is the only authorized non-plugin file. Frozen narrow baseline `.verify-audit/include-import-only-baseline-20261107-wave4.json` contains **323 direct literal diagnostics** (GitHub **16**, Open File **4**, Codex Gateway **3**). Frozen strict baseline `.verify-audit/include-import-strict-baseline-20261107-wave4.json` contains **1,193** diagnostics.

The current owner audit before this worker's changes found **13 GitHub**, **4 Open File** and **3 Codex Gateway** original direct edges. The three earlier GitHub removals are documented in `wave4_next100_github.md` and are **not** credited here.

## Accepted actual ownership change: one Codex Gateway direct edge

`plugins/codex_gateway/src/ui/runtime.public.ts` now physically owns the **single canonical** `createErrorBanner` implementation previously in `src/presentation/error_banner/banner.public.ts`. Its only application consumer was the `createGuide` function in that existing Public runtime. The relocated helper continues to own the exact same error-notice DOM, SVG icons, bounded deduplication, detailed six-field HHError display, copy response, dismiss controls, asynchronous clipboard failure and disposal. Its CSS remains at `src/presentation/error_banner/styles.css`, built as before. The original Public banner implementation module was deleted; no alias, copied implementation, new notification authority or role-name change remains.

This removes the original `SOURCE_ROLE_BOUNDARY` dependency `plugins/codex_gateway/src/ui/runtime.public.ts → plugins/codex_gateway/src/presentation/error_banner/banner.public.ts` (`kind=import`). Source-pinned standalone browser entry `src/ui/embedded.ts` and plugin backend/entry, assets and `plugin.json` remain unchanged. Repository, service, credential, OAuth, gateway, error schema, account and quota behavior are unchanged.

## Exact regression gates and targeted tests

| Check | Observed outcome |
| --- | --- |
| Narrow direct full repo | Frozen **323 → 258**, **0 new original signatures** at post-edit checkpoint |
| Strict full repo | Frozen **1,193 → 1,079**, **0 new full `[rule,file,data]` signatures** at post-edit checkpoint |
| Codex owner | Original **3 → 2** direct findings; **1 authored reduction** this worker |
| GitHub owner / Open File owner | **13** / **4** direct unchanged by this worker |
| Codex `npm run typecheck` | **PASS** |
| Codex `npm run build` | **PASS**, including backend (25 emitted modules) and authored browser UI bundle |
| Codex `tests/boundaries.test.mjs` and `tests/connect-panel.test.mjs` | **25 PASS, 0 FAIL** |
| GitHub / Open File `npm run typecheck` | Both **PASS**; no source edits in these owners |
| `git diff --check` scoped to Codex | **PASS**; no whitespace diagnostics in tracked changes |

The strict comparison used the immutable broad baseline and exact semantic multiset `[rule,file,full data]` (including duplicate count); the narrow direct comparison used the immutable baseline and `[rule,file,data.target,data.specifier,data.kind,data.reason]`. Whole-repo figures reflect concurrent owners in the shared working tree and are **not** counted as this worker's contributions. No source checker, frozen baseline or test expectation was edited.

## Retained findings and limits

GitHub's 13 remaining direct edges include independent Public tree/diff UI composition, lazy Changes module loading, source-pinned standalone panel entries, one shared mutable error-notification queue with two leaf consumers, native repository lifecycle and separately owned icon/language packages. Open File's four edges include the source-pinned runtime façade, canonical lazy icon asset resolver, icon HTTP transport, and Desktop plugin-language owner. Codex Gateway retains its plugin-language import and embedded standalone entry's call into the real runtime Public. Their removal would require moving significant active UI/lifecycle behavior, changing pinned module identities, or adding an equivalent strict boundary. No speculative suffix changes, package alias, duplicated implementation, source-location hop or alternate TS loader was attempted.

**Final credited contribution: 1 verified direct removal** against the request's 3–8 target. The remaining **19** original direct findings across these three owners are left visible. Full GitHub/Open File test suites were not rerun because their source was unchanged; previous GitHub Wave4 report records the known unrelated full-suite fixture failures. No claims of a green full-suite run are made.
