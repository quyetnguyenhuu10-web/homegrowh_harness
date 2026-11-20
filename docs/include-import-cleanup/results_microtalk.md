# MicroTalk — attempted Public/shared-core split (fully reverted)

**Owner:** `plugins/microtalk/**`. Immutable narrow starting gate: **6 direct wrong-role import edges** and **one literal engine↔Atlas cycle**. Final retained MicroTalk owner: **6→6 direct, one→one cycle, zero new diagnostics, no source or test additions**. Recheck: `.verify-audit/include-import-only-microtalk-restored-20261107.json`.

## Trial 1 — actual Public plugin owner

The original 280-line plugin/provider, panel, SSE/HTTP, credential and worker-lifecycle implementation was physically moved from `src/index.mjs` into a new `src/microtalk.public.mjs`. The original `index.mjs` became an explicit facade re-exporting its exact four named bindings, retaining the original `plugin.json` entry. On the selected narrow gate this removed **three facade→leaf imports**. `npm test` and build passed, with exact export-function identity tests.

## Trial 2 — model primitive and cycle removal

The original hashed features/logits/probabilities/checkpoint implementation was moved from `src/engine.mjs` to `src/model.shared_leaf.mjs`, with the same `engine.mjs` named exports and original state path. Atlas imported the shared model directly rather than importing the engine, which still dynamically imports Atlas to answer specialized questions. This removed one leaf→leaf edge and the literal engine↔Atlas cycle. The direct gate temporarily showed **6→2, cycle 1→0**, with 14/14 tests and build passing.

## Why both trials were rejected

The independent **full-source structural cross-check** detected two *new* `JS_IN_TYPESCRIPT_SOURCE` diagnostics for the newly authored `src/microtalk.public.mjs` and `src/model.shared_leaf.mjs`. Although these violations are deliberately **not in the user-selected narrow include/import counts**, adding source-policy debt while cleaning architectural debt was unacceptable. Introducing a new uncompiled `.ts` source instead would also break this plugin's installed Node >=20 native `.mjs` runtime entry. No checker exclusion, role-only file trick or copied generated module was accepted.

**Both trials and the added `tests/source-boundary.test.mjs` were fully reverted.** Restored `src/index.mjs` provider logic, original `src/engine.mjs` math/checkpoint and response logic, original `src/atlas.mjs` import. Both new production files and the temporary test were removed. The original source files were reconstructed from their exact original, unmodified implementation sections, not from a potentially stale Git HEAD. Rebuilt and retested after rollback: `npm --prefix plugins/microtalk test` **12/12 PASS**, `npm --prefix plugins/microtalk run build` including typography **PASS**. The final narrow MicroTalk diagnostic inventory matches the immutable baseline exactly, including the original one cycle. Do **not** credit the temporary −4 edge or cycle improvement to the accepted result.

## Follow-up risk

A future valid fix should either move the whole MicroTalk authored source to TypeScript with a separately tested build/published Node entry, or identify a compatible existing Public/shared source owner without transitive role edges or duplicate model state. Do not simply add another `.mjs` implementation file, rename the worker entrypoint, change model checkpoint resolution, weaken the TS source policy or copy checkpoint logic to Atlas.
