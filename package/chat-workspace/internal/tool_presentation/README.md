# Chat Tool Presentation Dispatcher

`@hh/tool-presentation-dispatcher` belongs to Chat Workspace. It parses original
native EventPort tool snapshots/results through `@hh/tool-status`, projects
tool rows, tracks active native terminal allocations, and merges terminal
output in Chat memory. It has no database handle, session journal, SQLite
adapter, filesystem receipts, or persistence switch.

The public `createToolPresentationDispatcher({ document, ui?, onError?, now? })`
exposes `sessionBuffer(owner, sendId).push(...events)`, `rows(owner)`,
`nativeCommands(owner, sendId)`, `ownsActiveTerminalRun(...)`,
`terminal(owner, batch)`, `dispatchTerminal(owner, inbox)`,
`restore(owner, history?)`, and `dispose()`.

The physical terminal inbox owner acknowledges a batch after `terminal()`
resolves. `dispatchTerminal()` additionally accepts an explicit inbox with
`readBatch`/`ack` callbacks, for consumers that own that inbox directly.
Native terminal starts grant the exact active process identity used by
`ownsActiveTerminalRun`; rendering a tool's arguments never grants that right.

`restore(owner)` returns the resident row snapshot. For cold hydration,
`restore(owner, { events, terminals })` accepts history supplied by its
caller, with each event carrying `sendId`. Loading durable history, terminal
cache reads, Session checkpoints, and committing native events are the
responsibility of Root or the caller with the corresponding ownership.

`markFailedUserMessage(inputId)` flags the matching Chat-held original user
event during the active presentation lifetime. A durable failure mark must
be applied by the authoritative Session event owner.
