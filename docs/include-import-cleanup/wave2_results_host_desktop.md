# Wave 2 — Host Desktop include/import-only ownership

**Scope:** `host/desktop/**`; frozen baseline `.verify-audit/include-import-only-baseline-20261107-wave2.json`. Baseline direct literal role violations **39**; retained owner **36**, exactly **three original SOURCE_ROLE_BOUNDARY import signatures removed**, **zero new role, file-pair or parse/resolution signatures**. No Linux or browser/scroll/typography code changes; existing large dirty worktree was not reset.

## Retained group 1 — runtime input is not the catalog implementation

- `src/extension_runtime.owner.ts`: removed its type-only import from `extension_catalog.owner.ts`. It now defines an *input-specific*, data-only `ExtensionRuntimeInput` port consisting exclusively of the fields actually consumed by plugin process ownership: `id`, `capability`, `directory`, `logicMode`, `processEntry` and `processOrder`. Catalog `ExtensionSpec` remains structurally assignable, including the embedded/process mode; source code still checks process entries against the manifest, resolves symlinks before spawn, stages worker/embedded modules, and retains the same error/cleanup/order behavior.
- The initial proposal of physically moving the full `ExtensionSpec` declaration into `extension_catalog.contract.ts` was **reverted before acceptance**: it merely traded the old leaf→leaf edge for a new declaration→foreign-Desktop-contract edge, and initially failed the TypeScript check due a still-referenced `OverviewContribution`. The new declaration file was deleted; `extension_catalog.owner.ts` retains its original type declarations, no foreign-contract duplicate.
- Removed exact direct signature `extension_runtime.owner.ts → extension_catalog.owner.ts`.

## Retained group 2 — Overview chrome translations have one actual owner

- `src/overview_panel.owner.ts` now owns the unchanged bilingual Overview title/catalog/pending/empty strings and `overviewText` selector directly. The former 20-line `src/overview_i18n.owner.ts` had exactly one production consumer, no state or distinct lifecycle, and was removed after moving its implementation into that consumer.
- The original `HostLanguageOwner` data port, locale subscription, extension-provided localized labels, focus, click handling, DOM and CSS are unchanged.
- Removed `overview_panel.owner.ts → overview_i18n.owner.ts`.

## Retained group 3 — plugin result type comes from the real Plugin API contract

- `src/extension_runtime.owner.ts` no longer type-imports the private `package/plugin/src/result.ts` leaf. The existing already-imported canonical `PluginApiHandle` interface defines `invoke`'s return. The Host process adapter now uses `ReturnType<PluginApiHandle["invoke"]>` at its two old type sites, preserving the same Promise result shape, `value/error` semantics, process buffer and six-field causes, without duplicating types.
- Removed `extension_runtime.owner.ts → package/plugin/src/result.ts`.

## Gate comparison and checks

The exact direct multiset key was `[rule,file,data.target,data.specifier,data.kind,data.reason]`, excluding line numbers. Checkpoint `.verify-audit/include-import-wave2-host-g3.json` gives **39 → 36**, **removed 3, added 0**. Owner naming **0→0**, parser/resolution blockers **8→8**. Broad regression comparison `.verify-audit/include-import-full-crosscheck-final-20261107.json` vs `.verify-audit/include-import-wave2-host-strict-g3.json`: Host strict **82→79, 3 removed, 0 new**, while changes by concurrent owners were not credited here.

- `npm --prefix host/desktop run typecheck` **PASS** after all three groups.
- `npm --prefix host/desktop run build:js` **PASS** after the first group (rebuilds the composited Desktop/plugin JS artifacts). The second group only moves literal UI labels within the same owner and the third is type-only; no new production JS logic or entry/manifest path changes.
- Bun focused `overview-catalog.test.ts`, `extension-boundary-ports.test.ts`, `extension-asset-icon.test.ts`, `source-responsibilities.test.ts`: **8 PASS/0 FAIL** after translation consolidation.
- `extension-runtime.test.ts`: **1 PASS/1 FAIL**, including on an independent isolated repeat. Its failure occurs in the unchanged `package/plugin/runtime/managed_worker.mjs` at `new PluginRegistry().load(manifestPath)`, with `Managed plugin could not load: Thrown value` and process-buffer disconnect. The locally changed runtime input is a type-only structural declaration, has no emitted JavaScript, and TypeScript accepted actual catalog values. This test's process-fixture issue is **not resolved** here; do not claim full Desktop tests PASS or that the child runtime was proved working.

**BLOCKED_RISK:** 36 remaining Host edges include existing support→Public Desktop protocol value helpers, extension runtime's genuine provider registry/manifest/provisioning, entrypoint↔Public source paths and View/Tab/Notification DOM lifecycle composition. Changing a runtime error helper, external Desktop Protocol contract, process worker, or active UI simply to satisfy role names risks native IPC, credential authorization and UI view retention. No fake owner/rename, checker/test assertion edits or forced pass.
