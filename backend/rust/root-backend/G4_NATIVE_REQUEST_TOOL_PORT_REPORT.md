# G4 Native Request and ToolPort transport slice

## Implemented

- static_config.rs: Root-owned TOML storage and runtime locators with explicit
  overrides. No Root-owned settings/model catalog or credential lookup.
- native_registration.rs: explicit protocol ID/profile validation from the
  registry; Chat-prepared model/credential signature; trusted path injection;
  model-facing thinking and image history projection; previous context
  eligibility and native registration wire validation.
- request_lifecycle.rs: sequential register, declare, start, status, complete,
  close over real NativeRuntime and NativeEventPipeline. Exact turn IDs;
  no completion without model-finished and paired tool count proof. Ambiguous
  command failures leave phase uncertain. No inferred Native process closure.
- tool_port.rs: owned private Message Hub server/client and registered
  tool.execution route; Native PID/request ID validation; bounded pending IDs,
  exact call coordinates, correlated executor acknowledgments, original
  tool result identity and nested error shape validation.
- Cargo adds toml and url dependencies. NativeRuntime exposes next monotonic
  command ID without resetting across resident Session boundaries.

## Actual Native integration

real_native_prepared_model_request_lifecycle uses the real source-built
homegrowth_harness.exe and a synthetic unique credential via Native credential
CLI, with deletion on exit. Provider HTTP/SSE is loopback only. It uses the
real ToolPort; the fixture executor owns no tools and responds to the real
finish packet. The initial unbound tool route failed at Native CompleteRequest
with CreateFileW code 2; the source requires finish_worker even for text-only
requests. Implemented the real IPC route rather than bypassing this dependency.

Targeted run EXIT 0: Native loopback Request -> SQLite committed 19 events.
Provider content G4_NATIVE_REQUEST_OK present in persisted raw event data.
Native commands and completion states checked, then journal checkpoint and
SQLite flush. Test process termination is cleanup only.

Final sequential Windows checks with HH_G4_NATIVE_EXE set:
- cargo fmt --check: EXIT 0
- cargo test --quiet: 132 unit + 6 integration = 138 passed
- cargo clippy --all-targets -- -D warnings: EXIT 0
- cargo build --bin hh-root-transport-g4: EXIT 0
- Rust source files: 25. Debug executable: 7,483,904 bytes.
- Worktree Native exe active process count: 0.

## Remaining

Production executable remains a partial listener. RootConfig and registration
are not yet wired to HTTP Send. ToolPort is a transport adapter, not the full
Chat RPC broker or executor lease; the real integration exercised finish, not
execute/approval/progress/cancellation. Sequential RequestLifecycle does not
yet implement retry, independent event/control ownership, resident pool or
concurrent intervention. Active-prefix persistence, PTY inbox, history DB
bootstrap, cleanup/seal and root composition remain. No production credential,
external provider, G2/G3 restart, Send seal, or production cutover.
