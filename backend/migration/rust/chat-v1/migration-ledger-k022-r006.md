# K022 R006 — cumulative migration delta, not acceptance

R005 ledger `migration-ledger-k022.md` remains authoritative for historical open gaps. R001–R005 receipts and independent raw mismatches retained unchanged, including K021 C001 eight mismatches. This delta supersedes only the explicitly evidenced implementation status, not the previous independent FAIL outcomes.

## Implemented
- Windows Chat-owned Native Hub process: unique pipe, binary ready validation, OS blocking wait for exit/shutdown, stdin EOF, stdout/stderr drained, joined actual exit, bounded failure termination. No Rust periodic polling; external Native polling remains.
- Explicit `WorkspaceService::open_local_with_owned_transport` owns Hub, MCP, terminal inbox and presentation pump. Readiness comes from actual registration/ready signals. Close tracks stages, pending join handles and errors across caller cancellation.
- Desktop terminal_finish_early invokes the actual Native command path. Active accepted Send, matching tool call/terminal identity, one-shot duplicate fence, trusted repository/route and control guard. Root durable terminal still authoritative; local command success/EOF cannot certify producer drain or deletion. Generic executor terminal command route not enabled.
- Presentation SSE start lifecycle serialized in actual owner; redundant mirrored flag removed.
- MCP config direct create semantics separated from validation; source lexical TOML writer, safe integer rejection and explicit JS-compatible date/number projection. Manager uses that projection at Native JSON boundary.

## Independent C002
42 raw-exact PASS, 6 FAIL, 1 NOT_RUN out of unchanged 49 frozen cases; 48/48 executed filesystem snapshots match. Six direct-create failures and three write byte divergences repaired. Date projection independently exact; original direct serde case remains FAIL. Large integer now rejected with same message, different diagnostic data. Remaining URL/parser/OS diagnostic differences retained. Typed null case NOT_RUN; standalone validate_create/connect and cleanup fault/race matrix not independently certified. R005 manager 13/20 strict FAIL retained; changed manager boundary not rerun.

## Open gates
- SOURCE_BLOCKER: actual Native producer frontier and Native internal polling. No authoritative drain or reachable zero-poll certification.
- Physical Root test scope: public artifact HTTP auth, CRUD/history, SSE connect/cancel and reopen/exit. Even if PASS, no isolated provider Send, Native Session, tool worker sandbox or actual durable SSE terminal receipt proved. Public API wrapper emits actual bound port; stock CLI readiness not asserted.
- Actual Native terminal finish-early through live Send, MCP through live Send, tunnel/remote cases and active shutdown matrix remain NOT_RUN. Full WorkspaceService endpoint lifecycle not yet certified; isolated owned transport pump is narrower.
- Windows process ownership only. Failure termination and synchronous Drop may block. No independent Hub owner or composition certification.
- Extensions, host integration, conversation tools, readonly watcher, fonts, CLI/renderer and complete Desktop union remain open. Prior error preservation, file undo consistency, UTF-16, replay and TLS gaps retained.
- Candidate pins not acceptance; conservative namespace graph contains cycles, no fabricated DAG, no production cutover or Root/C++ changes.
