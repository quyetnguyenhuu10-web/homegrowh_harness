# Multi-endpoint / multi-vendor: parallel-session handoff

Date: 2026-10-10. Another ChatGPT session may edit this workspace
concurrently; do not assume exclusive ownership.

## Windows scoped ancestor traversal — HH-ACL-TRAVERSE-20261011

**Scope:** sandbox registry/ACL on Windows, Session V2 runtime option,
Host and session-api config producers, isolated ACL regression test.

- Per-directory deterministic capability SID for the explicitly allowed tree
  also receives **FILE_TRAVERSE only, non-inheriting**, on each existing parent
  up to the volume root. Does not allow listing D:\ or accessing siblings.
- Opt-in for low-level callers: `registry_request.traverse_ancestors` and the
  fifth `apply_access` argument; enabled in Host and session-api V2 builders.
- `apply=false` checks exact ACEs read-only; missing ancestor grants are errors.
  Capability release removes ancestor traversal entries as well.
- Unit tests inspect actual Windows ACE masks, inheritance flags and sibling
  ACL snapshots **inside a test directory**, not on a real drive root.
- Does not silently elevate privileges or grant drive-wide read rights; lacking
  permission to modify volume-root DACL causes an explicit failure.

## Final provider removal — HH-NO-PROVIDER-20261011

**Scope:** C++ Session/runtime, root CMake, public umbrella, Python Session
fixture, docs, and the obsolete `lib/provider` directory.

- Removed the entire `lib/provider` target and source tree after verifying no
  live C++/CMake/Python references remained.
- Introduced Session-owned `package/sessions/include/session_contract.h`.
  Its `TransportProvider`, `RequestUsage`, `Result`, `EventSink`, and `Error`
  replace the legacy `provider::` public types without changing the usage JSON
  emitted by session_runtime.
- Session's HTTP and compaction already route **exclusively** through
  `model_protocol::endpoint_client::request()`; `lib/provider` is no longer
  compiled, linked, or required for test fixtures.
- Updated the root umbrella header and replaced the Python compaction test's
  import from `lib/provider/tests` with a self-contained mock HTTP fixture.
- The old V1 JSON config field `provider` remains a legacy input spelling,
  not a dependency or fallback HTTP path. V2 protocol is mandatory at Session
  registration.
- CMake reconfiguration, Release/x64 `sessions.lib`, `session_runtime.exe`,
  `sessions_loop.exe`, and all targeted Session test executables built
  successfully **without** `lib/provider`. All six focused V2/Session CTests
  passed; the standalone request, turn-failure, error-boundary, secret-error
  and context-usage tests passed. Verified the previously dependent compaction
  Python fixture after removing its external import.
- Installed the rebuilt `session_runtime.exe` and `sessions_loop.exe` into
  `executable/` (verified SHA-256 matches); removed obsolete
  `build/lib/provider` artifacts. Source and build provider directories are
  absent; a scan found no live C++/CMake/Python references to the old library.
- No remote model API calls or live user database changes were made.

**Coordination:** Keep `lib/provider` deleted. Do not re-add a provider
transport or restore `provider::` types. Additional vendors are configured
by protocol JSON and accessed via the unified `model_protocol` client.

## Session V2-only HTTP cutover — HH-SESSION-V2-ONLY-20261011

**Owner:** current conversation. Session HTTP requests and compaction now use
only `model_protocol::endpoint_client::request`, via `send_wire_request`.

- Removed `provider::request` fallback when `request_protocol` was empty.
- Removed the old `build_request_body` / `build_summary_body` functions from
  Session, including their provider-specific hardcoded stream options.
- Both compaction stages (summary and following response) and ordinary requests
  always construct their bodies using `build_protocol_request` plus configured
  history rules. Summary streaming extraction uses the configured selectors.
- Missing/incomplete V2 protocol fails with `configuration_error` before any
  outbound request, and `register_session` now also requires V2 keys.
- Kept `lib/provider` linked **only because Session still exposes its public
  Provider/RequestUsage/Result/Error/EventSink types**. Removing these public
  types is a separate ABI-breaking migration, not an alternative HTTP path.
- Updated history and compaction tests to run exclusively on V2 protocol.
  Build completed for `session_runtime`, `sessions_config_v2_test`,
  `sessions_history_assembly_test`, `sessions_compaction_request_test`,
  `sessions_request_protocol_v2_test`, `sessions_request_test` (Release/x64).
  Four relevant CTest entries and the standalone request test all passed.

