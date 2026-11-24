# G4 Root Rust — HTTP wire-contract implementation

Date: 2026-11-24 (+07). Target branch rust-root/rust-backend-target, initial HEAD cd414b3b2688504745a351319440041def02f8bc.

## Source and boundaries

- Inspected the preexisting Rust crate and ran unchanged baseline fmt, 13/13 tests and clippy (all exit 0).
- Read AGENTS.md, CONTRACT.md, docs/ENGINEERING_RULES.md, docs/ERROR_SCHEMA.md, migration knowledge v1/v3/v4, source DAG, Native/storage research, ownership decision and corrected G4-go report.
- Original reference: backend/src/root_http.ts lines 37–196 and backend/src/root_api_wire.contract.ts lines 1–17 in the pinned source G2 verification worktree. Checked Root facade for operation boundary.
- Only files inside backend/rust/root-backend were changed. No G2/G3 verifier, source TypeScript, B002, original Native, caller or persistent data changed.

## Files, behavior and ownership

- Cargo.toml/Cargo.lock: offline-available serde_json 1.0.154 with arbitrary_precision. The unavailable offline preserve_order transitive dependency was not introduced.
- src/lib.rs: exports http module.
- src/http.rs: validated listener configuration, optional token and remote TLS requirement; lowercase 64-hex Bearer; constant-time comparison of SHA-256 digests. Tokenless access requires literal loopback socket endpoints, exact Host and absent authorization/origin/referer/sec-fetch-site. Duplicated security headers reject closed.
- Preflight authenticates before route lookup and body processing. Exact static and dynamic Root route classification preserves path regex distinction from the stricter authoritative Catalog ID validator. Unsupported and legacy routes remain absent; no query aliasing.
- JSON POST content type, 16 MiB declared/actual stream limit, strict UTF-8 and JSON syntax checks. Separate raw-image media policy. JSON Result envelope, nested six-field HHError, 200/202 success and documented 4xx/5xx mapping, no-store/nosniff/content-length/challenge response headers.
- The pinned TypeScript tokenless IPv6 Host-spelling defect remains explicitly documented, not portrayed as correct standard IPv6 compatibility.
- The owned request-body buffer and immutable token digest are Rust resources. This implementation does not own or open a socket, TLS connection, SQLite database, Native runtime or SSE subscription. No Node/TS sidecar, fake Native completion, fake SQLite seal or dummy response from production operations.
- The parsed serde_json Value does not reproduce JavaScript object key ordering and its serialization is NOT the canonical rootJson input fingerprint. The received UTF-8 is separately retained; neither one is claimed as a ready Send fingerprint. RootCore still requires the exact validated JS-compatible serialization from a later adapter.

## Validation evidence

Working directory: backend/rust/root-backend

| Command | Observed result |
| --- | --- |
| cargo fmt --check | EXIT 0 |
| cargo test --offline | EXIT 0, 22/22 tests PASS (13 original, 9 HTTP) |
| cargo clippy --offline --all-targets -- -D warnings | EXIT 0 |

HTTP tests cover listener policy, bearer token, duplicate headers, spoofing, IPv6 source limitation, exact routes and absence of legacy routes, media/size, streaming strict UTF-8/JSON and number precision, nested six-field result/error and HTTP status mapping.

## Deferred work

This is a real Rust HTTP policy/wire-contract implementation, not a running server. A future listener must own actual TCP/TLS (TLS >= 1.2) and HTTP framing, response lifecycle, streaming, content-length agreement, and cleanup. Next owned slice: SSE replay/cursor/backpressure or the real Rust transport accept loop composed with explicit operation ports. Root Catalog/SQLite, Native tool IPC, asset operations, Send rootJson canonicalization, native closure authority, G5 differential, G6 integration and production cutover are NOT COMPLETE.
