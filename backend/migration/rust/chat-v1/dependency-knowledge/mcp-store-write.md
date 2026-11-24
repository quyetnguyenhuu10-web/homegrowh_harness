# Internal dependency Public — writeMcpConfig
Base: `6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4`. Source-only; all tests NOT RUN. SHA-256 full files; relevant source ranges below.
## Source lock
- `lib/mcp-workspace/src/mcp_store.ts` — 39–54 — `01D0F5393DAFB417F5988FBDF0D7BD910C5B573AE7E94DFB523E5801B9E37338`
- `lib/mcp-workspace/src/mcp_store.contract.ts` — 1–5 — `D91BCE28034CE82A1378420AABE252360CCCFBA19820BE5CB07D300549F31DF7`
- `lib/mcp-workspace/src/mcp.public.ts` — 66–78,104–112 — `FBA9679F339D17EF9A31395D005241DD560566710EE2C4EBD2087558F6C30091`
- `lib/mcp-workspace/src/error.shared_leaf.ts` — 13–48 — `7815E6507FA2DE5CF3469B03AA5FCA76EFB5B11704C6E8111D629596318EE500`
- `lib/mcp-workspace/tests/direct.test.ts` — 24–41,83–105,147–157 — `639D2FE6702F259983B29994983A96222F3A2F991845A3B13CE789F83BADB1BB`
- `backend/tests/mcp-runtime.test.ts` — 70–92 — `7C6F107C2E7A2E7AA1A39F574660A918115BDF732A00DBAF02DA78F918143693`
## Contract, transitions and errors
writeMcpConfig(path:string,document:McpDocument):Promise<void>, internal export used by manager create/connect after explicit read/validation and confirmed Native state for connect. Caller owns document, path Chat-local. smol-toml stringify entire record, mkdir parent recursive, generate sibling .mcp-UUID.tmp, exclusive wx UTF8 write, rename temp -> target. Success returns void; no process/network side effect, no read-back. On any failure normalize original desktop_mcp/write_config with path; unlink temp, ENOENT ignored, other cleanup error aggregate mcpError write_config "MCP write and temporary-file cleanup failed", causes [original, normalized cleanup_config data temp path]. Otherwise throw original. Local error helper forwards structured errors identity. Source does not validate document here or fsync file/directory; rename atomic visibility on same FS subject to platform, not durable transaction. No lock between manager instances, no lost-update protection. Native connect rollback handled by caller (one disconnect if new connection); this function doesn't forge rollback or mutate connected status.
## ZERO POLLING and Rust
No loops/timers except filesystem internals. Rust preserve TOML values, temp exclusive + rename and cleanup with original OS codes and nested errors; consider fsync/durable commit/Windows replacement as explicit stronger guarantee; no retry/periodic scan. Serialize manager access, coordinate cross-process lock only if contract approved. Keep actual Native connection owner; no fake commit receipt.
## Tests (NOT RUN)
direct.test.ts 24–41 saved false/true/false, 83–105 tunnel fields/no inferred URL, 147–157 failed rename path after actual simulated peer connect -> rollback; backend mcp-runtime.test.ts 70–92 integration declared. Additional atomic visibility, temp collision/failure cleanup, stringify failure, original error + cleanup cause, permission/locked target, no partial target and concurrent write ordering. No tests executed.