**Other sessions:** Do not reintroduce the empty-protocol branches or the
legacy HTTP body builders. Preserve the V2 protocol object when constructing
SessionConfig, including compaction and tool-loop retries.

## Responses orphan function_call_output fix — HH-DB-REQUEST-GROUP-20261011

**Owner:** current conversation. **Scope:** database plugin history assembly
and history preflight only; no C++ Session or original event changes.

- Observed a real NanoGPT Responses HTTP 400: a `function_call_output`
  referenced `call_a288c50fd89f43f6936bcaa8` even though the reconstructed
  request had dropped its corresponding function_call.
- Root cause reproduced using an isolated **copy** of the latest original DB.
  Native Responses tool snapshots in adjacent model requests both have
  `output_index = 0`; `plugins/database/src/message_body.ts` kept one request
  accumulator when tool calls arrived from a later stream and therefore
  overwrote the older `tool_calls[0]`. The original raw and normalized per-row
  values had not lost any calls or results.
- Changed messageBodyFromEvents to flush its request accumulator before a new
  tool call when its native `stream_id` changes, its provisional turn ID
  changes, or prior tool results already exist. Multiple calls within the
  same request are still grouped normally.
- Added outbound orphan-link preflight in `plugins/database/src/vendor_history.ts`:
  outputs must follow a matching function/tool call for both Responses and
  Chat Completions full-history requests. Fail locally instead of sending
  an avoidable provider HTTP 400.
- Regression tests now include two tool calls in one request followed by a
  new request restarting output index at zero and an orphan-output negative
  case. Rebuilt database plugin and ran all tests: **36/36 passed**. A second
  read-only rehearsal against a copied real DB yielded **three function calls
  and three matching outputs, zero orphans**. The real DB was not edited.

**Other session:** Do not revert the tool_call request-boundary handling in
`message_body.ts` or the preflight in `vendor_history.ts`. Native C++ Session
is still responsible for continued tool loops; it must receive canonical
history, not already converted Responses input. Restart Host to reload the
rebuilt plugin's dist output.

## Correction: HH-RAW-NORMALIZED-20261011 — TWO payloads per event

**Owner:** HH-RAW-NORMALIZED-20261011, the current conversation's correction
workstream. This supersedes the older aggregate checkpoint contract below.

- Native C++ Session event emission and tool execution are **unchanged**.
- Host only captures completed Responses provider events
  (response.output_item.done) from its existing provider.data SSE event; it
  writes the complete original JSON object into a new protocol_snapshot event's
  data_json. It does **not** store streaming delta fragments as durable events.
- Database plugin stores the original data_json and a per-event normalized_json
  fragment side-by-side **in the same INSERT**; materialize API 10 recomputes
  every row's normalized field from raw, including old databases. API 11 builds
  canonical history **from normalized fragments**, eliminating duplicate
  Session content/tool snapshots when equivalent native outputs exist.
- API 12 still projects this common history to target vendor protocol using
  model_protocol.json, without passing already-converted wire arrays into
  Session (which performs its own request history conversion).
- New files: plugins/database/src/canonical_event.ts and
  plugins/database/src/normalized_history.ts. Host event capture change:
  host/cli/src/package/chat-orchestrator.ts.
- The former checkpoint on latest row is **not** retained: per-row fragments
  replace that representation. Old synthetic snapshots are not invertible to
  genuine Responses schema. Next sessions store native completed item rows.
- Database plugin built and 34/34 DB tests passed. Host typecheck passed and
  4/4 focused Host tests passed. Existing live SQLite data is left untouched,
  and no C++ build was performed. Re-read the live source
  before making concurrent changes or restoring old code.

## Database plugin workstream: HH-DB-CANONICAL-20261010

**Owner:** HH-DB-CANONICAL-20261010 (human-readable coordination tag).
**Status:** Plugin-only implementation written; no tests/build run.
See plugins/database/NORMALIZED_HISTORY.md for the API and invariants.

Database plugin now declares API IDs 10/11/12 for materializing canonical
history, reading its single-column checkpoint and converting that checkpoint
into target history by URL/protocol JSON. Only one nullable normalized_json
column is added to the events table. Raw event fields remain authoritative;
Session and Host are unchanged.

