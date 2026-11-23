# @hh/root-session

Root-owned native Session composition. This package belongs exclusively to
`backend/internal/session` and is installed as `@hh/root-session` by
`@hh/root-backend`. It is **not** the Chat-owned `@hh/desktop-session`
under `package/chat-workspace/internal/session`.

Root builds and starts without importing, installing or launching Chat,
Desktop Host, Web or Mobile. Session accepts its runtime capabilities through
explicit arguments and interfaces. It does not manage Chat UI, presentation,
navigation, or consumer-side workflows.

## Public API

`createSessionApi(options)` creates a Session controller, including
`send(payload, eventBuffer)`; `createTerminalDeltaInbox(hub, options)`
creates a Root-controlled, per-conversation PTY delta inbox.

```ts
import { createSessionApi, createTerminalDeltaInbox } from "@hh/root-session"

// Root supplies trusted capabilities, workspace access and native runtime
// configuration. The caller owns durable event handling and shutdown.
const inbox = createTerminalDeltaInbox(hub, { workerCount: 4 })
await inbox.start()
const session = createSessionApi({
  ...rootSessionOptions,
  terminal_delta: { endpoint: inbox.endpoint, address: inbox.address },
})
```

The Session runtime forwards conversation identity, terminal endpoint and
address to native Terminal tools through Message Hub. The inbox is in-memory
only; the Root owner reads batches and acknowledges them **after** successful
processing. `readBatch(conversationId)` returns a cursor and ordered frames;
`ack(conversationId, through)` cannot exceed the read cursor or affect a
different conversation. Reconnection requires an explicit new Hub and retains
per-conversation buffers and cursors.

## Responsibility and lifecycle

- Root supplies the plugin registry and all required native capabilities,
  permission lease, runtime config, model selection and canonical history.
- Each Send resolves runtime/model/database capabilities; it validates the
  selected model and access before registering the native Session.
- The native Session owns `register_session`, `declare_request`,
  `start_request`, `request_status`, tool approval and request completion.
  Root consumes original native events instead of synthesizing Chat rows.
- Multiple conversations may run concurrently; duplicate active requests to
  one conversation are rejected instead of sharing a native owner.
- Request retry is an explicit Session policy: the configured retry count is
  0–5 with bounded backoff. It is not an implicit transport reconnect.
- `on_session_config(config)` is an optional async diagnostic handoff after
  per-Send routes and access have been validated; failures release the lease.
- Root owns SQLite persistence, journal commit and HTTP/SSE publication outside
  this SDK. Consumers may call Root's public API without linking Session code.

## Verification

From the repository root:

```powershell
node backend/scripts/setup.mjs
npm --prefix backend test
```

Root's build bundles the Session source and terminal delta worker itself. It
does not copy a dist artifact from Chat Workspace or Host. The Root suite
checks HTTP process startup, SQLite recovery, native tool-result correlation,
and independence of the Root package graph. Dedicated destructive isolation
checks also verify Root with the entire `host/` directory absent.
