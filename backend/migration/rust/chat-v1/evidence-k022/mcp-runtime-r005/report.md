# K022 R005 — MCP runtime implementation candidate

HEAD 6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4; branch rust-chat/knowledge-v1. No commit, no production cutover.
Frozen candidate pins 87/87; inputs 83/83 verified post-validation.
Prior evidence pins: {'hub-wire-repair-r001': 25, 'hub-channel-repair-r002': 11, 'executor-r003': 21, 'application-r004': 24}; total 81/81 verified.

## Actual command receipts

| Command/phase | Exit | Status | PASS | FAIL | IGNORED |
|---|---:|---|---:|---:|---:|
| fmt | 0 | PASS | — | — | — |
| check | 0 | PASS | — | — | — |
| test | 0 | PASS | 193 | 0 | 8 |
| native_mcp_peer | 0 | PASS | 1 | 0 | 0 |
| native_mcp_manager | 0 | PASS | 1 | 0 | 0 |
| fmt-final | 0 | PASS | — | — | — |
| check-final | 0 | PASS | — | — | — |
| physical-final | 0 | PASS | 3 | 0 | 0 |
| test-final | 0 | PASS | 194 | 0 | 9 |
| clippy-final | 0 | PASS | — | — | — |
| metadata-final | 101 | FAIL | — | — | — |
| metadata-windows | 0 | PASS | — | — | — |

Physical tests are opt-in, not counted as normal suite passes. Initial candidate logs and diagnostics retained. Final source includes additional ready-address, shutdown true/exit-zero, mutation cancellation and transport readiness fences. Actual installed Native hash unchanged wherever recorded.

Independent config: 33 PASS / 15 FAIL / 1 NOT_RUN, raw byte equality 27/49. Strict parity FAIL. Evidence: ../independent-mcp-config-c001/report.md; candidate config hash unchanged. Independent manager: 13 PASS / 7 FAIL, controlled peer only, actual source/target APIs; ../independent-mcp-manager-c001/report.md. No independent acceptance or certification for peer/runtime composition.

Cargo.lock counts {'registry': 181, 'local': 1}; metadata counts {'metadata-windows': {'registry': 159, 'local': 1}}. Local crate only in lock; this is not runtime closure certification.
Conservative source graph: 64 nodes, 340 edges, 1 cyclic SCC(s) including namespace traversal and module declaration edges. No invented DAG.

## Actual implementation

- Rust MCP config, manager, Native peer, workspace transport; real local registration; Send policy gate; Desktop list/create/connect; cleanup and pump explicit readiness.
- Physical workspace fixture, when PASS, establishes real Hub registration and test-producer delivery only. No Native terminal producer frontier or presentation persistence proof.
- External local Hub endpoint required; physical owned Hub launch and Root HTTP/SSE end-to-end NOT_RUN. Default production constructor unchanged.
- No scoped Rust polling introduced; Native reachable polling still SOURCE_BLOCKER.

Remaining defects, contract gaps and old independent failures: ../../migration-ledger-k022.md. No LOCKED/ACCEPTED or cutover claim.