**Other session:** re-read plugins/database/src/store.ts, src/index.ts,
src/types.ts and plugin.json before making further DB plugin changes.
src/protocol_projection.ts and src/message_body.ts were not edited here, so
you can continue improving event projection independently. Do not restore
older snapshots of the DB plugin files. New converter lives in
src/vendor_history.ts. Test **source** lives in
tests/normalized-history.test.mjs; neither tests nor builds have been run.
Host invocation of API 10/11/12 is now integrated by the workstream below.

## Host canonical history integration: HH-HOST-DB-CANONICAL-20261011

**Owner:** HH-HOST-DB-CANONICAL-20261011 (human-readable workstream marker,
not a runtime session ID). **Status:** Host source integration complete;
build/runtime validation pending. Scope: host/cli/src/lib/database-api.ts,
host/cli/src/lib/database-worker.ts, host/cli/src/package/chat-orchestrator.ts
and corresponding mock test sources. Other session: reread those live files;
do not restore stale snapshots or edit Session C++ as part of this handoff.

Flow at Send: append original user event; materialize normalized_json in the
database plugin (API 10); read canonical message array (API 11) and current
user envelope; build V2 SessionConfig; validate endpoint-specific history via
API 12 using model.url and include_thinking_in_history; start Session with the
**canonical** array. The checkpoint row must match the appended row and the
materialized message count must match the read result. Missing/stale materialized
history fails closed; Host no longer calls read_message_body in its Send path.

**Crucial:** API 12 is a preflight conversion only. Session still invokes its
own history converter as it extends canonical history in tool loops and
compaction. Passing API 12's Responses input directly into Session would cause
double conversion. Full removal of Session's duplicated interpreter requires
its own tool-loop contract and collaboration with the other session.

**Operational step:** plugins/database/plugin.json loads dist/index.js.
The other session must rebuild database plugin dist before running Host; the
new API IDs will not exist in an old compiled dist. No test or build was run
in this workstream, per user preference. Source test mocks were updated only.

## Formal bidirectional history handoff: HH-LEAN-DB-CODEC-20261010

**Owner:** `HH-LEAN-DB-CODEC-20261010` (this ChatGPT conversation; independent
human-readable workstream ID). **Status:** Lean definitions and proofs added;
native runtime integration NOT done. The source scope is **only**
`formal_verification/` and this documentation. Do not overwrite another
session's work in C++ request, Session, or the DB adapter.

Key results for the other session:

1. `formal_verification/src/experment_1/CanonicalHistoryCodec.lean` proves
   `decode format (encode format history) = some history` and
   `transcode source target (encode source history) = some (encode target history)`
   for **every finite** supported typed history, with arbitrarily many tool
   calls. These theorems have no `Lean.ofReduceBool` or `sorryAx` dependency.
2. `formal_verification/src/experment_1/ProtocolHistoryRoundTrip.lean` reads
   JSON inbound case rules and composes them with the preexisting JSON history
   serializer. It proves equal canonical DB histories yield the same outgoing
   history independently of inbound protocol, and that errors propagate.
3. `formal_verification/rules/history/inbound.json` defines reference inverse
   rules for Chat and Responses completed **flattened** items; exact values are
   checked by `formal_verification/tests/experment_1/InboundRuleFiles.lean`.
   Concrete JSON case witnesses use `native_decide`, hence the
   `Lean.ofReduceBool` axiom. Do not claim a C++ refinement theorem.
4. **Runtime integration still needed:** the current DB reconstructs canonical
   message arrays from persisted events via
   `plugins/database/src/message_body.ts` and
   `lib/model_protocol/src/database/event_projection.json`. The present
   reference inverse rules operate on completed flattened protocol items;
   real provider Responses `output` item shapes, SSE assembly, opaque reasoning
   and replay across model boundaries require explicit adapter/conformance
   checks. Avoid fabricating message boundaries that native Responses lacks.

Only the targeted Lean modules, exported JSON verification and theorem axiom
audit were invoked; **no C++/TypeScript test suite, build or live API call**
was run as part of this workstream.

## Coordination marker: HH-V2-LEGACY-20261010

**Owner:** `HH-V2-LEGACY-20261010` (this ChatGPT conversation; a human-readable
workstream marker, **not** a system-generated session ID).
**Status: TypeScript plugin V2-only cutover applied; integration verification
pending.** This workstream removes the flat `LegacySessionConfig` branch from
the **TypeScript** `plugins/session-api` registration/static-mapper contracts
and their manifest.

