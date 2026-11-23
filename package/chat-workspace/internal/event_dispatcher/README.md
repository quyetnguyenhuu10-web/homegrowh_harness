# Retired combined dispatcher test fixture

This directory is **not** a supported runtime dependency. Its former package
name `@hh/desktop-event-dispatcher` has been withdrawn and package exports are
closed. The preserved legacy tests cover historical combined dispatcher
behaviors; new production code must depend on Root-owned
`@hh/root-session-persistence` or Chat-owned
`@hh/tool-presentation-dispatcher` separately. Do not add new callers here.

The material below documents historical behavior for test comparison only.

Public API: `createToolEventDispatcher(options)` in `src/dispatcher.public.ts`.
Host owns correlation and delivery; this package does not execute or approve
tools, select providers, or change Session policy.

## Compose public APIs

```ts
const dispatcher = createToolEventDispatcher({
  document: toolStatusJson,
  database, // resolved database.events Plugin Service handle
  locateConversation: id => metadata.databaseFor(id),
  ui: {
    bufferFor: id => visibleConversation === id ? buffers.get(id) ?? null : null,
    onToolReady: (id, row) => {
      // The presentation owner decides whether a live page accepts NEW rows.
      if (pages.isLive(id)) buffers.get(id)?.append([row])
    },
  },
  onError: reportStructuredError,
})
await terminalInbox.start() // one Desktop-owned Hub address before any Send
const unsubscribe = dispatcher.connectTerminal(terminalInbox)
const runId = crypto.randomUUID() // retain this source identity on reconnect
await sessionApi.send(input, dispatcher.sessionBuffer(input.conversation_id, runId))
await dispatcher.flush(input.conversation_id)
// Keep inbox and dispatcher alive after Send: resident commands may still run.
```

This is a port-contract example. Adapt the DSL-validated row to the UI's public
`ChatRenderItem` at the presentation boundary. Production code imports no UI
implementation, Session internals or Plugin Loader.

Only `onToolReady` can introduce a live row. Result/PTY updates call `update`
only if `snapshot()` contains the exact row ID. Hidden conversations, trimmed
rows and unloaded pages get no visual mutation; DB processing continues. UI
exceptions are reported independently and do not prevent DB commit or ACK.
`refresh(id)` reconciles already-loaded rows later.

## Identity and lifecycle

Identity is `(conversationId,runId,turnId,callId)` with a deterministic SHA-256
row ID. Run scope handles native turn counters restarting. Native results omit
turn_id: within one owner/run, the highest matching snapshot sequence not
exceeding the result sequence supplies the turn. Old replays cannot attach to a
later turn with the same call ID.

Drafts do not start rows. Ready snapshots need decoded object arguments and
required display fields. Session retains real schema validation and approval.
Ordinary results complete their row. Run/Write results only bind the native
`(conversationId,terminalId,commandId)`; multiple calls can share a command.
PTY may precede the result. Another command's finish cannot complete this one.
Failed creation without a command has a separate completion transition.

## Delivery and persistence

**Ownership rule:** Durable Session Commit Journal filesystem I/O, portable
codec and receipt contract live in `backend/src/backend/` and are supplied by
the conversation SQLite owner via the explicit `journal` port. The shared
dispatcher does not implement filesystem journal I/O. Chat Workspace's
`projectionOnly` dispatcher never receives this port and cannot write a local
Journal or SQLite Session batch. Root supplies it in both Root Backend entrypoints.
Root regression and format tests own journal persistence; projector tests verify
that Chat's checkpoint/recover/close cannot write a receipt.

Queues expose non-destructive batches with a processed cursor. ACK covers only
successfully persisted/processed records; newer pushes survive. Automatic wakes
suspend a failed conversation; `flush` or `dispatchTerminal` explicitly retries.

`database.events.append_delivery` atomically stores event and receipt.
`append_terminal_delta` atomically stores ANSI bytes, native command,
stream/cursor receipt and finish. Gaps, changed data under a reused cursor and
output after finish are errors. Identical retries do not append twice.
The bubble finishes after final ACK. If its reply is lost after the worker
committed it, the next processed cursor is equivalent positive evidence.

`inbox.reconnect(newHub)` replaces transport to the same endpoint explicitly,
retaining workers and cursors, without recreating a crashed worker. These are
Host processing ACKs, not Message Hub accepted/delivered receipts. Uncommitted
RAM does not survive process failure; committed history does. Exactly-once
transport across crashes before DB commit is not promised.

## Restore and cleanup

`restore(id)` reads that owner's events, rebuilds rows with the same parser,
then reads Terminal History by the native three-ID association (conversation
selects the DB file). PTY stays outside model context. The caller pages/appends
returned rows; restoration never inserts unloaded visual rows itself.

Flush before dispose if draining is required. Dispose detaches subscriptions
and waits for active lanes, without closing caller-owned Session/Hub resources.
`nativeCommands(conversationId, runId)` returns detached ID snapshots for resources
linked to that run, independently of loaded UI rows. Host cleanup uses its own
Send/run IDs; loading old history does not transfer resource ownership to it.

## Tests and remaining scope

`npm test` builds dependencies and tests public Session Send through buffer,
dispatcher and real SQLite; real workers; reused IDs; reordered PTY; lost ACK
and reply; independent DB/UI delivery; and replay. The Bun test uses the actual
public UI render buffer and SQLite. Tool projection and Lean tests belong to the independent `lib/tool-status`
SDK. This package uses installed `@hh/tool-status` public exports and does not
rebuild its producer or read its source; install dependencies before building.

This package's Native Session/Hub peers are simulated at their public protocol
boundaries. The separate Electron shell at `../../README.md` has a real native
Session/Hub loopback-model E2E test (`npm --prefix host/desktop run test:e2e`
from the repository root). `npm --prefix host/desktop run test:terminal` adds a
real native PTY, verifies live output before/after Send and matching completion,
and checks both output stages in SQLite. Image tests also create a fresh dispatcher and
restore the same browser image sources from the original SQLite content parts.
