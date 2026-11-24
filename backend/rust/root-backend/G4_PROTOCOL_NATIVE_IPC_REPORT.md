# G4 Rust Root — Protocol projection and Native Message Hub IPC transport

Date: 2026-11-24 (Asia/Bangkok)
Worktree: `D:/homegrowh_harness/.local/worktrees/root-rust-migration`
Branch: `rust-root/rust-backend-target`, base HEAD `cd414b3b2688504745a351319440041def02f8bc`.

## Source contracts inspected (read-only)

- `lib/conversation-store/src/protocol_projection.shared_leaf.ts` — 12 logical actions, path selector DSL, predicate ambiguity rejection, native response and snapshot registry rules, stream delta classification.
- `lib/conversation-store/src/protocol_projection.contract.ts`, `persistence.ts`, `message_body.ts` — `projectEvent`, `isStreamingDelta`, `requireDurableEvent`, `canonicalizeEvent`, native response item normalization.
- `configs/model_protocol.json` and `lib/model_protocol/src/database/event_projection.json` — authoritative registry and relative rule paths; both SHA-256 matched the reference source worktree `root-g2-dependencies-c006` (registry `C4310AF8B02D747396398D95373FC7DF1947D57E5C19121C9209AD1673BAE9B5`, event rules `EC525725B2B9280045909876D0CBCA2044AF562CF55A79194D4B3D7460628FC0`).
- `lib/conversation-store/src/store_api.database.support_public.ts` (Session batch 657–779) — stream fragments write replay receipts but not canonical rows; all event and PTY rows commit in one transaction.
- `lib/session-runtime-v2/src/runtime/hub-transport.ts` (46–220, 230–379), `lib/session-runtime-v2/src/events.ts`, `lib/message_hub/executable/client_cli.public.cpp`, `lib/message_hub/src/wire_frame.shared_leaf.cpp` — Native Message Hub CLI protocol V1, startup ready, command/reply request ID correlation, frames/receipts, C++ binary codec.

## Implemented crate modules

**`src/protocol.rs`**: Read-only explicit absolute-path registry loader with selector/path/predicate validation, 12 logical actions, stream-delta rules, unique projection, native completed response/snapshot canonicalization, JSON object/string/number validation, tagged UInt64 BigInt support, JS-safe numeric boundaries and original TS-compatible session canonical field order. Nonmatching events are not invented into a canonical action; ambiguous rules produce configuration errors. No provider policy or Native authority is inferred from a projection.

**`src/event_store.rs`**: `PreparedDelivery.persist_event` enforces two receipt classes. Registry-classified provider/data streaming fragments insert immutable delivery receipts only; they do not create canonical event rows, advance source revision or become history. Duplicate identity with changed payload still fails. Stream entries carrying a canonical projection are rejected; unchanged true durable events and PTY batches remain one SQLite BEGIN IMMEDIATE / COMMIT. The boolean is a trusted internal Rust ingress property, not an HTTP client field.

**`src/recovery.rs`**: `impl DurableEventProjection for ProtocolRules` validates events using the source-backed registry, classifies streaming deltas and canonicalizes durable events after dispatcher-added `desktop_run_id`. Full journal recovery passes that decision through RAM staging into SQLite. On in-process retry after a successful SQLite commit but failed journal cleanup, the stage cache verifies an exact SHA-256 fingerprint of the committed Session chunks before allowing cleanup; a reused runId with changed content fails closed. Cross-process replay still verifies actual SQLite delivery receipts.

**`src/staging.rs`**: Completed Session cache now includes a fingerprint of every staged event, projection, disposition and terminal frame. This cache does not represent Native closure or Send seal proof.

**`src/native_ipc.rs`**: Actual Tokio process-owned Message Hub CLI transport. Binary V1 frame codec uses 4-byte little-endian length prefix (16 MiB maximum), header, five UTF-8 length-prefixed fields, signed timeout, workers, opaque CBOR payload, and recursively decoded six-field HHError. The process client uses child stdin/stdout/stderr pipes, bounded stderr tail, startup-ready deadline, a 1,024 pending-command ceiling, atomic request IDs, strict reply correlation, async framed read/write, fail-closed truncation/EOF and cleanup of pending waiters on failure or cancellation. Windows CREATE_NO_WINDOW is applied when spawning. Transport receipt and process exit are **never** treated as a verified Native Session close or Send completion. Opaque CBOR is not fabricated into a Native command.

