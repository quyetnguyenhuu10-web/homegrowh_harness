# ZERO POLLING — source inventory and migration decisions, K007
Source revision 6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4. Skill policy SHA256 78C003757F4E13B7D25DEB74EB5C7ACDD1C964E8676769FC98E8F61AC8E67CD8. This is a source audit, not an architecture PASS. No code, tests or runtime behavior changed. Historical G3 P01A evidence stays frozen and does not certify the new policy.

## Observed live violations / mandatory removal
| ID | Source and behavior | Required target contract, not yet implemented | Proof required |
|---|---|---|---|
| ZP-01 | plugins/chat-workspace/scripts/workspace-backend-service.mjs:408–419. While Send exists and owner open, repeat same root.tool.result POST every 250ms until true ACK. Even false ACK is retried. | Retain immutable result and correlation identity until authoritative receipt, explicit rejection or owner terminal event. Recovery only on actual reconnect/replay/receipt event under a documented Root protocol; no timer-driven resend-until-ACK, no fabrication of result or success. Root-side replay/resume and dedup authority must be verified and, if inadequate, explicitly extended. | Disconnect before/after commit, duplicate delivery, lost ACK, false ACK, cancel, shutdown, bounded memory and actual receipt/cleanup. Prove no autonomous repeated HTTP submissions. |
| ZP-02 | package/chat-workspace/src/backend/terminal_native_owner.public.ts:75–87. drain joins lane, speculative read, sleeps 20ms, joins lane and speculative read. Timing cannot prove cross-Hub delivery or durable presentation. | Correlated producer barrier/watermark on same ordered delta path for terminal shutdown; await worker ingestion and presentation-ACK frontier through that actual barrier. Current stopped:true response is insufficient. Native protocol change required unless an actual equivalent guarantee is demonstrated. | Late frame delayed >20ms, cross-channel ordering, concurrent close, duplicate frames, failed presentation, actual last ACK, no quiet-window or read-to-discover-completion loop. |
| ZP-03 | package/chat-workspace/src/backend/repository.public.ts:98,105. SQLite timeout=5000 / busy_timeout=5000; repeated engine lock attempts hidden by SQLite. | Chat repository owner serializes local commands using event-driven queue; SQLite busy timeout=0, external contention returned explicitly. No sleep/try-lock loop. Preserve actual transaction/journal/rollback boundaries. | Local concurrent writer ordering, external writer lock, failure/rollback, no busy handler wait/retry. |
| ZP-04 | package/chat-workspace/src/backend/storage_ready.public.ts:42. Read-only startup index opens with timeout=5000. | Fail-fast contention, owner-mediated explicit readiness if startup sequencing requires it; no periodic startup query. | Locked DB, missing/empty/invalid index, actual readiness signal. |
| ZP-05 | package/chat-workspace/tests/terminal-native-owner.test.ts:160. Test eventually loop sleeps 5ms. | Await test-owned receipt/notification and finite one-shot deadline; no retry assertion loop. | Updated test harness proves actual event ordering without polling. |

## Excluded paths still requiring policy if separately migrated
- storage_ready.public.ts:110–111 inactive cross-index checks use timeout=5000. Do not resurrect them as active Desktop initialization.
- link_transaction.public.ts:24–26 legacy shared-machine ATTACH uses timeout/busy_timeout=10000. Excluded, not ported.
- standalone tool_dispatch.public.ts and tool-dispatch-cli constitute separate entrypoint; next-job and submission-retry logic need full independent audit if selected; tool-dispatch-raw.test.ts:629 sleep 10ms on empty jobs. Neither belongs in the new physical Desktop owner.

## Timer and waiting classification
- chat-renderer-http.mjs:74–80 15s SSE heartbeat is push keepalive, not a remote-state read; close clears it. Not a license to add status query or completion probe.
- root-endpoint-client.mjs:29–41 bounded retry only for actual transient socket failure on catalog GET, maximum three attempts, respects abort. Not periodic status read or unlimited retry. Preserve only bounded causal error semantics, never replay mutating POST.
- session_tool_executor.public.ts:211–214,343,355 one-shot grant/startup/kill deadline. Await actual Native reply and exit; deadline is failure, not success.
- chat-mcp-peer.mjs:86 startup one-shot deadline; terminal_native_owner.public.ts:213 command ACK timeout; presentation.public.ts:444 waiter deadline. No success inferred from elapsed time.
- workspace-backend-service.mjs:93 event-triggered coalescing timer (not autonomous polling). Actual event callback drives processing.
- Native-file-lock wrapper awaits line/exit; Worker mailbox and Hub blocking receive await events. Rust Future::poll with Waker is executor protocol, not forbidden repeated state query. Audit underlying Native/third-party APIs before port approval.
- Finite iteration over actual input, queue draining triggered by real events, and snapshot on explicit caller request are not polling. No periodic snapshot/read while waiting for a target state.

## Acceptance status
Five observed violation sites/groups above are not removed by documentation. Parent architecture remains BLOCKED. No new G2/G3 rerun; P01A historical evidence unchanged. Dynamic code, dependencies below bare @hh specifiers, Native OS behavior, test suite closure and real Rust target must be audited before declaring ZERO POLLING satisfied. Per-owner dossiers carry exact implementation details and UNKNOWN items. No stale legacy tests treated as current authority.
