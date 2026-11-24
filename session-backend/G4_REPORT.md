# G4 Root Rust — bounded first implementation slice

Date: 2026-11-24 (+07). Role: independent B/worker-17.

## Source and worktree provenance

- Target worktree: D:\homegrowh_harness\.local\worktrees\root-rust-migration
- Existing branch: rust-root/rust-backend-target; HEAD remained cd414b3b2688504745a351319440041def02f8bc
- Reference TS Root facade inspected in D:\homegrowh_harness\.local\worktrees\root-g2-dependencies-c006\backend\src\root_backend.public.ts from pinned 2b574ef baseline, together with Root API wire, catalog, Root HTTP, CONTRACT.md, AGENTS.md, docs/ENGINEERING_RULES.md, docs/ERROR_SCHEMA.md, knowledge.root.v1.md, knowledge.root.v4.md, research.native.v1.md, research.storage.v1.md, and source-dag.v1.json
- Changes owned only inside backend/rust/root-backend/**. Existing untracked backend/migration/ evidence is untouched; original TypeScript, test infrastructure and C/C++ Native implementation are untouched

## Compilable production module

- Cargo.toml and src/lib.rs: standalone Rust library crate hh-root-backend with no third-party crates, no Node/TS sidecar
- src/error.rs: canonical HHError with exactly six fields source, operation, type, message, data[], causes[]; arbitrary structured JSON data, lossless numeric spelling, escaping; original and independent cleanup errors retained as distinct nested causes
- src/identity.rs: checked ConversationId/SendId using the exact ASCII identifier grammar, maximum 160 bytes
- src/sha256.rs: SHA-256 over the exact bytes of the caller-provided rootJson(input) representation (validated against FIPS test vectors)
- src/send.rs: authoritative Root-process in-memory per-conversation active Send fence, owner/deletion/shutdown fences, exact Send identity+fingerprint replay, bounded insertion-order 8,192 Send receipts and 2,048 tool-result receipts. Tool receipt registration explicitly expects prior validation of correlation, packet and original call by the future broker
- Lifecycle transitions require confirmation of Native runtime close, Native Session close, Root bridge finish and drained EventPort before native_eof; completed terminal additionally requires ordered handoff, checkpoint, SQLite flush and actual Store seal_send receipt carrying through_position. A model response alone cannot generate a terminal. Unknown Native closure cannot emit a terminal or clear the active fence. Failures before Native allocation and after confirmed closure can produce a failed terminal without invented seal

## Exact local validation

Working directory: backend/rust/root-backend.

| Command | Result |
| --- | --- |
| cargo fmt --check | EXIT 0 |
| cargo test --offline | EXIT 0; 13/13 unit tests PASS; 0 doc tests |
| cargo clippy --offline --all-targets -- -D warnings | EXIT 0 |

Unit tests cover SHA-256 empty/short/one-million-byte vectors; nested HHError cleanup/data/JSON; numeric grammar; ID acceptance/rejection; active Send concurrency and replay; Native unknown-close fence; positive closure+handoff+seal transitions; DB seal failure; pre-Native failure; deletion/shutdown fences; bounded Send and tool receipts.

The six-field HHError is intentionally returned by value at this boundary; clippy::result_large_err is locally allowed with rationale in src/lib.rs to keep the entire structured error accessible. Other Clippy lints are checked with -D warnings.

## Exact scope and remaining integration

This is a working, independently tested Rust domain core, not a running Root server or evidence of complete TS-to-Rust replacement. There is not yet a Rust HTTP/TLS listener, SSE serialization/dispatch, SQLite catalog/dispatcher/journal, filesystem/asset handling, tool broker, native executable/Hub transport, or Native Session command loop. Therefore R03/R04 and R05/R08 are covered only at their bounded Root core transition layer; R01/R02/R06/R07/R09 and full process integration remain pending.

Calling a proof-bearing transition is reserved to a future adapter that actually verifies Native close or SQLite receipt. Unit tests exercise explicitly supplied transitions and do not establish real Native closure, durable persistence, historical parity, or G5/G6/cutover status. No G2/G3 Native verifier or private expected fixture was run or modified here.
