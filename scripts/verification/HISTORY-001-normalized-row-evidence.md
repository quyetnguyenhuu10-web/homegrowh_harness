# HISTORY-001 normalized display rows — focused evidence

Branch `feat/backend-standalone-independence`, base `38812a7`; uncommitted changes, isolated fixtures only.

Root owns SQLite normalization and persistent checkpointed display cache; Chat consumes `/v1/conversation/history/rows` SSE by stable render-row identity, 120 rows per page, 240 mounted rows. Raw history API remains separate. Renderer uses fragmented initial event and page-part/page-end SSE. Workspace public SDK artifacts are used instead of stale installed copies.

## Executed

- Root release check/build exit 0. Focused `cargo test --offline --release --manifest-path backend/rust/root-backend/Cargo.toml --target-dir backend/rust/root-backend/target --test display_history -- --nocapture`: 1/1 PASS, actual SQLite/HTTP, cross-checkpoint tool pairing, replacement, reasoning, duration, retraction, stale cache, selectors, Unicode and revision invalidation.
- Chat `cargo test --release --manifest-path package/chat-workspace/rust/Cargo.toml -j 1 --test conversation_views`: 7/7 PASS.
- UI SDK builds, workspace TS noEmit check and desktop renderer build exit 0; focused SSE, fragment, SDK resolver and disconnect tests 13/13 PASS.
- Physical `node --test scripts/verification/backend-standalone-launcher.test.mjs`: exit 0, 3/3 PASS. Log `D:/c/history-normalized-physical-final.log`. Fixture 740 gapped raw events, 370 display rows, selectors, exact Unicode, fragmented initial SSE and page mutations, 120 latest/240 window, five bidirectional page requests, independent process lifecycle. First run assertion wrongly expected rows from detached resync; corrected the fixture to apply actual page mutations and preserve original detached resync semantics. No product code changed between those two runs.
- Physical Root SHA256 `9C14A07A4A79685DCEB1938FF9E5C5D50D897FC3E8A0118A1F4133B1BD99EDE3`; Chat `2AD5B7694D670DE9BA9E3ABB3D696BF8FB807D82051C412DB3659A9717749698`; Native `BB4A175DC28698A0F204EF9E33B4BB5B18EABF588955FD5626319FFE0810EB90`.

## Limits

Not full HISTORY-001 acceptance. Exact final Chat binary correspondence is unverified for the small removal of redundant retained-row update mutations made during compilation. Separate renderer Rust unit tests not executed. Full baseline differential, stress/heap/slow-consumer checks, live/concurrent mutation consistency and all-live boundary are not proven. Ancient legacy Send-proof repair and local-only file-change rows require bounded compatible reconstruction/persistence; canonical persisted rows are handled. No actual production DB migration, provider Send, or interactive Electron scrolling exercised in this fixture. No commit/merge.
