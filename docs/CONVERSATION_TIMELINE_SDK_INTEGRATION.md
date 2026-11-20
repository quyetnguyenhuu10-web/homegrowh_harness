# Conversation Timeline SDK integration

## Boundary

`package/conversation-timeline` builds the independent, dependency-free
`@hh/conversation-timeline` ESM/types package. It owns three deterministic primitives:

1. Ordered row storage/merge, resident-vs-history precedence, ordinal placement,
   explicit active-run markers and correlated handoff.
2. Payload-free bounded viewport selection and row mutations.
3. Provider-neutral text accumulation, stream sequencing, frames and explicit EOF.

The SDK does not depend on application/Session/wire types, other repository SDKs,
React, Node, DOM, SQLite, file access or worker APIs. The only entry is its package
root. No initialization hook installs/builds an application.

## Application composition

- `session_row_ram.worker.ts` constructs one SDK timeline per conversation inside
  the existing worker. `session_row_ram.ts` still owns four workers, affinity,
  request IDs, cloned RPC, crash handling and shutdown. There is no extra timeline
  alongside the SDK. Its explicit identity copier is safe only inside that worker
  boundary; normal SDK consumers get isolated ingress/egress copies by default.
- `backend/paging.ts` injects snapshots into an SDK window. PAGE_SIZE=120,
  MAX_RENDER_ROWS=240, DB hydration, bounded anchor probing, active-RAM-only opens
  and the explicit missing-anchor fallback stay in the application. The legacy
  loader explicitly requests `keepLiveTail` during an untrimmed Older page; the
  SDK never assumes a live-tail buffering policy or performs I/O itself.
- `backend/transcript.ts` selects the exact provider/endpoint, invokes the public
  parse-token SDK, validates the wire event and supplies fragments to the text
  accumulator. Existing SHA-256 row IDs and native aggregate stream identity are
  unchanged; the app passes Date.now() only at its explicit EOF boundary.
- Tool DSL normalization/lifecycle still belongs to tool-status. Canonical-event,
  Cancel/Summary/media/file-change projection in `display_projection.ts` and
  `history.ts` remains an application adapter. The new SDK does not duplicate that
  DSL, reinterpret native events or acquire native completion authority.
- DB transactions/journals, retry policy, Session execution, consent, permissions,
  model-context history, renderer recovery, HTTP/SSE and Node/Electron bootstrap
  remain with their current owners.

Handoff still requires native close/release proof and the durable checkpoint.
`handoff` returns void; the worker sends only its correlated ACK. Existing Host
activity settles client metadata without replaying row payloads. No wire protocol
or permission/lifecycle contract changes.

## Install/build ownership

From the SDK directory use `npm ci`, `npm run build`, `npm run typecheck`,
`npm test`, `npm pack`. Its own TypeScript compiler is a dev dependency only.

For repository composition:

```sh
npm run chat:install -- --plan
npm run chat:install
npm run chat:build
npm run chat:check
```

The explicit application installer builds the Timeline SDK before both consumers:
`package/chat-workspace` and `plugins/chat-workspace`. Both declare the SDK as a
local package dependency. `--install-links=true` installs packed artifacts, not
source junctions. Production adapters import only `@hh/conversation-timeline`.
After SDK development, build and reinstall its artifact before rebuilding the app;
never add a source alias or implicit dependency-install fallback to an app build.

## Verification

- SDK unit tests: merge/order/ordinals, ownership, invalid-input atomicity, explicit
  handoff without row replay, window bounds/tail policy, text sequence/snapshots.
- Artifact test: real `npm pack`, offline install into a separate temporary
  consumer with an empty cache, no symlink, private-subpath rejection, NodeNext
  and Bundler declaration checking using ES2022 without Node/DOM types. The
  consumer runtime has Node filesystem permission only for its own fixture, so
  ancestor repository source/node_modules cannot satisfy an undeclared import.
- Application regressions: real worker_threads, active Session RAM, indexed
  Older/Newer, concurrent live/durable pages, streaming IDs and focus/resync.
- Root quick gate checks the SDK's TypeScript/source boundary. Semantic gate also
  runs the SDK's own typecheck/build/tests without disabling existing checks.
