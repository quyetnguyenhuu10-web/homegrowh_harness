# Final integration batch — 2026-11-24

Branch: `feat/root-rust-integration`, based on `feat/execute-call-reason` at `ed41906`.

## Implemented

- Composed Root implements all 19 declared HTTP routes (including SSE): image upload/read, image Send and history replay, transcript, feedback, online SQLite snapshot export, terminal output/history and staged conversation deletion with resident closure and journal recovery.
- Added transactional normalization of legacy history, original legacy ownership/scope attribution and seal proof, and explicit legacy display materialization API. Invalid historical evidence fails closed.
- Native retry requires matching pre-response failure evidence; default retry maximum 0 matches split TS Root, optional `HH_ROOT_MAX_REQUEST_RETRIES` accepts 0–5. Native actual retry fixture confirms a new turn with identical model messages and committed history.
- External extension operations preserve paired unavailable/validation results; workspace and unsandboxed terminal grants remain exclusively Chat/Host-owned. The split TS Root supplies no previous-context checkpoint callback; cold registration preserves that behavior.
- `scripts/app.mjs` now builds the Rust release during setup and verifies the EXE artifact. Existing TypeScript launch remains the default pending complete new Native/Chat verification; `HH_ROOT_BACKEND=rust` explicitly selects Rust.

## Verification completed

- Rust: 152 unit + 1 integration + 5 integration + 1 actual Native retry = 159 passed, zero failed, with `HH_G4_NATIVE_EXE` set to the reference executable from `root-rust-migration`.
- `cargo clippy --all-targets -- -D warnings`, `cargo fmt --check`, `cargo build --release --locked` succeeded. Release EXE: 7,620,608 bytes.
- HTTP fixture: real Native image request, tool responses, final seal, image readback, transcript, feedback, terminal bytes/history, exported SQLite receipt, resident close/delete.
- Node launcher smoke: authenticated HTTP, SSE and clean supervisor EOF, PASS. App bootstrap: 8/8 PASS.
- Fresh checkout npm dependency bootstrap and `npm --prefix host/desktop run build:js` both completed, exit 0. No production installation changed.

## Cutover remains unverified

- Isolated fresh C++ build configured successfully. Cold build linked event_port, filesystems, file_lock, model_protocol, sandbox, secrets, cpr/libcurl; cancelled its own process tree after 486+ seconds with many translation units still outstanding. No compiler error observed. New `executable/homegrowth_harness.exe` not produced. Intermediate cache retained in `build-checkout`.
- Actual Chat -> Rust release -> reference Native -> provider fixture reached two requests and Send completion. Old Native rejected the branch's Execute `statusMessage` argument with `Execute requires exactly calls:array with 1..64 entries`; no terminal output proof. Diagnostic run with legacy Execute shape did not pass and Chat reported an active Send on shutdown. The fixture preserves primary errors alongside cleanup failures. Actual TerminalRun/ConPTY and newest C++ Native end-to-end remain unverified, not claimed complete.
- The reference Native test binary is from the earlier migration checkout, not the new branch. Do not interpret Rust test count as full production parity. No default cutover, no G2/G3 reopening, no remote push.

## Reproduce on the integration worktree

```powershell
cargo build --release --locked --manifest-path backend/rust/root-backend/Cargo.toml
cmake --build build-checkout --config Release --target harness_all --parallel 1
$env:HH_G4_NATIVE_EXE = (Resolve-Path executable/homegrowth_harness.exe).Path
$env:HH_TEST_RUST_CHAT = '1'
$env:HH_TEST_CHAT_RUNTIME_CONFIG = (Resolve-Path .local/runtimev2.toml).Path
node --test backend/tests/root-rust-chat-integration.test.mjs
```

The CMake command resumes the retained checkout-local configured tree. The actual Chat fixture uses a temporary database/workspace, local provider and synthetic credential; default Execute shape requires the new Native executable. No existing Root/Chat session or user database is used.