**Other ChatGPT session:** this workstream touched
`plugins/session-api/src/{commands,static_config}.ts`,
`plugins/session-api/plugin.json`, and corresponding unit test fixtures
(`commands.test.mjs`, `plugin.test.mjs`, `static-config.test.mjs`).
Re-read these files instead of restoring older snapshots. Proceed independently
on C++ Session request/stream, generic endpoint protocol, usage adapter migration
and C++ legacy removal. The DB `user_message.provider` field and model-summary
`provider` metadata are **not** transport switches; do not delete them as part
of this migration without a DB-compatibility plan.

**User constraint:** do NOT run tests/build in this workstream. Validate by
static review only; other session may run the normal suite later. Do not
revert other sessions' changes in the dirty working tree.

### Handoff checklist for other session

- **DONE (not executed):** `registerSession` accepts the nested V2 shape
  only; flat provider/endpoint/context fields are rejected before IPC.
- **DONE (not executed):** `mapStaticConfig` and `buildSessionConfig` emit V2
  only; model settings require `active_endpoint` and provider routing is
  resolved from the protocol registry. The optional thinking replay flag remains
  controlled by settings and never changes persisted DB data.
- **DONE (not executed):** `plugin.json` has three V2-only schemas for
  `register_session` input and static/build-config outputs.
- **DONE (not executed):** unit fixture source migrated in `commands.test.mjs`,
  `plugin.test.mjs` and `static-config.test.mjs`.
- **PENDING (other session):** migrate legacy IPC/native fixtures
  `plugins/session-api/test/{integration,streaming-runtime,sandbox-modes-runtime}.test.mjs`
  together with the C++ `config_parser.cpp` / `SessionConfig` cleanup. Those
  fixture files may contain uncommitted changes from the other session already;
  this workstream deliberately did not overwrite them. Until migrated, running
  the entire plugin test suite may fail.
- **PENDING (other session):** remove the C++ legacy config parsing and
  `provider::Provider` / `provider::RequestUsage` transport-selection
  dependency only after end-to-end coverage and DB compatibility review.
- **IMPORTANT:** no compile, native integration test or live endpoint request
  was run after these edits, as instructed by the user. The completed status is
  source-level only.

## Scope handled by this session: history DSL and Lean

Only the narrow history/verification work was modified; Session runtime,
transport, endpoint routing, tool execution and DB logic were left untouched.

- formal_verification/tests/experment_1/HistoryRuleJsonCases.lean: DeepSeek
  Responses uses the common Responses JSON history projection. Added complete
  example and universal two-tool-call proof.
- formal_verification/tests/experment_1/HistoryRuleFiles.lean: DeepSeek now
  exports both Chat Completions and Responses JSON rules.
- formal_verification/rules/history/deepseek.json: regenerated from Lean;
  matches the existing runtime file lib/model_protocol/src/history/deepseek.json.
- formal_verification/tests/experment_1/AxiomAudit.lean: audits the new theorem.
- lib/model_protocol/tests/history_conversion_test.cpp: covers DeepSeek
  Responses and the tool-only assistant case.
- formal_verification/README.md: updated fixture coverage and limitations.

## Validation (all passed at handoff)

- formal_verification/tests/experment_1/run.ps1: 12 modules, 10 test suites,
  3 exact JSON fixtures, and no sorryAx in the kernel axiom audit.
- cmake --build build --config Release --target model_protocol_history_test
- CTest Release: model_protocol_history, sessions_turn_snapshot,
  sessions_config_v2, sessions_compaction_request, sessions_tool_stream_parser
  (5 passed / 0 failed).

The prior model_protocol_history failure caused by an outdated DeepSeek Lean
fixture is fixed. This is not a live API test or a formal proof of the C++
interpreter's correctness.

## Independent runtime scope for the other session

1. Unify protocol URL routing with tool-stream URL routing so the Session
   resolves a single immutable protocol. Avoid paths tied to the source tree.
2. Test full Responses lifecycle: streaming reasoning/content, multiple tool
   calls, approval, tool results, request continuation, final snapshots,
   usage, compaction, cancellation and failure.
3. Replace provider::Provider and provider::RequestUsage interfaces only once
   those regressions are protected; preserve DB provider metadata compatibility.

If both sessions touch the same files, re-read current content and rerun
validation. Do not replace current files with stale copies from another turn.
