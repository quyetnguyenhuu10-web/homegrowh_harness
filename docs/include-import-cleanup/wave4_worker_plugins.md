# Wave 4 — worker 2 (Chat Workspace / ChatGPT Web plugins)

## Initial pass result and scope (before requested continuation)

- Owned source scopes: `plugins/chat-workspace/**` and `plugins/chatgpt-web/**`.
- Immutable narrow baseline: `.verify-audit/include-import-only-baseline-20261107-wave4.json`.
- Immutable strict baseline: `.verify-audit/include-import-strict-baseline-20261107-wave4.json`.
- **15 exact direct role violations removed in owned files**, all from Chat Workspace TUI. The owner subtotal changed **102 → 87**, including the unchanged 29 in ChatGPT Web.
- No edits to ChatGPT Web provider, credential handling, tunnel, browser, worker, extension, or session transport. Their remaining 29 direct findings require restructuring multiple entrypoints/lifecycle owners; source-pinned Node worker and runtime paths made them unsafe for this wave.

## Accepted source changes

1. Existing `cli/tui/src/tool_renderer.public.tsx` is the single public tool-rendering owner. It now exports the existing per-tool rendering functions and their existing types alongside its unified dispatcher. The **13 existing tool `index.tsx` facades** re-export only the matching names/types from that already-operational public owner. This preserves the same render implementation, function object, TUI import paths, specialized tools, and test/module exports. No role suffixes were renamed or new forwarding modules created. The affected facades are `cancel`, `computer_use`, `edit`, `glob`, `grep`, `read`, `shell`, `summary`, `terminal`, `todo_write`, `view_image`, `web` and `write`. Result: **13 removed direct facade-to-leaf findings**.
2. `cli/tui/src/chat_container/composer.public.tsx` now calls the selection-core `choicesAt` and `initialSelection` in its existing public composition. Removed the one-hop `composer_choices.ts` leaf. The existing `composer_validation.ts` remains the source-pinned TUI policy boundary and still calls selection-core with `allowEmptyModels:false`; the Public composer calls it before mounting. Result: **1 removed direct finding**.
3. `cli/tui/src/menu_model/menu.public.tsx` now calls selection-core `searchModels` directly, using the existing `model-menu.contract.ts` type; removed the one-hop `menu_model/search.ts`. The existing `menu_model/index.tsx` public export of `searchModels` remains unchanged. Result: **1 removed direct finding**.

## Validation (7 November 2026)

