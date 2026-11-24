# G4 Root Rust — live Windows HTTP/TLS/SSE listener slice

Date: 2026-11-24 (Asia/Bangkok). Target branch rust-root/rust-backend-target; baseline worktree HEAD cd414b3b2688504745a351319440041def02f8bc.

## Scope and decisions

- Continued existing src/http.rs, src/sse.rs and RootCore; no G2/G3 reopening, frozen expected changes, original TS/B002 modifications, fake Native/SQLite receipts, Node runtime, or cutover.
- Pinned source references: original backend/src/root_http.ts, root_event_stream.ts, root_api_wire.contract.ts; CONTRACT.md, AGENTS.md, docs/ENGINEERING_RULES.md, docs/ERROR_SCHEMA.md and prior G4/Gatekeeper evidence.
- User explicitly clarified that offline-only builds were NOT required. Initial offline cache restrictions were removed. Selected real Hyper 1 HTTP/1.1 + Tokio + rustls TLS 1.2/1.3 and downloaded dependencies with normal Cargo. Replaced the temporary httparse-only choice.

## New/modified owner files

- Cargo.toml/Cargo.lock: Hyper, hyper-util, Tokio, rustls, request body and SSE streaming dependencies, rustls-pemfile and test-only rcgen.
- src/lib.rs: exports transport.
- src/transport.rs: real bound TCP listener (Windows supported), HTTP/1.1 request service, socket-local/remote address based authentication, actual chunked and 16 MiB UTF-8 JSON request handling, body total-timeout and header read timeout, TLS handshake timeout and explicit TLS 1.2/1.3 only, authenticated SSE subscription/reconnect, live event publish, watcher wakeup, heartbeat and cleanup, bounded 128 concurrent TCP connections. Exact Root operation ports are opt-in; absent ports return six-field 503, not simulated business success.
- src/sse.rs: asynchronous per-subscriber pending-frame and ordered acknowledgement API for Hyper's streaming body without holding Root event mutex across await; preserving existing cursor/eviction/fail-close semantics.
- src/bin/hh-root-transport-g4.rs: real Windows .exe for scoped transport verification, with CLI --host, --port, --token, --tls-cert, --tls-key (PKCS#8 PEM); explicit banner warns that business operation owners are not installed. Graceful Ctrl+C closes the listener. This is NOT a production Root backend executable or cutover.

## Ownership, failure, and cleanup

- RootHttpServer owns TCP listener, TLS config, connection task tree, immutable auth policy, shared SSE state, watch signals, and a diagnostic buffer for transport errors. Dropping the server aborts only owned connection tasks; close() requests shutdown, joins tasks and fences SSE publication. Socket and subscription guards release owned resources.
- RootOperations is an explicit Root-owned business operation port. This slice does not use a mock persistence or native implementation to pretend functional routes work. Image raw-byte routes, DB export, and JSON routes without an owner return a structured 503.
- TLS remotely reachable host requires a configured token AND an actual TLS identity; missing/invalid identity cannot silently fall back to plaintext. Rustls accepts TLS 1.2 and 1.3. Tokenless loopback retains the pinned source IPv6 Host mismatch as an acknowledged limitation.
- Header checks occur before body reading. Early rejection closes the connection to avoid reusing unread bytes. The HTTP library handles transfer framing; ambiguous CL+TE is rejected. JSON body is bounded by actual streamed bytes and total elapsed deadline. SSE last-event-id is validated and subscription capacity reserved before headers.
- Hyper SSE event bytes are owned by the streaming body. A frame is acknowledged once Hyper next polls the body, not at Socket/TLS kernel delivery; disconnect/replay still uses the original cursor and payload. Gap/failed write closes the stream, not a second HTTP error after 200.
- Error contract uses six-field HHError. TLS/socket failures that are surfaced through connection tasks enter a bounded diagnostic queue; this is not complete durable error history and must not be confused with Root persistence.

## Observed command evidence

Working directory: backend/rust/root-backend

| Check | Observed result |
| --- | --- |
| cargo fmt --check | EXIT 0 |
| cargo test --quiet | EXIT 0; 46/46 tests PASS |
| cargo clippy --all-targets -- -D warnings | EXIT 0 |
| cargo build --bin hh-root-transport-g4 | EXIT 0; target/debug/hh-root-transport-g4.exe size 5,134,848 bytes |

New tests run over actual loopback sockets: auth before route/body, spoofed Host/Origin rejection, 404/415/413/400/503, HTTP chunked, live SSE event and reconnect, invalid cursor 409 before event stream headers, disconnect/shutdown subscription cleanup. Real self-signed TLS setup validates TLS 1.2 AND 1.3 positive authenticated HTTP and denies plaintext request on TLS port. Includes an SSE async acknowledgement test.

Independent child-process smoke: started ONLY target/debug/hh-root-transport-g4.exe with --host 127.0.0.1 --port 0, observed listener port 65284 and PID 54036, curl GET /v1/conversations returned actual HTTP 503 and six-field HHError unavailable, then stopped only that owned test PID. Smoke stdout/stderr in target/g4-smoke-stdout.txt and target/g4-smoke-stderr.txt. The smoke does NOT prove business operations.

## Remaining before production migration

- A fully operational Root executable must compose a real Root config/catalog, SQLite persistence/journal, native Session/Hub IPC, authentication secrets, image storage, tool result correlation, control/input, and real Send lifecycle with verified terminal proofs; this transport-only binary deliberately does not.
- Additional verification: external TLS1.0/1.1 negative handshake, raw malformed/framing adversarial clients, TLS certificate rotation/config loader, HTTP slow-client/cancel stress, SSE long-running concurrency/replay-gap stress, and compatibility with original REST/SSE clients under G5 differential.
- JavaScript rootJson Send fingerprint canonicalization is still unimplemented. G2/G3 historical residuals and G5/G6 integration/cutover remain NOT COMPLETE. No merger or deployment occurred.
