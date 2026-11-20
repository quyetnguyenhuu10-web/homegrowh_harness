# Native MCP — verification report (2026-11-07)

## Scope

- Independent runtime at `plugins/native-mcp/**`; no existing app/Session V2, gate checker, baseline, or pre-existing gate test edited.
- Exactly two public MCP tools: `ToolCatalog` and `Execute`. Internally includes native `standard` + `computer_use` and downstream MCP tools from TOML; the `extension` group is excluded.
- Windows Account Sandbox PSEC enforces ordinary native tool, file, terminal and downstream MCP policies. MCP images are returned as standard `image` blocks, not tied to any model.
- Computer Use has a plugin-owned persistent executable (`native-mcp-computer.exe`), named-pipe Message Hub, CBOR correlation, FIFO queue and registration/cancellation lifecycle. It does not invoke Session V2 or start the app. The build reuses the existing Computer Use native implementation sources and public libraries; it is not yet a separately vendored source tree.

## Gate evidence

- Checkers: `node scripts/architecture/check_source_boundaries.mjs --format json` and `node .verify-audit/run-include-import-only.mjs`.
- Compared immutable-before/current snapshots by **multiset signatures** `[rule, file, data]` (cycles compared by their ordered owner lists), not just totals.
- Strict before **1156**, after **1144**; **0 new strict plugin findings** and **0 total strict findings attributed to `plugins/native-mcp/**`**.
- Narrow direct **301 → 292**, naming/pair **25 → 26**, blockers **242 → 242**, cycles **2 → 2**; **0 new narrow plugin findings**.
- During concurrent work elsewhere, **9 new strict** signatures appeared in `package/chat-ui-react`, `package/chat-workspace`, `package/sessions_v2` and `plugins/chat-workspace`; **6 new narrow** signatures appeared outside this plugin. They are **not** claimed to be fixed here or attributed to this plugin.
- Snapshots: `.verify-audit/native-mcp-computer-before-strict.json`, `.verify-audit/native-mcp-computer-final-strict.json`, `.verify-audit/native-mcp-computer-before-narrow.json`, `.verify-audit/include-import-only.json`.

## Build and execution verification

- MSVC 2019 Release x64: both `native_mcp_runner` and `native_mcp_computer` compile and link (**exit 0**). Computer Use overlay/cursor resources are copied beside the plugin executable.
- All three Node suites together (contract, computer, bridge) with `HH_NATIVE_MCP_HTTP_TEST=1` and `HH_NATIVE_MCP_COMPUTER_GUI_TEST=1`: **18 pass / 0 fail / 0 skipped**.
- Actual native IPC smoke: open named pipe, send correlated Computer Use request before registration, receive original six-field `session_inactive` error; after registering, scan returns a list of windows; cancellation returns `active: false` and releases overlay/cursor.
- Actual Account Sandbox native file read, native PNG media, downstream stdio MCP client and local Streamable HTTP server tested successfully from the top-level host process.
- A regression in the first Computer Use IPC attempt (reply address present only in the Message Hub frame, missing from CBOR payload) was repaired and retested end-to-end.

## Operational constraints

- Graphical Computer Use is a persistent user-desktop resident, matching Session's desktop interaction semantics; other tools continue under `lib/account_sandbox`, not a new unrestricted fallback.
- ConPTY requires a trusted terminal launcher **outside** the writable workspace; native Account Sandbox enforces this.
- A nested Session V2 PSEC can deny new sandboxed process creation or HTTP loopback, even though the top-level host integration tests passed.
- The plugin's CMake still compiles shared `src/computer_use_v2` sources and their native test-harness entrypoint at build time. This is a source-build dependency within the repository, **not** a Session V2 runtime dependency. Fully vendoring that implementation as a separate source tree has not been done.

Result: **Computer Use is now functional and validated; zero gate findings are attributed to the plugin.**

## Independent model-text fork (2026-11-07)

- Added `src/model_text.shared_leaf.ts`, a standalone deterministic projection
  of `format_result.cpp`, `mcp.cpp`, `ToolCatalog.cpp` and their Session V2
  dispatcher semantics. The new code imports none of the original Session,
  model protocol, Desktop, browser MCP or UI code.
- `Execute` now returns readable, ordered `[child-id] tool-name` text rather
  than a single serialized JSON envelope. Exact per-child result metadata is
  retained in MCP `structuredContent.results`; `structuredContent.modelText`
  matches its text. Image content remains real MCP image blocks, with media
  bytes excluded from both model text and structured metadata.
- `ToolCatalog` projects its full definitions in readable model-facing text
  while preserving a structured object for programmatic MCP clients.
- Parity cases: authoritative `modelText`, ordered batches, partial-error
  `HHError.data[].modelText`, six-field nested errors, MCP XML boundaries and
  escaping, opaque JSON-looking content strings, CRLF, empty containers and
  multiple media parts. The fork is model-agnostic and runs through both stdio
  and the HTTP broker.
- Latest five-suite Node tests: **31 pass / 0 fail / 3 opt-in skipped**;
  TypeScript `tsc -p plugins/native-mcp/tsconfig.json` succeeded.
- Stopped and restarted only the standalone native MCP tunnel runtime; the
  existing tunnel ID was reused, and post-restart live calls to public
  `ToolCatalog` and `Execute → read` returned model-ready text plus
  `structuredContent`. The ChatGPT Web tunnel runtime remained stopped.
