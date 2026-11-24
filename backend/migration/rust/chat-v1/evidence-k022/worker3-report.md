# K021 C001 independent verification — worker 3

**Strict differential FAIL: 26/34 paired cases; 183/191 trace entries exact.** Original TS/JS executed 35 cases, candidate Rust 34. One source-only pre-ready lifecycle case NOT_RUN on Rust (no unopened service instance public API). No production acceptance or physical Root/Send claim.

## Integrity and method
Worktree D:/homegrowh_harness/.local/worktrees/chat-batch-k021-c001, branch rust-chat/batch-k021-c001, HEAD 6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4. Candidate target-lock SHA256 A51103C227CF84E42AD78B73C0C09716AA75E2B676704E173CDD21A45D334D27. All 32/32 source/knowledge and 60/60 target pins match before and after (both checks exit 0). Actual installed native executable D:/homegrowh_harness/executable/homegrowth_harness.exe SHA256 CC2DC68B79E4C6EE222FFDBE100C5792BC1BFDCEDDCDECDE84753DFF7A9C21D2 before/after. Separate evidence and Cargo target exclusively independent-k021-c001. Original source entrypoints loaded from snapshot TS/JS with Node type transform, resolver hooks for package names and relative TS dependencies; installed third-party smol-toml/cbor-x/ajv resolved from existing dependencies. No reconstructed oracle. Actual Rust package consumed via dependency in separate crate; same case paths reset between runs, preserve observed file contents as exact text, actual SQLite schema/row order/side effects. Structural JSON comparator ignores object property order only, compares ordered arrays, error fields and file-text strings exactly. Void/unit represented null, stage handle mapped to observed original/staged folder existence (not serialization of executable closure), random tombstone names mapped only in file listing to logical name. No raw errors normalized away. No Root implementation read, production changes, polling, commits or prior verification changes.

Primary frozen fixture SHA CAE2D20321D473151E71BDC27CFDBFD7055EF1AC7F5BBE03DF225EEB5FD0B21D before corresponding Rust owner source inspection. Supplemental service fixture frozen separately before candidate service inspection, SHA 7B1F884C2467BB4D4DBF17835AFB363B6D6B013DB6208E29469B14930BC813C7. Real source service used injected external callback; Rust actual service used actual Chat-local HTTP client to a controlled loopback peer. The peer's receipts were controlled test inputs, NOT real Root durable receipts. Ordered call/emit/return traces and separate HTTP request/reply bodies preserved. Service startup read only baseline runtime/settings/providers/protocol files, independently hashed unchanged; initialize success marker true observes completion, does not compare nondeterministic model catalog token/snapshot. No policy/draft owner verification claimed (worker author).

| Owner | Paired cases exact/executed | Entries exact/executed |
|---|---:|---:|
| Native lock transport | 5/7 | 28/30 |
| Repository store | 8/10 | 65/67 |
| Permission owner | 7/7 | 46/46 |
| Terminal log directory | 5/6 | 11/12 |
| Core service | 1/4 | 33/36 |
| Total | 26/34 | 183/191 |

## Eight raw differences; classification
1. Native after-close read: same source/operation/type/message, source data contains actual locked path and V8 stack, Rust data empty. **True missing structured path context**; do not fabricate JS stack.
2. Native missing executable: source dependency_error with explicit executable/path/spawnargs and Node ENOENT; Rust system_error with native Win32 code 2 and locked path but no executable context. **Machine-visible error classification and missing executable context**, OS diagnostic difference too. Actual failure retained; no fake Node diagnostics.
3. Repository unindexed orphan collision: actual source native EEXIST exception vs Rust structured system_error Win32 183. Both reject, leave orphan and index unchanged. Diagnostic boundary difference.
4. Repository malformed model sidecar: same outer state_error and path, source nested protocol_error (V8 SyntaxError) vs Rust exception (byte offset). **Nested error type delta** plus parser diagnostics; do not require V8 stack.
5. Terminal directory missing: native JS ENOENT vs structured Win32 system_error code 2, same path, no implicit creation. Diagnostic boundary difference.
6. Service wrong delete receipt: same source/operation/type/message, source data [{conversationId:"chat"}] vs Rust adds receipt:{deletedId:"wrong"}. **True structured data expansion** (potential intentional richer diagnostic, requires contract decision); both refuse deletion, real local repo remains intact.
7. Service create compensation after orphan collision: actual Root-shaped controlled create then controlled delete both called in same order, local index empty; only native JS EEXIST vs structured Win32 error as #3.
8. Service compensation failure: same outer validation_error and two causes, exact second controlled peer error, first cause actual JS normalized link error vs Rust structured repository_link error; diagnostic boundary as #3. Local index empty, both preserve cause chain order.
All raw differences preserved; strict FAIL not reclassified as PASS.

