# Internal dependency Public — readMcpConfig
Base: `6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4`. Source-only; all tests NOT RUN. SHA-256 full files; relevant source ranges below.
## Source lock
- `lib/mcp-workspace/src/mcp_store.ts` — 1–38 — `01D0F5393DAFB417F5988FBDF0D7BD910C5B573AE7E94DFB523E5801B9E37338`
- `lib/mcp-workspace/src/mcp_store.contract.ts` — 1–5 — `D91BCE28034CE82A1378420AABE252360CCCFBA19820BE5CB07D300549F31DF7`
- `lib/mcp-workspace/src/mcp.public.ts` — 26,59–61,103,106 — `FBA9679F339D17EF9A31395D005241DD560566710EE2C4EBD2087558F6C30091`
- `lib/mcp-workspace/src/error.shared_leaf.ts` — 13–48 — `7815E6507FA2DE5CF3469B03AA5FCA76EFB5B11704C6E8111D629596318EE500`
- `lib/mcp-workspace/tests/direct.test.ts` — 57–81,147–157 — `639D2FE6702F259983B29994983A96222F3A2F991845A3B13CE789F83BADB1BB`
- `lib/mcp-client/src/connection.public.cpp` — 797–961 — `025AE169D859BD1B8A6F42D33E14C9B2E104F3E1819259614457883E1F106E28`
## Contract and caller map
readMcpConfig(path:string):Promise<McpDocument> exported by mcp_store.ts, not package root. Manager calls on open, list, create, connect; explicit read only. McpDocument Record<string,unknown> plus mcpServers map id -> record. fs/promises read UTF8, smol-toml parse, record helper non-null non-array object. Read ENOENT returns {mcpServers:{}} without creating file; all other failures normalize desktop_mcp/read_config with path. Parse document, entries=document.mcpServers??{} (null/undefined absent); require object, for each own entry id nonempty <=160 JS string units, entry object, optional connected boolean/name string/description string. Invalid table -> mcpError read_config "mcpServers must be a TOML table" [{path}], invalid entry -> "Invalid MCP entry or connection choice" [{path,server_id}]. Builds ordinary map with Object.defineProperty own enumerable writable keys (safe for __proto__ data), retains complete raw entry and other top-level fields by spread. Does not validate command/url/protocol or require connected/name; Native parser independent on connect. Parse error normalize original causes; structured HHError forwarded by identity by local normalizer.
## Lifecycle/races/cleanup
No mutable shared state, process or resource beyond readFile. Read snapshot may race external edit/replace; not transaction with write or Native state; no file lock, missing config is empty not automatic recovery of corrupted data. Stored connected is requested startup preference, not actual live status. Unknown TOML types and keys retain semantic values; comments/format not guaranteed. 
## ZERO POLLING / Rust
No timer, finite entries iteration. Explicit caller read only; no watcher/poll. Rust TOML parser preserving all unknown values incl dates/numeric types and opaque tables, distinguish not-found vs OS errors, match optional fields and JS length semantics where needed, no narrowing legacy entries before Native. Keep Native parser as connection authority. 
## Tests (NOT RUN)
direct.test.ts 57–69 saved preferences and unknown note retained, 71–81 no disk creation on invalid create, 147–157 write failure path; indirect tests use manager. Add absent/invalid TOML, non-table, malformed entries/types/id boundaries, __proto__/constructor keys, unknown nested TOML values, OS permission error and concurrent replace. No runtime proof.
