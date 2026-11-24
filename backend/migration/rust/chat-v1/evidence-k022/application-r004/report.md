# K022 R004 - Rust send application owners

Status: implementation candidate; not a production activation or independent migration lock.
HEAD: 6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4

- Implemented approval owner, file changes owner, native edit_file undo, draft send owner, shared event trait and workspace send application.
- Integrated explicit WorkspaceService candidate constructor, send/control/draft/approval/undo routes and permission/lifecycle fences. Default constructor remains core-only. Registered inbox ownership is not proven by supplied route strings.
- cargo fmt --check: exit 0. cargo check --locked --offline --all-targets: exit 0.
- Initial library: 108 passed, 1 ignored. Explicit physical Native Undo: 1 passed; isolated fixture AFTER -> BEFORE, confirmed native receipt; executable SHA-256 unchanged.
- First full suite interrupted by Windows OS error 5 launching text_transcript.exe (never executed; no failed assertion). Preserved original log and exit 101.
- Full suite rerun: 184 passed, 0 failed, 6 ignored; exit 0.
- Native executable unchanged; no C++ or production edits or commits.
- Remaining: MCP owner and real transport registration, Terminal producer frontier, Root physical HTTP/SSE E2E, ambiguous POST replay proof, renderer sendId for repeated approval IDs, independent verification. Candidate conversation deletion fails closed without producer proof. Legacy repeated approval decisions without sendId fail closed. Undo cross-process concurrency, TOCTOU and nontransactional manifest/row/history persistence not certified. File adapter explicitly rejects lone UTF-16 surrogate. No claim of full parity.
