# Source-boundary refactor checkpoint

Do not edit `scripts/architecture/check_source_boundaries.mjs` or change its
classification rules, exclusions, report format, or gate configuration to
reduce the count. Only real authored production dependencies count.

## Count history (full unfiltered gate)

| Checkpoint | Violations | Difference from original |
| --- | ---: | ---: |
| Original gate baseline, 2026-11-14 | 770 | 0 |
| First round accepted end | 671 | -99 |
| Second round start (other changes already present) | 660 | -110 |
| Second round latest measured | 594 | -176 |
| Third round start | 594 | -176 |
| Third round latest measured | 542 | -228 |
| Fourth round start | 542 | -228 |
| Fourth round verified end | 490 | -280 |
| Fifth round start | 490 | -280 |
| Fifth round verified end | 439 | -331 |
| Sixth round start | 439 | -331 |
| Sixth round latest full-gate verification | 336 | -434 |

The second round's observed reduction is 66 (660 to 594), exceeding the
requested additional 50. The workspace is shared and changes happen
concurrently: full-gate totals are factual snapshots, **not** claims that
one agent authored every delta. Use the latest gate output again before
reporting a future delta.

The third round's observed reduction was 52 (594 to 542), again measured by
the **unchanged** strict gate. Source-level role warnings can remain even when
the aggregate improves; do not describe an aggregate count as zero new findings.

The fourth round's **verified** reduction is 52 (542 to 490), against
`%TEMP%\hh_gate_round4_baseline_20261114.json` and
`%TEMP%\hh_gate_round4_verify_20261114.json`. The full source graph
still contains the original `lib/event_port` dependency cycle only.
Changes by other active owners can overlap any aggregate checkpoint; only
the directly inspected source diffs are attributable to a particular agent.

The fifth round's **verified** reduction is 51 (490 to 439), measured
against `%TEMP%\hh_gate_round5_baseline_20261114.json` and
`%TEMP%\hh_gate_round5_goalcheck.json`. The baseline was rechecked
at the start, and the untouched gate still reports only the original
`lib/event_port/src/port.public.cpp` dependency cycle.

The sixth round's requested -100 goal was exceeded by the observed
**439→336 (-103)** strict full-gate run, saved at
`%TEMP%\hh_gate_round6_baseline_20261114.json` and
`%TEMP%\hh_gate_round6_verify.json`. **No source cycles** were reported
in this latest snapshot. The shared Windows workspace also has active
external source owners: report aggregate movement as observed, never
attribute all 103 to the prime and its one auxiliary worker.

## Changes and regressions to remember

- Codex Gateway: authored Node `.mts` sources and emitted `.mjs` files were
  separated, preserving runtime imports via `dist/` and updating Host
  Codex extension process entry. Its diagnostic scope was 158 to 64 in
  the first round. Focused Codex tests 33/33, backend build, and typecheck
  passed; the wider suite had known failures, not declared clean.
- Chat UI React SDK: public package subpath exports for `types`,
  `menu-data`, `permissions`, `loading`, and `typography` use
  explicit compositional public entry modules. The root SDK facade
  exports lifecycle row handles and Markdown through public entries,
  preserving the same underlying implementation and object identities.
  The second-round SDK scope was 31 to 15. Typecheck passed; full
  `npm test` passed 38/38.
- Chat Workspace CLI/TUI: one additional worker consolidated terminal
  buffers and terminal-bridge error utilities, extracted banner state to
  a leaf store and removed a redundant composer-validation forwarding
  helper. Focused tests passed (12 TUI, 6 runtime, 2 terminal-buffer);
  full CLI/TUI typecheck remains blocked by an existing
  `ChatRenderBuffer`/`splice` mutation type incompatibility. Round-two
  scope 91 to 76 in the latest gate snapshot.
- The first-round `sessions_v2` EventPort helper experiment was
  **reverted in full**, because its compatibility include introduced a
  new cycle and Windows held source files mapped. Do **not** repeat or
  claim that rejected -30 reduction. `sessions_v2` remained at 107.
