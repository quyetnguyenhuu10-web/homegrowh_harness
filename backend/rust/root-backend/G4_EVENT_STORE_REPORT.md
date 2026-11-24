# G4 Root Rust — Per-conversation SQLite Event Store (bounded slice)

Date: 2026-11-24 (Asia/Bangkok). Worktree: D:/homegrowh_harness/.local/worktrees/root-rust-migration.
Branch: rust-root/rust-backend-target. Original worktree HEAD cd414b3b2688504745a351319440041def02f8bc.

## Original source consulted

- lib/conversation-store/src/store_api.database.support_public.ts: schema lines 193–421, insertEvent lines 489–528, transactional appendDelivery lines 552–605, appendSessionDeliveryBatch lines 657–779, SEND_EVENT_MATCH lines 883–904, sendReceipt/legacy safety lines 1365–1400, sealSend lines 1405–1438, readSendStates lines 1456–1502.
- lib/conversation-store/src/store_api.public.ts: typed RuntimeEvent checks and Store operation names/dispatch; protocol.d.ts RuntimeEvent and UInt64 types; original tests/session-batch.test.mjs.
- backend/src/backend/session_commit_journal.ts and session_commit_journal.contract.ts (fsync, portable/V8 journal and crash recovery).
- backend/src/root_backend.public.ts: original checkpoint/dispatcher.flushSession/Store seal and active Send lifecycle; prior G2/G3 and G4 knowledge/contracts.

## Implemented owned Rust files

- src/event_store_schema.sql: source-compatible events row columns, terminal command/chunks, event and terminal delivery receipts, display cache version/rows/tools, send_finalization_receipts, feedback, legacy scopes/loops, event and terminal revision triggers. No false finalization receipt is inserted.
- src/event_store.rs: per-conversation real SQLite writer and read-only snapshot owner, which accepts a verified Catalog Conversation locator; rejects non-files, traversal filenames and reserved Windows device names. Uses bundled SQLite with 5-second busy timeout, FULL synchronous writes and BEGIN IMMEDIATE transaction.
- Schema initialization/migration is transactionally atomic. Existing legacy events are preserved without rewriting original data_json. Missing error_json, normalized_json, display revision columns, turn_id and legacy seal_basis are upgraded, and stale revision triggers are recreated when necessary.
- PreparedDelivery and TerminalFrame are strictly validated, including UTF-16 JS identity bounds, JSON object envelope/typed reference fields, JSON bigint-tagged UInt64 values, numeric JS safe-integer limits, terminal cursor continuity, exact canonical base64 and 512-KiB PTY limit. Strict protocol projection/delta filtering is still an external owner precondition.
- append_session_prefix accepts at most 128 prepared events + 64 PTY frames; receipt checks and row/byte mutations commit in ONE SQLite transaction. Exact receipt replay is idempotent across restart; changed event/PTY identity, cursor gaps and post-completion PTY writes are rejected with rollback. The implementation never writes a Send seal, even if an event is named send_handoff_ready.
- read_send_states reads the actual SQLite send_finalization_receipts and feedback. It does not derive completion from SSE, native_eof, send_finished, or an unsealed handoff marker. A modern receipt must match a persisted user message, event count and through_position. Legacy scopes are deliberately reported as unsealed until the original historical evidence/proof algorithm is ported; no fake legacy attestation.
- snapshot_position is an accurate committed SQLite row/revision snapshot. It is explicitly NOT a durable native-flush ACK, display materialization checkpoint or Send seal.
- src/catalog.rs: authoritative index lookup, and RootOperations ReadSendStates route, with exact bounded {conversationId,sendIds} validation and real per-conversation SQLite Store owner; no adoption of an unindexed conversation.
- src/lib.rs/Cargo.toml/Cargo.lock: module exported; serde_json preserve_order + arbitrary_precision, base64. The original G4 HTTP, SSE, Catalog and Native completion fail-close conditions remain in place.

## Executed evidence

Working directory backend/rust/root-backend:

| Verification | Observed result |
| --- | --- |
| cargo fmt --check | EXIT 0 |
| cargo test --lib --quiet | 69/69 tests PASS |
| cargo clippy --all-targets -- -D warnings | EXIT 0 |
| cargo build --bin hh-root-transport-g4 | EXIT 0 |

Eight new EventStore tests plus migration and UInt64 tests cover SQLite schema and never-seal, transaction atomicity, identical replay after restart, changed ID/cursor conflict, gap rollback, PTY final frame, capacity and injection validation, immutable raw rows on legacy schema migration, old display triggers, SQLite read-only modern receipt projection, legacy fail-closed, unsafe DB filenames, tagged UInt64 and unsafe JSON number boundaries. Existing real socket HTTP test now exercises /v1/session/states including validated empty persisted state, invalid input 400, unknown owner 404 and restart.

Independent Windows child-process smoke against compiled Rust executable only:

- Round 1 launched owned PID 8612 at loopback port 61231, created conversation smoke-owner through HTTP, queried POST /v1/session/states, verified no Send seal.
- Round 2 restarted with identical SQLite catalog and owner directory, launched owned PID 51568 at loopback port 54797, queried same state, again sealed=false and null through_position/feedback.
- The separately invoked Node 24 built-in node:sqlite opened the Rust-created conversation.db strictly READ ONLY and verified the original core tables (events, PTY and delivery receipts, Send finalization receipts and display_cache_version) exist; send_finalization_receipts row count stayed zero.
- Both owned children were stopped. Only the newly generated isolated test directory beneath target was deleted. Node was a read-only cross-runtime schema inspector, not a Root backend dependency.

## Explicitly deferred and not claimed

- The original protocol registry's isStreamingDelta/projectEvent/canonicalizeEvent is not ported. The prepared event API is internal Rust-only and relies on a future authoritative projection adapter; it is not exposed over HTTP or trusted to construct Native evidence.
- Complete source parity for JS jsonText (cycles, Float/BigInt and property-order corner cases), portable/V8 session commit journals, stage_session_delivery_chunk / commit_session_delivery / finalHandoff atomic sealing, terminal Session runtime identity and provider transport is NOT complete. The current normalized_json is supplied by a future caller; this slice does not invent canonical projections.
- A modern receipt inserted through the original authorized store can be read if it matches its SQLite events. No Rust method here generates seal_send or a proof of native close. Legacy proof attribution is deliberately stricter than original until fully ported.
- /v1/conversation/history, /v1/conversation/delete, /v1/session/send, /v1/session/feedback and Native/tool routes remain explicit unavailable 503 without appropriate owners. Actual Native Session EOF, dispatcher.flushSession, checkpoint, durable seal, deletion fence, G5/G6 parity and cutover all remain outstanding.
- This is source-compatible for the bounded schema/ingress subset and passed local tests; it is not yet a full replacement for the 2354-line original Store package or independently proven crash-durable under power loss.
