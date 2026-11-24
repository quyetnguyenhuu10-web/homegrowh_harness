# G4 canonical history reconstruction

Implemented history.rs from the existing conversation-store message_body.ts,
tool_history_validation.ts and paired-event SQL read contract.

- Ordered raw/canonical SQLite read in a single snapshot, bounded to 128 MiB
  of serialized records / 262144 events. Invalid normalized fragments fail
  closed; no implicit legacy backfill or reinterpretation of provider raw data.
- Preserve exact Native Responses output items, request grouping, content and
  reasoning snapshots, tool indices, tool results, generated image references,
  and latest completed compaction with matching stream/loop current snapshot.
- Suppress duplicate session tool calls and generated image items using Native
  identities; suppress matching late content snapshots. Incomplete tool
  histories reject before a subsequent model request.
- HTTP canonical history uses original rootJson safe integer/decimal-string
  conversion; internal Native values retain tagged uint64.
- PreparedModel::build_registration_from_store reads prior committed canonical
  history directly from Catalog-owned SQLite. Current input remains Chat-owned.
  The composer must recover pending journals and fence concurrent Sends first.
- Prior user text follows messageBodyFromEvents as currently implemented in
  TypeScript; this is not a separate image-upload or current-input subsystem.

## Actual Native execution

Both existing loopback Native request fixtures now create a committed prior
user/assistant event pair through the journal and reconstruct registration from
SQLite. The provider asserts the original prior messages are present in the
actual Native HTTP request body. After closure the store also reconstructs
the resulting text and all three tool results for the batch fixture.

Real Native ready, registration/close, normal Request and single/batch Request
all passed. Full suite: 139 unit + 6 integration tests passed; fmt, clippy
with warnings denied, and build passed. No G2/G3 restart or production cutover.

Still needed: Native resident pool, independent cancellation/control ownership,
complete Send orchestration and seal, remaining public routes and production
composition. Live PTY producer connection remains separate.
