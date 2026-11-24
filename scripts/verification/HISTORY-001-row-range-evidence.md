# HISTORY-001 — Root row ranges, Chat-owned pages

Candidate: `feat/backend-standalone-independence`, uncommitted worktree.
Authority: `D:/C/behavior-registry/history-restoration/`, B13–B18 and A11–A14.

## Implementation contract

- Root owns durable SQLite row identity and SSE transport, not Chat page size,
  render rows, viewport, or page numbering.
- Authenticated POST `/v1/conversation/history/stream`: conversationId,
  selector (start/latest/earliest/before/after), rowCount (1–1024),
  startRow when anchored, optional snapshotPosition. Cursors are canonical
  decimal strings; bounds and count describe the actual selected rows.
- start is inclusive, before/after exclusive; all output in ascending durable
  row-position order, even for reverse selection. SQLite indexed range
  selection limits identities before reading payloads.
- SSE history_begin/chunk/end includes identity, bounds, snapshot, navigation
  flags, and completion count; chunks contain up to 48 KiB of record bytes.
- Chat opens with latest, reads one range at a time, and retains at most two
  ranges, evicting the opposite edge. Current Chat policy: 30 durable records
  per range, up to 90 projected rows/range including associated file changes,
  60 live-overlay rows, 240 maximum visible rows. These are local policy
  limits, not a conversation/history limit or Root page size.
- Renderer maintains the edge proof even for an empty projected range and
  after resync; empty projection is not evidence that a conversation is new.
- Root raw tool-snapshot lookup uses indexed run/call/turn identities, pinned
  snapshot and exclusive beforePosition. Chat projects the retrieved record;
  Root does not supply render rows. Existing nonempty legacy stores require
  explicit offline per-conversation index migration, not an implicit scan on
  opening history. No production migration was performed.

## Executed evidence

| Scope | Result |
| --- | --- |
| Root actual HTTP/SSE + SQLite targeted range/lookup test | PASS 1/1; selectors, noncontiguous identities, ordering, snapshot append exclusion, large Unicode record, bounds/flags, empty, invalid request, lookup correlation, ambiguous 409, legacy 503 and explicit idempotent migration |
| Root debug executable build | PASS; SHA256 3A65F9F18474666D12914B537FB01820DFA52DC085D1ADD1E277D0B307C1DA2B |
| Chat Rust library (after lookup/file-range changes, before final cap/refresh) | PASS 143; 1 physical ignored |
| Final Chat bounded-view tests | PASS 7/7; includes projected-empty range advancement and seal-overflow latest refresh |
| Final physical canonical-tool fixture (real Root/Chat/Native/local provider) | FAIL: reached readiness and generated conversation ID, but Send returned accepted:false; no end-to-end Send/reopen proof |
| Presentation core SDK | PASS 19/19 |
| Chat SDK client/view RPC | PASS 33/33 |
| History UI/readiness/resync/scroll | PASS 20/20 |
| Targeted SDK/UI TypeScript checks | PASS |

UI/SDK logs: `D:/c/history-range-ui-tests.log` and
`D:/c/history-range-sdk-tests.log`. Root debug target:
`D:/homegrowh_harness/.local/target-history-range-worker3`.

## Remaining acceptance gaps

This document records implementation and executed subsets, not certification
of HISTORY-001. Full multi-scale RAM high-water, huge total history and slow
consumer tests are not established. Raw snapshot lookup addresses ordinary
Native tool snapshots only; general retry/summary/terminal/retraction
dependencies crossing range boundaries and live/snapshot semantics need
additional proof. No release build or production migration. The final
candidate must still satisfy the existing A01–A10 and new A11–A14 locks.
The physical Send failure is unresolved and must not be counted as a pass.
