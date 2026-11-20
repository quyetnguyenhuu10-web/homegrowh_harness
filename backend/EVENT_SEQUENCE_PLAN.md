# Slice 5A — Backend-authored durable event stream (local-only)

## Goal and ownership

Keep the existing Chat Workspace HostEvent/ReadonlyFolderEvent object model
and SSE data payload unchanged. Add a single Backend-authoritative event
sequence persisted before broadcast, so a future Gateway adapter can read
exact missed event bodies after losing its SSE connection.

### Implementation boundary

- The canonical backend runtime owns one SQLite event journal rooted in the
  *trusted configured databaseRoot*, with a UUID epoch stored alongside the
  SQLite file. The independent @hh/sequence-journal library owns FULL-sync
  monotonic outgoing sequence, immutable body bytes and SHA-256; Backend
  injects that library into its event_journal.shared_leaf.
- All event bodies are serialized exactly as legacy SSE (including bigint
  conversion) and journaled synchronously before any socket.write. Any event
  emitted before the HTTP listener is ready goes directly into the journal.
- HTTP/SSE owner projects one private global Backend stream to the local
  tokenized loopback endpoint; the existing LAN/mobile endpoint remains
  data-only and cannot access the new read-only replay route.
- Existing standalone HTTP Public/tests that do not supply a journal remain
  legacy-compatible, with no synthetic SSE IDs.

## Backend loopback protocol (not public to clients)

- SSE GET <bearer>/events: legacy data JSON unchanged. With a journal,
  includes id: {streamEpoch}.{sequence}; new connections without a cursor
  subscribe to new data only, as before.
- SSE accepts Last-Event-ID or ?after=epoch.sequence (and explicit after=0),
  replays exact original journal bytes before registering for live events.
  More than 512 records pending returns HTTP 409, NEVER silently skips the
  excess; use read-only pagination first.
- GET <bearer>/events-after?after=epoch.sequence&limit=64 is local-loopback
  ONLY, default after=0, limit 1..512, returns streamId, streamEpoch,
  headSequence, nextSequence, hasMore and original immutable events:
  {id,sequence,messageId,bodyHash,bodyJson}. Query is read-only.
- Invalid/future/foreign epoch cursors refuse advancement (400/409), and
  journal failure refuses future event stream/replay (503) instead of
  manufacturing finalization. No event is recreated from POST /api ACK.
- Stream epoch and SQLite file form one recovery unit; a missing partner
  fails startup rather than resetting sequence under a previously used ID.

## Tests and proof

- Node 24 actual TCP HTTP/SSE: persisted payload/hash, stable restart epoch,
  Last-Event-ID replay, live event after GET completion, bad/stale/future
  cursor, bound pagination of 520 events without skipping sequence 513,
  128 live events after process/listener restart.
- Fail closed: oversized payload above @hh/sequence-journal's existing
  1 MiB event bound poisons the SSE stream, preserves committed head, never
  writes unjournaled SSE; orphaned epoch/database fail startup.
- Independent backend typecheck/build, old plugin backend compatibility
  build, Node tests, scoped lint and root strict source boundary 0.

## Important blockers (not implied complete)

1. Backend journal and canonical Session event-store are separate SQLite
   transactions. A native Session failure between its own DB commit and
   this journal append may require *authoritative Session resync*. There
   is no cross-DB atomicity claim.
2. Backend event stream is a single V0 backend-global log, not per-user/view
   ACL. The **server** must authenticate tenant/device/conversation and
   filter/fan-out into its separately sequenced Gateway→App stream. Do not
   expose backend event bearer to any external client.
3. No authenticated Gateway subscription/cursor persistence or outbound
   application ACK is implemented by this backend slice; higher-priority
   event scheduling is owned by existing Gateway priority transport.
4. Event journal currently retains all event bodies. No quota, GC,
   compaction, snapshot watermark protocol or guarded retention policy yet.
   Each body is bounded to 1 MiB by sequence-journal; larger records fail
   closed and require an explicit protocol design before production.
5. DatabaseRoot must have a single active backend writer. Running Host
   legacy and server-owned Backend concurrently on that root remains
   prohibited pending a single-writer fencing owner.

## Verification recorded — 2026-11-19

- Canonical backend tests: npm --prefix backend test **27/27 PASS**,
  including 7 new native Node HTTP/SSE/SQLite/replay tests.
- Canonical backend typecheck: **PASS**.
- Legacy package/chat-workspace TypeScript typecheck: **PASS**.
- Root canonical Electron Node + real SQLite Host bootstrap:
  node --test host/desktop/test/workspace-electron-node.test.mjs
  **2/2 PASS**.
- Server-owned real backend process + private HTTP suite:
  npm --prefix server test **33/33 PASS**.
- Scoped oxlint on new authored event journal/HTTP source and tests:
  **0 warnings/errors**.
- Strict source-boundary gate: **0 violations** across 1,697 source files.
- The canonical backend builder now skips rebuilding the already-current
  shared error-contract artifact, avoiding an unnecessary Windows
  concurrent copy-file conflict without editing that dependency's source.

### Next integration slice (server/Gateway owner, not this backend module)

1. Consume authenticated loopback /events-after on bootstrap from the
   persisted Backend→Gateway applied cursor; verify bodyHash, stream epoch
   and every contiguous sequence before advancing the Gateway journal.
2. Read SSE id/data live without manufacturing events from HTTP admission
   responses; on reconnect, reconcile 409/gap through read-only replay.
3. Derive per-user, per-client, per-conversation delivery scopes from
   authoritative Gateway owner mapping, not client-supplied view IDs.
4. Prioritize verified Backend events and fan out Gateway→App envelopes
   through existing priority-transport lanes; persist downstream ACK/cursor.
5. Only after end-to-end Send/Stop/Pause and replay parity pass, cut over
   Desktop/Mobile/Web client SDKs and remove Host legacy spawn.
