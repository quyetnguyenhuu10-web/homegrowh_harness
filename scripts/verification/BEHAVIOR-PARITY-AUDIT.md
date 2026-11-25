# Behavior parity repair checkpoint

Baseline: TypeScript `e07b446`. Candidate: working tree of
`feat/backend-standalone-independence` at `6d17c0b`.
The external Behavior Registry is an additional contract, not proof of
implementation. Its specifications and baseline tests are unchanged.

## Restored paths and regression locks

| Path | Source difference / restoration | Executable lock |
|---|---|---|
| Context Usage | Native declare_request/context_usage counters were not projected by Chat; restore exact safe counters and conversation-scoped resync cache | presentation context_usage tests; conversation_views context_usage test; actual Native Send fixture asserts SSE and resync |
| Todo | Native tagged u64 rejected in tool identity parser; active overlay depended on user row in bounded viewport | tagged Todo dispatcher test; Root SQLite normalized history fixture; actual ChatContainer active-todo-window test |
| Cancel | Native control queued behind ordinary commands; Chat cancellation could race admission | cancel bypass/pending tests; Chat handoff test; real_native_cancel_during_blocked_tool_and_reuse |
| File changes | terminal presentation error prevented finalization; confirmed child edits could disappear with interrupted Execute; history required an existing Root card | interrupted_execute_preserves_completed_child_without_parent_result; failed_send_and_transcript_still_publish_confirmed_file_changes; three bounded conversation_views tests |
| Intervention queue | terminal cancellation left waiting drafts; callback failure could lose queue/confirmation notification | cancelled_send_discards_only_its_unincluded_drafts_and_broadcasts; inclusion_replays_failed_notifications_without_duplicate_removal |
| Ordered SSE | cursor committed before fallible control owner acknowledgement | failed_first_terminal_callback_reattaches_from_observed_predecessor; reattach_replays_only_failed_control_after_last_committed_cursor |
| Retry | terminal cause chain and durable display settlement missing; delayed lower-attempt frames could reopen row | retry_exhaustion_preserves_first_provider_error_and_every_attempt; retry_display_settlement_follows_exact_response_and_survives_reload; retry_history_rejects_stale_attempt_and_terminal_reopen |
| Previous context checkpoint | Root always passed None despite Native support | persisted_exact_context_checkpoint_reuses_only_matching_fixed_context_and_closed_turn; physical second-Send acceptance remains needed |

The Stop decision deliberately discards only un-included drafts owned by
the cancelled Send, after the authoritative terminal event. This is not an
assertion that the old automatic handoff after Stop is desirable. Other
conversation queues and included drafts remain unaffected.

The Todo execution role already exists as the unchanged Native tool runtime
dispatching its configured tool-host worker. The fix does not add a TS
backend fallback or replace that existing external tool role.

File-change cards persisted by Chat can be restored adjacent to an
authoritative Root duration anchor; they are not invented Root ordinals.
The 240-row cap remains, and trimming a paired boundary can leave 239
rows. Root-only cursors and exact owner/send identities are preserved.

## Outstanding audit / acceptance

- Source gaps observed in generated image output lifecycle/asset persistence,
  live summary row projection, and MCP native error notification. These are
  not certified as repaired by the five user-reported fixes.
- Legacy unindexed raw lookup still requires a migration path. Full bounded
  history/paging acceptance and SQLite/Chat local-card ordering parity have
  not been certified.
- Context Usage resync cache is process-local, as in the original flow;
  restart recovery and real Native previous-context reuse across two Sends
  require independent acceptance. A digest and matching close proof are not
  a substitute for Native history-fingerprint verification.
- Root SSE replay retention and ambiguous owner responses still bound
  recovery. Explicit reattach does not imply automatic retry or fabricated
  acceptance. Cancel priority is bounded by the existing receive ticks,
  not an instantaneous guarantee.
- All 11 registered feature matrices (RETRY, HISTORY, SESSION, TOOL,
  EXTENSION, CONVERSATION, BACKEND, GUIDE, NAVIGATION, COMPOSER, ERROR)
  require full physical acceptance and differential baseline comparison
  before claiming full behavior parity. No blanket certification.

## Evidence rules

Record the precise source snapshot, command, result and fixture scope.
Never count a skipped opt-in Native test as physical evidence. Actual
Native checks must use compatible pinned executable and isolated runtime,
synthetic credentials, local loopback provider and temporary SQLite data.
No production provider requests, user DB migration, commit or merge.

## Executed checkpoint evidence

These were executed on incremental candidate snapshots; later changes
must be revalidated, and passing subsets do not certify full parity.

- Chat library first repair snapshot: 153 passed, 0 failed, 1 ignored.
- Chat conversation_views: 11 passed, 0 failed (including local-card
  restoration, bounded cursor edges, and context usage resync).
