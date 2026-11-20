# Wave 6 — GitHub, Open File and Codex Gateway source boundaries

## Result / attribution

Assigned owner scope: `plugins/github/**`, `plugins/open-file/**`, `plugins/codex_gateway/**`, and this report. The original direct findings still present in the current source are **GitHub 13, Open File 4, Codex Gateway 2**. **This worker retained zero source edits and removed zero additional original direct findings.** The existing reductions relative to Wave4 were already present in the shared tree and belong to earlier owners.

Frozen inputs remain `.verify-audit/include-import-only-baseline-20261107-wave4.json` (323 direct original) and `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (1193 strict). A fresh, in-memory full-root scan used the existing inventory, source boundary analyzer and the narrow syntactic import/include filter. Full exact semantic multisets `[rule,file,full data]` were compared against both immutable baselines; no checker, baseline or test was edited.

| Exact diagnostic comparison | Frozen | Live after all reverts | New full signatures |
| --- | ---: | ---: | ---: |
| Global direct narrow | **323** | **257** | **0** |
| Global strict | **1193** | **1078** | **0** |
| GitHub direct / strict | 16 / 22 | **13 / 18** | **0** |
| Open File direct / strict | 4 / 10 | **4 / 10** | **0** |
| Codex Gateway direct / strict | 3 / 156 | **2 / 154** | **0** |

The global decrease of 66 direct findings from Wave4 is **not** attributed to this Wave6 owner. Current global count must reach 223 or fewer for the requested 100 direct removals.

## Source and caller audit

**GitHub (13 remaining).** The source owner still has the canonical tree/diff Public composition in `changes.public.tsx` and `split_layout.public.tsx`; a lazy Changes Public import preserves initial bundle size. Two independent entries (`panel/main.tsx` and `panel/embedded.runtime.tsx`) use `panel_view.tsx`, which bridges the Public panel implementation. The error banner and Host client both consume a single mutable `error_state.ts` notification owner; direct tests import that module and assert queue, timers and recovery. The repository Public owns native lifecycle, and the private icon compatibility module reexports the one existing icon SDK. Removing any of these by a rename, a second state queue or an unreviewed intermediate facade would not be a safe ownership consolidation.

**Open File (4 remaining).** Standalone `runtime.tsx` is the source-pinned React entry of the separate Public runtime, the embedded launcher uses the Host's canonical plugin-language Public, `file_icon.tsx` lazily imports the shared icon resolver for virtualized tree rows, and the private HTTP server uses the same icon resolver to serve vetted `file-icon.svg` requests.

**Codex Gateway (2 remaining).** The embedded launcher registers the canonical Desktop plugin-language owner and invokes `runtime.public.ts`'s panel runtime. Its source/build contract and standalone tests require the shipped embedded entry and its direct mount lifecycle. The previous Wave5 physical merge of the error banner into its one Public consumer remains intact; no new feasible source consolidation was identified.

## Trials fully reverted

The only promising Open File physical merge was moving the sole `FileIcon` implementation from `src/panel/file_icon.tsx` into its only consumer `src/panel/runtime.public.tsx`, retaining its existing deferred icon `import()`, React effect cleanup and icon styling. Typecheck and production build passed, but the strict checker identified a **new** Public cross-owner source import of `package/file-explorer-icons/vscodeIcons.ts`. The apparent direct edge reduction was therefore invalid.

A second trial changed the merged icon loader and `src/server.ts` to the declared `@hh/file-explorer-icons` package entry, adding the real local SDK dependency using `npm install`. Runtime build and typecheck also passed, but the checker traced the package's present export to a private **leaf** and produced two **new** exact full signatures. A package name alone cannot supply a different boundary role.

Both trials were **fully reverted**: the original `file_icon.tsx` module, `runtime.public.tsx` import, `server.ts` source specifier and original package dependency declaration were restored; the temporary SDK dependency was uninstalled, including its lock entry. Final global narrow/strict exact scans proved **zero new findings**. No source changes survive these trials and no source was touched outside this worker's assigned plugin directories.

## Validation and remaining constraint

- `npm --prefix plugins/open-file run typecheck`: **PASS** after restoring original owner layout.
- `npm --prefix plugins/open-file run build`: **PASS** after revert; heavy icon and rich-content chunks remain deferred.
- `bun test --timeout 15000 tests` in `plugins/open-file`: **23 PASS, 0 FAIL** across nine test files after the revert, including repository, source, notification and tree contracts.
- `npm --prefix plugins/github run typecheck` and `npm --prefix plugins/codex_gateway run typecheck`: both **PASS** on unchanged plugin source.
- Full-root frozen narrow and strict exact semantic multiset comparisons: **0 NEW** in both after the revert.

No GitHub or Codex source was edited this wave. Their previous focused build outcomes and pre-existing unrelated GitHub test-fixture failures are documented in `wave4_next100_github.md` and `wave5_other_plugins.md`; no new suite result is claimed here.

An actual additional icon-related reduction requires a separately authorized change to the icon SDK's published implementation role/ownership **and** its consumers, preserving its single asset resolver and application-specific lazy-load/HTTP identities. This owner is limited to the three plugins, so the current contracts remain unchanged rather than introducing a new strict finding or hiding the original edge.
