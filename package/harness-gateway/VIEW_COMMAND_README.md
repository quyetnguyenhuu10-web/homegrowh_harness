# View page command: journal proof and optional shared priority runtime

Package export: `@hh/harness-gateway/view-command`.

`openViewCommandTransport` owns only four-hop per-device SQLite journals and
the authoritative Server-injected View Page callback. Directly using this
adapter does **not** schedule work. To expose View Page through Server ingress,
compose it as `viewTransport` of `openPriorityGatewayRuntime` and dispatch all
Session and View commands through that **one shared priority arbiter**.
`@hh/priority-transport` recognizes `view_page` P3, behind P0 Stop, P1 Draft,
and P2 Pause, including Backend-to-Client delivery. Neither adapter creates a
Native pager, render batch, HTTP endpoint or second priority scheduler.

## Exact API

```ts
import { openViewCommandTransport } from "@hh/harness-gateway/view-command"

const gateway = openViewCommandTransport({
  dbFile: "D:/data/gateway.sqlite",
  // Injected by the authenticated Server, not created inside this adapter.
  viewPage: async ({ userId, clientId, backendId, conversationId,
    viewId, requestId, pageRequestId, direction }) => {
    // Server MUST authenticate owner, persist beginPage in View ledger BEFORE
    // Native page, inspect the exact canonical Native batch/request/direction
    // proof, and call finishPage only after a trusted successful result.
    // Unknown Native outcome MUST throw (no retry); this illustration is an
    // interface sketch, not an executable Server implementation.
    throw new Error("Server View page callback not supplied in this example")
  },
})

const route = {
  userId: "user", clientId: "phone", backendId: "backend",
  conversationId: "conversation", streamEpoch: "epoch",
  priorityLane: "start" as const,
}
const app = gateway.publishClientPage(route, "client-message-id", {
  method: "view_page", conversationId: "conversation",
  viewId: "server-issued-opaque-id", pageRequestId: 1, direction: "older",
})
const appProgress = await gateway.receiveClientPage(route, app)
```

The Server callback type is:

```ts
type ViewPageBackendPort = (request: {
  userId: string
  clientId: string
  backendId: string
  conversationId: string
  viewId: string
  requestId: string // immutable Gateway forwarded message identity
  pageRequestId: number // positive safe integer from View Page identity
  direction: "older" | "newer"
}) => Promise<{
  status: "applied"
  viewId: string
  pageRequestId: number
  direction: "older" | "newer"
}>
```

No default callback exists; without `viewPage` the adapter refuses to open.
The callback must have already verified the immutable View ID ownership in
`@hh/view-id-ledger`. Only an exact successful Native result may be reflected
as `status:'applied'`. This is the Server's receipt of the Native operation,
not evidence that a Native render event was emitted, delivered or applied by
the UI.

After `receiveClientPage`, the Server reads the actual durable forward ID from
`appProgress.settled[0].resultJson`, or inspects the Gateway→Backend outgoing
page journal. The remaining three hops are explicit:

```ts
const forwarded = JSON.parse(appProgress.settled[0]!.resultJson!) as {
  requestId: string
}
const backendPacket = gateway.outgoingReceipt(
  route, "gateway_to_backend", forwarded.requestId,
)!
await gateway.receiveBackendPage(route, backendPacket)

// No Native render is synthesized. This derives a TRANSPORT-ONLY receipt
// from the exact persisted, applied Server/Backend callback result.
const ack = gateway.publishVerifiedPageReceipt(route, forwarded.requestId)
await gateway.receiveBackendReceipt(route, ack)
const outgoing = gateway.outgoingReceipt(route, "gateway_to_app", ack.messageId)!
await gateway.receiveClientReceipt(route, outgoing, receipt => {
  // Receipt is informational only, never render-window mutation.
  void receipt
})

gateway.close()
```

The same adapter also exposes `replayOutgoing(route,hop,afterSequence,limit?)`,
`incomingReceipt(route,hop,messageId)`, `incomingCursor(route,hop)`,
`outgoingReceipt(route,hop,messageId)`, `acknowledge(route,hop,receiverId,cursor)`
and `acknowledged(route,hop,receiverId)` for **read-only recovery and durable
per-device ACK cursors**. A successfully completed Gateway→Backend receipt can
be relayed after restart without executing Native again. A Gateway→Backend
receipt stuck in `processing` after a lost ACK remains unresolved forever
until manual evidence reconciliation outside this adapter; no blind replay.

