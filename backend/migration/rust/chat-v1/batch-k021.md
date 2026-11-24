# K021 — Repository, native file lock, service composition and Send coordination

K010 architecture authority; K018 implementation-first sequencing. Prior K020 locked target and input pins verified before work. Baseline 6b47e41 unchanged. No production edits, Root implementation read, TS fallback, commit or cutover.

Ten new Chat-local modules: repository store (actual SQLite, zero busy timeout, metadata, staged unlink/recovery, model writes); Native file-lock JSONL transport (actual installed process and exit); repository permission owner (same handle, commit/rollback, live Send lease); terminal log directory authorization; tool dispatch policy (local definitions and real lease); intervention queue (explicit proof); MCP attachment serialization; Send model preparation (local path stripping); Send coordinator (admission, ambiguous receipt, terminal/release gates); workspace service core (real local owners and typed Root peer, compensation, revision fences, routing and close).

Physical test against installed Native executable executed separately; actual lock contention, same-handle reads, pending rollback, SQLite and model/staged unlink checked. Service still explicitly rejects unwired Send/Native executor, approvals, MCP, Undo and file changes. Coordinator composes real owners with required executor/event ports, not a production Send path. Do not infer physical end-to-end certification from controlled-port tests.

K020 C001 strict 38/40 FAIL preserved with raw diff and report. Two diagnostic-envelope differences; durable run fixture used legacy identity, retry/cancel/summary/reconnect/ACK failure and real Native/DB paths remain untested. No G5 acceptance. K021 independent request after locking; prior K019 corrective delta remains open.