- The existing `lib/event_port` source dependency cycle was already
  present in the original baseline; do not introduce any new cycles.
- Third round: `package/error_contract` now owns one authored runtime entry
  at `src/error.public.mjs`, with the original root `error.mjs` forwarding
  existing relative imports to the exact same functions. The public package
  export points to the authored implementation; the adjacent declaration
  preserves TypeScript type resolution. Node identity check and Plugin Loader
  tests (49/49 PASS) verified unchanged error identity and normalization;
  Host, Plugin and Chat Workspace typechecks passed.
  **Visible diagnostics in this authored error source are not suppressed:**
  the gate newly sees `Function.prototype.toString` uses,
  `JS_IN_TYPESCRIPT_SOURCE`, and a declaration naming diagnostic. Resolve
  them properly later rather than disabling the audit or hiding the source.
- Third round Chat UI SDK: split independent menu, banner, header and MCP
  renderers from their public entrypoints so multiple public compositors
  use one private implementation and preserve component reference identity.
  A trial split of the Navigation renderer introduced two leaf→leaf edges,
  and was fully reverted. Chat UI SDK typecheck and full `npm test`
  38/38 passed.
- Third round `package/desktop_protocol`: vendor conversation title adapter
  implemented once in a private leaf, with public exports sharing that
  function. `npm run typecheck` and `npm run build` passed.
- Third round `package/chat-workspace`: one helper consolidated the sole
  consumer of `ui/host_adapter.ts` into `ui/transport.ts` and removed
  unnecessary dependency on Session implementation/dist types from native
  event processing, capability, model cache and transcript. Each now accepts
  a narrow process-neutral contract or generic port. The scoped gate moved
  from 136 to 97, including the concurrent canonical error-source fixes;
  the helper conservatively attributes about seven real source references
  to its own changes. Typecheck PASSED, focused tests 29/29 PASSED and
  previous-context plugin tests 5/5 PASSED. Separate session-config,
  library-registry and model-catalog tests still have failures, so the
  complete application suite was **not** claimed clean.
- Fourth round `package/chat-workspace`: the **same one helper** narrowed
  previous-context and validation Session inputs to the actual read-only
  checkpoint/send/path/access data, made agent-message validation a caller-owned
  port, and composed the exact published selection/search SDK capabilities.
  Font upload, file-lock and error types were aligned with the existing
  owner contracts. Helper independently attributed four removed diagnostics
  to its edits, not the entire concurrently changing scope (97→75).
  `npm run typecheck` for package and internal/session passed, related
  focused tests 20/20 and previous-context 5/5 passed; several unrelated
  source-assertion/UI fixture tests still fail.
- Fourth round `package/plugin`: introduced a single outward Public API
  composition (`src/api.public.ts`) for the real Loader/Result/error owners,
  and a published Plugin Service protocol entry. Runtime and normalization
  remain shared by identity; Plugin Loader typecheck/build and 49/49 tests
  passed. The Host Extension Runtime now imports the published
  `@hh/plugin` API rather than another owner's private `src/index.js`
  and `src/plugin.js` paths. Host typecheck passed; its older
  `extension-runtime.test.ts` fixture still expects only four process
  extensions even though Antigravity and Camera are also configured (1/2).
- Fourth round VS Code icons: `package/file-explorer-icons` publishes one
  shared resolver through `vscodeIcons.public.ts`, maintaining one icon
  cache/association implementation. GitHub stopped using its redundant
  cross-owner source re-export; Open File now injects the resolver at its
  Public lifecycle boundary into the HTTP server and lazy UI adapter.
  Icon package typecheck/build/tests 6/6, GitHub typecheck/build and
  icon tests 3/3, and Open File typecheck/build/tests 23/23 all passed.
  A GitHub offline npm install attempt could not finish because a registry
  archive was not cached; do not claim that reinstall passed.
