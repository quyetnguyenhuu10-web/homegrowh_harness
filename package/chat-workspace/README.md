# Chat Workspace — package-owned composition and renderer

`package/chat-workspace` owns composition concerns, not plugin domain state. The
Chat Workspace **remains a separately launched embedded plugin**; the Electron
Host does not take ownership of Session, SQLite, tool status or render history.

Architecture contract: [Renderer ↔ Backend — ownership and invariants](../../docs/CHAT_WORKSPACE_RENDERER_BACKEND.md).

## Direct library composition

The Chat Workspace composes `lib/conversation-store`, `lib/session-runtime-v2`
and `lib/mcp-workspace` through explicit **public library APIs**. None of
these providers has a plugin manifest, is discovered through Plugin Loader, or
is invoked through Plugin Service. `src/library_registry.public.ts` owns a
bounded request scheduler; it is a static composition map, not a plugin registry.

The database lane permits 16 active / 512 queued requests; streaming permits
64 / 128; control permits 8 / 64. Cancel/close cannot be blocked by a pending
stream event. Saturation reports `buffer_full`, never an implicit successful ACK.
Native runtime, terminal/PTY and MCP peers still use Message Hub for **real**
operating-system process boundaries.

`src/runtime.public.ts` owns the bootstrap and lifetime of Chat Workspace.
`src/backend/` owns Session and database composition, history, paging, model
selection and the render publisher. `src/ui/` owns the renderer, state,
resynchronization and embedded Host contribution. `src/presentation/`
owns the React presenters (navigation, chat, tool renderers and MCP panel).
The `src/protocol.public.ts` entry owns the process-neutral UI contract,
and `src/prompt/` owns the Session-facing workspace prompt templates.
The independent `internal/session` and `internal/event_dispatcher` packages
retain their build/test contracts under the package owner. The `lib/` leaves
(`parse_token`, `tool_status`, `conversation_list`,
`manager_conversation`, `history_paging`) also live here, preserving their
independent public APIs.
The plugin entry remains a narrow launcher and descriptor; the standalone
Electron Host embeds it exactly as before.

`src/server.public.ts` owns the Chat Workspace's loopback HTTP/SSE bridge
for its Chromium Renderer. Its API requests invoke package backend logic
directly; neither this presentation channel nor the SQLite operations use
Message Hub / Plugin Service for their in-process dispatch.

## Renderer boundary and limitations

The Chromium Renderer is **not** in the backend's JavaScript address space.
It still receives presentation changes through the existing local HTTP/SSE
channel, with DB-backed resync on a stalled connection. Within Chat Workspace,
the backend calls the render publisher directly; it does not route render
events through Message Hub.

The durable event dispatcher still owns the original raw Session buffer.
Live tool rows are projected immediately; each event gets a durable ACK only
after its idempotent `append_delivery` succeeds. A failing writer retains
uncommitted events, announces the backlog in the UI and retries with bounded
backoff. A silent SQLite hang emits the same warning after three seconds,
without fabricating a failed commit or ACK. Once the backlog commits, the
warning clears and the Renderer re-synchronizes against history.

The direct library request queue is bounded but the raw Session event queue is not yet
byte-bounded or disk-spooled. A process crash while SQLite is stalled may
still lose events buffered only in memory. Long synchronous plugin work can
still block the backend event loop. Future improvements include a durable
emergency spool, DB write batching and per-owner fairness.

The presenter dependencies are declared in this package manifest. During the
monorepo transition, link `package/chat-workspace/node_modules` to the existing
`plugins/chat-workspace/node_modules` for local development, ensuring React
components and the legacy test harness resolve **one React instance**. An
independent package install is also possible, but tests must share the same
React runtime.

## Tests

```sh
bun test package/chat-workspace/tests
bun test plugins/chat-workspace/test
npm --prefix plugins/chat-workspace run typecheck
npm --prefix plugins/chat-workspace run typecheck:backend
npm --prefix package/chat-workspace/internal/event_dispatcher test
npm --prefix host/desktop run build:js
npm run verify:quick
npm run verify:semantic
```
