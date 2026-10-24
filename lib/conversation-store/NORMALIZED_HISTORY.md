# Paired raw and normalized event columns — HH-RAW-NORMALIZED-20261011

**Scope:** Database plugin plus Host's event-persistence filter. No Session C++
changes. Session continues to produce provider data events and its established
snapshot/tool events; the Host persists only completed Responses output items
from the vendor stream, **never** streaming deltas.

## Storage

The plugin migrates new and existing SQLite events tables with **one nullable
column: normalized_json TEXT**. Each semantic event row has two independent
payloads:

- **data_json**: unmodified source event data; for new provider
  protocol_snapshot events this is the native completed Responses item event
  (response.output_item.done, including item, output_index and other metadata).
- **normalized_json**: the same event's vendor-independent semantic action,
  such as an assistant content/tool-call fragment, user message or tool result.
  This column is written **with the raw event in the same INSERT**.

Events without history semantics can have NULL normalized_json. There is no
longer a serialized whole-history checkpoint on the last event row. No
synthetic event is inserted into the database by materialization.

The normalized schema uses {version:1, origin, action, message?, value?, index?,
outputs?}. Its message value follows the common roles user, assistant and
tool, with content, reasoning/reasoning_content, tool_calls and tool_call_id as
appropriate. Tool IDs/arguments are not renamed. The plugin supports both
native completed Responses items and previous Session snapshot events.
It favors a native item over the equivalent Session snapshot by stream/ID
when constructing replay history so content and tool calls are not duplicated.
A still-pending current user is excluded from replay history.

## API contract

**ID 10 — materialize_normalized_history**

Input: directory, file, optional protocol_registry_path.
Result: row_position and message_count. In one transaction, recomputes
**each event's normalized_json** from the retained data_json, then returns
the current assembled history size. Also migrates legacy last-row aggregate
checkpoints. Empty logs fail. Never changes data_json.

**ID 11 — read_normalized_history**

Input: directory, file, optional protocol_registry_path.
Result: {messages:[...]} assembled strictly from the per-event normalized
columns, or null for an empty database. No last-row checkpoint is needed.
The pending-user query also treats a normalized native content/reasoning/tool
action as an answered request even without an additional Session snapshot.

**ID 12 — read_protocol_history**

Input: directory, file, endpoint_url, optional protocol_registry_path and
include_thinking_in_history (boolean, default true).

Result: a messages array for Chat Completions or an input array for Responses,
following the selected URL mapping and history rules in model_protocol.json.
One assistant containing two tool calls is expanded into two separate
function_call items when the target protocol requires it. Other configured
vendor routes use exactly the same interpreter.

True means retain thinking when present (absence is valid and does not create
an error). False means omit thinking from the outgoing projection only.
The raw and per-event normalized columns always remain unchanged during
protocol conversion. Unknown/ambiguous URL routes and missing mandatory
fields fail instead of silently returning empty history.

## Snapshot lifecycle

Appending a raw event automatically stores that event's normalized fragment
when the plugin recognizes it; existing rows stay unchanged. Inserting or
deleting events updates row ordering without invalidating their independent
normalized values. Calling API 10 recomputes all fragments from raw for legacy
backfill and when updated protocol selectors require reprojection.

Active Host flow: append user -> API 10 backfill -> API 11 read canonical ->
get_session_current -> build SessionConfig -> API 12 validate target history ->
start Session. Session receives canonical rows, **not** the output of API 12:
its native tool loop still builds further requests from canonical history.
Passing Responses input directly would cause double conversion. API 12 is a
preflight validation today, not yet the sole production request encoder.

## Proof and integration boundaries

Lean's CanonicalHistoryCodec.lean proves typed round-trip conversion for the
supported text/tool subset, and ProtocolHistoryRoundTrip.lean specifies the
generic JSON decoder. The plugin's vendor_history.ts is a TypeScript analogue
of the outbound JSON DSL; the proof does not establish that the TypeScript code,
the actual SQLite store, or native SSE assembly are correct.

Opaque reasoning tokens, multimodal data, protocol message-boundary losses and
vendor-specific undocumented fields are outside the formally modeled text/tool
subset. An unsupported completed native output item is preserved in data_json
for debugging, even when it cannot be made into a common history message.
Previously stored generic Session snapshots cannot be reverse-engineered
into authentic native Responses items. Only new provider-completed items
captured by Host retain the actual native completed schema.

Owner/workstream: HH-RAW-NORMALIZED-20261011. Database plugin build and all
34 database tests passed; Host TypeScript typecheck and four focused Host tests
passed. The native C++ Session was not altered. Restart Host to reload its
workers and the latest plugin dist.