- Fourth round canonical dependencies: public API entrypoints in Codex,
  GitHub, Open File and Camera use `@hh/error-contract` with declared package
  dependencies rather than importing that package's root implementation
  file. Codex browser bundle uses published Desktop Protocol language and
  vendor-title entrypoints, with the vendor tab's declaration-only contract
  from `@hh/vendor-tab-ui/types`. Codex backend mirror check, complete
  browser/backend build, typecheck and 33/33 focused tests passed. All
  four extension typechecks passed. These are real package-level contract
  imports, **not** source/dist alias bypasses.
- Fifth round native multi-call entry: `src/main.cpp` now owns the tiny
  process-neutral entry wrappers previously spread across
  `src/{file_lock,credential,tool_runtime,session_runtime_v2,
  mcp_client_runtime,edit_file,message_hub,shell_tool,terminal_session,
  terminal_runtime_v2}/main.cpp` with no other consumer. The original
  executable entrypoints, argument validation, Unicode conversion, error
  operations, terminal error codes and worker lifecycles remain in place.
  `CMakeLists.txt` no longer compiles the removed wrappers.
  **Windows Release homegrowth_harness_cli build PASS**, output in the
  selected installed bin directory. CLI smoke `--help`,
  `-- account_sandbox info` and `-- account_sandbox --help` exit 0.
  Native `src/` gate scope went 49→34; no broader standalone native tests
  were claimed as run this round.
- Fifth round error metadata: `lib/tool-status/src/json_failure.ts`,
  `lib/conversation-store/src/error.ts` and
  `package/error_contract/src/error.public.mjs` call the original
  snapshotted intrinsic function stringifier through `Reflect.apply`
  rather than resolving the dynamic `Function` constructor in each
  normalization path. This still captures accessors without invoking
  user-supplied getters/toString and preserves HHError identity.
  Scoped diagnostics moved tool-status 5→1, conversation-store 4→3,
  error-contract 9→3. Store tests 94/94 PASS, Plugin Loader 49/49 PASS,
  Tool Status 45/45 PASS. Its tarball isolation test now explicitly
  expects the compiled declaration contracts required for isolated SDK
  consumers rather than the outdated seven-file list; no test deleted.
- Fifth round Codex Gateway: the same **one** worker was reused, with
  exclusive ownership of `plugins/codex_gateway/**`. Its scoped gate
  moved 54→42 (-12 attributable) with no new cycle. All 15 outdated
  root error-contract imports became real published `@hh/error-contract`
  dependencies, but this replacement alone was **net zero** diagnostics
  (unresolved becomes legitimate source role) and is not counted as
  source-boundary reduction. The remaining attributable reductions were
  coherent ownership of setup/status/panel operations instead of
  cross-leaf one-consumer helpers. Codex typecheck, full UI/backend build,
  emitted-backend mirror verification and 34/34 focused tests passed;
  broader preexisting model catalog/cache/UI CSS tests are not declared
  passing.
- Sixth round `package/sessions_v2`: after the failed attempt to merge
  `request/turn.cpp` into `request.public.cpp` created a source cycle
  (fully reverted), the single auxiliary worker performed a real callback
  inversion. `StreamingTurn` now receives checked-add, exact context usage,
  model context estimate and typed run-turn callbacks from its Session
  Public composition; the unchanged `TurnResult` contract was separated
  into `request/turn_result.shared_leaf.h`. Scoped snapshot 52→45,
  **seven attributable SOURCE_ROLE_BOUNDARY edges removed** without
  changing authorization, retry, usage or worker lifetime behavior.
  MSVC Debug Session library and `session_runtime_v2.exe` built, focused
  `sessions_v2` CTest 6/6 PASS, leaf-boundary CMake test PASS.
- Sixth round `plugins/chat-workspace`: the same auxiliary worker moved
  strict TOML network-access validation to a pure shared policy leaf,
  retaining the existing public access/options API and avoiding sibling
  runtime access-owner coupling (one attributable genuine edge). Targeted
  network-access/lease tests 4/4 and scroll/chat tests 8/8 PASS.
  An external owner concurrently edited the TUI scroll controller and
  other files; do **not** attribute full gate scope fluctuations to this
  worker or overwrite the externally edited TUI source.
