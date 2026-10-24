# MCP integration verification — 2026-10-18

## Delivered behavior and contract

- `ListMcp({})` lists only ready connections, excluding configured/disconnected servers.
- `LoadMcp({"servers":["one"]})` and `LoadMcp({"servers":["one","two"]})`
  query only those literal IDs. Missing, empty and duplicate selections fail.
  There is no load-all/default expansion and loading never connects a server.
- Session stages a selected batch atomically and exposes its definitions on the
  next provider Request. Existing unselected loaded tools remain active.
  Namespaced aliases are stable; reconnect invalidates previous generations.
- UI creation writes a disconnected entry to Host-owned `configs/mcp.toml`.
  A new entry does not perform a handshake. Explicit connection state reaches
  UI through the existing Hub; stale catalog revisions are ignored.
- Connection/configuration/RPC errors preserve the six-field HHError and its
  causes, and reach the existing error banner. MCP navigation keeps the chat
  container mounted, preserving its DOM and scroll state.
- The generic client API and DB contract are unchanged. Desktop protocol package
  is 1.1.0, Session API plugin/package is 4.1.0, UI is 0.4.0, and the Desktop
  Session facade is 0.3.0. New wire operations are documented in
  [MCP_RUNTIME.md](MCP_RUNTIME.md).

## Owners and implementation boundaries

| Responsibility | Owner / public orchestration |
| --- | --- |
| Config file, connection choice, catalog revision | `host/desktop/src/backend/mcp.public.ts`, with `mcp_store.ts` atomic config operations and `mcp_peer.ts` process/Hub ownership |
| Existing panel and navigation | `plugins/chat-workspace/src/panel_mcp/workspace.public.tsx`, `navigation/navigation.public.tsx`, `desktop/runtime.public.tsx`; presentation and requests only |
| Connections, stdio children and bounded workers | `package/mcp_runtime/src/run.public.cpp` directly composes independent connection and RPC Support Public groups using public client/Hub APIs |
| Native MCP transport primitive | Existing `lib/mcp-client`; HTTP errors additionally retain libcurl's error-buffer detail |
| Selection/import and wire exchange | Independent Session leaves `tool/mcp_catalog.h/.cpp` and `tool/mcp_exchange.h/.cpp`; neither includes/calls the other |
| Model-visible definitions and canonical tool history | `approve_tool.public.cpp` owns the MCP Support Public group; `complete_request.public.cpp` commits staged definitions at the Request boundary |
| Executable | Both `Debug/mcp_client_runtime.exe` and the production aggregate role `homegrowth_harness.exe -- mcp_client_runtime` use the same service |

The MCP service owns live transports; Host owns its process. Session owns loaded
aliases and call/result correlation. UI does not own connection truth. Normal
shutdown joins work and closes connections. Pagination rejects repeated cursors,
more than 256 pages or an aggregate catalog above 8 MiB, and observes service
shutdown between pages. These limits return errors rather than partial success.

Host production code imports no plugin implementation or UI type. Native Session
receives its optional trusted MCP route from Host, rather than model arguments.
Errors originating in the client/OS/server are forwarded intact; additional
cleanup context retains the originals in `causes[]`.

UI rendering, transport implementations and Session catalog policy can be improved
independently through these contracts. New specialized renderers for dynamic MCP
aliases are outside this change: canonical events remain in normal history,
following the existing unmapped-tool projection behavior.

## Passed checks

| Check | Observed result |
| --- | --- |
| Native aggregate, MCP runtime, MCP fixture and Session build | PASS |
| CTest `sessions_v2_mcp_session`, `sessions_v2_tool_groups`, `sessions_v2_tool_group_session` | 3/3 PASS |
| Desktop MCP wire/bootstrap contracts and real stdio/Hub/Host integration | 4/4 PASS, including repeated/infinite pagination rejection |
| UI typecheck and owner tests | PASS; 164 tests passed |
| Session API V2 typecheck and build | PASS |
| CLI fixed context/bootstrap catalog test | 3/3 PASS |
| Strict scoped type-aware Oxlint on new MCP Host/tests | PASS with `--deny-warnings` |
| `npm --prefix host/desktop run test:mcp` | PASS: real hidden Electron → UI → Hub → Host, disconnected create, failed connect → original error banner, same chat DOM |
| `npm --prefix plugins/chat-workspace run test:startup` | PASS: first-frame skeleton, independent chunks, history before open reply, stable rows, restored model and viewport/resize bounds |

The new native Session fixture checks actual definitions on subsequent model
requests, exact selected MCP IDs, routed original name/arguments, canonical
call/result IDs, and original error data. Stdio integration uses real native
connections and verifies pagination, connected-only listing, generation changes,
TOML persistence and cleanup.

## Remaining failures / verification limits

These checks were run; the repository is **not globally green**:

- `npm run verify:quick`: 5/7 checks passed.
- `npm run verify:semantic`: 16/18 checks passed. Both remaining gate failures
  are outside this integration: generated invalid TypeScript under
  `plugins/github/.scratch-layout-capture-pFTmT8/repo/`, and OS read error
  `UNKNOWN (-4094)` for `lib/account_sandbox/tests/run_codex_elevated.ps1`.
  Checkers and baselines were not modified.
- Full Desktop tests: 20 passed, 3 failed. One existing titlebar assertion expects
  `#161616` while the stylesheet uses `#181818`; MCP only adds its content layers.
  The other two failures are the new successful-HTTP-connection tests below.
- Full Desktop typecheck retains two errors in `display-projection.test.ts:151`
  and `indexed-paging.test.ts:27`; no new MCP type errors were reported.
- Session plugin's additional `multimodal-settings` test still expects 16
  standard tools while the untouched standard registry currently has 14. Its
  bootstrap assertion was updated to include `ListMcp`/`LoadMcp`; the unrelated
  standard-tool expectation was not loosened.
- Successful HTTP MCP handshake is not verified in this environment. The native
  client and system `curl.exe` both fail against a credential-free loopback
  fixture with curl code 56, `chunk hex-length char not a hex digit: 0x7b`.
  Reading the fixture's TCP response showed `Transfer-Encoding: chunked` with
  an unframed JSON body, despite the fixture sending Content-Length framing.
  The generic client's pre-existing HTTP owner test also fails. No transport
  fallback, permission change, verbose HTTP logging or test skip was added.
  Real stdio success and UI HTTP connection-error/banner paths passed.
- Native Clang format/tidy executables were unavailable. Native compilation,
  relevant CTest tests and manual dependency/include review were completed.

## Reproduce

Native owner tests require a root build configured with `HH_BUILD_TESTS=ON` and
`SESSIONS_V2_BUILD_TESTS=ON`. Build targets:

```powershell
cmake --build build --config Release --target homegrowth_harness_cli mcp_client_runtime mcp_runtime_fixture sessions_v2_mcp_session_test sessions_v2_tool_groups_test --parallel 2
ctest --test-dir build -C Release -R '^sessions_v2_(mcp_session|tool_groups|tool_group_session)$' --output-on-failure
bun test host/desktop/test/mcp-contract.test.ts host/desktop/test/mcp-stdio.test.ts
npm --prefix host/desktop run build:js
npm --prefix host/desktop run test:mcp
```

The HTTP regression remains enabled in `host/desktop/test/mcp-runtime.test.ts`.
The Electron test uses its own profile, DB and `mcp.toml` under `.verify-audit`;
it does not change the user's MCP configuration. During this run, C: had no free
space, so build/test TEMP and TMP were scoped to `.verify-audit/mcp-temp` on D:.
