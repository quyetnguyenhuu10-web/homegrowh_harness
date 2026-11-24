# Chat Workspace — package-owned composition and renderer

The standalone Rust backend lives in `rust/`. Its independent source build,
installation assets, explicit configuration and startup instructions are in
[rust/standalone/README.md](rust/standalone/README.md). The TypeScript
architecture below describes the retained legacy implementation.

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
resynchronization and embedded Host contribution. The headless [`@hh/chat-client`](../chat-client/README.md) SDK owns client-side
viewport reconciliation, Send recovery and explicit resync; application adapters
supply buffers, wire decoding, storage and transport. The independent
[`@hh/chat-ui-react`](../chat-ui-react/README.md) SDK owns the React presenters,
CSS and dictionaries. Production consumers use its enumerated public exports,
not its source tree; Host layout/Overview integration is injected by this application.
The independent [`@hh/chat-presentation-core`](../chat-presentation-core/README.md)
provides presentation buffers/activity/display handles, and
[`@hh/composer-selection-core`](../composer-selection-core/README.md) provides
selection/search operations. This application composes their public packages and
injects the selection port into React; SDKs do not import one another.
See [migration and build/reinstall commands](../../docs/PRESENTATION_COMPOSER_SDK_INTEGRATION.md).
The `src/protocol.public.ts` entry owns the process-neutral UI contract,
and `src/prompt/` owns the Session-facing workspace prompt templates.
The independent `internal/session` and `internal/tool_presentation` packages
retain their build/test contracts under the package owner. Root owns separate
Session persistence under `backend/internal/session_persistence`; the former
shared event-dispatcher package is not a runtime dependency. The standalone
[`@hh/parse-token`](../../lib/parse-token/README.md) SDK owns the pure text-delta
interpreter and its public rules asset; this application retains transcript
accumulation and row identity. The standalone [`@hh/tool-status`](../../lib/tool-status/README.md) SDK owns
pure tool-event projection, result decoding and its deterministic lifecycle
reducer. Runtime scheduling, durable delivery and ACKs remain application-owned.
The remaining `lib/` leaves
(`conversation_list`,
`manager_conversation`, `history_paging`) also live here, preserving their
independent public APIs.
The independent [`@hh/conversation-timeline`](../conversation-timeline/README.md) SDK
owns ordered row merge/handoff, payload-free viewport cursors and text accumulation.
The existing row worker hosts its single timeline; application adapters retain
native events, provider/tool parsing, DB hydration/retry and the four-worker policy.
See [Timeline SDK integration](../../docs/CONVERSATION_TIMELINE_SDK_INTEGRATION.md).
The independent [`@hh/native-file-lock`](../native-file-lock/README.md) SDK owns the
native lock protocol client shared by Desktop and CLI; application adapters retain
executable discovery, local reader leases, permissions and retry policy.
[`@hh/file-change-ledger`](../file-change-ledger/README.md) owns confirmed change
aggregation and inverse-edit planning; native decoding, execution and durable Undo
confirmation remain application-owned. See [File Lock / Ledger integration](../../docs/FILE_LOCK_LEDGER_SDK_INTEGRATION.md).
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

Presenter dependencies belong to `package/chat-ui-react`; React/React DOM
are SDK peers. The application installs packed local SDK artifacts with
`install-links=true`, not mutable source junctions. `npm run chat:install`
builds producer SDKs before installing consumers; app builds use their installed
artifacts. Existing source-level regressions use `test/react-peers.ts` to share
the consumer's real React instance.

## TypeScript-only source

Production source under every package-owned `src/` tree (including `internal/`
and `lib/`) must be `.ts`/`.tsx`, never `.js`, `.jsx`, `.mjs` or `.cjs`.
`npm run check:source` scans the filesystem, including new/untracked files;
`npm test`, `npm run typecheck`, the backend build and root verification enforce
this rule. Tests/scripts and generated `dist/` output may still use JavaScript.
Imports ending in `.js` remain valid TypeScript module specifiers, not JS source.

The two worker entries are `src/database_service.worker.ts` and
`src/backend/session_row_ram.worker.ts`. Source execution loads TypeScript;
the backend build emits `database_service.worker.mjs` and
`session_row_ram.worker.js` alongside `runtime.mjs` for Electron/Node.
No production runtime transpiler or Bun runtime is required.

### Backend composition responsibilities

- `backend/host.public.ts`: public requests, active/native ownership, approvals,
  permission writes, renderer delivery and ordered shutdown.
- `backend/host.models.support_public.ts`: model snapshots, revision/token,
  extension definitions and ordered per-conversation selection writes.
- `backend/host.history.support_public.ts`: derived history checkpoints,
  coalesced indexing and paging into the existing row RAM owner.
- `backend/host.send.support_public.ts`: canonical context and per-Send event,
  transcript/image/file projections. Native lifecycle/cancellation stays with
  the host and Session APIs; DB ACKs never release native ownership.

These support groups are composed directly by the host, not chained through
one another. Worker timeline ownership and six-field error propagation are
unchanged; this refactor does not change the public wire protocol.

## Sidebar conversation pages

The navigation SDK can emit **Open with sidebar** intent. The application opens
an opaque page through the generic Host tab port; each page composes its own SDK
viewport while sharing the backend conversation and the application Send ledger.
X releases presentation only, never a Session or terminal. See
[sidebar ownership and tests](../../docs/CHAT_SIDEBAR_TABS.md).

## Local SDK integration

Client SDK ownership, lifecycle and standalone commands:
[Chat Client SDK integration](../../docs/CHAT_CLIENT_SDK_INTEGRATION.md).
Native window capabilities live in `src/ui/host_adapter.ts`; HTTP/SSE and upload
remain in `src/ui/transport.ts`. Neither belongs to the headless SDK.

Use `npm run chat:install` from the repository root to replace only the recognized
legacy node_modules junction and install the owners in dependency order. Then
`npm run chat:build` and `npm run chat:check`. See
[Chat UI SDK integration](../../docs/CHAT_UI_SDK_INTEGRATION.md). Do not manually
copy the SDK into the launcher or share the launcher's node_modules directory.

## Tests

```sh
npm --prefix package/chat-workspace run typecheck
npm --prefix package/chat-workspace test
bun test plugins/chat-workspace/test
npm --prefix plugins/chat-workspace run typecheck
npm --prefix plugins/chat-workspace run typecheck:backend
npm --prefix package/chat-workspace/internal/tool_presentation test
npm --prefix host/desktop run build:js
npm run verify:quick
npm run verify:semantic
```
