# Rust Root integration branch

Base: feat/execute-call-reason at ed41906. G4 imported as 9f04cc6
from f4c30b8 (rust-root/rust-backend-target); the original feature
branch remains separate. No frozen verifier trees or build artifacts
were imported.

RootCoordinator now installs the actual Root HTTP operation owner:
Catalog/SQLite routes, Send admission, preflight journal recovery,
exclusive resident lease, request lifecycle and Native tool broker.
It publishes live owned events, exact tool RPC envelopes, input inclusion,
Native EOF, then checkpoint/flush/SQLite seal before terminal completion.
Control/Input and tool acknowledgment routes resolve the actual active
owner. Duplicate Send admission returns the original acceptance; different
payloads under the same ID are rejected. A Native closure uncertainty
keeps the owner fenced. No TypeScript backend is used in composed mode.

## Build / start

From the integration worktree:

```powershell
cargo build --release --manifest-path backend/rust/root-backend/Cargo.toml
$env:HH_ROOT_BACKEND='rust'
node scripts/start-all.mjs
```

For standalone Root only, use `node backend/scripts/start-rust.mjs`.
It honors the existing HH_ROOT_* listener/storage/config environment,
including token and TLS. It forwards supervisor EOF to the owned Rust
process for graceful shutdown. Existing Chat and Desktop builds and a
compatible installed Native runtime are required for the full stack.
The TypeScript launcher remains the default while feature parity is
incomplete; explicit Rust mode never falls back to TypeScript.

## Verified

On the integration branch, the actual HTTP/SSE fixture used the
source-built Native reference executable from root-rust-migration.
POST Send returned 202, an exact duplicate was accepted without a new
run, provider requests used recovered SQLite history, three ordinary
tools executed through real Native dispatch with HTTP reply fixtures,
Native EOF preceded the terminal frame, and SQLite returned sealed=true
at position 54. The fixture did not launch the real Chat renderer or
execute real filesystem tool operations.

142 Rust unit + 6 integration tests passed with HH_G4_NATIVE_EXE set,
including the prior pause/input/cancel/reuse fixtures. fmt, clippy
--all-targets -D warnings and debug build passed. The Native reference
process count returned to zero. No production database or process touched.

Optimized release EXE built in the integration worktree. The supervised
launcher smoke initially exposed TOML document parsing via Value::from_str;
changed to toml::from_str for the real runtime configuration. The Node
launcher test then passed authenticated Catalog/history/SSE calls against
the actual EXE on a random loopback port with a temporary database, and
confirmed successful shutdown on parent stdin EOF.

## Remaining limitations

This is a runnable experimental text Send composition, not full
production parity. Image upload/read, image-bearing Send, database
export, transcript, feedback, deletion, special Host approval and
extension gates, actual PTY producer binding, previous context reuse,
legacy store migrations and full Desktop/Chat process acceptance remain.
Unsupported operations fail closed. Unsandboxed TerminalRun and
trusted Host extension/workspace-access calls are blocked rather than
bypassing permission gates. Retry uses the Native retry proof and
bounded increasing delays; a real provider retry acceptance fixture
is still needed. Current branch C++ source has Execute reason changes;
the Native reference executable test is not a source-rebuild proof
of that newer C++ change. No G2/G3 reopening or production cutover.
