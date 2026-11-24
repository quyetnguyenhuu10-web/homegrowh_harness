# G4 Rust Root — registered Native Session EventPort to SQLite

Date: 2026-11-24 (Asia/Bangkok)
Worktree: `D:/homegrowh_harness/.local/worktrees/root-rust-migration`
Branch: `rust-root/rust-backend-target`; base HEAD `cd414b3b2688504745a351319440041def02f8bc`.

## Source contracts

- Original `backend/internal/session_persistence/src/dispatcher.public.ts`, lines 24–42, 138–147, 205–253, 254–277, 449–475, 483–493: dispatcher-level durable event filtering, identity generation, sealed journal checkpoint and SQLite commit, cleanup after acknowledgment. Active prefix requires separate model-response proof.
- Original `lib/session-runtime-v2/src/session_api.public.ts`: EventPort publication and command result correlation are separate consumers; all real event payloads must remain available to the dispatcher.
- Native `package/sessions_v2/executable/runtime/config_parser.cpp` lines 236–365, `runtime_session.cpp` lines 12–47, `runtime.cpp` lines 124–133; grouped registration config, original private tool executor route syntax, close semantics, resident runtime remains alive after Session close.
- Native `package/sessions_v2/src/session/register_session.public.cpp` lines 57–250, `session_state.cpp`, `request_status.public.cpp`: nonempty current messages, tool route validation, no tool execution at registration; request status requires streaming state.

## Actual changes

### `src/native_runtime.rs`

Added `drain_buffered_events`, `receive_into`, and `execute_command_with_events` for continuous EventPort transfer while awaiting Native command completion. Previously buffered frames are delivered first; the sink must accept the exact frame before removal. On sink rejection, the rejected frame and following FIFO remain owned by the runtime. Command result correlation still uses Native EventPort command_id, not Message Hub receipts. The original real C++ pre-registration RequestStatus smoke now tests a rejected sink followed by a successful drain of the original command_failed event. This demonstrates ownership transfer, not a durable SQLite acknowledgment.

### `src/native_event_pipeline.rs`

New bounded single-owner persistence lane for validated `NativeEvent` values. Uses authoritative Catalog Conversation, actual ConversationEventStore, source ProtocolRules, portable SessionJournal, SessionBatchStager and recovery transaction. The original dispatcher-level `durableSessionEvent` filter excludes provider/output_images, chat delta packets, response.output_*/response.content_part.* and reasoning delta types before journaling; response.completed, malformed JSON diagnostics and non-provider events are retained. This layer is distinct from DB registry receipt-only filtering.

- Bounded queue: 8192 events / 24 MiB estimated serialized weight.
- `checkpoint`: freezes input, writes immutable journal and verifies readback. A failed checkpoint never unfreezes the buffer. An already existing journal must be recovered rather than overwritten.
- `flush`: requires checkpoint, stages and commits via actual SQLite transaction; journal deletion follows SQLite ACK only. On injected SQLite abort, keeps the unchanged journal and buffered events. Retrying after removal of the test-owned trigger commits once; repeated successful flush is idempotent.
- Explicit checkpoint/flush calls are storage operations, **not** Native EOF or Send terminal authority. This slice has no seal write path.

`src/lib.rs` exports the new module and corrects obsolete crate-level documentation.

## Real C++ registration → EventPort → SQLite

Opt-in `HH_G4_NATIVE_EXE` test `native_event_pipeline::tests::real_native_registration_and_close_eventport_to_sqlite` launches the actual source-built `homegrowth_harness.exe` through the existing Rust Hub and NativeRuntime. It uses a temporary Catalog owner, original protocol registry, empty tool definitions, a fixture-only unused credential signature, loopback port 1, and a unique syntactically valid but unbound private tool executor endpoint. It never initiates a provider request, accesses credentials, or executes tools.

Observed targeted execution:

```text
Native PID=21540 register=request close=closed events=3 SQLite_ACK=3 no_seal=0
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 126 filtered out
```

Native command 1 (register) and command 2 (close) both returned real command_finished events. Native process remained resident after close, as the C++ source specifies. The ready event plus both command results reached the actual portable journal, and three rows were atomically committed to SQLite. The journal did not mutate on repeated checkpoint, was removed only after commit, and repeated flush did not duplicate rows. `send_finalization_receipts` remained empty. The test force-terminated its own resident runtime; that cleanup is not a graceful transport-close or Send finalization proof.

## Final Windows verification

Executed serially in the Rust crate, with `HH_G4_NATIVE_EXE=D:/homegrowh_harness/.local/worktrees/root-rust-migration/executable/homegrowth_harness.exe` for the full test command.

| Command | Result |
| --- | --- |
| cargo fmt --check | EXIT 0 |
| cargo test --quiet | EXIT 0: 130 unit tests + 6 integration tests = **136 PASS** |
| cargo clippy --all-targets -- -D warnings | EXIT 0 |
| cargo build --bin hh-root-transport-g4 | EXIT 0 |

Targeted new pipeline tests: 4/4 PASS, including real Native registration/close and injected SQL transaction rollback/retry. Final post-test process inspection: zero processes running from the exact migration-worktree C++ executable. Existing unrelated processes were not touched.

### SHA-256 observed after final build

| File | SHA-256 |
| --- | --- |
| src/native_event_pipeline.rs | 0B582A6614C95FA96D17E998BC4673B2635E66EDA0F1D5FDAA48C38D6BE0A508 |
| src/native_runtime.rs | 3D6FEC6E988F7AEB227913F1D37C41526819BC541D5E484CA2830FF185F2F79D |
| src/lib.rs | 8A3181C6E6A61AB02BDAF70B59E2F571BA62078979F53B9B1064C21FD3EAE7C7 |
| target/debug/hh-root-transport-g4.exe | 7E4E64445CB7E05281E420775249E574E0E9237E424EB9AF80499F098EE06906 |

## Outstanding scope

- No production static-config/model selection, credential resolution, trusted live tool-executor route, tool dispatch or provider request has been integrated. The registration fixture proves the real Native config/command boundary only.
- Event pipeline handles an explicit end-of-batch journal checkpoint and flush, not continuous active-prefix persistence, PTY inbox/ownership tracking or automatic retry lanes. A journal publication that failed after an ambiguous filesystem operation requires the existing recovery path.
- No definitive Native EOF, runtime shutdown acknowledgment, tool cleanup/release, RootCore terminal handoff or verified Send seal authority. No claim that command_finished(state=closed) alone closes the entire Send.
- No production HTTP Send route activation; the Windows transport executable remains partial. G4 overall, G5 differential verification and G6 cutover remain open.

All edits within `backend/rust/root-backend/**`. No G2/G3 frozen verification, original TypeScript/C++ changes, deployment, git reset or git clean. Two attempted worker revivals timed out before work could start; prime implemented the new pipeline and real smoke directly without relying on worker output.
