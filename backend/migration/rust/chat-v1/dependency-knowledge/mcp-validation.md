# Internal dependency Public — validateLocal
Base: `6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4`. Source-only; all tests NOT RUN. SHA-256 full files; relevant source ranges below.
## Source lock
- `lib/mcp-workspace/src/validation.ts` — 1–13 — `DEEE6B09B504773FF15F682867CA4C8B32C016B00CA9181F812656A0105AB4A4`
- `lib/mcp-workspace/src/validation.schemas.json` — 1–195 — `BE4854CDFD776DB28EE137CA33F5368E96CD95EF3E42CCBAF8B368D0DC071CF1`
- `lib/mcp-workspace/src/mcp.public.ts` — 17–24,58,105 — `FBA9679F339D17EF9A31395D005241DD560566710EE2C4EBD2087558F6C30091`
- `lib/mcp-workspace/package.json` — 20–23 — `D6D918F19738BA675BE07EE8DF0AB47EF83F1ECB6984ABE1999D7EA44FE38D81`
- `lib/mcp-workspace/src/error.shared_leaf.ts` — 13–15 — `7815E6507FA2DE5CF3469B03AA5FCA76EFB5B11704C6E8111D629596318EE500`
- `lib/mcp-workspace/tests/direct.test.ts` — 71–81 — `639D2FE6702F259983B29994983A96222F3A2F991845A3B13CE789F83BADB1BB`
- `lib/mcp-workspace/tests/mcp-contract.test.ts` — 6–47 — `A1D4C3E95FE81F37ECBE84893CDAF5FE07DE27568165C20EE92EDC495B8C79E0`
## Contract and export usage
validateLocal(name:string,input:unknown):void; internal export only, used by manager open/create/connect. AJV2020 allErrors:true strict:false, compile every JSON schema once on module load to map. Unknown name or failed validator throws mcpError(name,"Invalid local MCP input",[{errors:validate?.errors mapped shallow copy and params copy or []}]); no data mutation/default/coercion configured. Valid returns void. No Plugin Loader/manifest dependency. All schemas additionalProperties:false at root and nested create server/connection; env arbitrary keys string values at schema layer (createMcpEntry further validates names/NUL). 
Schemas exact:
- open required path,endpoint,executable each string minLength1 pattern non-whitespace; optional hubExecutable same; arguments array strings. Manager projects fields first, so extra original options ignored; callbacks validated separately.
- create required server with name (nonblank length1..120 JSON schema Unicode codepoints), description string, authentication const none, protocolVersion enum 2025-11-25/2026-07-28, connection oneOf: server_url kind and nonblank url; tunnel kind, tunnelId regex ^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$, endpointUrlTemplate regex ^https://[^\s]+$; stdio kind, nonblank command, args string array, optional nonblank cwd, env string-valued object. No unknown fields.
- connect required mcpId nonblank string and connected boolean; no max length at this stage.
- list/restore/close empty object schema compiled but manager methods don't invoke validateLocal for them. Workspace service validates outer args separately.
Schema handles structure only; createMcpEntry handles semantics and Native validates transport config independently. Source uses AJV error shape (instancePath,schemaPath,keyword,params,message etc), retain actual diagnostic details; Rust schema validator may differ, no fabricated AJV error text; explicit compatibility decision needed for error payload.
## ZERO POLLING / Rust
Synchronous finite schema compilation/validation, no polling/FS/network. Rust typed serde deny_unknown_fields + schema validation or equivalent all-error collection, preserve exact union/nonblank constraints, AJV Unicode lengths, no default/coercion. Keep checked errors, no extra policy inferred from Native. No fake success or fallback.
## Tests (NOT RUN)
direct.test.ts 71–81 invalid name/connect rejected before file mutation or native request. mcp-contract.test.ts 6–47 neutral desktop wire validation (distinct owner), createMcpEntry semantic constraints. Add every schema required/extra field, invalid oneOf/Unicode length, env vs semantic boundary, unknown op errors array, list/close compiled but unused, exact diagnostics mapping. No test run.
