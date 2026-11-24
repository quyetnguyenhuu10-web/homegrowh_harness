# Supplemental source findings CHAT-P04 — native executor grant wire
Source d80794a49294935bea0d372989e49ffdb3ca5933; prior send-tools.md remains immutable draft. Worker-1 read E=package/chat-workspace/src/backend/session_tool_executor.public.ts:211–459. Source inspection only.
- E:211–225 direct grant ACK timeout 30s calls fail(cause) since native may have applied policy; further execution unsafe; removes direct waiter.
- E:227–273 serial grants; canonical absolute realpath non-root directory, modes workspace_rw_ask/workspace_rw_auto/workspace_ro_ask; validates lease paths/overrides, removes canonical read-only override, changes workspace_read_only only for actual workspace; commits leased policy only after native ACK with no stop/failure.
- E:274–294 terminal consent exact turn/tool index, 1..32 commands, optional childIndex 0..63 yields callId/child/N; deny duplicate/after execute.
- E:295–337 SessionPermissions output from local lease, empty args only; RequestWorkspaceAccess returns approved only for canonical existing directory in write_paths.
- E:339–361 close clears approvals/call fences, stdin.end, 5s kill deadline, wait actual exit; abort rejects startup/direct waiters; init JSONL v1 policy + conversation_db_path, 30s readiness.
- E:362–429 await grants, forbid forged trusted_unsandboxed; one-use terminal consent exact command array + coordinates; changed approval fails; approval/grant before local result; native executes with locally derived trusted_unsandboxed. E:430–456 pending dispatch cleanup and lease.release finally.
- Existing package/chat-workspace/tests/session-tool-executor-permissions.test.ts lines 124,143,176,237,249,276,330,370,396,427,455,473 cover init, ACK, grant, replay/events, local approval, release. backend/tests/root-tool-execution-bridge.test.mjs lines 74,119,156,182 concurrent children/route ownership/identity/progress/final dedup. Correct prior candidate filename plugins/chat-workspace/test/terminal-command-wire.test.ts (not .tsx).
No tests run. Native sidecar contract and integration still open. No new gates.

