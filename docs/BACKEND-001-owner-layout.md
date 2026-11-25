# BACKEND-001 — owner layout implementation candidate

The two directly scoped Rust owners are now `session-backend/` and `workspace-backend/`.
The old Rust source locations have been moved, not duplicated. Native and
the existing UI/SDK/legacy TypeScript packages are separate deliverables;
their wider project-first relocation is outside this implementation batch.

## Build and deployment

- `cargo build --locked --release --manifest-path session-backend/Cargo.toml --target-dir session-backend/build`
- `cargo build --locked --release --manifest-path workspace-backend/Cargo.toml --target-dir workspace-backend/build`
- `node scripts/verification/build-standalone-backends.mjs <new-output-dir> both`

The verifier freezes each entire Rust owner tree in a fresh Git repository
outside the monorepo, validates local Cargo dependency ownership and builds
from fresh targets. See the owner READMEs for provisioning and direct startup.
The supervisor uses owner-local default installations, separate protocol
registries and storage, and explicitly provided deployment executables.
The clone bootstrap generates distinct Root and Chat runtime locators; the
Desktop renderer and Native runtime remain explicit deployment artifacts.

The physical Send tests in `workspace-backend/tests/native_chat_endpoint.rs` require
separate `HH_ROOT_SEND_PROTOCOL_FIXTURE` and
`HH_CHAT_SEND_PROTOCOL_FIXTURE` registry paths, in addition to explicit Root,
Chat and Native executable paths. Their test runtime policy is synthetic and
does not load real provider credentials or production databases.

This is an implementation candidate, not a certification of every B/A lock.
OS-level filesystem deny/audit, full post-relocation physical Send, complete
feature regression and Desktop deployment review must be recorded separately.

## Legacy TypeScript backend retirement

The former top-level `backend/` implementation is removed from this branch.
The remaining Web/Mobile compatibility SDK lives in `package/session-persistence/`;
neither Rust backend depends on it.

The Server/Gateway integration is an unfinished, experimental legacy path
scheduled for retirement soon, per owner decision. Its old TypeScript backend
launch contract has not been migrated and is not a supported deployment path
for this branch. Do not start or ship it as part of the standalone Rust stack.
This known incompatibility is accepted for this change, not a claim that
Server/Gateway is production-ready or risk-free.

A release rebuild and physical Desktop/Send/installer verification are still
required; renamed binary targets must be built before these checks.