- Exact narrow semantic multiset key `[rule,file,data.target,data.specifier,data.kind,data.reason,data.analysis]`: **zero NEW** in direct, naming/pairing, or parse/resolution blockers. Narrow direct total: immutable baseline **424** to last scan **406** (18 total removed across the shared worktree, of which **15** are this worker's owned reduction). Naming/pairing remains 26; blockers remain 251; no newly introduced edges.
- Exact broad strict semantic multiset using the same key: **zero NEW**; baseline 1329 to last scan 1306, with **23** removed worktree-wide and **19** strict findings removed in owned paths. Strict scan includes conservative symbols and indirect diagnostics, so its owner reduction differs from the narrow 15.
- `bun x tsc --noEmit --project tsconfig.json` in `plugins/chat-workspace/cli/tui`: **PASS**.
- `bun test --preload @opentui/solid/preload test` in the same directory: **78 pass, 1 skipped, 0 fail**, 430 assertions, 32 files. The skipped native Message Hub integration is already test-skipped; rendering, input, menu, terminal, tool fixtures, architecture tests pass.
- After restoring `composer_validation.ts` for the source-pinned guardrail, root `npm run verify:quick`: **17/17 checks passed**, 37 guardrail regression tests passed. The focused TUI composer/menu tests were also rerun: **11 pass, 0 fail**, and TUI typecheck still passed.
- `git diff --check` on the touched TUI sources: **PASS**.

## Initial pass risk review and remaining work

The 13 facade changes do load the single existing public tool renderer when the older per-tool entrypoints are imported; all focused and full TUI tests confirm the exports and rendered behavior. No telemetry, terminal identity, HHError, browser, or SDK contract was edited. No mapped binaries were touched and no processes were stopped.

The remaining **87** owner narrow direct findings mostly involve CLI runtime `main.tsx`/session and access-lease dependencies, compatibility entrypoints that still load Public implementations, script/build entrypoints, and ChatGPT Web's multi-operation setup/provider workflows. Repairing these correctly requires coordinated relocation of orchestration and verification of source-pinned execution; a suffix rename or trivial alias would not be an acceptable fix. This worker deliberately left them unresolved rather than silently creating new strict violations. Goal of 30+ reductions was not met in this owner scope; the accepted, verified reduction is **15**.

## Reverted trial

Tried replacing `cli/runtime/src/lib/plugin-hub-client.ts` imports of the canonical Plugin Hub protocol source with direct imports of `protocol.constants.shared_leaf` and `protocol.contract`. The narrow checker produced two **NEW** cross-owner boundary findings. Reverted the trial before final validation; it is not an accepted change.

An initial version also deleted `composer_validation.ts` while inlining the validation into Composer Public, reducing one extra role finding but breaking the root source-pinned regression `presentation-composer-sdk.test.mjs` (ENOENT). Restored the exact existing four-line policy implementation and Composer Public's dependency; `npm run verify:quick`, focused TUI tests, and both exact baseline comparisons then passed. This finding is **excluded** from the final 15 reductions.

## Continuation: additional 20 direct literal import fixes

The subsequent request extended this owner's wave4 work. The initial 15 findings above remain accepted. **20 additional owner direct findings are removed**, bringing the wave4 owner total to **35** from the immutable baseline of 102. The final owner subtotal is **67**. The following changes are incremental to the initial pass and deliberately preserve source identities, SDK exports, provider credentials, WS/SSE and native TUI ownership.

1. `cli/runtime/src/lib/file-lock-api.ts`: one canonical import from the native file lock package now supplies its client, contention predicate and file type; local existing exports preserve the exact names. **2 redundant literal imports removed**.
2. `cli/runtime/src/lib/plugin-hub-client.ts`: one canonical protocol import supplies its runtime routing addresses and type-only RPC shapes. **1 duplicated protocol import removed**.
3. `cli/runtime/src/package/database-chat-caller.ts` and its existing `database-chat-caller.public.ts` owner: the legacy façade now uses one Public export; Public owns re-export of the exact existing DB projection function from its already-imported projection implementation. No decoder was duplicated. **2 direct violations removed**.
4. `chatgpt-web/src/setup-cli.ts`: the stable CLI path now imports its action, usage text and hidden-input handler through one existing Public dependency, and exports those bound names. **1 duplicate import/re-export removed**.
5. `chatgpt-web/src/setup-panel.ts`: three separate lazy module imports of `setup-connection.ts` now call one lazy `loadSetupConnection` helper, retaining the original deferred connection and secret lifecycle. **2 duplicate dynamic imports removed**.
6. `cli/runtime/src/main.tsx`, `package/chat-orchestrator.public.ts`, and existing `package/chat-orchestrator.ts` facade: moved CLI argument/credential initialization and Access/Conversation/Database/Model/Session/Terminal/TUI publication composition into the existing Chat Orchestrator Public owner. The executable entry retains all original native Hub configuration, actual TUI spawn, signal handlers, shutdown, session/TUI exit error classification, and cleanup ordering. The Public function `initializeHostChatServices` transfers acquired resources immediately into `HostChatResources` so the executable's existing cleanup handles partial failures, and accepts the already-existing terminal-tool-stream factory as an explicit dependency. The Public function `prepareHostChatArguments` preserves credential zeroization and policy. This removes **10 direct imports from main.tsx** and introduces no new source role edges.
7. `chatgpt-web/scripts/smoke-engine.ts`, `src/plugin.public.ts`, and existing `src/index.ts`: the smoke script is now a stable script entry that invokes `runPluginSmoke` on the plugin's existing Public lifecycle owner. The exact engine health/preflight, optional private engine process, authenticated local HTTP probe, unknown non-web model rejection, and guaranteed provider stop remain. The script no longer composes two unrelated provider leaves (`engine.ts`, `prepare.ts`) directly: **2 direct violations removed**.

Accounting: **2 + 1 + 2 + 1 + 2 + 10 + 2 = 20** additional direct role violations; cumulative **15 + 20 = 35**.

## Continuation verification

- Narrow immutable wave4 baseline comparison uses the **full** `[rule,file,data]` semantic multiset, including multiplicities; last confirmed scan owner **102→67**, with **zero new** owner or global narrow direct, naming/pairing, and parse/resolution diagnostic signatures. The shared worktree global direct scan reached **424→374** (50 removed across all workers at that snapshot); this global change is not attributed solely to this worker.
- Strict immutable wave4 baseline comparison also uses the **full** `[rule,file,data]` semantic multiset, including all rule families and multiplicities: last strict scan **1329→1263**, **zero new**, with **39 strict findings removed in this owner's paths**. Other workers' concurrent changes account for the remaining global strict reductions. A transient scan earlier in the continuation reported two new foreign diagnostics in `lib/conversation-store/src/error.shared_leaf.ts`; the later strict scan confirmed **zero new global findings**. This worker did not edit that file.
- CLI runtime `bun x tsc --noEmit --project tsconfig.json`: **PASS**. Focused runtime orchestration, DB, TUI native exit, source isolation, plugin-service tests: **61 pass, 0 fail**, 296 assertions across 6 files. Separate native lock, plugin service client, DB caller tests: **28 pass, 0 fail**.
- ChatGPT Web `npm run typecheck`: **PASS**. Focused connection, tunneled setup status, manifest and build-source tests: **13 pass, 0 fail**.
- TUI full regression from initial pass: **78 pass, 1 pre-existing skip, 0 fail**; no further TUI source edits in this continuation.
- `git diff --check -- plugins/chat-workspace plugins/chatgpt-web`: **PASS**.

## Rejected continuation trials and remaining scope

- Moving the entire Host bootstrap/cleanup function from `main.tsx` into a Public file broke two immutable source-pinned `tui-child-exit.regression.test.ts` expectations. Completely reverted that attempt and instead extracted only the Access/Session/Database/Terminal composition, preserving the physical TUI exit and cleanup body. The final source-pinned test suite passes.
- Moving TUI Message Hub connection to `host_cli_hub.public.ts` introduced a strict cross-owner Public import to `lib/message_hub/ts/channel.public.ts`; reverted the entire trial. The existing Hub connection code remains in `host_cli_runtime.tsx`.
- A further attempt to move the Host native Hub construction failed a Windows write operation; the patch tool reported that all changes were rolled back. No active mapped process was stopped.
- Remaining owner direct findings involve tightly source-pinned entrypoint compatibility, low-level cross-owner SDK integration, and long-lived Session/ChatGPT Web provider credential and transport behavior. **67 owner direct findings remain**; the user-level target of removing 100 across all workers is a separate aggregate goal.
