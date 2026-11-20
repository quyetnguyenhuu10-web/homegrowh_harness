# Wave 2 — blocked architectural dependencies

The user's narrow file-role gate counts **literal include/import declarations only**. Indirect source/call/symbol inference is excluded from the selected numbers; a separate full strict pass is used solely to reject newly introduced architectural debt. No diagnostic is suppressed, no filename role is changed to game the checker, and the initially dirty source tree is preserved.

## Desktop Host

The successful change `extension_runtime.owner.ts` uses an explicit six-field *data input* port from the catalog, not the catalog's parser or persistence API; this avoids importing another leaf owner. A trial to relocate the entire catalog `ExtensionSpec` type into its own contract was **rejected** because that contract still needed a foreign Desktop Protocol declaration and introduced a new direct source-role witness. It was fully reverted. Do not repeat a type-only path rewrite when it merely exchanges one invalid edge for another.

Remaining Host dependencies include `desktop_host.*.support_public.ts → desktop_protocol.public.ts` for live `error/object` wire operations, `desktop_preload.public.ts → desktop_protocol.public.ts`, stable entrypoint identity, Catalog/Runtime process registration, and multiple DOM View/Tab/Notification owner relationships. Fixing these requires a contract/published primitive source correction, not copying error logic or hiding imports behind barrels. The Desktop process-extension test `extension-runtime.test.ts` failed on standalone retry at the unchanged `package/plugin/runtime/managed_worker.mjs` while loading a plugin (`Managed plugin could not load: Thrown value`); no claim that this is fixed or independently proven preexisting. Other eight focused Host tests passed.

## Workspace CLI and TUI

[Worker report](wave2_results_plugins_chat_workspace.md) records remaining real boundary dependencies: Session configuration→context prompt/endpoint, terminal bridge→IPC/errors, Session runner→native lease/watchdog, and conversation API→file lock ownership. Moving just imports or cloning state risks Session order, retries, resident process shutdown, terminal correlation and six-field error propagation. The existing TUI package `bun run test` script invokes Bun incorrectly, but the full test tree **did pass** with the explicit correct preload command. No tests/script expectations were changed solely for this cleanup.

## Chat Workspace package

See [owner report](wave2_results_package_chat_workspace.md) for the accepted journal codec and native event payload-guard groups. A real `attachment_store.ts`/image-assets storage extraction **passed focused tests but was fully reverted** because the proposed new Shared Leaf imported the canonical error contract from another package, creating one added literal role edge and two added strict diagnostics. Keeping this refactor would exchange direct debt for wider source-policy debt. The full main package suite still reports **135 PASS, 16 FAIL with seven errors**, while the dispatcher reports **36 PASS, nine FAIL**. These have not been separately proven to pass on the pre-wave source state: do not claim they are all pre-existing. Some involve native proof timeouts, TerminalRun/TerminalWrite differences, model integration and missing generated renderer import paths. They require separate owner fixes, not expectation changes in this include-only batch.

## Unchanged global categories

The C++ own-header/implementation-pair group, Linux-specific includes, source-only cycles including `MicroTalk` and `sessions_v2`, and parser/resolution blockers are not automatically solved by TS ownership fixes. Linux-specific source was not modified. No native production executable or Electron release installation is claimed from this batch.