## Security and source boundaries

All four streams hash the same authenticated `userId`, `backendId`,
`conversationId`, `clientId`, `streamEpoch` and trusted P3 policy. No View
recipient fan-out exists. The initial client command contains exactly
`method`, `conversationId`, `viewId`, `pageRequestId` and `direction`: it cannot
submit user/backend/client/lane/forwarded request IDs. The outgoing Backend
command adds the immutable Server route's `clientId`, original
`clientMessageId` and a derived forwarded `requestId`; the Backend operation
is refused before journal staging unless the App→Gateway incoming receipt was
applied and its Gateway→Backend outbox matches exactly. Backend→Gateway
receipts are built **only** from a persisted applied Gateway→Backend receipt;
Gateway→App delivery requires the exact original device's applied relay.

Envelope SHA-256, canonical JSON, strict shape validation, 256-byte bounded
Unicode IDs, positive safe integer page IDs, direction and original device
route are checked before each hop stages a new incoming receipt. The adapter
does not emit `render` events or assume that HTTP ACK is Native rendering.

Validation: `npm test` includes cross-device/scope rejection, forged/corrupted
bodies, missing Server callback, four-hop causality, lost ACK and SQLite
reopen with zero extra Native invocation, and 128 concurrent device-specific
View receipts. The existing Stop/Draft/Pause/Send adapter and tests remain
unchanged.

## Shared scheduler composition (Slice 13D)

```ts
import { openGatewayTransport } from "@hh/harness-gateway"
import { openViewCommandTransport } from "@hh/harness-gateway/view-command"
import { openPriorityGatewayRuntime } from "@hh/harness-gateway/priority-runtime"

const sessionTransport = openGatewayTransport({ dbFile: sessionDbFile, backend })
const viewTransport = openViewCommandTransport({ dbFile: viewDbFile, viewPage })
const runtime = openPriorityGatewayRuntime({
  transport: sessionTransport,
  viewTransport,
  applyClientEvent: (route, event) => deliverSessionEvent(route, event),
  applyClientViewReceipt: (route, receipt) => deliverReceipt(route, receipt),
})
const reference = runtime.submitClientViewPage(authenticatedRoute, clientMessageId, {
  method: "view_page", conversationId, viewId, pageRequestId, direction,
})
// Server chooses when to advance its one scheduler, in either direction.
// The same dispatchOne handles P0 Stop, P1 Draft, P2 Pause and P3 View.
await runtime.dispatchOne("app_to_gateway")
await runtime.dispatchOne("gateway_to_backend")
await runtime.dispatchOne("backend_to_gateway")
await runtime.dispatchOne("gateway_to_app")
```

These variables represent authenticated application-owned dependencies, not
default implementations. The `dispatchOne` order above illustrates the four
hops, but the scheduler may choose higher-priority Session work first, or
run other independent lanes concurrently. Server must **not** invoke the View
journal's receive methods directly as an alternate HTTP dispatch path.

The shared runtime adds:

- `submitClientViewPage(route,clientMessageId,command,{ready?:boolean})`
- `resumeAppliedViewReceipt(route,forwardedRequestId)` for read-only recovery
  of a proven applied Backend Page after SQLite reopen; it returns the P3
  reference of the pending receipt hop, or `null` when already delivered
- `replayViewOutgoing`, `viewOutgoingReceipt`, `viewIncomingReceipt`,
  `viewIncomingCursor`, `acknowledgeView`, `acknowledgedView`, each with the
  explicit View device route, direction and matching original journal arguments

The existing Session journal inspection methods remain Session-specific.
View inspection always reads View's device-scoped stream and its own ACK cursor.
Submitting an identical client message ID after the original App ingress was
claimed returns its existing read-only reference, without re-enqueuing Native.
Changing the body under that ID fails SHA-256 identity verification. A *new*
client message ID targeting the same View/pageRequestId must be fenced by the
Server-owned durable View ledger before any Native call. Neither the gateway
nor a lost HTTP ACK can auto-reconcile an unknown Native outcome.

`applyClientViewReceipt` receives only `type:'view_page_receipt'` and must treat
it as informational. A View receipt is not a `render` mutation, Native batch,
or evidence that a UI row was applied. A missing Server View ledger or proof
callback still prevents any permitted Native View Page side effect.
