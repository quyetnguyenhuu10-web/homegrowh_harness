# @hh/conversation-timeline

Headless ordered conversation timeline, bounded viewport cursor and streaming-text
accumulator. Extracted from Chat Workspace, but independent of that application's
source, wire types, React, DOM, SQLite, native Session, worker_threads and transport.
No runtime, peer, local `file:` or sibling SDK dependencies. Source is TypeScript;
the package ships ordinary ESM and declarations, not a TypeScript runtime.

## Standard package lifecycle

```sh
npm ci
npm run typecheck
npm run build
npm test
npm pack --dry-run
npm pack
```

Run these commands in this package. Build uses this package's own TypeScript dev
dependency and emits only `dist/`; it never installs dependencies or modifies an
application. Install `hh-conversation-timeline-0.1.1.tgz` in an independent consumer
with `npm install <tarball-path>`, then import the public package root. Source and
private `dist/*` subpath imports are deliberately not exported. `private: true`
prevents an accidental registry release; publishing/version policy is separate.

## One timeline, caller-owned lifecycle

```ts
import { createConversationTimeline, createTimelineWindow } from "@hh/conversation-timeline"

type Row = { id: string; content: string; sendId?: string; activeSessionId?: string }
const timeline = createConversationTimeline<Row>()
timeline.restoreRows([{ id: "history", content: "Saved" }], "latest", [10n])
timeline.begin("send-1")
timeline.remember({ id: "answer", content: "Live" })
// A delayed durable snapshot cannot overwrite a resident/live row.
timeline.restoreRows([{ id: "answer", content: "Stale" }])

const cursor = createTimelineWindow<Row>({ pageSize: 20, maxRows: 40 })
const change = cursor.open(timeline.rows())
// The caller delivers change to its one rendered viewport.

// Call ONLY after the caller has confirmed its real native/resource boundary:
timeline.handoff("send-1") // void: no rows replayed or copied back on completion
```

- `remember` updates a stable ID in place; a new ID appends. Unkeyed rows are
  returned but not stored. Caller event order is authoritative; this API does not
  infer event recency from row content or wall-clock timestamps.
- `restoreRows(history, direction?, ordinals?)` inserts missing historical rows
  around resident anchors/optional bigint ordinals. Existing IDs always retain
  their resident content and position, including while a run is active.
- `begin(sendId)` and `handoff(sendId, remove?)` require explicit correlated owner
  calls. A wrong handoff ID fails without releasing ownership. Paging, a tool
  result, HTTP acceptance, a DB ACK or an elapsed timer never ends a run.
- `handoff` clears only this run's active markers, preserving content and tool
  lifecycle. An optional caller predicate removes explicitly rejected rows. The
  predicate is evaluated before state changes; failure leaves the run owned.
- `get`, `rows`, `activeRows`, `has`, `size`, `remove`, `isActive` are explicit
  operations. No automatic I/O, retries, polling or background housekeeping.
- Each instance has ONE ordered row store. The application creates an instance
  per conversation where it belongs; it does not keep a duplicate SDK timeline
  alongside its existing one.

Default ingress/egress copying uses `structuredClone`, isolating nested payloads.
A custom `copy(row)` must maintain the caller's ownership contract. An identity
copier explicitly transfers references and is suitable only when another boundary
already isolates them (e.g. the application-owned worker message queue). The SDK
never creates a worker, chooses its count, or transfers ownership between processes.

## Payload-free window cursor

`createTimelineWindow({pageSize,maxRows,hasOlder?})` stores IDs/boundary metadata,
not row payloads. Supply the latest canonical snapshot to `open`, `sync` or `page`.
`page(rows,{direction,requestId})` emits append/prepend/trim mutations and correlated
boundary metadata. `live(row)` advances a tail cursor; `range(rows)`, `ids`,
`atTail`, `hasOlder` and `setHasOlder` let an application plan its own history reads.
The optional third argument `page(rows,request,{keepLiveTail:true})` explicitly
preserves an untrimmed live-tail cursor while the caller buffers concurrent live
events during an Older load; the default follows the supplied snapshot strictly.

Trimming a viewport never trims the source timeline. `sync` on a historical window
returns `{atTail:false,rows:[]}` and leaves the cursor alone. Page size, maximum
mounted rows, history-loader strategy and stale-anchor recovery are application
policy. There is no hidden DB reader, fallback or retry in this SDK.

## Provider-neutral text accumulation

```ts
import { createTextTranscript } from "@hh/conversation-timeline"
const text = createTextTranscript({
  rowId: ({conversationId,sendId,streamId,channel}) =>
    JSON.stringify([conversationId,sendId,streamId,channel]),
})
text.delta({conversationId:"a",sendId:"s",streamId:"stream",timestampMs:100,
  sequence:0,fragments:[{channel:"content",text:"Hello "}]})
text.snapshot({conversationId:"a",sendId:"s",streamId:"stream",timestampMs:120,
  channel:"content",content:"Hello world"})
text.finish(130)
```

The caller supplies parsed fragments, exact native/provider stream identity,
sequence and timestamps. Duplicated/older delta sequences are ignored per
conversation + send + stream; text/whitespace/Unicode are preserved exactly.
Content and reasoning remain separate rows. `lastSequence(identity)` lets a wire
adapter discard an old event before decoding its JSON. `snapshot` replaces accumulated text
without appending it again. `finish(atMs)` is an explicit presentation boundary,
not native completion detection, and removes streaming markers. No implicit clock.

The row-ID callback must be deterministic, collision-free and stable across live
and durable projection. The application may retain existing SHA-256 IDs; the SDK
neither imports Node crypto nor changes an application's existing IDs. If a provider
has independently displayed output scopes, include that scope in the supplied
stream identity; aggregate native streams may deliberately use one aggregate ID.

## Errors and portability

Errors have exactly `source, operation, type, message, data[], causes[]`. Supplied
structured errors retain their identity; copier/identity/predicate failures retain
original exception diagnostics. Validation is performed before changing owned
state. Payload/event normalization and the application's public error schema remain
at its adapter boundary.

Public declarations require only ES2022, no DOM or Node type packages. Modern
browsers and Node can run the built ESM. Node >=22 is the supported build/test
runtime; Node-specific APIs are used by scripts/tests only.

Tests exercise ordering, stale history, ordinals, active handoff, viewport bounds,
text sequencing, independent owners, failures and ownership. A real packed consumer
installs offline with an empty npm cache, checks public ESM/declarations, rejects
private imports, and runs with Node filesystem permissions allowing only its own
fixture. `HH_TIMELINE_CONSUMER_ROOT` may select an approved temporary directory;
otherwise the test uses the OS temp directory. No access to repository source or
ancestor node_modules is granted to the consumer runtime.

Chat Workspace integration and remaining application responsibilities:
[CONVERSATION_TIMELINE_SDK_INTEGRATION.md](../../docs/CONVERSATION_TIMELINE_SDK_INTEGRATION.md).
