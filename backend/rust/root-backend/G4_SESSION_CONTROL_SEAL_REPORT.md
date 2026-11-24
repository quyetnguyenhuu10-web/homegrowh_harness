# G4 Session control and Send seal

Implemented session_control.rs: per-lease bounded control ingress for Cancel,
Pause, Resume and EnqueueUserMessage, all allocated by the one monotonic
Native command owner. Pause acknowledgement is separate from the correlated
session_paused/session_resumed boundary (command, pause and loop identity).
Enqueue validates input identity and exact text; identical retries retain the
original Native duplicate receipt. The caller ledger is not committed history.

NativeEventPipeline binds a trusted input ledger. Matching Native
model_response_started and user_message_request_accepted proof is required
before writing an owner-generated user event, before the inclusion event in
the same ordered stream. Live sink now receives the same desktop_run_id
ownership as durable records, including non-persisted streaming fragments.
Publication failures are exposed separately from persistence acceptance.

RequestLifecycle recognizes exact Native request_retry_available proof,
retains origin/attempt and exposes actual opcode 22 retry. Automatic
backoff policy and dedicated retry integration fixture remain to be wired.
The owner must pump receive while Paused/Resuming instead of repeatedly
polling RequestStatus, as verified by the Native fixture.

RootCore::seal_flushed_send now invokes actual SQLite transaction after
confirmed Native closure, drained events, bridge finish, handoff,
checkpoint and flush of the SAME conversation/Send pipeline. Store checks
modern Send identity, durable user history and root handoff; existing
receipts must match exact count/position. Legacy scopes fail closed.
No public HTTP seal endpoint. RootEventPublisher is a cloneable weak
publisher installed before listener accept; no Arc ownership cycle.

## Actual execution

New real Native fixture: block in ApproveTool, enqueue intervention twice,
reject changed text, Pause, finish tools, observe session_paused,
Resume, inspect actual next provider HTTP request for intervention,
validate inclusion and single persisted user message, close native
Session, finish bridge, journal and SQLite commit, actual Send seal,
release/reuse resident and graceful process exit.
Targeted PASS at through_position=70, 68 new durable events (64 active,
4 final), reused PID 56680 at command ID 26.
Initial pause fixture polled status while paused, stalling the resume;
changed to receive-only pumping until proof. Test cleanup no longer waits
indefinitely for control tasks after a failed command. A full run exposed
fixture credential handling: CLI exit status alone is not a success
receipt, and the operation is erase rather than delete. Fixture now checks
JSON result, verifies exists, serializes credential-using tests, erases
its own generated signature. No production credential changes.

Final actual suite with HH_G4_NATIVE_EXE: 141 unit + 6 integration PASS;
fmt, clippy --all-targets -D warnings and build passed.

Next: one production-oriented Send orchestrator joining Catalog admission,
pending journal recovery, Resident lease, ToolBroker, RequestLifecycle,
live SSE, input/control routes, failure cleanup, finalization. The
transport executable still installs CatalogOperations only. Image handling,
special trusted tool gates, PTY producer binding and remaining public routes
are not yet complete. No production cutover or G2/G3 reopening.
