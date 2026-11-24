# R006 independent MCP config C002 — strict parity FAIL, improvements verified
Exact original 49-case C001 cases and source/Rust/compare harness files copied byte-for-byte into this new directory; cases SHA256 7E2F93C8B54266CC3F260BE0979F19A80967B1891120A26F37449C489F34E765. Candidate mcp_config.rs SHA256 44DC720D5B25B642AA7885504A4D8D84321F5362A14D50B3EA1059D4B37E87F0; actual source mcp_store.ts SHA256 01D0F5393DAFB417F5988FBDF0D7BD910C5B573AE7E94DFB523E5801B9E37338. 11/11 pre/post pins unchanged. No candidate edits.
Actual source Bun module, actual Rust crate path dependency, offline locked build using previous independent target cache only. Source/build/Rust/compare/projection/projection-compare exits 0.
49 frozen cases: 42 PASS (also raw JSONL line exact), 6 FAIL, 1 NOT_RUN. Previously 33 PASS, 15 FAIL, 1 NOT_RUN (27 raw-line exact). All 48 executed before/after disk snapshots match exactly; all 49 initial snapshots match. All three earlier successful write byte divergences now match.
| Scope | PASS | FAIL | NOT_RUN |
|---|---:|---:|---:|
| create |23|1|0|
| read |12|4|0|
| write |5|1|1|
| catalog |2|0|0|
| total |42|6|1|
Remaining raw failures: http-invalid (actual URL diagnostic), read-invalid-toml (parser diagnostic), read-date (direct serde TOML datetime object differs), read-large-int (both reject i64 max now, message same; diagnostic data differs), read-directory and write-directory (OS error details). write-null cannot be represented by the typed TOML input; original harness marks NOT_RUN. No normalization or synthetic oracle.
Separate supplemental binary src/bin/projection.rs calls actual document_json(&read(frozen date fixture)), independently comparing with source raw read-date value. projection-comparison.json valueEqual and rawValueEqual true: {"date":"2026-01-01T01:02:03.000Z","mcpServers":{}}. Original direct serde raw comparison remains FAIL and is not overwritten.
Gaps unchanged: standalone validate_create/connect not part of frozen cases, forced cleanup faults/races not tested, no certification beyond cases. No physical process claim.
SHA256 source.raw.jsonl BF4A1A7584F10F667B9E8A93C1A25E0B61E2B6B39A8A63C388E3A9B2A57AFCF6; rust.raw.jsonl 5891B57E6542845E8F5DC16A29D1D9E975ABD3F7E5364F9D93CE5CBD26CE10DB; comparison.json 4193035B43966C34DE0B5FFC03ED7B85F28CD08C9172078080399168300B11BE; projection.raw.json 08E7528A8160A23669FCC69774E55C20EBEF1802DF1F249340543C4F572065E1.
No prior evidence file edited; reused isolated target cache only. No main target, commit, production data, Root private reads.

