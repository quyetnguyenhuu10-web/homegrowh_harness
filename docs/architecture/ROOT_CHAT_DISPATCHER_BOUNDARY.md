# Root / Chat: two independent dispatcher dependencies

The former `@hh/desktop-event-dispatcher` mixed two unrelated lifecycles:
native Session persistence and Chat tool rendering. It is not an authorized
runtime dependency for the split Root/Chat topology.

## Root: `@hh/root-session-persistence`

- The Root capability provider owns the original native Session events,
  durable event selection, byte-exact Session queue, SQLite delivery receipts,
  Session Commit Journal (including fsync), replay and ACK.
- Its process and filesystem are authoritative for conversation DB state.
- The module is independent of Chat's renderer, Tool Status parser, UI model,
  selected conversation and Chat service lifecycle.
- Root may publish the original native events over HTTP/SSE to any authorized
  consumer; publication does not confer DB ownership on a subscriber.

## Chat: `@hh/tool-presentation-dispatcher`

- Chat subscribes to Root's API and projects tool snapshots, results,
  progress and terminal output into presentation-owned UI rows.
- Its tool/terminal correlation is strictly in-memory. Historical projection
  is hydrated from caller-supplied history, not a direct connection to Root DB.
- Chat does not open Root's Journal, commit Session deliveries or implement
  crash recovery for Root-owned state. `send_finished` and native EOF remain
  separate from the actual SQLite seal proof.
- Chat can request Session capabilities over Root HTTP; Root never calls
  Chat endpoints or waits for a Chat service to boot.

## Enforcement

`node scripts/verification/check-dispatcher-boundaries.mjs` scans production
sources, runtime build aliases and dependency manifests. It rejects both
imports of the retired combined package and Root/Chat dependency inversions.
It is part of the repository `check:architecture` gate.

The journal format and Root-directory location remain unchanged to preserve
existing receipt replay. Migration must never delete a pending file solely
because one process is no longer its writer.
