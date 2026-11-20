# @hh/file-change-ledger

Headless confirmed file-change ledger, inverse-edit planning and explicit Undo
result application. TypeScript-only source; dependency-free ESM and declarations.
No React, Node/DOM APIs, filesystem, native tools, transport, clocks or timers.

## Standard package lifecycle

Run `npm ci`, `npm run typecheck`, `npm run build`, `npm test`, `npm pack` in this
package. Install its tarball with npm and import `@hh/file-change-ledger`. No source
aliases, install hooks, runtime/peer dependencies or private subpath exports.
`private: true` prevents accidental registry publication.

```ts
import { createFileChangeLedger, planInverseEdits, applyUndoResult } from '@hh/file-change-ledger'
const ledger = createFileChangeLedger()
ledger.register({ id: 'call-1', order: 0, operations: [
  { kind: 'edit', path: 'canonical-file-id', oldContent: 'before', newContent: 'after' },
] })
// Feed only outcomes validated by the application/native adapter.
ledger.settle('call-1', [true])
const snapshot = ledger.snapshot()
const plan = planInverseEdits(snapshot.edits)
// Caller authorizes paths and executes plan. Never fabricate a native result.
const next = applyUndoResult(snapshot.edits, plan[0], {
  path: plan[0].path, ok: true, error: null,
})
```

## Contract and ownership

- Each instance owns one batch ledger. `register` takes a nonempty ID, explicit
  nonnegative safe-integer execution order and normalized edit/write operations.
  Paths are opaque canonical identities supplied by the caller. They are NOT a
  permission decision; normalize/canonicalize them consistently outside the SDK.
- `settle(id, outcomes)` requires one boolean outcome per requested operation.
  Missing/malformed outcomes fail before mutation. Only explicit successes count.
  Equal replay is idempotent; conflicting identity/order/outcome replay fails.
- `snapshot()` returns fresh independent file totals and reversible edit records,
  ordered by execution order, not result arrival. Equal file paths group together.
- Additions/deletions count supplied operation content lines, NOT Git/filesystem
  diffs. CRLF is treated as one line break; an empty string contributes zero lines.
  A write contributes supplied content but no invented previous content, deletion
  count or inverse edit. Each successful operation increments the file edit count.
- `planInverseEdits(edits, selectedIndexes?)` produces inverse content replacements
  in reverse execution order, retaining original edit indexes, including repeated
  edits to the same path. Explicit selections must be unique unfinished indexes.
  Omitting selection plans all unfinished edits; passing [] plans nothing. No I/O
  or retry happens. The application alone chooses a retry selection.
- `applyUndoResult(edits, planned, outcome)` validates path, original index,
  inverse content and success/error consistency, then returns a new edit array.
  Only actual success marks that index done. A failure remains unfinished; the
  supplied error object is not rewritten or mutated. Already-finished/stale plans
  cannot be silently reapplied. This is NOT durable completion confirmation.

Ingress operation data and output snapshots are isolated. Instance state is never
shared globally. Errors have exactly `source, operation, type, message, data[],
causes[]`, with generated diagnostic stacks. No exceptions are swallowed to turn
missing native proof into success.

## What stays in the application

Native/provider/Execute wire parsing and correlation; path authorization/realpath;
process execution; manifests, migrations and durable attempt history; clock/IDs;
Session ownership; UI events; retry scheduling and durable completion ACKs. This
SDK does not depend on tool-status or any other repository SDK. The application
composes independently normalized inputs at its boundary.

## Tests and package independence

Unit tests cover ordering, replay, isolation, partial outcomes, line counts,
repeated-file inverse order and wrong/stale Undo identities. npm pack/install uses
an empty offline cache in this project's ignored `.test-artifacts/` directory;
fixtures are deleted in finally. The runtime consumer can read only its own
fixture, not repository source or ancestor node_modules. Declarations are checked
in NodeNext and Bundler with ES2022 and no Node/DOM types. No outside-repository
test directory or application asset is required.
