# G4 Root Rust — real flat Catalog SQLite owner slice

Date: 2026-11-24 (+07). Target worktree: D:/homegrowh_harness/.local/worktrees/root-rust-migration. Branch: rust-root/rust-backend-target. Start HEAD: cd414b3b2688504745a351319440041def02f8bc.

## Source and ownership

- Read the original pinned backend/src/backend/catalog.ts (352 lines), backend/src/root_backend.public.ts (R02 facade and routes 425-479), backend/src/root_api_wire.contract.ts, backend/tests/root-independent.test.mjs and workspace-root-split.test.mjs, plus migration knowledge.root.v1.md R01/R02.
- Work remains restricted to backend/rust/root-backend/**. G2/G3 evidence/fixtures/tests, TypeScript source and B002 remain untouched; no cutover or merge.
- The Root Catalog index is separate from the per-conversation EventJournal, SQLite Send seal, Native Session and Chat Workspace cross-owner repository index. Do not interpret this implementation as per-conversation SQLite Send persistence.

## Implementation

- src/catalog.rs: real Rust ownership of the original SQLite root index, table conversations(id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, database_file TEXT NOT NULL), with rollback PRAGMA journal_mode=DELETE, 5s busy timeout and actual filesystem directories. rusqlite with bundled SQLite, uuid v4 with OS RNG.
- Root path and catalog index must be absolute, with no parent traversal; the catalog index must reside within the canonical Root directory. Symlinked root, index, conversation directory or database_owner.json cannot be taken as authoritative. Unsafe/reserved Windows database filenames and pointer traversal are rejected.
- List queries authoritative SQLite ORDER BY rowid; checks every indexed owner and the optional database_owner.json pointer. Arbitrary unindexed directories are never adopted as owners.
- Create accepts optional explicit ID ([A-Za-z0-9][A-Za-z0-9_-]{0,159}) or "new"/omitted for a new UUID. Default title is exactly "Cuộc trò chuyện mới", default DB file is "conversation.db". The Catalog does not create a fake per-conversation event DB. Existing indexed/orphan directories conflict. On SQLite insertion failure, the created empty directory is rolled back, retaining independent cleanup cause if rollback also fails.
- Rename trims and validates title against 100 UTF-16 code units and NUL; conditional ifTitle must be exactly the original default title. SQLite UPDATE ... WHERE id=? AND title=? is the CAS owner. A stale conditional rename returns the latest SQLite title, never overwriting the user's manual choice.
- Startup tombstone recovery accepts only exact .flat-delete-{id}-{lowercase UUID} real directories. A missing SQLite index, missing schema, malformed metadata, failed PRAGMA integrity_check, invalid tombstone or both live/staged directories fails closed BEFORE physical delete. Indexed staged data is restored; only a committed deletion absent from the authoritative index allows staged data removal.
- src/catalog.rs implements the explicit RootOperations port for list/create/rename via Tokio spawn_blocking; active DB operations hold a lifecycle read guard through physical SQLite completion. Owner fence() prevents new operations and owner drain() waits in-flight work despite HTTP cancellation.
- src/transport.rs RootOperations requires lifecycle fence/drain. RootHttpServer.close() independently attempts listener join, owner drain, and SSE shutdown while preserving original and independent failures in six-field HHError. Drop fences new operations; explicit awaited close is the safe drain path.
- src/bin/hh-root-transport-g4.rs adds --database-root ABSOLUTE and --catalog-db ABSOLUTE opt-in flags, both mandatory together. It initializes Catalog and recovers staged deletes BEFORE binding TCP/TLS listener. Without these flags, legacy transport-only 503 remains unchanged. Unimplemented Native/Send/History/Image/Delete operations continue returning explicit 503; no false native closure or durable send seal.
- Cargo.toml/Cargo.lock: rusqlite v0.38 bundled SQLite, uuid v4; normal network Cargo resolution is allowed per user instruction.

## Observed validation

Working directory: backend/rust/root-backend.

| Command or verification | Result |
| --- | --- |
| cargo fmt --check | EXIT 0 |
| cargo test --quiet | EXIT 0, 58/58 tests PASS, 0 failed |
| cargo clippy --all-targets -- -D warnings | EXIT 0 |
| cargo build --bin hh-root-transport-g4 | EXIT 0 |

New tests cover: real SQLite schema and rollback journal, exact ID/default title, UUID, duplicate/orphan conflict, UTF-16 title validation, stale CAS with a second SQLite connection, durable reopening, rejecting malicious pointer and metadata, staging recovery restore vs committed delete, corruption/missing-index no-data-loss gates, rejecting escaped catalog paths, live HTTP create/list/rename/CAS/503 for delete, and owner shutdown fence/drain of outstanding work.

Independent Windows child-process smoke used only the compiled hh-root-transport-g4.exe and an isolated temporary Root index: round 1 PID 19948 port 62546 created ID rust-smoke-1 and renamed title to "Durable SQLite"; round 2 new process PID 43724 port 62549 read the same title from SQLite after restart and confirmed HTTP DELETE returns 503. Both owned test children were stopped; only their isolated smoke directory was removed. This is real cross-process SQLite durability evidence for Catalog, NOT Native/Send seal parity.

## Deferred / named gaps

- Delete route is intentionally UNAVAILABLE until real Root Native runtime fences, dispatcher flush, active Send checks, staged directory lifecycle and any cross-owner Chat Workspace ATTACH commit are composed. Only startup recovery of pre-existing staged deletion is implemented.
- Per-conversation SQLite history, EventJournal, ack/commit/checkpoint and seal_send, protocol projection, Native C++ IPC, runtime shutdown proofs, image storage, tool routing, Root config/protocol registry, rootJson Send fingerprint canonicalization and G5/G6 differential/cutover are NOT implemented or verified by this slice.
- Remaining tests include crash during each stage of creation/deletion, malicious Windows junction races, independent process concurrency under SQLite busy lock, TLS cross-process integration, and full compatibility through actual Host/Chat callers.