- Sixth round `plugins/codex_gateway`: after its scope had already moved
  from 42→28 under independent concurrent changes, the same one auxiliary
  worker exclusively owned a final 28→25 improvement. **Three genuinely
  attributable** dependency edges disappeared: the credential owner now
  supplies a resolved key to the loopback gateway's existing protocol-probe
  owner; setup-action/status entrypoints and usage/reset entrypoints each
  share one tiny task-dispatch module while still creating fresh independent
  OS Workers for each operation. Timeout/cancellation, DPAPI/OAuth, status
  envelopes and exact process isolation were preserved. A trial which
  increased diagnostic edges was reverted. Codex `npm run typecheck`,
  `npm run build`, authored-backend mirror `--check` and **56/56** worker,
  account, usage, reset and gateway focused tests PASS. Deleting the old
  authored worker modules required deleting their stale generated mirrors:
  the orphan detector was kept enabled, and now passes.
- Sixth round `package/chat-workspace`: the Public renderer now owns
  Chat Client SDK, composer selection/search and image generation
  composition through `src/ui/state.public.ts` and
  `src/ui/presentation.public.ts`. Private `state.ts` and
  `presentation.ts` hold viewport policy, strict image-row identity and
  injected ports, not other owners' live SDK modules. Outermost
  `runtime.public.tsx` supplies the wire validator and error service.
  The stored font manifest and saved text appearance schema are now
  data-only types owned by Workspace instead of Desktop wire DTOs.
  The internal Session's path and permission validators accept the
  canonical error-normalizer capability from its Public owner;
  Event Dispatcher durable journal similarly receives its normalizer.
  Chat Workspace typecheck PASS and focused Composer/optimistic-Send/
  model response tests 14/14 PASS; internal Session tests 53/53 PASS;
  journal codec portability tests 3/3 PASS. The broader application test
  suite is **not** claimed clean; a pause/backend fixture had two
  `read_display_cache_delta` errors in one focused run.
- Sixth round `plugins/open-file`: Public plugin/backend and Public UI
  now inject canonical HHError normalization into independent filesystem
  repository, HTTP, transport and banner owners, preserving original
  causes, watch behavior and exact UI notices. Typecheck, browser/server
  build and all 23/23 Open File tests PASS.
- Sixth round `host/desktop`: extension lifecycle now receives its
  real PluginRegistry, process buffer and wire-error capabilities from
  Host Public instead of resolving cross-owner runtime modules itself;
  Host typecheck PASS. `plugins/github` renderer likewise injects error
  reporting at the Panel owner and no longer couples HTTP transport to
  notification state. GitHub typecheck/build and 45/49 tests PASS:
  four old source-pinned CSS/Host-layout fixture tests remain failing.
  Host extension-runtime tests remain 1/2 due to the older four-extension
  fixture (Antigravity and Camera have been added).
- Sixth round native bootstrap: sole-consumer sandbox-account main was
  consolidated into the existing multi-call `src/main.cpp` and CMake
  entry list, preserving OS permission/error handling. Native Release
  executable build PASS. An intermediate Desktop JavaScript build detected
  orphaned generated Codex backend module `dist/backend/resets.worker.mjs`
  while its source was being consolidated. The Codex owner cleaned up the
  stale mirrors and independently verified `npm run build` plus
  `scripts/build-backend.mjs --check` PASS; the orphan check was not
  disabled. The final full Host `npm run build:js` **PASS** after
  the cleanup: Plugin, Session runtime, Conversation Store, Tools, Camera,
  Browser, GitHub, Open File, Codex, Antigravity, Conversation List,
  Event Dispatcher, Chat UI SDK and Electron Workspace all built.