## Tested behavior
- Native 7 cases: real read/write/close rollback, commit then restore, second native open contention (exact error), reopen after close, FIFO concurrently admitted operations, post-close read and repeated close, actual missing file, missing executable. Actual installed file-lock subprocesses, no simulated process exit or ACK.
- Repository 10 cases: actual SQLite five-column schema and DELETE journal, rowid order, vendor link, native metadata, file bytes, reopen, invalid identities and relative path, duplicate/orphan, model_active.json replacement/read/validation/malformed, stage/finalize-before-delete refusal/rollback, unlink, startup live/deleted tombstone recovery, rename limits, metadata mismatch blocks stage, close idempotence. Exact successful trace entries and observed side effects. No full SQLite file binary equality assertion.
- Permission 7 cases exact all 46 entries: legacy defaults, committed network and loopback changes, actual acquired lease plus shared read access/mode/loopback/inspect while file locked, second real acquisition rejected, close then restored persisted bytes, changed access/loopback race rejection, single Send permissions snapshot commit, invalid mode, real folder validation/duplicate/relative/missing inspection/prune, malformed persisted access.
- Terminal path 6: valid local dir existing/absent terminal_logs (no creation), invalid ID, escape, missing conversation directory, regular file terminal_logs.
- Service four paired cases: actual startup using locally read catalog (not exact model snapshot), create / wrong delete receipt / correct controlled delete with actual repo file state, compensation order with orphan, compensation failure preserving both causes, stale catalog list overtaken by second create (event-gated deferred callback/response, exact resulting catalog and ordering), close and post-close rejection. Source pre-ready-close exercised separately only. No physical Root ownership/receipt claim.

## Commands and exits
- git rev-parse HEAD / git branch --show-current: exit 0.
- PowerShell SHA256 pin checks and native executable SHA before/after: exit 0, 32/32 + 60/60.
- node --experimental-transform-types independent-k021-c001/worker3-source.mjs initial exit 1 due harness resolver recursion; corrected harness-only to resolve third-party URL before registering hooks, final exit 0, 30 cases.
- Copy-Item package/chat-workspace/rust/Cargo.lock independent-k021-c001/worker3-crate/Cargo.lock; cargo build --offline -j 1 --manifest-path independent-k021-c001/worker3-crate/Cargo.toml --target-dir independent-k021-c001/worker3-target: exit 0.
- cargo run --offline -j 1 --manifest-path independent-k021-c001/worker3-crate/Cargo.toml --target-dir independent-k021-c001/worker3-target: exit 0, 30 cases (before adding service binary).
- node independent-k021-c001/worker3-compare.mjs: exit 1.
- node --experimental-transform-types independent-k021-c001/worker3-service-source.mjs: exit 0, 5 source cases.
- cargo run --offline -j 1 --manifest-path independent-k021-c001/worker3-crate/Cargo.toml --target-dir independent-k021-c001/worker3-target --bin service: exit 0, 4 candidate cases.
- node independent-k021-c001/worker3-service-compare.mjs: exit 1.
- git diff --exit-code HEAD -- package/chat-workspace/src/backend/repository.public.ts package/chat-workspace/src/backend/repository.permissions.ts package/native-file-lock/src/client.public.ts plugins/chat-workspace/scripts/workspace-backend-service.mjs plugins/chat-workspace/scripts/chat-terminal-logs.mjs: exit 0.

