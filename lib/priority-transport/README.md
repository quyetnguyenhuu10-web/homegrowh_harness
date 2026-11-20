# @hh/priority-transport

Pure TypeScript scheduler for **four independently sequenced transport hops**:
App → Gateway, Gateway → Backend, Backend → Gateway, Gateway → App.

One scheduler can contain all four directions, or the composition owner can create
one instance per hop. No network, database, authentication, cryptography, retries,
timers, global singleton, or imports from any other project library.

## Public API

The package exports createPriorityTransport, PriorityTransportFault, and TypeScript
types TransportLane, TransportDependency, TransportEnvelope, TransportInput,
TransportClaim, TransportDirection, TransportMethod, TransportPriority.

The instance exposes:

| Method | Meaning |
| --- | --- |
| registerLane({ direction, streamId, streamEpoch, ownerId, settledThrough? }) | Immutable lane/epoch/owner registration, externally reconciled settled cursor |
| registerCorrelation({ correlationId, ownerId, method }) | Record a verified backend request for classifying authoritative return events |
| releaseCorrelation(correlationId) | Release stored correlation after all dependent events are admitted |
| enqueue(item) | Admit exact bodyJson/hash/sequence, return accepted/duplicate and derived priority |
| markReady({ direction, streamId, streamEpoch, sequence }) | Release admission gate after composition-level auth, ACL, owner and journal checks |
| claimNext(direction?) | Claim the highest-priority ready head of an independent lane; returns null when blocked |
| settle(claimId, "delivered" or "rejected") | Commit an externally verified terminal receipt, advancing one sequence |
| cursor(lane), stats() | Inspect in-memory watermark, expected input and queue load |

Example for a request:

~~~ts
const scheduler = createPriorityTransport()
const lane = {
  direction: "gateway_to_backend" as const,
  streamId: "owner1:session1:control",
  streamEpoch: "epoch-1",
}
scheduler.registerLane({ ...lane, ownerId: "owner1", settledThrough: "0" })
// Composition has already authenticated the caller, checked ACL/owner and
// verified body digest against the durable per-hop journal.
const admitted = scheduler.enqueue({
  ...lane, kind: "request", sequence: "1", messageId: "request-1",
  ownerId: "owner1", bodyJson: '{"method":"cancel","conversationId":"c1"}',
  bodyHash: "sha256:" + trustedDigestHex,
})
// Composition has persisted admission and verified causal readiness.
scheduler.markReady({ ...lane, sequence: "1" })
const claim = scheduler.claimNext("gateway_to_backend")
// Composition sends claim.bodyJson exactly, then reconciles authoritative receipt.
if (claim && receiptAlreadyPersisted) scheduler.settle(claim.claimId, "delivered")
~~~

The call to settle() **must not** depend merely on an HTTP send attempt. A lost
ACK or process crash makes the external outcome ambiguous; the owner checks its
durable journal/backend receipt before settling. The scheduler never reclaims a
claim, retries a side effect or infers completed/paused/stopped state. Rebuild
after restart with a reconciled settledThrough cursor and journaled pending work.

## Priority and ordering

| Class | Outgoing JSON method | Incoming verified backend eventType |
| --- | --- | --- |
| P0 | cancel (Stop) | receipt, error, stop_activity, stop_finalization |
| P1 | queue_draft, edit_draft, remove_draft, confirm_draft | receipt, error, draft_queue, inclusion |
| P2 | pause | receipt, error, pause_activity |
| P3 | send (new Session) | receipt, error, session_start |

For Backend → Gateway / Gateway → App events, bodyJson must include requestId
matching correlationId. The composition owner must call registerCorrelation()
from a **verified request/owner mapping**; an unknown correlation or incompatible
event type fails fast. The caller must validate the backend as authoritative.
Uncorrelated ordinary stream events and Resume deliberately have no assigned
priority in this V1 library; the gateway composition must decide the relevant
protocol extension before sending them through this API. A client-supplied
priority field has no effect in either direction.

All sequences are canonical decimal uint64 strings already allocated by the
owner's sequence journal; enqueue() accepts only the **next** contiguous number
for each lane. A gap fails before consuming a slot. For out-of-order arrivals,
use the independent sequence-journal/receiver reorder step before enqueue().
Authenticate and validate each message **before enqueue()**, so unauthenticated
requests cannot occupy the priority reserves; markReady() additionally gates
the caller's acknowledged admission and causal readiness.
An item remains behind its preceding same-lane sequence, even if its priority
is higher. Each dependency is an explicit {lane, sequence} settled watermark
belonging to the same owner; cycles that become visible in the queue fail.
Ready-gating is independent of these transport dependencies.

Within the same priority, ready lanes alternate using least-recently-served
selection; FIFO within each lane remains strict. A continuously ready higher
priority always precedes lower priority, so there is **no guaranteed starvation
bound** for P3 under an unbounded P0 source. Caller-enforced rate/quotas or a
separate production fairness policy will be needed for such traffic.

## Capacity, receipts and limits

Default maxQueued=1024 (includes in-flight), maxPerLane=256,
reservedControlSlots=32, reservedStopSlots=8, maxInFlight=4,
reservedStopInFlight=1, maxRetainedPerLane=1024, maxCorrelations=4096.
P3 cannot consume the control reserve; P1/P2 cannot consume the Stop reserve.
Non-Stop handoffs cannot consume the in-flight Stop reserve. Claimed work is
never preempted, including when a Stop arrives later. An unresolved claimed
packet can remain in-flight until reconciliation; there is no silent reset.

Exact duplicate pending/retained receipts return duplicate; conflicting identity,
owner, body or dependency is rejected. A sequence older than the in-memory
receipt window fails with receipt_unavailable; the caller uses its durable
ledger to resolve it. When a new epoch/owner is required, create a separate
scheduler after reconciliation rather than changing an active lane.

Exceptions are PriorityTransportFault with the standard six-field HHError
representation (source, operation, type, message, data[], causes[]).

## Verification

From repository root:

    npm --prefix lib/priority-transport run typecheck
    npm --prefix lib/priority-transport test
    npm --prefix lib/priority-transport run stress
    node scripts/architecture/check_source_boundaries.mjs

Tests cover all four directions, P0>P1>P2>P3, duplicate/mismatch, sequence
gaps, causal dependencies/cycle, owner/epoch guards, capacity reserves,
same-priority lane fairness, in-flight Stop, ambiguity and 5,120-item stress.