- Sixth round wider validation limits: a `package/chat-workspace` focused
  font/appearance/Composer/Send set passed 24/24, but the independent
  Event Dispatcher full suite passed **42/51** Node tests; nine pipeline
  assertions involving terminal command identity/ACK/status and native
  Session integration still fail. The journal-format tests for the modified
  error-normalizer port passed 3/3, but full Event Dispatcher and overall
  application test suites must **not** be described as all passing.
- Follow-up 2026-11-15 — **all Event Dispatcher tests repaired, without a
  production dispatcher change**: the eight previously failing
  `tests/pipeline.test.mjs` cases had fixture data from the retired
  `commandId` terminal protocol. Actual native `TerminalRegistry::run`
  allocates one unique `terminalId` per command, and even failed launch
  responses include their allocated ID. Tests now model distinct command
  terminals and still assert stream isolation, ACK/EOF ordering, result
  indices, replay from SQLite, and finish only after the matching native
  terminal completes. The remaining `tests/session-pipeline.test.mjs`
  fixture lacked the required `protocol`, `tools`, `context` sections
  of the Session V2 `build_session_config` Result; those are restored
  using the same legitimate mock schema as the Session tests. The Bun
  real-UI test now imports its buffer from its actual published owner
  `@hh/chat-presentation-core/buffers`, rather than the React root which
  no longer exports that function, and checks live RAM before Session EOF.
  Dev-only manifest dependencies were declared without introducing any
  runtime library dependency. Final `npm test` for
  `package/chat-workspace/internal/event_dispatcher` is **PASS**:
  **51/51 Node tests + 1/1 Bun UI test**. Typecheck/build PASS, Session
  adjacent tests 53/53 PASS, and strict gate remains at 336 with zero
  reported source dependency cycles. This supersedes the nine historical
  Event Dispatcher failures noted immediately above, but says nothing
  about unrelated global Host/GitHub fixture failures.
- Do not replace real cross-owner dependencies with aliases or
  relocated build outputs solely to hide them from source checks.

## Eighth continuation — 2026-11-15 (checkpoint, not a zero-gate claim)

- Fresh strict gate at the beginning was **142** diagnostics, after concurrent
  editors had already reduced the previously reported 145. Snapshot:
  %TEMP%/hh_gate_continue8_initial_20261115.json. A later full-gate
  checkpoint recorded **129** and **zero dependency cycles**. Global -13
  includes other editors and is not attributed entirely to this pass.
- Sessions V2 genuine C++ ownership correction: the declaration-only
  session_request.contract.h no longer depends on taking the address of the
  concrete Request Public implementation. It declares an exact RequestRunner
  function-pointer signature, with compile-time exact type verification in
  request.public.cpp. Its initial scoped diagnostics fell **17 to 10**
  and **both source dependency cycles disappeared**. Other native editors
  subsequently changed this scope again; the latest full gate has zero cycles.
- Sessions V2 Debug library build PASS. The original request_pause fixture
  supplied an empty converter port although production now requires an
  explicit protocol/history service. The fixture now injects the canonical
  model_protocol callbacks, retaining all pause/cancellation assertions.
  Rebuilt native test PASS; targeted CTest request_pause, retry_request,
  mcp_session, refactored_leaf_boundaries and turn_snapshot: **5/5 PASS**.
- Codex Gateway now owns its canonical immutable model selection and
  projection in a pure shared leaf, consumed without duplicating model data
  by the WebSocket transport and the compatibility model entry. Codex scoped
  **9 to 8**; typecheck, build and generated-backend check PASS. Model-focused
  tests **8/9 PASS**; the remaining test expects an obsolete default
  gpt-5.6-sol, whereas configs/settings.toml currently selects
  inception/mercury-2.5-preview. No test was weakened.
- Exactly one reused auxiliary handled package/plugin initially: actual
  source-to-output dependency removed using Public registry construction and
  injected process service; scoped **8 to 7**. Typecheck PASS, 49/49
  plugin tests PASS and 3/3 focused CLI tests PASS.
- A proposed event-owner consolidation in lib/session-runtime-v2 could not
  write the Windows-mapped file. It was abandoned without forcing locks; its
  temporary source-pinned test adjustment was reverted. No improvement is
  claimed for the abandoned edit.
