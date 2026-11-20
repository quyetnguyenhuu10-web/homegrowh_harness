# Native loop identity and Codex cache routing

## Implemented native handoff

Native Session V2 now owns `loop_id`. `register_session` calls the independent
`new_loop_id` leaf (OS CSPRNG, 128 random bits, `loop_<32 hex>`). A new registration
never reuses a Request-stage counter, PID, timestamp, user text or conversation ID.
The ID lives in SessionData and is copied into each immutable TurnInput.

One native Session/logical processing loop keeps its ID through all provider
Requests, tool execution, queued user intervention and compaction. Session EOF,
cancel/close end that lifecycle. A new registration, including after process/app
restart, gets a new ID. There is currently no native checkpoint-resume API; the
implementation does NOT pretend to resume an unfinished loop from a transcript
or a gateway cache snapshot.

Native `turn_id` remains a different per-RequestStage token. No existing Request,
approval, cancellation or tool identity is renamed or reinterpreted.

Native request start/finish/failure, applied/accepted input and Session EOF events
carry `data.loop_id`; provider/summary events carry a `loop_id` reference. The
same ID is passed explicitly through run_turn -> request -> compaction/request
support -> send_wire_request -> generic endpoint_client. Both the summary HTTP
request and the normal model HTTP request carry **X-HH-Loop-Id**. It is transport
metadata only; body, prompts, tool schemas and canonical history are unchanged.

No Chat Workspace source was changed. UI/Host do not create IDs or reconstruct
the native processing loop. Existing generic event forwarding carries the new
correlation facts without a new IPC opcode or provider DSL field.

## Boundaries and errors

- Public native registration orchestrates the ID leaf. It uses BCryptGenRandom
  on Windows/getrandom on Linux, with the original NTSTATUS/errno and API name in
  the standard six-field error. No fallback to clocks/counters or weak RNG.
- Session owns lifecycle and the meaning of X-HH-Loop-Id. The transport library
  knows neither Codex nor Session/cache and never creates identities.
- `model_protocol::endpoint_client::request` gained optional caller-owned generic
  RequestHeaders. Existing callers compile with its default empty argument.
  Invalid name/value, case-insensitive duplicates and overrides of auth/framing
  headers fail BEFORE network I/O. Header values are not copied into errors.
- Gateway recognizes X-HH-Loop-Id on the authenticated localhost boundary,
  validates it and scopes its existing turn-routing OnceLock to it. It does NOT
  forward the header or loop ID to Codex, change prompt_cache_key/session-id/
  thread-id, revive a dead socket predecessor or alter the caller's history.
- Legacy callers without the header retain the previous last-user fingerprint,
  with its compaction/steering limitations, not relabeled as exact native state.

## Upstream evidence

Sources read in `vendor/codex`:

- `codex-rs/core/src/client.rs:709-759`: stable cache/session identity and a fresh
  turn-scoped OnceLock. `client.rs:315-342` forbids tokens crossing turns.
- `codex-rs/core/src/session/session.rs:980-1000`: session identity reconstructed
  from persisted SessionMeta on resume.
- `codex-rs/codex-api/src/sse/responses.rs:67-74`: HTTP captures first response
  routing header; websocket uses the corresponding turn state on its transport.
- `codex-rs/http-client/src/chatgpt_routing_affinity.rs`: infrastructure routing
  cookies, never login cookies or evidence of a guaranteed remote cache hit.

The gateway's encrypted SQLite persistence is Harness-specific. Upstream
supports the identity/lifetime/replay decisions; it is NOT evidence Codex saves
its live socket, KV cache or turn token to a similar local SQLite database.

The added upstream regression
`core/tests/suite/prompt_caching.rs::resume_preserves_cache_identity_and_prompt_prefix`
uses real rollout shutdown/resume and compares identity, prefix/tools and history.
Its prior execution was blocked before compilation by V8's Windows path-too-long
checkout. Rust formatting passed; that is not a passed Rust integration test.

## Repository-local build (user-selected)

Configure with `cmake -S . -B build -DHH_USE_REPOSITORY_EXECUTABLE_DIR=ON`.
This explicit opt-in keeps the existing per-user default unchanged, prevents
legacy migration from redirecting a requested checkout build to AppData, and
does not rewrite the checkout's source configs as installed configs. Runtime
output is `executable/homegrowth_harness.exe`; test executables remain in `Debug`.
No production file under C: is replaced. The user will copy the verified binary.
`cmake -P cmake/tests/repository_executable_dir_test.cmake` checks the opt-in.

## Tests and execution

New native test files:

- `package/sessions_v2/tests/loop_gateway_probe.cpp`: real Session public API,
  real HTTP/SSE, native tool-result handoff and events. Credential resolution is
  an explicit link-time fixture in this TEST executable only. The first OS-backed
  credential run was blocked by sandbox `CredWriteW / Access denied`; production
  secrets code was not changed and no fallback was added. Fixture keys remain
  memory-only and production OAuth/local keys are unused.
- `package/sessions_v2/tests/run_loop_gateway_test.mjs`: real gateway with mocked
  model upstream (and the above credential boundary); exercises tools, two
  queued-user continuation paths, compaction,
  new registration on the same native process, gateway reconstruction and a new
  native process. Checks stable conversation/cache identity but new loop tokens.
- CTest `sessions_v2_loop_gateway` runs that fixture; gateway's opt-in
  `HH_TEST_NATIVE_LOOP=1 node --test plugins/codex_gateway/tests/native-loop.test.mjs`
  invokes the same native integration test, not a separately invented mock.
- `user_intervention_test.cpp` now checks native loop identity against events
  while Request turn IDs change. Existing provider mocks were mechanically
  updated for the explicit internal loop_id parameter, with no assertions removed.
- `model_protocol/tests/request_test.cpp` + Python HTTP fixture verify unchanged
  body/auth, actual custom header delivery and rejection of invalid/reserved/
  duplicate/injected headers before I/O.

Verification results are appended after completion. Mock provider cached-token
usage proves forwarding, NOT a live cache hit or a provider-retention guarantee.
No paid model probes or replacement of the running app is part of these tests.
