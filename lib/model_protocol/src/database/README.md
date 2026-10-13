# Generic DB event projection (JSON protocol)

The database remains an **append-only, provider-independent event store**. It
does not persist incomplete assistant content, reasoning or tool arguments.
Session publishes cumulative snapshots; the DB projects these durable events
into the canonical `{ messages: [...] }` history consumed by Session's
`model_protocol::history::convert`.

## Selection

`configs/model_protocol.json` contains:

```json
{
  "database_events": "../lib/model_protocol/src/database/event_projection.json"
}
```

The Host sends the **absolute registry path** as the optional
`protocol_registry_path` to DB `append`, `append_batch`, `insert_after`,
`read_message_body` and `get_session_current`. Direct DB callers that omit
it use the repository's default registry. Relative paths are invalid.
The projection is read once per operation/transaction, including a batch.

Changing the registry or the selectors in `event_projection.json` changes
how *subsequent* reads/writes interpret events without changing TypeScript or
rebuilding the DB plugin. Previously stored events remain immutable. This is
not an automatic data migration: rule changes must remain compatible with
historical rows (or support their old paths as ordered alternatives).

## Generic actions

The `events` object maps named actions to ordered `match` predicates and
field selectors:

```json
{
  "content": {
    "match": [
      {"path": ["source"], "equals": "provider"},
      {"path": ["type"], "equals": "content_snapshot"},
      {"path": ["data", "phase"], "equals": "request"}
    ],
    "value": [["data", "content"], ["data", "legacy", "answer"]],
    "outputs": ["content"]
  }
}
```

- `match`: all predicates must match. Each selector is a nonempty path of
  object keys or array indexes. An event matching multiple actions is an
  explicit `database/read_protocol/configuration_error`.
- `value`, `content`, `provider`, `model_id`, `index` and `turn_id`
  accept ordered alternative paths; the first non-null, present value wins.
  Empty strings and zero are **not** treated as missing.
- `outputs` names canonical assistant fields written by the projection,
  e.g. `content`, `reasoning`, `reasoning_content`.
- `user`, `request_start`, `declare_request`, `complete_request`,
  `content`, `reasoning`, `tool_call`, `tool_result`, `summary` and
  `summary_finished` are canonical **DB state actions**, not provider names.
  Tool calls are still normalized according to tool definitions by Session,
  not reconstructed from raw provider fragments by DB.

The `stream_deltas` section describes which raw provider SSE packets must
**never be persisted**. Its generic primitives support an indexed batch with
listed delta fields and a list of SSE event types. Chat Completions text,
reasoning and tool argument deltas, plus Responses text/reasoning/tool deltas,
are rejected before durable insertion. `[DONE]`, usage and final metadata
may be stored, but do not change generic message reconstruction.

## Invariants

1. No fixed `openai`/`deepseek`/`bonsai` switch in DB. The user-message
   `provider` field is optional **legacy metadata**; `model_id` and content
   remain required. Arbitrary new provider names are accepted.
2. Snapshots replace earlier snapshots of the same stream; tool calls are
   indexed and emitted once into history with their tool results.
3. The latest **completed** compaction summary defines the history boundary.
   An incomplete/unrelated summary stream cannot replace it.
4. The SQL query that locates the latest unanswered user message derives its
   event types, sources, phases and JSON paths from these same rules, with SQL
   **bound parameters**. There is no hardcoded provider-specific query.
5. Batch inserts validate all events with the same rule snapshot and rollback
   atomically if a streaming delta or malformed snapshot is encountered.
6. Missing, invalid or ambiguous protocol configuration fails explicitly
   using the six-field HHError schema. Unknown events are ignored for history
   but remain in the audit log.

## Tests

`npm test` in `plugins/database` runs the historical replay and snapshot
tests plus `protocol_projection.test.mjs`. The latter changes JSON paths
*between calls of the same executable*, verifies a new event type changes
both SQL pending-user logic and generic history, checks Responses SSE
rejection and atomic rollback, and verifies fail-fast invalid rules. These
are executable contract checks; they are not a formal Lean-to-TypeScript
refinement proof.
