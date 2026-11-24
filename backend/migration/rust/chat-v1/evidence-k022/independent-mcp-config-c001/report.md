# Independent MCP config C001 — FAIL (strict parity)
Scope only worker-1 mcp_config.rs. 49 concrete source-derived cases frozen before candidate read; cases SHA256 7E2F93C8B54266CC3F260BE0979F19A80967B1891120A26F37449C489F34E765.
Candidate SHA256 2376C54973EF39BB7CF7E36A49CD3699A889114B46BD42A489FED6318C6716C2. Source mcp_store.ts SHA256 01D0F5393DAFB417F5988FBDF0D7BD910C5B573AE7E94DFB523E5801B9E37338. All 8 pre/post pins unchanged.
Actual Bun 1.3.14 Windows x64 importing source module, smol-toml 1.9.1 from installed node_modules. Actual hh-chat-backend crate path dependency built offline in target-independent; all common dependency name/version pairs match main lock (main-only dev packages absent).
Commands: source.ts (NODE_PATH installed dependency directory), cargo build --offline --manifest-path Cargo.toml (CARGO_TARGET_DIR evidence/target-independent), actual executable then compare.ts. Successful source/build/Rust/compare exits 0. Initial import path setup attempt exit 1, corrected before source execution; initial attempt to execute before build complete exited 3, no Rust execution in that attempt.
Raw records include exact errors and before/after tree snapshots (file bytes as arrays, directory names sorted consistently); same isolated fixture relative paths reused with initial state recreated; write success returns unit/null observation; original raw lines retained. No error field filtering, path replacement, TOML normalization or synthetic oracle. Exact JSON value comparison ignores object member order by definition; byte-exact JSONL record equality separately measured. Date comparison is observed serialized public API projection, not internal equivalence proof. No claim that parser-specific or OS-specific messages should be fabricated.
| Scope | Cases | Exact value + disk pass | Fail | Not run |
|---|---:|---:|---:|---:|
| create |24|17|7|0|
| read |16|12|4|0|
| write |7|2|4|1|
| items |2|2|0|0|
| Total |49|33|15|1|
Strict raw JSONL record equality 27/49; 6 additional value+disk passes differ only member order. 49 before snapshots match; 45/48 executed after snapshots match (three executed byte mismatches). No temp file remains after directory rename failure.
Failures:
- create: stdio-empty-command, stdio-auth, http-invalid, http-unsupported-version, tunnel-dot, tunnel-http, tunnel-long. Schema prevalidation adds diagnostics compared with original direct create API, invalid URL runtime error differs.
- read: read-invalid-toml (parser diagnostic); read-date (source ISO date string vs Rust serialized TOML datetime object); read-large-int (source rejects unrepresentable integer, Rust accepts exact i64 max); read-directory (OS diagnostic).
- write: write-replace, write-multi, write-quote produce different TOML file bytes despite success; write-directory both fail and leave same disk tree but raw errors differ.
- write-null NOT_RUN on Rust: source writes empty entry by omitting null field; Rust typed TOML input cannot represent JSON null. No candidate call or invented candidate error.
Gaps: standalone validate_create/validate_connect not independently frozen/tested, combined schema+create path not separately matched to validateLocal; forced unlink errors, races, actual permissions, arbitrary malformed inputs, other TOML number/date variants not exercised. No full equivalence certification.
Raw SHA256 source.raw.jsonl 0E2FD0BD06C3A47FBD1132265968A75BE23444B2D2B53F09E3199F632745C0CD; rust.raw.jsonl EA40C0DB5F759433851EF36F9F18DB000E637DFB5451DFFB9B802478A544EBFC; comparison.json D272C19D51892904651B8E8F4F0DF643DD2CDE66FD5E53098E59F14C08537662; independent Cargo.lock AA9635F54A4C91267DCFE03AE9056F66543A733709A12332C27A162A8B26C181.
No candidate edits, no commit, no main target, no production data.

