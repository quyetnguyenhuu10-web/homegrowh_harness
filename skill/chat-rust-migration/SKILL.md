---
name: chat-rust-migration
description: Independent Desktop Chat backend Rust migration; read before any Chat port or verification.
---

# Chat migration — mandatory policy

Read AGENTS.md, CONTRACT.md, docs/ENGINEERING_RULES.md, docs/ERROR_SCHEMA.md, skill/public-contract-migration/SKILL.md and skill/implention/SKILL.md, then `backend/migration/rust/chat-v1/HANDOFF.md` and active K010 maps. Reconcile actual HEAD/status/fingerprints before edits. Work in the Chat migration worktree only; never reset/overwrite sibling repairs or modify Root/production.

Absolute independence: all Chat internal implementation and build under `package/chat-workspace/`; Root code is forbidden even as a template. No shared Root crate/primitive, Root private state, TS/Node business fallback, external internal path dependencies or Root build prerequisite. Rust std and third-party Cargo allowed. Keep only canonical public schemas/data and external HTTP/SSE or Native IPC contracts. Native owns OS lock/tool execution and real receipts. Chat owns Chat logic. No fake ACK/completion, no duplicate owner, no polling (including hidden Cargo/Native paths and test synchronization). Waker-driven I/O, actual OS readiness, one-shot deadline, and finite contract-authorized I/O failure retry are not business-state polling.

For each Public, preserve independent knowledge record; verify original source pins and actual used symbols, classify PORT_INTERNAL/KEEP_EXTERNAL_PROTOCOL/KEEP_NATIVE_AUTHORITY/KEEP_CANONICAL_DATA/REMOVE/UNKNOWN, derive real DAG, honor G0–G6 and independent verifiers. Do not reopen frozen passing gates without impact, nor silently skip blocked gates. Implement actual Rust after gate permits. Validate true cancellation, concurrency, original error/receipt semantics and isolated build with no Root/TS SDK. A green unit suite is not migration acceptance. When a Public is accepted, update HANDOFF and retain fingerprinted verdict/oracle/evidence; then remove obsolete temporary migration instructions for that accepted part only. Never delete unfinished dossiers or source needed by other consumers.
