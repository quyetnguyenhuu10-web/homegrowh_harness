# Session Backend (formerly Root)

Owns execution-session lifecycle, durable event/history storage, recovery,
and the public HTTP/SSE capability API. Native C++ is a separate runtime.
This backend has no dependency on Workspace Backend.

The source package is this directory (Cargo.toml, Cargo.lock, src, configs,
tests). Build with Rust/Cargo and the platform C/C++ toolchain required by
bundled SQLite and ring. No Chat, Desktop, TypeScript runtime or monorepo
source is required for the production build.

```powershell
cargo build --locked --release --manifest-path C:/root-source/Cargo.toml --target-dir C:/root-target
```

Create an installation, e.g. C:/hh-root, containing:

- bin/hh-root-transport-g4.exe from the clean build;
- bin/homegrowth_harness.exe, the compatible external Native multi-call
  executable (Session V2 and Message Hub roles; use the artifact from the
  same public protocol version);
- configs/ copied from this package, including protocol/ and tool_results.json;
- configs/runtimev2.toml copied from runtimev2.toml.example, with an explicitly
  authorized absolute read/execute root and Native executable paths.

The provided runtime example is for Root's Session role. Chat owns tool
execution; any additional Native tool-host artifacts required for a deployed
tool capability must be separately configured by its owner. Provider credential
signatures are supplied by Chat through Send and must already exist in the
configured Native credential store. Root does not read Chat settings or
credentials from a repository.

Run from an unrelated empty working directory:

```powershell
$env:HH_ROOT_API_TOKEN = '<deployment secret>'
& C:/hh-root/bin/hh-root-transport-g4.exe --installation C:/hh-root --host 127.0.0.1 --port 8080
```

The installation path is explicit. Storage is configured relative to backend.toml;
use --database-root and --catalog-db to override storage, --runtime-config and
--protocol-registry to override the corresponding trusted locators. The protocol
registry ships with its referenced JSON assets under configs/protocol. These are
copies of the public Native protocol data, preserving the original schema;
update them together when the public Native protocol changes. No guide is
packaged by Root.

Root reports the actual bound listener as a JSON root_control_ready record.
Use Ctrl+C for normal shutdown, or --supervised true with an owned stdin pipe
for supervisor EOF shutdown. The normal authenticated API is served in
installation mode; catalog-only diagnostic mode is not full Session operation.

## Send guide (GUIDE-001)

POST /v1/session/send requires model.staticConfig.conversation.context_prompt
as a JSON string (including the empty string). Missing, null, or any non-string
is rejected before Send admission. The string is literal content, including
Unicode, line breaks and leading/trailing whitespace. Root projects the admitted
value into Native registration without rewriting or reading a guide file.
The existing exact Send fingerprint includes the guide; retries retain the
admitted configuration and changed guide invalidates previous context reuse.

## Normalized display rows (HISTORY-001)

For display restoration, authenticated POST `/v1/conversation/history/rows`
uses the original durable `display_cache_rows(row_id, ordinal, row_json)`
contract. Its JSON request is:

```json
{"conversationId":"example","selector":"latest","rowCount":120}
```

The selectors are `start` (inclusive), `after` (exclusive), `before`
(exclusive, nearest rows), `latest` and `earliest`. The anchored selectors
require `startRow`, the actual stable display row ID, rather than a raw
event position. All selectors return ascending ordinals. Count is 1–1024;
Root has no Chat page or viewport state.

Unpinned requests synchronize Root's persistent display cache. The pure
Rust reducer and Tool Status DSL are Root-owned source/assets in
`src/display_projection`; no Chat process, source tree or TypeScript runtime
is required. Each transaction consumes at most 64 source events and 64
terminal changes, with keyed prior-row/tool access and persistent
checkpoints. A repeated display ID updates its row without moving its
ordinal. A structural raw-event mutation rebuilds the derived cache; an
unproven prior cache is never returned as a current Root projection.

SSE `history_begin` and `history_end` carry conversationId, selector,
snapshotPosition (raw durable checkpoint, decimal string), snapshotRevision
(opaque string), firstPosition/lastPosition (display ordinals, decimal
strings), firstRowId/lastRowId (stable display IDs), hasOlder and hasNewer.
Empty bounds are null. End adds actual rowCount. The 48 KiB decoded
`history_chunk` framing uses rowPosition as the display ordinal and carries
snapshotPosition, snapshotRevision, offset, totalBytes, and bytesBase64.
The assembled UTF-8 JSON record is `{rowId,ordinal,row}`; ordinal is a
decimal string. A history_error frame preserves the six-field error.

