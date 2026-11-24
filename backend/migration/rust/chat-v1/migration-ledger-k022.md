# CHAT K022 / R005 migration ledger — candidate only

Source HEAD 6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4. R001–R004 evidence retained (81/81 evidence file pins verified before R005). See each original report for scope; no promotion of historical results.

## Implementation and ownership

- R001–R004: binary Hub wire/channel, terminal ingress/pump/command/reply, executor resident, Send bridge/application, approval, draft and file changes/undo owners. Actual Native tests where documented, not physical Root E2E.
- R005: Rust MCP config, manager, Native peer, and physical workspace transport composition in Chat crate. Native remains the external MCP protocol runtime: actual JSON UTF-8 over binary Hub frames. No TS business fallback in these Rust modules. Direct Native peer supports list/connect/disconnect/tools/call through actual request correlation. Existing Rust Send model owns MCP attachment text; full Send-to-tool integration not certified.
- Explicit candidate constructor requires a trusted local Hub endpoint. Terminal actual registration, MCP actual ready address, presentation pump ready signal required for Send preparation. Route-only constructor cannot bypass readiness. Default production constructor unchanged. Hub process ownership and physical Root HTTP/SSE still open.
- On uncertain caller-cancelled connection mutation, fail closed; no automatic retry. Shutdown requires actual Native true result and zero exit. Terminal cancellation/EOF is not a producer frontier.

## Independent failures — retain raw evidence

K021 C001: 26/34 paired exact, 8 FAIL; 183/191 trace entries exact; one source-only pre-ready case NOT_RUN. Original report and raw diffs at evidence-k022/worker3-report.md and worker3-*-diff.json:

| # | Observed mismatch | Disposition (not a PASS) |
|---|---|---|
| 1 | Native after-close read missing path context; V8 stack also differs | RUST_DEFECT (path), CONTRACT_GAP (diagnostic provenance) |
| 2 | Native executable missing: type and executable context differ | RUST_DEFECT; OS diagnostic CONTRACT_GAP |
| 3 | Repository orphan collision EEXIST versus Win32 183 envelope | CONTRACT_GAP, strict FAIL retained |
| 4 | Malformed model sidecar nested protocol_error vs exception | RUST_DEFECT; parser diagnostics CONTRACT_GAP |
| 5 | Missing terminal directory ENOENT vs Win32 envelope | CONTRACT_GAP |
| 6 | Wrong delete receipt adds receipt field | CONTRACT_GAP; no decision to alter public data contract |
| 7 | Create compensation after orphan collision uses different diagnostic | CONTRACT_GAP, related to #3 |
| 8 | Compensation failure first cause differs, second exact | CONTRACT_GAP, related to #3 |

R005 MCP config C001 (independent non-author): 49 cases frozen, 33 exact JSON-value + disk PASS, 15 FAIL, 1 NOT_RUN; raw JSONL byte equality 27/49. All 8 source/candidate pins stable. See evidence-k022/independent-mcp-config-c001/report.md and raw artifacts. No normalization to attain PASS.

| Scope | Findings | Disposition |
|---|---|---|
| create (7 FAIL) | six schema prevalidation differences relative to direct source create API; invalid URL diagnostics | CONTRACT_GAP; freeze separate combined validation+create cases; direct API parity not established |
| read (4 FAIL) | datetime serialized projection, source rejection of large integer, parser and OS diagnostics | RUST_DEFECT for datetime and accepted large integer; CONTRACT_GAP diagnostics |
| write (4 FAIL) | three successful serialized byte mismatches; directory failure diagnostics | RUST_DEFECT for byte parity, CONTRACT_GAP OS diagnostics |
| write-null (1 NOT_RUN) | typed TOML API cannot represent null, source omits it | CONTRACT_GAP, NOT_RUN, no invented result |

R005 MCP manager C001 (independent non-author, controlled peer, actual TS and Rust manager APIs): 20 frozen scenarios, 13 exact PASS / 7 FAIL, no NOT_RUN within frozen scope; 62/70 step outcomes exact, 67/70 disk snapshots exact, 19/20 full ordered traces exact. Evidence at evidence-k022/independent-mcp-manager-c001/report.md. The controlled peer does NOT establish physical receipt.

| Mismatch | Disposition |
|---|---|
| create-http independent generated UUIDs | CONTRACT_GAP (nondeterministic identity; raw results retained) |
| invalid-create, invalid-id schema diagnostics | CONTRACT_GAP |
| wrong confirmation subsequent list rejected by Rust fail-closed fence | Intentional hardening; CONTRACT_GAP, raw FAIL retained |
| rollback-success, rollback-failure, disconnect-write-fail | CONTRACT_GAP (OS diagnostic differences; ordered trace and disk match) |

No independent certification of R005 peer, composition, or repaired Hub channel. No overall independent acceptance of manager/config; evidence remains tied to exact candidate hashes.

## Remaining gates

| Classification | Gap |
|---|---|
| SOURCE_BLOCKER | Native terminal producer frontier missing; local queue, EOF and shutdown acknowledgement cannot establish authoritative drain |
| SOURCE_BLOCKER | Native polling in lib/message_hub/executable/main.cpp, lib/message_hub/src/server.delivery.support_public.cpp, package/sessions_v2/src/tool/terminal/broker.cpp |
| NOT_RUN | Physical Root HTTP/SSE + actual tool worker sandbox + Send end-to-end; full WorkspaceService pump startup; production cutover |
| CONTRACT_GAP | Ambiguous POST replay, renderer approval identity lacking sendId when native packet IDs repeat |
| CONTRACT_GAP | File Undo cross-process concurrency, transactional manifest/row/history persistence, Native path TOCTOU |
| RUST_DEFECT / CONTRACT_GAP | File changes/MCP JSON serde boundaries cannot represent all lone UTF-16 surrogate inputs; original error contract preservation incomplete |
| CONTRACT_GAP | MCP cancellation and observer-error ordering matrix; external config mutation/concurrent writers; exact TOML lexical and JS diagnostics |
| NOT_RUN | Remote HTTP/tunnel MCP transport, MCP tool attachment through actual Send, independent manager/peer differential |
| NOT_RUN | Terminal finish-early Desktop route, host integration, extension deploy/lifecycle approvals, conversation tooling, readonly-folder watcher, fonts, actual owned Hub process, CLI/renderer integration and full Desktop operation coverage |

The conservative source graph contains inherited edges and namespace-reference cycles. No edge was removed to manufacture a DAG. Static graph is not a proof of runtime closure. Source, build, runtime and reverse dependency gates remain OPEN; no reachable ZERO POLLING claim.

### Desktop union spot-check (not complete endpoint certification)

- `extension_deploy_pending` is explicitly an empty-array placeholder in `tool_approval_owner.rs`; `extension_deploy_decision` is not routed by the core Desktop service. Do not count extension approval as migrated.
- `terminal_finish_early` explicitly returns unavailable. Source requires an active accepted Send, matching active TerminalRun and a permanent duplicate fence before actual Native command dispatch.
- Bootstrap/shutdown, model registry operations, open/release/resync/page and tool_dispatch_* must be reconciled at the physical endpoint and external authority boundary, not inferred from similarly named internal owners. Legacy dispatch-next polling must not be recreated just to match a route string.
- Filesystem readonly settings are implemented separately from an actual event-driven watcher. UI preference fontFamily is not the content-addressed font service.
