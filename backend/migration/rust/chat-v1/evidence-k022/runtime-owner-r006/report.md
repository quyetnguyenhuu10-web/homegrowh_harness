# K022 R006 — Native runtime ownership candidate

HEAD 6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4; branch rust-chat/knowledge-v1; no commit or production cutover.
Post-validation frozen pins: 90/90 target; 94/94 inputs. Prior evidence manifest verification: {'hub-wire-repair-r001': 25, 'hub-channel-repair-r002': 11, 'executor-r003': 21, 'application-r004': 24, 'mcp-runtime-r005': 35}.

## Actual receipts

| Phase | Exit | Status | PASS | FAIL | IGNORED |
|---|---:|---|---:|---:|---:|
| fmt-initial | 0 | PASS | — | — | — |
| check-initial | 0 | PASS | — | — | — |
| fmt-final | 0 | PASS | — | — | — |
| check-final | 0 | PASS | — | — | — |
| physical | 0 | PASS | 5 | 0 | 0 |
| test-final | 0 | PASS | 202 | 0 | 12 |
| clippy-final | 0 | PASS | — | — | — |
| root-physical | 0 | PASS | 1 | 0 | 0 |
| fmt-post-root | 0 | PASS | — | — | — |
| check-post-root | 0 | PASS | — | — | — |
| metadata-final | 101 | FAIL | — | — | — |
| metadata-windows | 0 | PASS | — | — | — |

Physical Native and Root tests are separately opt-in, not included as normal-suite passes. Root public API fixture uses existing built artifact and isolated database. Even on success, no provider Send, Native Session, real sandbox tool or durable SSE event proof.

Native SHA256 cc2dc68b79e4c6ee222ffdbe100c5792bc1bfdceddcdecde84753dff7a9c21d2; Root artifact SHA256 eb1fa7dadac715a7fded57fad6344c116796958c4efedcbb0bc6bbba7d4717bf.

Independent config C002: 42 raw-exact PASS / 6 FAIL / 1 NOT_RUN; all 48 executed filesystem snapshots exact. Original read-date direct serde remains FAIL; supplemental actual document_json projection exact. C001 and manager raw failures retained.

Cargo.lock: {'registry': 181, 'local': 1}; metadata: {'metadata-windows': {'registry': 159, 'local': 1}}. Conservative graph: 65 nodes, 347 edges, 1 cyclic SCC(s), not runtime closure proof.

Remaining gaps and implementation delta: ../../migration-ledger-k022-r006.md. G5 NOT_ACCEPTED, G6 full integration NOT_RUN, reachable Native polling/frontier SOURCE_BLOCKER.