- **Unfinished:** full gate is still nonzero. Re-snapshot before assigning
  improvements, as independent native and UI editors continue concurrently.
- Later complete follow-up snapshot
  `%TEMP%/hh_gate_round8_last_20261115.json` recorded **116** strict
  diagnostics and **zero cycles**, a **26**-diagnostic observed reduction
  against this continuation's fresh 142. Other simultaneously editing native
  and plugin owners contributed to the reduction; do not attribute all 26 to
  this worker. The one auxiliary additionally examined Host Desktop's four
  remaining diagnostics, **4 to 4**, and correctly declined to game the gate
  by relabeling its Electron bundle entrypoint shims, copying a real child
  process transport, or deferring child-specific error normalization to the
  parent. Host typecheck and 3-entry browser/Node bundle check PASS; focused
  Host tests have unrelated stale fixture/timing failures and are not called
  fully passing.
- Final fresh verification
  `%TEMP%/hh_gate_round8_verified_final_20261115.json`: **115**
  diagnostics, **zero cycles**; observed total **142 to 115 (-27)** across
  this continuation and concurrent owners. Exact owner attribution remains
  the narrower verified scoped deltas above. The strict gate still fails.

## Ninth continuation — 2026-11-15 (nonzero gate, no suppressed diagnostics)

- Fresh full-gate snapshot at the start of this turn:
  `%TEMP%/hh_gate_round9_initial_20261115.json`: **112 diagnostics,
  zero source dependency cycles**. Final exact snapshot:
  `%TEMP%/hh_gate_round9_finalcheck_20261115.json`: **106 diagnostics,
  zero cycles**. The **-6 overall** includes unrelated concurrent editors;
  verified attributable cuts below are -3, not a claim that one agent cut six.
- Prime, exclusive `plugins/chat-workspace/**`: **46 → 45**. The actual
  CLI Host bootstrap error normalizer was moved into its existing Public
  Chat Orchestrator owner: `formatHostBootstrapFailure` invokes canonical
  `normalize_error` with exactly `source=host_cli, operation=boot` and the
  same `formatHostError` presenter. The process entry retains all
  TUI child OS process, signal, stderr, cancel and exit ownership but
  no longer imports the cross-owner error implementation. Existing stable
  `chat-orchestrator.ts` entry exports the new owner capability; no
  source-pinned contract was removed. CLI typecheck **PASS**; focused
  Host errors / formatting / TUI exit regression **25/25 PASS**, plus
  the standalone Host/TUI boundary set **14 PASS / 1 intentional skip**.
  Independent TUI render/Hub tests **10/10 PASS**. A proposed
  TUI Hub import reshuffle yielded no net gate improvement and was
  reverted without bypassing a transient Windows mapped file lock.
- The one reused auxiliary, exclusive `package/chat-workspace/**`:
  **24 → 22**, exactly **-2 genuine**. Public Host now injects the real
  Conversation Timeline viewport factory into `backend/paging.ts`,
  and the canonical Conversation List and Manager operations into
  `backend/catalog.ts`. No duplicate implementations, fake aliases,
  changed native locks or weakened tests. Scoped typecheck **PASS**,
  Catalog and native-lock focused tests **19/19 PASS**. Full package
  suite remains unclean (**173 passing, 36 failing, 8 module-load errors**)
  due to unrelated old presentation paths, DB worker fixtures and
  TerminalRun/Session assertions; do not describe full suite as passing.
- The same reused worker then audited only `plugins/codex_gateway/**`,
  **8 → 8**, zero attributable changes rather than weakening real OAuth,
  WebSocket or Worker ownership. Codex typecheck/build and generated
  backend consistency check PASS; gateway/cache/usage suite **80/80 PASS**,
  security/setup group **20/21 PASS** with one existing Bun bundler
  declaration-only `@hh/error-contract` resolution failure. No
  Codex source or test was modified in this audit.
