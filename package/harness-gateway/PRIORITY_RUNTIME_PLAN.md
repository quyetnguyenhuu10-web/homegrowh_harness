# Slice 2D — Gateway priority runtime composition

## Ownership

src/priority_runtime.public.ts composes openGatewayTransport with the independent
@hh/priority-transport scheduler. It owns in-memory admission, route/correlation
metadata, causal handoffs and priority selections. The existing Gateway adapter
owns SQLite sequence allocation, incoming durable receipts, backend API calls and
exact outbox replay. BackendPort remains the authority for business outcomes and
events; no synthetic control events are created.

The caller owns authentication, ACL, session affinity, verified event ingress
and external HTTP/SSE delivery. The runtime accepts only trusted GatewayRoute
values. Priority lanes are recomputed from the command or proven backend
correlation, never from arbitrary JSON priority flags.

## Milestones and independent acceptance

1. Request admission through real publishClientCommand, sequenced App → Gateway
   processing, then real receiveBackendCommand on Gateway → Backend. Scheduler
   admits each independently sequenced lane with its journal-backed cursor.
2. Require authoritative backend requestId / owner / sendId proof before
   classifying state transitions. Stop finalization requires explicit matching
   Stop and backend accepted+sendId; natural completion without provenance
   stays outside priority transport. A rejected Stop cannot produce successful
   finalization. Edit must match backend applied draft receipt, Pause must match
   accepted Pause and sendId. No application-authored status event.
3. Backend authoritative event is journaled on Backend → Gateway, then fanned
   out into device-specific Gateway → App streams. Dispatch across four
   directions selects highest ready priority without global busy lock.
   Explicit causal watermarks prevent downstream delivery before upstream
   transport settlement, and per-lane FIFO preserves original sequence.
4. Test with actual SQLite journal + priority scheduler + backend callback:
   Stop overtakes blocked Edit in another lane, independent response priorities,
   no same-lane skipping, rejected/uncorrelated event refusal, multi-client
   relay, dedupe and Stop reserve. Run owner typecheck/tests/oxlint + global
   source boundary checker. Do not edit source gate or other owner files.

## Scope limitations

This section describes the original Slice 2D scope. Since then, the concrete
BackendPort has gained queue/remove/confirm Draft and Send implementations;
Slice 13D additionally provides a scheduled View P3 path by optionally
composing `openViewCommandTransport` into this same priority runtime.

The composition is a real production TypeScript API, not an HTTP service.
Automatic crash retry is forbidden: ambiguous claimed work stays blocked
until the owning application reconciles its durable receipt and rebuilds
the runtime. Redispatching request side effects to repair an ACK is forbidden.
If an already committed upstream operation cannot admit a downstream outbox
item due to capacity, the caller must reconcile that durable outbox; no
forwarded envelope is discarded or silently re-executed.

## Slice 13D — shared View scheduling

`openPriorityGatewayRuntime({ transport, viewTransport?, applyClientEvent,
applyClientViewReceipt?, scheduler? })` owns the **one** priority arbiter.
The separate View journal is selected explicitly for its own incoming cursor,
outbox replay and device ACK. View events use an exact proven Backend receipt
and per-device scheduler identity; they never fan out to other devices or
become a Session/render event. P3 request and return hops wait behind P0/P1/P2;
reserved Stop slots remain effective while View is blocked or backlogged.

`submitClientViewPage` admits an authenticated View Page into the same queue.
`resumeAppliedViewReceipt` restores ONLY downstream transport receipt work
from durable applied Backend proof after process restart. Duplicate client
message IDs with already-claimed App ingress remain read-only, and an
unknown Native outcome remains processing forever until external proof is
reconciled. See `VIEW_COMMAND_README.md` and
`SLICE_13D_SHARED_VIEW_PRIORITY_PLAN.md` for signatures and regression tests.
