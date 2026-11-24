# K020 C001 independent worker-3 verification

**Disposition: strict differential FAIL (38/40 exact).** Both actual baseline source and actual Chat-local Rust executed all 40 cases. No production integration or global acceptance. No Root implementation read, no locked source edits, no commits, no K019 corrective rerun. Main worktree unchanged by this task.

Baseline 6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4, branch rust-chat/batch-k020-c001. Workdir D:/homegrowh_harness/.local/worktrees/chat-batch-k020-c001. Frozen independent fixtures before target source read. Actual original modules resolved through Node module hooks to this worktree's TS sources (no reconstructed oracle); separate Cargo crate depends on the pinned Rust package. Source and target adapters used identical frozen JSON case inputs, deterministic test clock for dispatcher/display, explicit controlled external ports and callback/Notify event gates for SSE (bounded deadline, no polling).

| Owner | Executed | Exact |
|---|---:|---:|
| Tool status parser | 20 | 19 |
| Tool presentation dispatcher | 8 | 8 |
| Display projection | 8 | 7 |
| Presentation | 4 | 4 |
| Total | 40 | 38 |

## Raw divergence classification
- Parser bad-arguments: first difference $.error.causes.0.message. Same outer six-field protocol_error ("Invalid JSON arguments"), same nested source/operation/type and payload "{". V8 syntax message, name, stack differ from Rust JSON parser diagnostic ("expected JSON string at byte 1"; Rust line/column 0). Diagnostic representation difference retained; no fabricated JS stack, no claim exact diagnostic parity. Rust line/column precision not proved.
- Display invalid-image: first difference at event-error envelope. Source throws native Error with message "Generated image lifecycle does not match asset availability" and JS stack, Rust returns desktop/display_projection/protocol_error HHError with same message. Both reject with empty rows/tools. Native vs structured diagnostic boundary difference retained; no exact-envelope acceptance, and no claim about actual service-side normalization.

No other raw discrepancies in exercised cases.

## Evidence and coverage
- Parser: canonical actual DSL; read selectors/array/default and pending projection, not-ready, unknown, Execute status/blank/child/invalid child/aggregate, result direct text/array/value-error pair/failure envelope/image parts, missing input_text, call identity mismatch, MCP snapshot/result origin and wrong source. 20 cases. Result projection beyond snapshot projection not exercised directly; dispatcher executes actual result projection.
- Dispatcher: ordinary result replay, result-before-snapshot, changed args, terminal result before completion and completion before result, two allocated batch commands, cross-owner rejection, caller-owned history restore and replay. Source and target each recorded identical 7 ready, 25 update, 22 push, 29 row snapshots, 8 native lists, 8 error lists, 7 inbox reads, 11 ACK callbacks, 6 terminal successes, 1 terminal rejection and 1 restore. ACK trace records actual calls on the controlled inbox; not a physical native/durable ACK. Duplicate terminal replay re-ACKs cursors without duplicate bytes. Foreign-owner frame receives zero ACK. No fabricated completion: fixture supplies explicit completed frame or restored completed history.
- Display: each implementation recorded 12 successful events, 5 errors, 17 changes snapshots, 3 tool lookups, 2 row lookups, same port order. Covered user and content replacement, legacy identity path, repeated tool snapshot, missing durable snapshot, changed result, generated image lifecycle, invalid file row identity and malformed tool data. Fixture label user-text-duration uses run_id rather than desktop_run_id; actual source treated it as legacy-history, so durable duration/first-AI reconciliation is NOT_RUN. Terminal history port was not called. No claims beyond actual recorded changes.
- Presentation: real public start/begin/checkpoint/close, controlled stream split into two chunks per frame, native EOF clock row before distinct send_finished callback, foreign owner ignored, sequence gap, callback structured failure preserved. Each side recorded 4 opens, 6 emissions, 2 finished callbacks (one rejects), 2 checkpoints, 2 failures, same order. Native EOF did not trigger send-finished callback. Supplied send_finished is a synthetic external input frame, no actual SQLite seal or Root receipt claim. Checkpoint through 1 proven after event gates. No live Root or Native reads.

