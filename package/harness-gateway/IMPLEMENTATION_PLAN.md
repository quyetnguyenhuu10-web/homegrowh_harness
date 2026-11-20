# Gateway transport composition — slice 2B

## Contract and owners

- **Transport owner:** `package/harness-gateway` composes the public APIs of `@hh/sequence-replay` (canonical JSON) and `@hh/sequence-journal` (SQLite outgoing sequence, incoming receipts and independent consumer cursors).
- **Identity owner:** caller supplies an already authenticated `GatewayRoute` (user, conversation, backend, client, epoch) and ensures ACL/affinity. Each direction has a durable separate stream. App and UI streams are device-specific; backend streams are per user/conversation/backend. The adapter rejects mismatched fan-out routes.
- **Priority integration:** trusted router may supply `priorityLane: stop | intervention | pause | start` to partition transport streams; `cancel/pause/edit_draft` are checked against their lane. Independently sequenced lanes permit the external scheduler to deliver Stop while a lower lane is awaiting backend. The adapter itself never schedules work or trusts lane labels from request JSON.
- **Business owner:** injected `BackendPort` calls the existing backend `edit_draft`, `pause`, `cancel` API; only its explicit result settles the backend incoming receipt. `edit_draft` requires `status: applied` before a matching `draft_edited` event may fan out. Accepted Stop/Pause means *request accepted*, never stopped/paused/finalized.
- **Backend event owner:** authenticated backend ingress invokes `publishBackendEvent`; the adapter does not fabricate lifecycle events. `receiveBackendEvent` fans out validated events into per-client durable outboxes.
- **Crash owner:** a claimed incoming request remains `processing` after an uncertain failure/crash. The adapter refuses to replay its side effect; caller must inspect incoming receipt and independently reconcile the business outcome. SQLite and backend DB transactions are not atomic.

## Verification milestones

1. Independent install/build/typecheck; no changes outside this package.
2. Four-hop edit roundtrip with explicit backend receipt, gap handling, cross-device fan-out; rejected edit leaves UI unchanged.
3. Pause/Stop acceptance vs independent backend state/final event; duplicate IDs/body mismatch; lost ACK, reopening SQLite during unresolved claim, cross-user/scope isolation.
4. Stress at least 2,000 messages across four directions on SQLite, source-boundary gate and scoped lint.

## Current limitation

This package is an executable/testable transport *adapter* using callbacks and SQLite, not HTTP Gateway, OAuth/authentication, production SSE event source, scheduler, session affinity or a wired Chat Workspace host. Durable processing records eliminate blind replay; exactly-once backend side effects still require backend authoritative idempotency/reconciliation. Sequence streams cannot change epoch without explicit handoff. No journal GC/TTL or DB quota yet.

## Verification results — 2026-11-19

- **Completed:** local `npm install --offline --ignore-scripts`, `npm run typecheck`, `npm run build`, and `npm test` (**7/7 PASS**).
- **Completed:** stress `node --test tests/stress.test.mjs` was executed through the initial `npm test` before stress was split into its own script. **2,000 edit requests × 4 hops / 8,000 envelopes**, two-device event fan-out, SQLite close/reopen at message 1,000, lost ACK, duplicate and backend-call count; **1/1 PASS** (~163 seconds under Windows SQLite FULL).
- **Completed:** `npx --no-install oxlint src/gateway.public.ts src/contracts.ts`: **0 warnings, 0 errors**.
- **Completed:** root `node scripts/architecture/check_source_boundaries.mjs`: **0 violations** across 1,679 production source files / 5,613 edges.
- **Resolved edge cases:** rejected edits emit no UI mutation, event gaps stall their own stream, duplicate ID/body cannot replay a side-effect, crashed processing remains unresolved on reopen, cross-user and cross-conversation routing rejects leakage, per-device cursors are independent, Stop on a trusted separate lane is not blocked by another lane's in-flight edit, Pause/Stop accepted remain distinct from finalized/paused backend event.
- **Sensitive remaining contract:** BackendPort integration needs real Chat Workspace receipt interpretation, trusted ingress/auth+ACL, scheduler lane assignment in both directions and a read-only reconciliation endpoint for ambiguous backend outcomes. All current tests exercise typed stub backend, not real SSE/session activity.
