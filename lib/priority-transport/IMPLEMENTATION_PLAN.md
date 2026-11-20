# Priority transport: independent implementation slice

## Owner and boundaries

New deterministic TypeScript library in lib/priority-transport, independent of other libs,
HTTP, auth, journal, Session Runtime, timers and retry. The composition owner registers
verified lane ownership, backend correlation records and durable cursors. This library
owns only an in-memory queue, ready/claim state and settled sequence watermarks.

## Contract and acceptance

1. Four independent hop directions: app_to_gateway, gateway_to_backend,
   backend_to_gateway, gateway_to_app. Each lane has immutable owner, stream ID,
   epoch and contiguous uint64 sequence. No sequence is allocated or renumbered here.
2. Request priority is derived from parsed method (cancel P0, draft operations P1,
   pause P2, send and view_page P3). Backend events require previously registered, authoritative
   request correlation and a compatible event type. Caller-supplied priority is ignored.
3. Higher ready priority wins across independent lanes; same-lane FIFO always wins.
   Explicit cross-lane causal dependencies and authorization readiness gate dispatch.
   Already claimed work is never preempted; it advances only by external settlement.
4. Reserve queue and dispatch capacity for Stop against Start backlog. Bound total,
   per-lane queue, in-flight claims, correlation ledger and receipt proof retention.
   Duplicate exact packets are safe; conflicting identity, gap, full buffer and stale
   receipt must fail before state changes. Never auto-resubmit side effects.
5. Verify each direction and P0>P1>P2>P3, owner binding, causal gate/cycle, FIFO,
   duplicate/conflict, exhaustion, STOP while Start in-flight, overload reservations,
   and deterministic stress >= 4000 jobs.

## Integration boundary

This slice provides no new Gateway endpoint or scheduler wiring. Journal/sequence
validation and authentication must complete before registering lanes/correlations
and marking items ready. The caller must store a durable receipt before settle().
Crash recovery is explicit, via a new instance seeded with externally reconciled cursors;
never automatically re-claim an unverified side effect.

## Slice 13 — View page admission

2026-11-20: `TransportMethod.view_page` derives **P3**, below Stop
P0, Native Draft P1 and Pause P2, across all four directions.
`view_page_receipt` is permitted only for the exact correlated View
request, never for Send or Session start. A View page cannot
masquerade as `session_start`.

**Validation:** `npm test` **21/21 PASS** including 5,120 transport
requests, `npm run typecheck` PASS, strict source boundary 0.
This deterministic library does not own any Native View,
durable View ledger, or command processor. Gateway/Server must
compose the same P0/P1/P2/P3 scheduler for Session and View
streams; exposing a standalone P3 View dispatcher would
violate the priority contract.