## Commands/exits
- git rev-parse HEAD; git branch --show-current: 0, revision/branch as above.
- Before/after PowerShell Get-FileHash SHA256 over every input path relative to worktree and target path relative to package/chat-workspace/rust: 31/31 input and 49/49 target match, both exit 0.
- node --experimental-transform-types independent-k020-c001/worker3-source.mjs: exit 0, 40 cases.
- Copy-Item package/chat-workspace/rust/Cargo.lock independent-k020-c001/worker3-crate/Cargo.lock; cargo build --offline -j 1 --manifest-path independent-k020-c001/worker3-crate/Cargo.toml: exit 101 after dependency/actual crate compiled, harness manifest was read before its additional direct dependencies were saved (serde/bytes/tokio-util unresolved in harness). No target execution from this attempt.
- cargo run --offline -j 1 --manifest-path independent-k020-c001/worker3-crate/Cargo.toml: first exit 101, independent harness ByteStream item error alias mismatch; only harness corrected. Second exit 0, 40 cases.
- node independent-k020-c001/worker3-compare.mjs: exit 1 (strict differential FAIL).
- git diff --exit-code HEAD -- lib/tool-status/src/tool_status.public.ts lib/tool-status/tool_status.json package/chat-workspace/internal/tool_presentation/src/dispatcher.public.ts package/chat-workspace/src/backend/display_projection.public.ts package/chat-workspace/src/backend/presentation.public.ts: exit 0.
- Read-only manifest comparison with K019 C001 target lock: 38/44 old entries unchanged, 6 changed (Cargo.lock, Cargo.toml, backend/local_config.rs, backend/mod.rs, dependencies/mod.rs, dependencies/session_model_catalog.rs). K020 49 pins include five new entries. No old HTTP or K019 re-execution.

## Artifact SHA256
- test-request-batch-k020.md 1B62EBB148FC23B4C97B1C29143D9C85E93C756704E7036E30AC458CEAB86338
- batch-lock-k020.json 2B80B30529691C9EFF8AF9305EE4F7736C396BE80D61224084154C11532E50E1
- target-lock-k020.json 77118DD1C7E7742871C0E3516F2AA942CE8641E6FA19E9F8B746BCA1D558E6BF
- worker3-fixtures.json AEB6FFA50D8E1E21B1192738C4A36592C798082A4860F9B805705AA8C73D5195
- worker3-source.json D13A51D4BCC88F831BA6EFE622F03110031D1790D2795CCC3FD52C5826FDB3C8
- worker3-rust.json C0BFCD5A120358610844067474035306113F2DDA43B308F59C988715A3958E8E
- worker3-diff.json 64E0705549218ECF46798D34915DD20C70108D17FD91B083D7A8F4566AFEEA50
- worker3-source.mjs 198DD78BFA12293EEE877ED76DA1E2EE41C2B6D5C8BD11EA62AF645203FFC24D
- worker3-crate/src/main.rs 3BA8928B49CB17A85D4A301B60227A16FE07752D99FE11E747F28A1A89EFE04A
- worker3-crate/Cargo.toml D6829CC771EC95EE88D0B9A5F172C813EB05295DDC5C1723B904877BAA798165
- worker3-compare.mjs 50DF79012CE32DF78CAFACAFD893A0CA13E1B847578DB3493F36DE0E48882E8C

## Limits / NOT_RUN
No exhaustive DSL mutation/validation, custom expression grammar/uint64 boundary, broader MCP identity matrix, batch failed allocations, ACK failure/replay, dispatcher terminal lane concurrency, pending result causality variants, restore failure, observer/dispose races, real DB/Native integration. Display retry/summary/cancel/valid file row, durable duration reconciliation, terminal history reads, preloaded tool/row port hits, external storage and cross-run identity not exercised. Presentation reconnect/replay transport cursor, text deltas, malformed UTF8/oversize, input/tool callbacks, event barrier pending close, terminal persistence, displayDelta service, real physical endpoint and Root seal NOT_RUN. Structural JSON comparison retains arrays/ordered traces and every error field, ignores object key order. Actual controlled port callbacks recorded; no physical receipt asserted. Preserve raw FAIL; do not certify untested paths.
