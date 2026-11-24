# Independent MCP manager C001 — strict parity FAIL
Scope: mcp_manager.rs only, non-author; source-derived cases frozen before first candidate implementation read. Controlled peer callbacks provide no physical receipts or native certification.
Cases SHA256 6B03C08EBDD5F68A1C6F40553EB014BF67625B44E57ADABD0844A0FC317F50E7.
Candidate SHA256 D88507D180968062089255EEA7C84E17CDA9A8C1391FA9CBF20E79BD106193A6 matches target-lock-k022.json manager entry before and after. Target lock SHA256 6A2BACA70BD04AABEC1872EC975FC948088C3266916EB2C323E41FC17FA39005. Source mcp.public.ts SHA256 FBA9679F339D17EF9A31395D005241DD560566710EE2C4EBD2087558F6C30091. All 10 pins unchanged.
Actual Bun source public createMcpManager imported via lib/mcp-workspace/index.ts. Actual Rust public McpManager::open and operations called through hh-chat-backend crate dependency. Both use scripted peer responses and event callbacks; file operations use real isolated fixtures, reset to identical initial bytes per case. Source/build/Rust/compare exit 0. Cargo target reused only from independent-mcp-config-c001/target-independent. No candidate modifications.
## Results
20 scenarios: 13 PASS, 7 FAIL, 0 NOT_RUN within frozen scope. Raw JSONL record equality also 13/20. 70 operations/callback injections: 62 exact return/error observations, 67 exact disk snapshots, all 70 trace-length checkpoints equal. 19/20 ordered full event/request/close traces match, 20/20 open outcomes and initial disk snapshots match, 19/20 final disk snapshots match.
Exact comparisons retain random UUIDs, actual OS errors, nested causes, event ordering, and file bytes; no normalization, replacements, or synthetic oracle. Unit return is captured as null on both sides; controlled factory start and route are test inputs, not physical observations. JSON object comparison ignores member order by definition; raw line equality is separately retained.
### Failures
- create-http: generated independent UUIDs cause differing return/catalog/disk bytes; no claim of deterministic ID or semantic failure from that alone. Exact raw comparisons fail, including following list and all three disk snapshots.
- invalid-create and invalid-id: validation diagnostics differ; traces and disk equal.
- wrong-confirmation: both initial connect errors equal; following list succeeds in source, candidate rejects because uncertain mutation fence is active. This is a behavior difference, not merely diagnostic text.
- rollback-success, rollback-failure, disconnect-write-fail: actual storage/OS error diagnostics differ, including nested write error in rollback failure. Ordered traces and disk trees equal. Controlled rollback request observed; no physical receipt or disconnection proof.
### Passing cases
empty-list-close, stored-list, duplicate, connect-disconnect, missing, native-error-recovery, state-generation, native-error-event, closed-event, restore-once, restore-failure, close-retry, open-publish-fail.
### Gaps
Concurrent close/admission and cancellation races not exercised; no real Native MCP process/Hub, no production config, no filesystem permission/cleanup-failure injection beyond directory rename failure, no broad randomized schema suite. New UUID nondeterminism left intact; no certified equivalence for create. Prior config dependency findings are separate evidence, not recertified here.
Raw source SHA256 170EEFDB8F57FC723A43B3FE6D4DF558EC3105DF969D0FDD96A467071AEC5707; Rust SHA256 2020297CDF6CFE2A814F51A26F671D8756EE9CBA4D35FD26B60F0EE7B25130C2; comparison SHA256 32CF76F4B0E3625C345D9B2A37B6DAEC3C1A14C29EDCB8A972862BF4222A87BC; independent lock SHA256 DFCFF0410A7B22D2D2121A8A4324BD0EFB5CC28714E5B7BBA5D5AAF1D4A68FAC.
No commit, no source edits, no Root private read, no main Cargo target.