To pin subsequent navigation, echo both snapshotPosition and
snapshotRevision. The revision contains the cached source revision,
mutation epoch, terminal revision and derived row generation; clients
must treat it as opaque. If another refresh or structural mutation
invalidates the snapshot, the request fails with HTTP 409 (or a stream error
if it changed after begin). Root does not mislabel newer rows with an older
snapshot. Read transactions are released between emitted records.

The raw history/lookup routes below remain available to other callers.
Their legacy raw-tool index migration is not required for normalized rows.
The separate legacy Send-proof repair that synthesized historical duration
rows or seals is not performed automatically by this new reducer; full
parity for repaired-only ancient histories requires a bounded repair port.

## Raw durable history row ranges (HISTORY-001)

Authenticated POST `/v1/conversation/history/stream` accepts a JSON object
with `conversationId`, `selector`, `rowCount` (integer 1–1024), optional
`snapshotPosition` (canonical nonnegative decimal SQLite row-position string),
and `startRow` (same decimal format, required only by the anchored selectors).

- `start`: take up to rowCount rows from startRow inclusive, forward.
- `after`: take rows strictly after startRow, forward.
- `before`: take the nearest rows strictly before startRow.
- `latest`: take the last rowCount rows at the snapshot boundary.
- `earliest`: take the first rowCount rows.

All records stream in ascending durable row-position order, including reverse
selection. Root has no Chat page or viewport policy. The optional snapshot
pins a previously observed high-water position; omit it to capture the current
high water. The count is a query bound, not a total history limit. SQL seeks
the INTEGER PRIMARY KEY and limits the selected identities before reading
payloads; Root does not read or normalize the full history on this route.

The response is SSE (one JSON object per data frame):

- `history_begin`: conversationId, snapshotPosition, selector, firstPosition,
  lastPosition (decimal strings, or null for an empty range), hasOlder and
  hasNewer (booleans within the pinned snapshot).
- `history_chunk`: conversationId, snapshotPosition, rowPosition,
  offset, totalBytes, bytesBase64. The assembled UTF-8 JSON record contains
  the raw event and its corresponding canonical fragment (or null).
- `history_end`: the same boundary fields as begin, plus actual rowCount.
- `history_error`: conversationId, snapshotPosition, original six-field error.
  An incomplete stream is not successful completion.

Each chunk contains at most 48 KiB of decoded bytes; a single-frame producer
queue applies backpressure. A record is serialized individually and may
span several chunks. Empty anchored ranges retain the applicable older/newer
flag; row identities can have gaps. No normalization backfill occurs.

### Raw Native tool snapshot lookup

Authenticated POST `/v1/conversation/history/lookup` accepts
`{conversationId,snapshotPosition,beforePosition,runId,callId,turnId?}`.
Snapshot and beforePosition use the decimal row-position format above; before
must be positive and not exceed snapshot. Optional turnId is a canonical
decimal unsigned 64-bit Native turn ID. The response uses the same SSE
framing with selector `tool_snapshot`, zero or one raw record, both navigation
flags false, and the latest matching ready Native tool snapshot strictly
before beforePosition. Run, call and turn identities are indexed; when the
turn is absent, an ambiguous call across turns fails with HTTP 409.
Root does not return a Chat render row. This lookup covers Native
`tool_snapshot` and `tool_batch_snapshot`; it is not a general display
projection checkpoint or a terminal/summary/retry lookup.

New conversations maintain a persistent raw identity index on writes.
An existing nonempty database predating the index needs explicit maintenance;
until it completes, the lookup returns HTTP 503, while normal row ranges
remain available. Do not silently scan or backfill during history open.
With the Root listener stopped, run one conversation at a time:

```powershell
& C:/hh-root/bin/hh-root-transport-g4.exe --installation C:/hh-root --migrate-history-tool-index <conversationId>
```

Alternatively supply explicit `--database-root` and `--catalog-db` instead
of installation. Use isolated data for verification. Maintenance reads at most
1024 existing row identities per transaction, is idempotent, and sets a
durable completion flag only after processing the captured high-water prefix.
It changes only the derived index, not raw history or canonical fragments.

## Tests

Unit tests use the packaged protocol registry. For the optional real Native
fixture tests, set HH_G4_NATIVE_EXE and HH_G4_RUNTIME_CONFIG to absolute paths
to the compatible Native binary and isolated runtime configuration; the
tool-call fixtures also require HH_G4_TOOL_DEFINITIONS (explicit test JSON
array including the read tool). For the optional original cbor-x oracle,
set HH_G4_CBOR_X_PACKAGE to the installed cbor-x package directory and provide
Node. None is a production Root build dependency.