**`Cargo.toml`**: Enabled Tokio `process` feature. **`src/lib.rs`** exports `protocol` and `native_ipc`. `tests/native_hub_protocol.rs` exercises public wire codec and real async pipes, including negative startup. In-module native IPC tests also exercise actual Node child process stdio handling; these are **transport fixtures**, not Native Session completion evidence.

## Windows verification (final serialized run)

From `backend/rust/root-backend`:

| Command | Result |
| --- | --- |
| `cargo fmt --check` | **EXIT 0** |
| `cargo test --quiet` | **EXIT 0**, 103 library tests + 1 Node journal fixture integration + 5 Native Hub protocol integration = **109 PASS** |
| `cargo clippy --all-targets -- -D warnings` | **EXIT 0**, no warnings |
| `cargo build --bin hh-root-transport-g4` | **EXIT 0**, Windows executable produced |

An earlier parallel Cargo invocation encountered MSVC LNK1104 trying to link a concurrently written test executable, not an application assertion failure. All final verification commands above were rerun serialized and passed. A staging test lint (`cloned_ref_to_slice_refs`) was corrected before the final Clippy check.

### SHA-256 (after the final successful run)

| Artifact | SHA-256 |
| --- | --- |
| `src/protocol.rs` | `195C6A1D9B53EEE7CB8CB27A116C249960ED1659D87427F402BDE8C05139716B` |
| `src/native_ipc.rs` | `30351CC98AE47FEE36B132D96E1BEBDD477ADE5A4453635314D592B840C183E3` |
| `src/recovery.rs` | `A8CCB78F8166B2EC4A7E1D350E8BB8A1A1ED97232A328C6F6887204B6068885A` |
| `src/staging.rs` | `3D4A31BD6DFFECAA9C753DBB51B8F3D878DAD1FAED969D037DBC74C04845C490` |
| `src/event_store.rs` | `1CB27B3E02BA90106B8B5AF54292382D7D4A45715244CD948B08C370C2B57562` |
| `src/lib.rs` | `D2AD64A4F70F2B268FE550FDF870376A4E10D9006283BBFEF2AC22FA5FE9C1DC` |
| `Cargo.toml` | `5DE0DE1B88985F227EE364A4BE3239F54818EA77A0369767451435C9738982F6` |
| `Cargo.lock` | `FEB244B24B5F7D5B4015BB9786C98C87834F749BCF796A0D609EDDADBB51BBCE` |
| `tests/native_hub_protocol.rs` | `1D5268975EA6EF83C75D72D4140777A5F860559CDC9770B517EC02A75DF61EA0` |
| `target/debug/hh-root-transport-g4.exe` | `E8F073ED2066E5497D5042268DCCC2001B5F30B3AB4FDDCD1905457492F132F8` |

## Deferred; NOT production cutover

1. The Rust Hub process adapter currently transports opaque CBOR but does not implement the complete Session command/event CBOR schema, Root-owned Native Session registration or EventPort/ToolPort authority. Testing with a Node child verifies OS stdio and protocol correlation, **not actual C++ Native Session creation or shutdown**.
2. No RootCore Native close proof, dispatcher checkpoint/flush ACK receipt, `seal_send` write permission, or definitive Send completion is introduced. `send_finalization_receipts` remain empty on this slice's writes.
3. Full JavaScript `jsonText` parity for cycles, aliases, floating point/undefined and typed values, full legacy journal graph reconstruction, all RuntimeEvent error-envelope variants and G5 differential verification remain incomplete. Valid unsupported portable journals continue to be preserved for manual recovery.
4. Original production HTTP routes requiring Native Session or additional owners remain unavailable/503. The compiled executable remains partial; full G4, G5, G6 and deployment are **not claimed complete**.

No original TypeScript, C++ Native production, G2/G3 frozen verifier, reproducer, or deployment file was modified. No Git reset/clean was run; Rust work remains within the untracked crate, and the old migration artifacts remain preserved.
