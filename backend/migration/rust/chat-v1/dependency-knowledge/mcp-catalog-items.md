# Internal dependency Public — mcpItems
Base: `6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4`. Source-only; all tests NOT RUN. SHA-256 full files; relevant source ranges below.
## Source lock
- `lib/mcp-workspace/src/mcp_store.ts` — 115–120 — `01D0F5393DAFB417F5988FBDF0D7BD910C5B573AE7E94DFB523E5801B9E37338`
- `lib/mcp-workspace/src/mcp.types.contract.ts` — 3–13 — `1C02013AE96B19F0FA60E4E2E9F89C379C43BDF269436E39484D789AD6F89C4F`
- `lib/mcp-workspace/src/mcp.public.ts` — 25–48,103 — `FBA9679F339D17EF9A31395D005241DD560566710EE2C4EBD2087558F6C30091`
- `lib/mcp-workspace/tests/direct.test.ts` — 24–69 — `639D2FE6702F259983B29994983A96222F3A2F991845A3B13CE789F83BADB1BB`
- `backend/tests/mcp-runtime.test.ts` — 70–92 — `7C6F107C2E7A2E7AA1A39F574660A918115BDF732A00DBAF02DA78F918143693`
## Exact contract
mcpItems(document:McpDocument,connected:ReadonlySet<string>):McpServer[]. Pure own Object.entries(mcpServers) projection in JS object enumeration order (integer-like keys before other insertion-ordered keys); each {id,name:entry.name if string else id,description:entry.description if string else "",connected:connected.has(id)}. Does not read entry.connected saved preference, expose command/env/url/headers, native generation or unknown fields, filter/sort IDs or call Native. Used by manager snapshot with revision separately. Connected Set may contain unconfigured IDs; those not in config omitted. No validation or error wrapper; typed internal inputs assumed. No resource/async/race within synchronous projection, caller owns snapshot and set. 
## ZERO POLLING / Rust
No loops beyond finite configured entries mapping. Keep actual state set independent of disk choice; no periodic native list or inference from presence. Preserve deterministic order or document explicit ordering change; avoid TOML map alphabetization silently changing catalog order. No new state owner.
## Tests (NOT RUN)
direct.test.ts 24–41 newly created disconnected, after actual peer response connected;43–55 generation event projection;57–69 saved connected choice but no actual success remains false. Native integration 70–92 declared. Add unknown IDs/metadata fallback, persisted vs live state mismatch, no secret fields, integer key order, snapshot isolation. No tests executed.