- Most remaining verified scopes: `plugins/chat-workspace` **45**,
  `package/chat-workspace` **22**, `plugins/codex_gateway` **8**,
  `package/plugin` **7**, `package/sessions_v2` **5**,
  `plugins/github` **5**, `host/desktop` **4**. The remaining
  process/Worker entrypoints, compatibility import paths, and Public
  composition edges require real cross-owner/API migration and must not
  be hidden through role renaming, dist imports or gate edits.

## Direct import/include continuation — 2026-11-15 (target not yet zero)

- User explicitly narrowed the target to actual strict diagnostics whose
  `data.kind` is `import` or `include`, permitting coherent implementation
  merges larger than 1000 lines. Initial strict snapshot
  `%TEMP%/hh_gate_import_zero_20261115_start.json`: **62 direct**
  (60 import, 2 include), **106 full**, 0 cycles.
- Last independently validated checkpoint
  `%TEMP%/hh_gate_import_zero_final_candidate_20261115.json`: **45 direct**
  (43 import, 2 include), **87 full**, 0 cycles. Observed **-17 direct**
  includes work of concurrent editors; this pass directly eliminated five
  real import dependencies, not all seventeen.
- Manager Conversation: canonical filesystem creation, validation, atomic
  rollback and identity now live once in
  `lib/manager_conversation/src/manager_conversation.shared_leaf.ts`. Both
  existing Public manager API and Host Public compose the *same* implementation
  with canonical error normalization, preserving old authored entrypoints.
  Original manager and Catalog focused tests **23/23 PASS**.
- File Undo: moved the entire original durable manifest/partial-success/native
  rollback implementation into `backend/file_undo.shared_leaf.ts`, with the
  exact File Change Ledger and canonical error functions supplied as typed
  ports by Host Public and File Undo Public. No duplicated rollback policy,
  no changed native process/tool identity and source-pinned Public exports
  retained. File Undo / Execute / Manager tests **45/45 PASS**.
- Session contract: published the actual declaration-only
  `@hh/desktop-session/types` API and migrated the Host Send support type
  import to that published contract instead of reaching across the internal
  Session package's raw source path. No runtime changes.
- UI state: the mounted `ui/runtime.public.tsx` now composes its own exact
  SDK state capabilities directly into the canonical `assembleDesktopUiState`
  leaf; `ui/state.public.ts` remains the independent SDK source-pinned Public
  entry. Typecheck PASS and the focused real UI buffer test PASS. Existing
  unrelated Sidebar/DB worker fixtures still produce
  `database.read_display_cache_delta: Thrown value`, and are **not** called
  passing.
- HTTP/SSE: moved the single loopback-only server implementation into
  `server.shared_leaf.ts`, with canonical request validation,
  `normalize_error` and the real Node HTTP listener injected by both Public
  owners. The old authored server Public API remains intact. The font routes
  test now injects only a simulated listener into this **real** implementation
  instead of extracting and evaluating source text, preserving its token,
  Origin, upload, traversal, Result and error assertions. Generic declaration
  ports avoid introducing cross-owner contract-indirection diagnostics.
  Server/font focused tests and typecheck PASS.
- An attempted Desktop Protocol primitive split introduced new cross-owner
  dependencies and was fully reverted. Attempted native Session header
  consolidation encountered a Windows memory-mapped source file; the newly
  created header was deleted and none of the original C++ headers was
  force-modified. Neither attempt is counted as progress.
- **Still nonzero:** the remaining direct diagnostics largely involve
  independently launched CLI/TUI/Worker modules, Public component composition
  and cross-package sources. Continue with real ownership/API coordination;
  do not reclassify source roles, write checker exemptions, create alias or
  dist facades, or weaken source-pinned security/behavior tests merely to
  force a numeric zero.

## Repeatable check

```powershell
node scripts/architecture/check_source_boundaries.mjs --format json > "$env:TEMP\hh_gate_next.json"
```

The strict gate still exits nonzero while violations remain; a lower count
is **not** a claim that the whole architecture or every test is clean.
