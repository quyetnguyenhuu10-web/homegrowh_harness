# Harness Gateway — transport composition adapter (slice 2B)

This is a **runnable Node 24 package** that composes the existing `@hh/sequence-replay` and `@hh/sequence-journal` public APIs. It owns durable, per-route/per-direction SQLite sequences, incoming receipts, replay and ACK cursors for these four independently ordered hops:

1. `app_to_gateway` (one authenticated client/device)
2. `gateway_to_backend` (one user/conversation/backend/lane)
3. `backend_to_gateway` (one user/conversation/backend/lane)
4. `gateway_to_app` (each authorized client/device)

The caller supplies a trusted `GatewayRoute` and a `BackendPort` with `editDraft`, `pause`, `cancel`. Adapters for the real Chat Workspace methods `edit_draft`, `pause`, `cancel` must normalize backend results into `EditResult` / `ControlResult`, preserving backend errors and their original identity. The `priorityLane` in the route is provided by the authenticated scheduler only; it is checked against the command method before forwarding. No scheduler is implemented here.

## Public operations

```ts
import { openGatewayTransport } from "@hh/harness-gateway"

const gateway = openGatewayTransport({ dbFile: "trusted/path/gateway.sqlite", backend })
// App outbox -> Gateway ingress (persist + forward to backend outbox)
const appPacket = gateway.publishClientCommand(route, "client-request-1", {
  method: "edit_draft", conversationId: route.conversationId,
  draftId: "draft-1", text: "new text",
})
await gateway.receiveClientCommand(route, appPacket)

// Trusted backend ingress reads the gateway-to-backend outbox and dispatches
// to the injected BackendPort exactly once for each durable claim.
const forwarded = gateway.replayOutgoing(route, "gateway_to_backend", "0").events[0]
await gateway.receiveBackendCommand(route, forwarded)

// Only authenticated backend event ingress can originate a real event.
// Here, 'backendEvent' must have come from the backend event source.
const eventPacket = gateway.publishBackendEvent(route, "backend-event-1", backendEvent)
await gateway.receiveBackendEvent(route, eventPacket, [route])

// Authorized client reads its own outbox and supplies the actual UI consumer.
const uiPacket = gateway.replayOutgoing(route, "gateway_to_app", "0").events[0]
await gateway.receiveClientEvent(route, uiPacket, event => applyUiEvent(event))
gateway.close()
```

`incomingReceipt(route, direction, messageId)` returns `staged | processing | applied | rejected` and its stored backend result. `incomingCursor` advances **only after settlement**. `outgoingReceipt`, `replayOutgoing`, `acknowledge` and `acknowledged` are for read-only recovery and independent consumer ACK bookkeeping; a lost ACK must not cause a second business call. The adapter never auto-replays a claimed side effect. A `processing` receipt after a process failure is **unresolved** until a separate backend-authoritative reconciliation process settles it.

For `edit_draft`, the backend port must return `{status:"applied",text}` before `draft_edited` with the matching `requestId/draftId/text` can relay. Rejected edits cannot update the UI. `pause`/`cancel` returning `{accepted:true}` only confirm receipt of a control request. Backend `session_state` events are the separate authority for `paused` or `finalized`.

## Running

After the two local library packages have been built, run from this directory:

```powershell
npm install --offline --ignore-scripts
npm run typecheck
npm test
npm run stress
```

`npm test` runs seven contract tests. `npm run stress` runs the separate 2,000-edit stress test (8,000 envelopes across four hops, plus second-device event fan-out); SQLite FULL synchronous writes can make it slow on Windows.

This package does **not** expose an HTTP server, authenticate requests, choose backend capacity, implement transport retransmission/scheduler, consume production SSE, or own native Session state. Business DB and SQLite journal are separate transactions: exactly-once backend effects require a backend receipt/idempotency ledger and an explicit reconciliation protocol. There is no automatic epoch migration, journal pruning, quota or GC yet.