## SHA256 artifacts
- test-request-batch-k021.md B7FA650074C697FB27A3BC1DA0413998E8918FB421CDB8EAC708E80A753B825E
- batch-lock-k021.json 58FA97F0769CCED2BD110D2A9331919293532EFEA89310026459A77F48B1B751
- target-lock-k021.json A51103C227CF84E42AD78B73C0C09716AA75E2B676704E173CDD21A45D334D27
- worker3-fixtures.json CAE2D20321D473151E71BDC27CFDBFD7055EF1AC7F5BBE03DF225EEB5FD0B21D
- worker3-source.json 694B8175C4A4DDF46D08FF9898984B4006271E4DB134DF7FF16BB9E0422B8C6D
- worker3-rust.json AAEC5F1AD9E7658F963CBEC5FD2A78B4C457D60EDB87F955D9E4EB73FACE9843
- worker3-diff.json C867114EA4A6EFAB8EE81A76EF8F784CBDB2FF0B224812CC892198998315A808
- worker3-source.mjs B7DA444C7F9A69586CA546703528BD3A1E9627CB9DEB21310E84DFD662F2D7C7
- worker3-compare.mjs 0158EEC0930A3C7E78B6A76DA8FB64E9D6A42C8F19D1D486EA0F687BB5F99FD3
- worker3-service-fixtures.json 7B1F884C2467BB4D4DBF17835AFB363B6D6B013DB6208E29469B14930BC813C7
- worker3-service-source.json 98AF1552C3B3319F0C61650760809E4C6597956415EB2D3B052F2C77BFE5DB2D
- worker3-service-rust.json 21847AA13CBF4A4A133908226C4448ED9CC966E40CC00FA1692FF44A34832D80
- worker3-service-diff.json AE3176490E2E2401E0CDDCCD016B4229FFDB519A05901A4A30C8165CC376BAA7
- worker3-service-wire.json 852E213E2FD61E4558A812CFF862F516BB1E998E41F50E3AF71FF84CE3E37E5B
- worker3-service-source.mjs 91767875BE0D793FEF81B1FA9720F85D38465561A7C350DFD07195B949B0AD56
- worker3-service-compare.mjs B8AB0C35B90B22FDFD090996CB24F6826B723B0BE2F6E60D9CD16B519E19256F
- worker3-crate/src/main.rs 7FB02688506470A04F014BB64EC59A618B17621546FC66445FCBF98251BF1227
- worker3-crate/src/bin/service.rs 52E0BC28C7C7CEEE83F49D9A3529B977228104CDB12E56BF2CC61D951C43F16A
- worker3-crate/Cargo.toml 6C74C3A67E9C0002673120A7613EB7C2DB9ABAAB6E87CBEED27026E196A12145
- worker3-crate/Cargo.lock 95A8BD0FFA4B2A61ABE0A6BA8DB788261C168AA84B949EB3B71AF521ACAC568F
- service startup runtimev2.toml 7016F116DB021AF11F40C598FD8451F7A8F8F4F09A65940971A78FFA0E0109D7, settings.toml C5EB052C73184A4E62AC83F6F8ABE358D14E3144087A0D30B8EF2FE4F4C904AA, providers.toml AD1BC053DACA5D6BCC0D2B67D6453D3D1B5CAE61576BC9EFC5FC5682B80EDB97, model_protocol.json C4310AF8B02D747396398D95373FC7DF1947D57E5C19121C9209AD1673BAE9B5 (before and after equal).

## Explicit NOT_RUN / limitations
Send-model preparation (full portable static config/model override, vendor/extension registration/model routing, MCP attachments, actual Send/executor/coordinator) not executed; service startup only loads catalog, no exact catalog DTO comparison. Source-only pre-ready-close case not mapped to actual Rust open_local factory. No independently verified tool_dispatch_policy or intervention_queue (author exclusion). No Root implementation, physical Root delete/create or real Send receipt. No permission close/cancellation races, malformed Native reply/unexpected process death, forced rollback cleanup failure or recovery collision, actual external database ATTACH transaction, symlink/junction redirection, concurrent repository writes, SQLite busy timeout differential, malformed repo JSON beyond fixture, native executable mismatch ownership, full service bootstrap failure/active Send close/cleanup failure/registration/permissions/watchers/font/history. No prior K019/K020 reruns. Keep gaps visible and raw FAIL unchanged.