- Root normalized history SQLite/HTTP fixture: 1 passed.
- Root control priority: 2 passed; actual Native blocked-tool Cancel/reuse
  fixture: 1 passed, including SQLite seal, same PID, and graceful closure.
- Root retry targeted suite: 4 passed after fixing same-millisecond
  settlement sequence collisions; exact context checkpoint: 1 passed.
- Latest Root library: 163 passed, 0 failed, 0 ignored, with the
  compatible Native executable and explicit isolated runtime enabled.
- Root `cargo check --offline --release --tests`: exit 0.
- Chat Client SDK: 51 passed; active Todo ChatContainer regression: 1
  passed; Chat Workspace typecheck and renderer build: exit 0.
- Actual configured installed Todo worker returns the expected tool
  result and metadata (isolated input); not an end-to-end Todo UI test.
- Physical Rust Root + Rust Chat + Native + loopback provider Send:
  1 passed, asserting actual Native Context Usage SSE and exact resync
  usage; all processes exited 0 and pinned executable hashes unchanged.
- The physical ListConversations Send delivered the correct canonical
  tool result, but its reopen check failed because the fixture restarted
  with a stale explicitly requested conversation ID. The fixture now
  requests `auto` on reopen, preserving the recent-selection assertion;
  re-run required on rebuilt artifacts.
- Initial real Native control invocation lacked explicit fixture config;
  rerun with the pinned compatible Native and isolated runtime passed.
- Final Chat library: 157 passed, 0 failed, 1 ignored (opt-in physical
  undo). Conversation views: 11 passed, 0 failed.
- Final pinned test-built executables: physical endpoint suite 3 passed,
  1 failed. Actual Send + usage, Execute/ListConversations + reopen and
  stopped-Root rejection passed. The smoke fixture starts Root without
  its composed history owner and receives 503 "History stream owner is
  not installed"; this lock remains open, not counted as a pass.
- Final Root release build passed (a transient Windows access-denied
  when replacing the binary was resolved by a build retry). Latest Chat
  executable was emitted by the release integration test build; separate
  locked production build was started but its completion was not observed.

## Follow-up: Summary status and remaining presentation gaps

- Previous Chat locked production build subsequently completed with exit 0.
- Summary is now a peer of Goal, Error, Retry and Cancel; the real
  ChatContainer uses its own layers-3 marker, the same label geometry and
  no collapsible tool statistics. Native lifecycle uses the same stable
  stream identity for live and cold projection. Delayed starts and
  provider replay cannot reopen terminal rows.
- Added deterministic live Summary lifecycle tests and Root normalized
  SQLite summary projection fixture. Root cache projector version 3
  invalidates obsolete derived projections without changing raw history.
- Generated image descriptors are materialized by the Root asset owner,
  with real upload acknowledgement and monotonic delivery sequence.
  Chat consumes the existing metadata-only row and rejects terminal
  reopen. Known duplicated image payloads are removed from live transport
  copies only; canonical provider/Native durable history is unchanged.
- Native MCP error restores conversation-scoped notice delivery and a
  bounded latest-eight resync cache. No synthetic Send error is emitted.
- UI SDK and Desktop renderer build passed. Compaction handle/render
  tests: 5/5. Summary SSR and actual Chromium marker axis, font, equal
  height, running-only scan and standalone no-rail assertions passed.
  Existing Chromium symmetry assertion still fails (13 vs 15.375px);
  reproduced exactly in a separately built archive of HEAD 6d17c0b.
  No assertion loosened.
- Physical smoke fixture now boots composed Root with a pinned genuine
  test protocol bundle, no provider request. It must be rerun, not
  considered passing merely from changing its configuration.
- Physical compaction and generated image Send/reopen/asset-GET matrix
  and previous-context reuse across two real Sends remain unverified.
  Native's frame size limit remains smaller than the 20 MiB image
  policy; raw diagnostic history retains existing canonical payloads.
- Follow-up Root release library: 166 passed, 0 failed, with compatible
  Native fixture enabled; display_history integration: 1 passed. Root
  release build exited 0.
- Follow-up Conversation Views: 12 passed, 0 failed.
- Follow-up physical endpoint suite: 4 passed, 0 failed, using pinned
  rebuilt Root/Chat and compatible Native with isolated runtime. Composed
  smoke, Send, ListConversations/reopen, and stopped-Root checks passed;
  executable hashes remained unchanged. No production provider used.
- Follow-up Chat library initial run: 158 passed, 2 failed, 1 ignored.
  The two new assertions compared JS-token wire numbers against Native
  number representations despite identical serialized JSON. Test-only
  assertions were corrected to compare exact serialized wire values;
  final rerun required before counting them as passing.
- Final follow-up Chat library rerun: 160 passed, 0 failed, 1 ignored
  (opt-in physical undo); both corrected assertions passed. Summary live
  lifecycle and replay tests passed. Latest Chat release executable was
  produced by integration-test build and used in the 4/4 physical suite.
