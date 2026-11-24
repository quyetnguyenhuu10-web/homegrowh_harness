# K020 — Presentation / Display / Tool Status implementation-first batch

K010 architecture authority, K018 sequencing authority. Source revision 6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4. K019 registry immutable. Before implementation all 44 target and 33 source pins matched.

Implemented four Chat-local Rust owners: tool_status_parser (canonical Tool Status DSL, expressions/selectors, normalization and event parsing); tool_presentation_dispatcher (correlation, stable row IDs, genuine terminal frame/receipt/ACK, lifecycle and restore); display_projection (durable event projection, retry, summary, images/files, terminal history); presentation (actual RootEndpointClient adapter, byte-framed SSE, cursor, native event and EOF distinction, Notify barrier, controls, close). Canonical tool_status.json copied exactly. Direct third-party additions base64 and sha2, no Root implementation or TS fallback.

K019 C001 raw 24/40 FAIL retained. Four mixed-separator path DTO cases, duplicate-active error data grouping, unsupported-effort error data repaired in Chat Rust. Two new repair tests plus strengthened validation assertion; independent delta remains NOT_ACCEPTED. All 14 side-effect observations and all 15 settings representations matched in original report; remaining ten raw diagnostic/cause differences are not certified parity.

Joint authored suite 122/122, 16 new including two repair tests. No gate acceptance inferred. Source/target locks and graph in registry. No production cutover, no commit. Next ready cluster repository and service composition, then Native/terminal/MCP/file changes and renderer wiring according to K010 DAG.
