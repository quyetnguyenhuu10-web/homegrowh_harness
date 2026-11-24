# BACKEND-001 — owner layout implementation candidate

The two directly scoped Rust owners are now `root/` and `chat/`.
The old Rust source locations have been moved, not duplicated. Native and
the existing UI/SDK/legacy TypeScript packages are separate deliverables;
their wider project-first relocation is outside this implementation batch.

## Build and deployment

- `cargo build --locked --release --manifest-path root/Cargo.toml`
- `cargo build --locked --release --manifest-path chat/Cargo.toml`
- `node scripts/verification/build-standalone-backends.mjs <new-output-dir> both`

The verifier freezes each entire Rust owner tree in a fresh Git repository
outside the monorepo, validates local Cargo dependency ownership and builds
from fresh targets. See the owner READMEs for provisioning and direct startup.
The supervisor uses owner-local default installations, separate protocol
registries and storage, and explicitly provided deployment executables.
The clone bootstrap generates distinct Root and Chat runtime locators; the
Desktop renderer and Native runtime remain explicit deployment artifacts.

The physical Send tests in `chat/tests/native_chat_endpoint.rs` require
separate `HH_ROOT_SEND_PROTOCOL_FIXTURE` and
`HH_CHAT_SEND_PROTOCOL_FIXTURE` registry paths, in addition to explicit Root,
Chat and Native executable paths. Their test runtime policy is synthetic and
does not load real provider credentials or production databases.

This is an implementation candidate, not a certification of every B/A lock.
OS-level filesystem deny/audit, full post-relocation physical Send, complete
feature regression and Desktop deployment review must be recorded separately.
