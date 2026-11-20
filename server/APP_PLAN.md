# Slice 3B — trusted server composition root (tested, V0-only)

Owner: `server/src/app.public.ts`, `server/src/config.public.ts`,
`server/runner/src/main.public.ts` (separate executable composition owner),
`server/tests/app.test.mjs`. The initial `server/src/main.ts` entrypoint
was moved into `server/runner/` to satisfy strict source-boundary roles.
All other server files, Chat Workspace, Gateway implementations and hosts
are outside this slice.

## Existing capabilities

- Compose `openGatewayTransport` with the real Chat Workspace loopback
  `BackendPort` plus `classifyChatWorkspaceHttpFailure`.
- Compose `openPriorityGatewayRuntime` with the same durable transport.
- The current runtime handles only `edit_draft`, `pause`, `cancel`.
  It does not provide `send` or queue-creation APIs.
- Gateway journal is durable across process restart, but scheduler tasks,
  backend correlation and owner state are currently **in memory**.

## Design and acceptance

1. **Trusted config first.** Server-owned backend ID → loopback API endpoint
   and one V0 user + conversation → backend mapping; allowlisted client IDs. Reject
   invalid/duplicate identities and unmapped conversations *before* writing
   an outbox record. `streamEpoch` and SQLite path are server-owned.
2. **No wire authority.** Ingress authenticates principal outside this app.
   User request may contain only `requestId` and one canonical command.
   Derive lane from command, never from wire JSON. Reject extraneous route
   claims. Do not accept backendId, userId or priority fields from client.
3. **Submit is admission, not execution.** Write app outbox and enqueue
   priority task; return only local scheduler sequence/status. Separate explicit
   `dispatchOne` advances ready work one hop. Never infer final Session
   state from a successful backend HTTP response.
4. **Read-only receipts.** Scope receipt reads to verified principal plus
   server-known conversation/backend/epoch and the exact original command.
   Persisted backend terminal receipt, if present, is returned unmodified.
   Reopen with a previously committed receipt is read-only: no blind replay.
5. **No SSE synthesis.** Backend→Gateway event capture/replay and external
   Gateway→Client delivery remain blocked until authoritative backend
   sequence/event ingress and owner authentication exist.
6. **Tests.** Real Node HTTP backend, SQLite, edit/Pause/Stop, durable rejected
   full HHError, duplicates, cross-user/cross-conversation, restart read-only
   receipts and no self-retry. Typecheck/lint/source gate 0.

## Known production blockers

- V0 HTTP loopback token is not OAuth/ACL; only an authenticated ingress
  component may construct `principal`. Configured client IDs alone are
  not cryptographic proof of a device.
- V0 intentionally rejects **two or more users**: legacy Chat Workspace
  DesktopRequest does not carry a tenant ID and backend DB owner isolation
  across distinct users is not proved. Multi-device is allowed only under
  the single configured user; the CLI's one bearer maps to one device identity.
- In-memory priority queue, correlations and owner mapping do not survive
  restart. A journal outbox item must **not** be automatically redispatched.
- Chat Workspace's current SSE is not ordered/durable. No real authoritative
  Backend→Gateway event relay or UI finalization notifications in this slice.
- Backend Session admission/Start, authoritative user DB ownership and
  multi-process owner fencing are not implemented here. Hosts remain unchanged.

## Verified V0 result — 2026-11-19

- `openServerApp` composes real Chat Workspace HTTP backend port,
  authoritative HHError classifier, SQLite Gateway and Priority Runtime.
  Static trusted user/client/conversation/backend mapping; **exactly one user**
  required, multiple allowlisted devices, no client-supplied owner or lane.
- `submit(principal,{requestId,command})` only commits/queues admission;
  `dispatchOne(direction?)` advances one journal-backed hop;
  `readReceipt(principal,{requestId,conversationId,method})` is read-only,
  including after reopen. A local HTTP ingress may use bare `requestId` only
  for an admission previously seen with that principal in this process.
- Local `loadServerConfig` requires explicit absolute JSON file and strong
  environment token. The CLI runner injects constant-time bearer
  authentication into private HTTP, binds only loopback, and automatically
  dispatches with two normal workers plus a reserved Stop worker; HTTP
  returns **202 queued**, not Pause/Stop business completion.
- `npm --prefix server run typecheck` **PASS**;
  `npm --prefix server test` **21/21 PASS** across app, runner, real
  HTTP ingress and integration tests; oxlint on 3B source/test **0**;
  root strict source boundary gate **0 violations / 1,686 files / 5,624 edges**.
- Tests prove real HTTP mock Chat Workspace Edit/Pause/Cancel, P0/P1/P2
  ordering, delayed Edit with Stop overtaking, backend edit rejection with
  nested HHError persisted, duplicate read after SQLite reopen without
  redispatch, cross-user fail-closed, no forged owner/priority, and no event
  synthesized from HTTP receipt.

**Not production complete:** no public auth/OAuth, multi-tenant user DB,
durable backend event replay, restartable scheduler admission or Start/Send
BackendPort. Closing with unresolved work fails rather than hiding an
unknown side effect.
