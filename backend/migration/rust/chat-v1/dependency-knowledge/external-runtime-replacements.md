# DEP-EXTERNAL — Node and third-party capability replacement
Baseline 6b47e41. dependency-closure-k008.json exact importers: 17 external specifiers, 14 node:* plus ajv/dist/2020.js, cbor-x, smol-toml. Static set not npm transitive count.
| Source | Proposed Rust | Required semantics |
|---|---|---|
| child_process, readline | tokio process/async IO bounded JSONL | actual child exit, private pipes, one-shot deadline, no try_wait loop |
| crypto | UUID v4 + SHA256 shared implementation | stable row IDs from exact UTF8 JSON tuple, lowercase digest |
| fs/fs/promises/path/os | std/tokio FS and OS watcher | lstat vs realpath, Windows reparse/casefold, wx/rename/fsync, no poll |
| http/stream/stream/promises/global fetch/URL | hyper/tokio HTTP/TLS, url | exact Host/auth/redirect/MIME, bounded SSE and body backpressure, no implicit retry |
| sqlite | rusqlite bundled | actual schema/journal/transaction, busy timeout0, no ATTACH Root |
| worker_threads | owned task/thread and mailbox | terminal cursor/persist/ACK, join actual close, no queue probe |
| node:url | std/path + url | exact normalized URL and entrypoint semantics |
| util | typed comparison | JS equality/fingerprint distinction, legacy Session helpers excluded |
| smol-toml | toml | preserve shape/defaults and comment-preserving writes if retained |
| ajv/dist/2020.js | Draft2020-12 validator or exact typed predicates | canonical MCP schemas, exact errors/format validation |
| cbor-x | shared reviewed Native codec | integer/byte/tag/framing semantics, no lossy conversion |
| Buffer/TextDecoder/JSON | bytes/serde_json | fatal vs replacement UTF8, caps, JS UTF16 and BigInt wire, insertion order |
| Date/Intl.Collator/timers | actual clock, compatible sort and event deadlines | stable timestamp semantics, numeric base locale directory sort, no synthetic time |
Root candidate f4c30b8b15cf60d3ed3b7027ff9a8ea438fd9e54 inspected Cargo.toml: tokio/hyper/hyper-util/http-body/bytes/tokio-rustls/rusqlite/uuid/base64/toml/url/serde_json arbitrary_precision,preserve_order. Candidate reuse, not installed Chat dependencies. No Node sidecar for ported Chat dependencies. Retained Native may launch configured tool_host; distinguish Chat backend no Node from entire tool ecosystem no Node. Source only.
