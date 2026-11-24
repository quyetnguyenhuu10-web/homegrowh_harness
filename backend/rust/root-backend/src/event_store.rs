//! Per-conversation SQLite storage, compatible with original Store row formats.
//!
//! This G4 slice owns bounded, atomic *prepared durable* event/PTY ingress and
//! read-only Send state. The future native/persistence dispatcher must validate
//! a projected event and filter streaming deltas BEFORE calling this module.
//! No client HTTP route may append an event or call seal_send; no native EOF,
//! session_finished or handoff claim creates a finalization receipt here.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::{json, Map, Value};

use crate::catalog::Conversation;
use crate::error::{HHError, JsonValue};

pub const MAX_BATCH_DELIVERIES: usize = 128;
pub const MAX_BATCH_TERMINALS: usize = 64;
pub const MAX_TERMINAL_BYTES: usize = 512 * 1024;

/// A projection-checked, non-streaming RuntimeEvent. Serialized JSON is
/// provided by the owner that resolved the Root protocol registry. The Rust
/// SQLite writer verifies its envelope but DOES NOT infer protocol durability.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreparedDelivery {
    pub delivery_id: String,
    pub raw_event_json: String,
    pub normalized_json: Option<String>,
    /// Protocol-verified classification. Stream fragments have durable replay
    /// receipts but MUST NOT become canonical conversation history rows.
    /// The authoritative projection owner sets this before SQLite ingress.
    pub persist_event: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TerminalFrame {
    pub stream_id: String,
    pub cursor: u64,
    pub terminal_id: String,
    pub command_id: u64,
    pub bytes_base64: String,
    pub completed: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CommitCount {
    pub events: usize,
    pub terminals: usize,
}

/// One bounded RAM-staged chunk. A sequence of these is committed in ONE
/// SQLite transaction; never call append_session_prefix once per staged chunk.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionBatchChunk {
    pub deliveries: Vec<PreparedDelivery>,
    pub terminals: Vec<TerminalFrame>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SendState {
    pub sealed: bool,
    pub through_position: Option<String>,
    pub feedback: Option<String>,
}

impl SendState {
    pub fn json(&self) -> Value {
        json!({
            "sealed": self.sealed,
            "through_position": self.through_position,
            "feedback": self.feedback
        })
    }
}

/// Immutable Store locator; DB connections are short-lived and per-operation.
pub struct ConversationEventStore {
    path: PathBuf,
}

impl ConversationEventStore {
    /// Root Catalog, not an untrusted HTTP payload, must supply the owner.
    /// Opening an existing database never creates an owner by scanning disk.
    pub fn open(owner: &Conversation) -> Result<Self, HHError> {
        checked_dir(&owner.directory)?;
        let filename = Path::new(&owner.database_file);
        if filename.components().count() != 1
            || !matches!(filename.components().next(), Some(Component::Normal(_)))
            || unsafe_filename(&owner.database_file)
        {
            return Err(error(
                "open",
                "validation_error",
                "Unsafe conversation database filename",
            ));
        }
        let path = owner.directory.join(filename);
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {}
            Ok(_) => {
                return Err(error(
                    "open",
                    "validation_error",
                    "Store database must be a real file",
                ))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(io_error("open", "symlink_metadata", e)),
        }
        let store = Self { path };
        store.initialize()?;
        Ok(store)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn writer(&self) -> Result<Connection, HHError> {
        let db = Connection::open(&self.path).map_err(|e| sqlite("open", e))?;
        db.busy_timeout(Duration::from_millis(5000))
            .map_err(|e| sqlite("open", e))?;
        db.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;")
            .map_err(|e| sqlite("open", e))?;
        Ok(db)
    }

    fn reader(&self) -> Result<Connection, HHError> {
        let db = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| sqlite("read", e))?;
        db.busy_timeout(Duration::from_millis(5000))
            .map_err(|e| sqlite("read", e))?;
        Ok(db)
    }

    fn initialize(&self) -> Result<(), HHError> {
        let mut db = self.writer()?;
        // Original schema migrations become one crash-atomic SQLite unit.
        // An interrupted ALTER must not leave a half-upgraded Store schema.
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| sqlite("initialize", e))?;
        tx.execute_batch(include_str!("event_store_schema.sql"))
            .map_err(|e| sqlite("initialize", e))?;
        // Original Store has old pre-error/pre-normalized event tables. Migrate
        // their optional columns without rewriting immutable raw event payloads.
        for column in ["error_json", "normalized_json"] {
            if !has_column(&tx, "events", column)? {
                tx.execute_batch(&format!("ALTER TABLE events ADD COLUMN {column} TEXT"))
                    .map_err(|e| sqlite("initialize", e))?;
            }
        }
        if !has_column(&tx, "legacy_send_scopes", "seal_basis")? {
            tx.execute_batch(
                "ALTER TABLE legacy_send_scopes ADD COLUMN seal_basis TEXT NOT NULL DEFAULT 'unknown'"
            ).map_err(|e| sqlite("initialize", e))?;
        }
        let mut outdated_display = false;
        for (name, ddl) in [
            ("cached_position", "ALTER TABLE display_cache_version ADD COLUMN cached_position INTEGER NOT NULL DEFAULT 0"),
            ("mutation_epoch", "ALTER TABLE display_cache_version ADD COLUMN mutation_epoch INTEGER NOT NULL DEFAULT 0"),
            ("cached_mutation_epoch", "ALTER TABLE display_cache_version ADD COLUMN cached_mutation_epoch INTEGER"),
            ("terminal_revision", "ALTER TABLE display_cache_version ADD COLUMN terminal_revision INTEGER NOT NULL DEFAULT 0"),
            ("cached_terminal_revision", "ALTER TABLE display_cache_version ADD COLUMN cached_terminal_revision INTEGER NOT NULL DEFAULT 0"),
        ] {
            if !has_column(&tx, "display_cache_version", name)? {
                tx.execute_batch(ddl).map_err(|e| sqlite("initialize", e))?;
                outdated_display = true;
            }
        }
        if !has_column(&tx, "display_cache_tools", "turn_id")? {
            tx.execute_batch("ALTER TABLE display_cache_tools ADD COLUMN turn_id TEXT NOT NULL DEFAULT ''; \
                              UPDATE display_cache_version SET cached_revision=NULL, cached_mutation_epoch=NULL")
                .map_err(|e| sqlite("initialize", e))?;
        }
        if outdated_display {
            tx.execute_batch(
                "UPDATE display_cache_version SET cached_revision=NULL, cached_mutation_epoch=NULL;
                 DROP TRIGGER IF EXISTS display_events_insert;
                 DROP TRIGGER IF EXISTS display_events_update;
                 DROP TRIGGER IF EXISTS display_events_delete;
                 DROP TRIGGER IF EXISTS display_terminal_insert;
                 DROP TRIGGER IF EXISTS display_terminal_update;",
            )
            .map_err(|e| sqlite("initialize", e))?;
            tx.execute_batch(include_str!("event_store_schema.sql"))
                .map_err(|e| sqlite("initialize", e))?;
        }
        tx.commit().map_err(|e| sqlite("initialize", e))?;
        Ok(())
    }

    /// Append already normalized, non-delta event and terminal ingress in one
    /// SQLite BEGIN IMMEDIATE transaction. Stable IDs and terminal cursors make
    /// replay idempotent even if the previous COMMIT succeeded but ACK was lost.
    /// No seal receipt is inserted, even for a send_handoff_ready event.
    pub fn append_session_prefix(
        &self,
        deliveries: &[PreparedDelivery],
        terminals: &[TerminalFrame],
    ) -> Result<CommitCount, HHError> {
        self.append_session_chunks(&[SessionBatchChunk {
            deliveries: deliveries.to_vec(),
            terminals: terminals.to_vec(),
        }])
    }

    /// Stage/commit ownership supplies *all* chunks of a Session together.
    /// Per-chunk transport bounds are enforced here and every event, delivery
    /// receipt and PTY frame is recorded atomically across the entire Session.
    pub fn append_session_chunks(
        &self,
        chunks: &[SessionBatchChunk],
    ) -> Result<CommitCount, HHError> {
        if chunks.len() > 256
            || chunks.iter().any(|chunk| {
                chunk.deliveries.len() > MAX_BATCH_DELIVERIES
                    || chunk.terminals.len() > MAX_BATCH_TERMINALS
            })
        {
            return Err(error(
                "append_session_delivery_prefix",
                "capacity",
                "Session batch exceeds bounded chunk size",
            ));
        }
        // Validate all chunks before BEGIN IMMEDIATE. This does not assert
        // Native closure or final handoff; it is only persistence ingress.
        let events = chunks
            .iter()
            .flat_map(|chunk| chunk.deliveries.iter())
            .map(decode_delivery)
            .collect::<Result<Vec<_>, _>>()?;
        let terminals = chunks
            .iter()
            .flat_map(|chunk| chunk.terminals.iter())
            .map(decode_terminal)
            .collect::<Result<Vec<_>, _>>()?;
        let mut db = self.writer()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| sqlite("append_session_delivery_prefix", e))?;
        let mut max_row: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(row_position),0) FROM events",
                [],
                |r| r.get(0),
            )
            .map_err(|e| sqlite("append_session_delivery_prefix", e))?;
        let mut count = CommitCount::default();
        for delivery in &events {
            let previous: Option<String> = tx
                .query_row(
                    "SELECT payload_json FROM event_delivery_receipts WHERE delivery_id=?1",
                    [&delivery.id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| sqlite("append_session_delivery_prefix", e))?;
            if let Some(previous) = previous {
                if previous != delivery.encoded {
                    return Err(error(
                        "append_session_delivery_prefix",
                        "state_error",
                        "Delivery ID reused with different event",
                    ));
                }
                continue;
            }
            if !delivery.persist_event {
                // Source Store retains a delivery receipt for streaming deltas
                // but never inserts their raw payload as canonical events.
                tx.execute(
                    "INSERT INTO event_delivery_receipts(delivery_id,payload_json) VALUES(?1,?2)",
                    params![delivery.id, delivery.encoded],
                )
                .map_err(|e| sqlite("append_session_delivery_prefix", e))?;
                continue;
            }
            max_row = max_row.checked_add(1).filter(|v| *v > 0).ok_or_else(|| {
                error(
                    "append_session_delivery_prefix",
                    "state_error",
                    "Event position overflow",
                )
            })?;
            tx.execute(
                "INSERT INTO events (
                row_position, kind, sequence, timestamp_ms, source, level, type,
                references_json, data_json, normalized_json, error_json, command_id, state,
                result_json, protocol_version, exit_code
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
                params![
                    max_row,
                    delivery.kind,
                    delivery.sequence,
                    delivery.timestamp_ms,
                    delivery.source,
                    delivery.level,
                    delivery.event_type,
                    delivery.references_json,
                    delivery.data_json,
                    delivery.normalized_json,
                    delivery.error_json,
                    delivery.command_id,
                    delivery.state,
                    delivery.result_json,
                    delivery.protocol_version,
                    delivery.exit_code
                ],
            )
            .map_err(|e| sqlite("append_session_delivery_prefix", e))?;
            tx.execute(
                "INSERT INTO event_delivery_receipts(delivery_id,payload_json) VALUES(?1,?2)",
                params![delivery.id, delivery.encoded],
            )
            .map_err(|e| sqlite("append_session_delivery_prefix", e))?;
            count.events += 1;
        }
        for frame in &terminals {
            let previous: Option<String> = tx.query_row(
                "SELECT payload_json FROM terminal_delivery_receipts WHERE stream_id=?1 AND cursor=?2",
                params![frame.stream_id, frame.cursor], |r| r.get(0)
            ).optional().map_err(|e| sqlite("append_session_delivery_prefix", e))?;
            if let Some(previous) = previous {
                if previous != frame.encoded {
                    return Err(error(
                        "append_session_delivery_prefix",
                        "state_error",
                        "Terminal cursor reused with different frame",
                    ));
                }
                continue;
            }
            let cursor: i64 = tx.query_row(
                "SELECT COALESCE(MAX(cursor),0) FROM terminal_delivery_receipts WHERE stream_id=?1",
                [&frame.stream_id], |r| r.get(0)
            ).map_err(|e| sqlite("append_session_delivery_prefix", e))?;
            if cursor.checked_add(1) != Some(frame.cursor) {
                return Err(error(
                    "append_session_delivery_prefix",
                    "state_error",
                    "Terminal delivery cursor has a gap",
                ));
            }
            let completed: Option<i64> = tx.query_row(
                "SELECT completed FROM terminal_command_streams WHERE terminal_id=?1 AND command_id=?2",
                params![frame.terminal_id, frame.command_id], |r| r.get(0)
            ).optional().map_err(|e| sqlite("append_session_delivery_prefix", e))?;
            if completed == Some(1) {
                return Err(error(
                    "append_session_delivery_prefix",
                    "state_error",
                    "PTY command already completed",
                ));
            }
            if completed.is_none() {
                tx.execute(
                    "INSERT INTO terminal_command_streams(terminal_id,command_id,completed) VALUES(?1,?2,0)",
                    params![frame.terminal_id, frame.command_id]
                ).map_err(|e| sqlite("append_session_delivery_prefix", e))?;
            }
            if !frame.bytes.is_empty() {
                tx.execute(
                    "INSERT INTO terminal_stream_chunks(terminal_id,command_id,bytes) VALUES(?1,?2,?3)",
                    params![frame.terminal_id, frame.command_id, frame.bytes]
                ).map_err(|e| sqlite("append_session_delivery_prefix", e))?;
            }
            if frame.completed {
                tx.execute(
                    "UPDATE terminal_command_streams SET completed=1 WHERE terminal_id=?1 AND command_id=?2",
                    params![frame.terminal_id, frame.command_id]
                ).map_err(|e| sqlite("append_session_delivery_prefix", e))?;
            }
            tx.execute(
                "INSERT INTO terminal_delivery_receipts(stream_id,cursor,payload_json) VALUES(?1,?2,?3)",
                params![frame.stream_id, frame.cursor, frame.encoded]
            ).map_err(|e| sqlite("append_session_delivery_prefix", e))?;
            count.terminals += 1;
        }
        tx.commit()
            .map_err(|e| sqlite("append_session_delivery_prefix", e))?;
        Ok(count)
    }

    /// A current durable SQLite snapshot, NOT a Native EOF/Send seal or a
    /// display-cache materialization checkpoint. No mutation or fake ACK.
    pub fn snapshot_position(&self) -> Result<(i64, i64), HHError> {
        let mut db = self.reader()?;
        let tx = db.transaction().map_err(|e| sqlite("snapshot", e))?;
        let row = tx
            .query_row(
                "SELECT COALESCE(MAX(row_position),0) FROM events",
                [],
                |r| r.get::<_, i64>(0),
            )
            .map_err(|e| sqlite("snapshot", e))?;
        let revision = tx
            .query_row(
                "SELECT source_revision FROM display_cache_version WHERE id=1",
                [],
                |r| r.get::<_, i64>(0),
            )
            .map_err(|e| sqlite("snapshot", e))?;
        tx.commit().map_err(|e| sqlite("snapshot", e))?;
        Ok((row, revision))
    }

    /// Internal-only modern Send seal. The coordinator owns Native closure
    /// and dispatcher flush authority; no HTTP route calls this directly.
    pub(crate) fn seal_flushed_send(&self, id: &str, now_ms: u64) -> Result<String, HHError> {
        if id.is_empty() || id.len() > 256 || now_ms > 9_007_199_254_740_991 {
            return Err(error(
                "seal_send",
                "validation_error",
                "Invalid Send seal identity",
            ));
        }
        let mut db = self.writer()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| sqlite("seal_send", e))?;
        let legacy: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM legacy_send_scopes WHERE send_id=?1)",
                [id],
                |r| r.get(0),
            )
            .map_err(|e| sqlite("seal_send", e))?;
        if legacy {
            return Err(error(
                "seal_send",
                "state_error",
                "Legacy scope requires separate proof",
            ));
        }
        let (count, last, users) = matching_send_history(&tx, id)?;
        let through = last
            .filter(|n| *n > 0 && count > 0 && users > 0)
            .ok_or_else(|| error("seal_send", "state_error", "No durable Send user history"))?;
        let handoff:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM events WHERE source='root' AND type='send_handoff_ready' AND json_extract(data_json,'$.version')=1 AND EXISTS(SELECT 1 FROM json_each(references_json) r WHERE json_extract(r.value,'$.type')='desktop_run_id' AND json_extract(r.value,'$.value')=?1))",[id],|r|r.get(0)).map_err(|e|sqlite("seal_send",e))?;
        if !handoff {
            return Err(error(
                "seal_send",
                "state_error",
                "Missing durable Send handoff",
            ));
        }
        let prior:Option<(i64,i64)>=tx.query_row("SELECT through_position,event_count FROM send_finalization_receipts WHERE send_id=?1",[id],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(|e|sqlite("seal_send",e))?;
        if let Some(p) = prior {
            if p != (through, count) {
                return Err(error(
                    "seal_send",
                    "state_error",
                    "Sealed Send acquired new events",
                ));
            }
        } else {
            tx.execute("INSERT INTO send_finalization_receipts(send_id,through_position,event_count,sealed_at_ms) VALUES(?1,?2,?3,?4)",params![id,through,count,now_ms as i64]).map_err(|e|sqlite("seal_send",e))?;
        }
        tx.commit().map_err(|e| sqlite("seal_send", e))?;
        Ok(through.to_string())
    }

    /// Read only the durable receipt owned by the original Store. An absent
    /// receipt is NEVER inferred from a "send_finished" or Native EOF event.
    /// Legacy scopes require their historical proof algorithm, not yet ported:
    /// fail closed for those IDs rather than accepting old suspect receipts.
    pub fn read_send_states(&self, ids: &[String]) -> Result<BTreeMap<String, SendState>, HHError> {
        if ids.len() > 256
            || ids
                .iter()
                .any(|id| id.is_empty() || id.encode_utf16().count() > 256)
        {
            return Err(error(
                "read_send_states",
                "validation_error",
                "Invalid Send identities",
            ));
        }
        if ids.is_empty() {
            return Ok(BTreeMap::new());
        }
        let mut db = self.reader()?;
        let tx = db
            .transaction()
            .map_err(|e| sqlite("read_send_states", e))?;
        let mut states = BTreeMap::new();
        for id in ids {
            if states.contains_key(id) {
                continue;
            }
            let legacy: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM legacy_send_scopes WHERE send_id=?1)",
                    [id],
                    |r| r.get(0),
                )
                .map_err(|e| sqlite("read_send_states", e))?;
            let receipt: Option<(i64, i64)> = tx.query_row(
                "SELECT through_position,event_count FROM send_finalization_receipts WHERE send_id=?1",
                [id], |r| Ok((r.get(0)?, r.get(1)?))
            ).optional().map_err(|e| sqlite("read_send_states", e))?;
            let sealed = if let Some((position, count)) = receipt {
                !legacy
                    && position > 0
                    && count > 0
                    && has_matching_send_history(&tx, id, position, count)?
            } else {
                false
            };
            let feedback: Option<String> = tx
                .query_row(
                    "SELECT feedback FROM send_feedback WHERE send_id=?1",
                    [id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| sqlite("read_send_states", e))?;
            if feedback
                .as_deref()
                .is_some_and(|v| !matches!(v, "like" | "dislike"))
            {
                return Err(error(
                    "read_send_states",
                    "protocol_error",
                    "Invalid stored feedback",
                ));
            }
            states.insert(
                id.to_owned(),
                SendState {
                    sealed,
                    through_position: sealed
                        .then(|| receipt.expect("sealed has receipt").0.to_string()),
                    feedback: if sealed { feedback } else { None },
                },
            );
        }
        tx.commit().map_err(|e| sqlite("read_send_states", e))?;
        Ok(states)
    }

    /// Used by tests and future projection adapter to inspect immutable events.
    /// Does not infer model history from a raw provider delta.
    pub fn raw_event_rows(&self) -> Result<Vec<(i64, String, String)>, HHError> {
        let db = self.reader()?;
        let mut statement = db
            .prepare("SELECT row_position,type,data_json FROM events ORDER BY row_position")
            .map_err(|e| sqlite("read_events", e))?;
        let result = statement
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|e| sqlite("read_events", e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| sqlite("read_events", e))?;
        Ok(result)
    }

    /// Read original events and their independently persisted canonical
    /// fragments from one ordered SQLite snapshot. No projection backfill.
    pub fn read_canonical_events(&self) -> Result<crate::history::CanonicalHistory, HHError> {
        let db = self.reader()?;
        let mut statement = db.prepare("SELECT row_position,kind,sequence,timestamp_ms,source,level,type,references_json,data_json,error_json,command_id,state,result_json,protocol_version,exit_code,normalized_json FROM events ORDER BY row_position")
            .map_err(|e| sqlite("read_canonical_events",e))?;
        let mut rows = statement
            .query([])
            .map_err(|e| sqlite("read_canonical_events", e))?;
        let mut history = crate::history::CanonicalHistory::default();
        let mut bytes = 0usize;
        let invalid = || {
            error(
                "read_canonical_events",
                "validation_error",
                "Invalid stored event or canonical fragment",
            )
        };
        let parse = |text: &str| serde_json::from_str::<Value>(text).map_err(|_| invalid());
        let uint = |text: &str| -> Result<Value, HHError> {
            let n = text.parse::<u64>().map_err(|_| invalid())?;
            if n.to_string() != text {
                return Err(invalid());
            }
            Ok(crate::native_session::json_uint64(n))
        };
        while let Some(row) = rows
            .next()
            .map_err(|e| sqlite("read_canonical_events", e))?
        {
            let str_col = |i| {
                row.get::<_, String>(i)
                    .map_err(|e| sqlite("read_canonical_events", e))
            };
            let opt_str = |i| {
                row.get::<_, Option<String>>(i)
                    .map_err(|e| sqlite("read_canonical_events", e))
            };
            let num = |i| {
                row.get::<_, i64>(i)
                    .map_err(|e| sqlite("read_canonical_events", e))
            };
            let position = u64::try_from(num(0)?)
                .ok()
                .filter(|n| *n > 0)
                .ok_or_else(invalid)?;
            let mut event = json!({"row_position":crate::native_session::json_uint64(position),"kind":str_col(1)?,
                "sequence":uint(&str_col(2)?)?,"timestamp_ms":uint(&str_col(3)?)?,"source":str_col(4)?,
                "level":num(5)?,"type":str_col(6)?,"references":parse(&str_col(7)?)?,"data":parse(&str_col(8)?)?});
            for (key, index) in [("error", 9), ("result", 12)] {
                if let Some(s) = opt_str(index)? {
                    event[key] = parse(&s)?;
                }
            }
            if let Some(s) = opt_str(10)? {
                event["command_id"] = uint(&s)?;
            }
            if let Some(s) = opt_str(11)? {
                event["state"] = json!(s);
            }
            for (key, index) in [("protocol_version", 13), ("exit_code", 14)] {
                if let Some(n) = row
                    .get::<_, Option<i64>>(index)
                    .map_err(|e| sqlite("read_canonical_events", e))?
                {
                    event[key] = json!(n);
                }
            }
            crate::protocol::validate_runtime_event(&event)?;
            let fragment = opt_str(15)?.map(|s| parse(&s)).transpose()?;
            if fragment
                .as_ref()
                .is_some_and(|v| !crate::protocol::is_canonical_event(v))
            {
                return Err(invalid());
            }
            bytes = bytes
                .saturating_add(event.to_string().len())
                .saturating_add(fragment.as_ref().map_or(0, |v| v.to_string().len()));
            if bytes > 128 * 1024 * 1024 || history.events.len() >= 262144 {
                return Err(error(
                    "read_canonical_events",
                    "capacity",
                    "Canonical history exceeds bounded replay capacity",
                ));
            }
            history.events.push(event);
            history.fragments.push(fragment);
        }
        Ok(history)
    }

    pub fn read_normalized_history_all(&self) -> Result<Vec<Value>, HHError> {
        self.read_canonical_events()?.messages()
    }

    /// Original append_terminal_delta wire receipt. Exact replay is a
    /// duplicate, not an additional output chunk or terminal completion.
    pub fn append_terminal_delta(&self, frame: &TerminalFrame) -> Result<Value, HHError> {
        let ack = self.append_session_prefix(&[], std::slice::from_ref(frame))?;
        Ok(json!({"duplicate":ack.terminals == 0}))
    }

    pub fn terminal_cursor(&self, stream_id: &str) -> Result<u64, HHError> {
        if stream_id.is_empty() || stream_id.encode_utf16().count() > 160 {
            return Err(error(
                "terminal_cursor",
                "validation_error",
                "Invalid terminal stream ID",
            ));
        }
        let db = self.reader()?;
        let cursor: i64 = db
            .query_row(
                "SELECT COALESCE(MAX(cursor),0) FROM terminal_delivery_receipts WHERE stream_id=?1",
                [stream_id],
                |r| r.get(0),
            )
            .map_err(|e| sqlite("terminal_cursor", e))?;
        u64::try_from(cursor).map_err(|_| {
            error(
                "terminal_cursor",
                "state_error",
                "Invalid persisted terminal cursor",
            )
        })
    }

    /// Latest whole-chunk display window, matching readTerminalStream.
    /// Full output remains in SQLite; never decode ANSI bytes as UTF-8.
    pub fn read_terminal_stream(
        &self,
        terminal_id: &str,
        command_id: u64,
    ) -> Result<Value, HHError> {
        if terminal_id.is_empty()
            || terminal_id.encode_utf16().count() > 256
            || command_id == 0
            || command_id > 9_007_199_254_740_991
        {
            return Err(error(
                "read_terminal_stream",
                "validation_error",
                "Invalid terminal stream identity",
            ));
        }
        let mut db = self.reader()?;
        let tx = db
            .transaction()
            .map_err(|e| sqlite("read_terminal_stream", e))?;
        let state: Option<i64> = tx.query_row(
            "SELECT completed FROM terminal_command_streams WHERE terminal_id=?1 AND command_id=?2",
            params![terminal_id,command_id as i64], |r| r.get(0)
        ).optional().map_err(|e| sqlite("read_terminal_stream",e))?;
        let mut chunks = Vec::new();
        let mut size = 0usize;
        {
            let mut statement = tx.prepare("SELECT bytes FROM terminal_stream_chunks WHERE terminal_id=?1 AND command_id=?2 ORDER BY id DESC LIMIT 2048")
                .map_err(|e| sqlite("read_terminal_stream",e))?;
            let mut rows = statement
                .query(params![terminal_id, command_id as i64])
                .map_err(|e| sqlite("read_terminal_stream", e))?;
            while let Some(row) = rows.next().map_err(|e| sqlite("read_terminal_stream", e))? {
                let chunk: Vec<u8> = row.get(0).map_err(|e| sqlite("read_terminal_stream", e))?;
                if size.saturating_add(chunk.len()) > MAX_TERMINAL_BYTES {
                    break;
                }
                size += chunk.len();
                chunks.push(chunk);
            }
        }
        tx.commit().map_err(|e| sqlite("read_terminal_stream", e))?;
        let mut bytes = Vec::with_capacity(size);
        for chunk in chunks.into_iter().rev() {
            bytes.extend(chunk);
        }
        Ok(json!({"ansiBase64":BASE64.encode(bytes),"completed":state == Some(1)}))
    }
}

fn has_matching_send_history(
    db: &Connection,
    id: &str,
    through: i64,
    count: i64,
) -> Result<bool, HHError> {
    let (actual_count, last, users) = matching_send_history(db, id)?;
    Ok(actual_count == count && last == Some(through) && users > 0)
}

fn matching_send_history(db: &Connection, id: &str) -> Result<(i64, Option<i64>, i64), HHError> {
    // Exact modern-identity subset of original SEND_EVENT_MATCH. Legacy send
    // scope/loop attribution is intentionally excluded until proof port exists.
    const MATCH: &str = "(EXISTS (
        SELECT 1 FROM json_each(events.references_json) AS ref
        WHERE json_extract(ref.value,'$.type')='desktop_run_id'
          AND json_extract(ref.value,'$.value')=?1
    ) OR (events.type='user_message'
        AND json_extract(events.data_json,'$.input_id')=?1))";
    let query = format!(
        "SELECT COUNT(*),MAX(events.row_position),
        SUM(CASE WHEN events.type='user_message' THEN 1 ELSE 0 END)
        FROM events WHERE {MATCH}"
    );
    let (actual_count, last, users): (i64, Option<i64>, Option<i64>) = db
        .query_row(&query, [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .map_err(|e| sqlite("read_send_states", e))?;
    Ok((actual_count, last, users.unwrap_or(0)))
}

struct EventColumns {
    id: String,
    encoded: String,
    persist_event: bool,
    kind: String,
    sequence: String,
    timestamp_ms: String,
    source: String,
    level: i64,
    event_type: String,
    references_json: String,
    data_json: String,
    normalized_json: Option<String>,
    error_json: Option<String>,
    command_id: Option<String>,
    state: Option<String>,
    result_json: Option<String>,
    protocol_version: Option<i64>,
    exit_code: Option<i64>,
}

fn decode_delivery(input: &PreparedDelivery) -> Result<EventColumns, HHError> {
    if input.delivery_id.is_empty() || input.delivery_id.encode_utf16().count() > 512 {
        return Err(error(
            "append_session_delivery_prefix",
            "validation_error",
            "Invalid event delivery ID",
        ));
    }
    let value: Value = serde_json::from_str(&input.raw_event_json).map_err(|_| {
        error(
            "append_session_delivery_prefix",
            "validation_error",
            "Invalid runtime event JSON",
        )
    })?;
    let obj = value.as_object().ok_or_else(|| {
        error(
            "append_session_delivery_prefix",
            "validation_error",
            "Runtime event must be an object",
        )
    })?;
    let required = |key: &str| -> Result<String, HHError> {
        obj.get(key)
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| {
                error(
                    "append_session_delivery_prefix",
                    "validation_error",
                    "Missing runtime event field",
                )
            })
    };
    let kind = required("kind")?;
    let source = required("source")?;
    let event_type = required("type")?;
    if !input.persist_event && (source != "provider" || event_type != "data") {
        return Err(error(
            "append_session_delivery_prefix",
            "validation_error",
            "Only protocol-classified provider/data fragments may omit canonical history",
        ));
    }
    let sequence = decimal_u64(obj.get("sequence")).ok_or_else(|| {
        error(
            "append_session_delivery_prefix",
            "validation_error",
            "Invalid event sequence",
        )
    })?;
    let timestamp_ms = decimal_u64(obj.get("timestamp_ms")).ok_or_else(|| {
        error(
            "append_session_delivery_prefix",
            "validation_error",
            "Invalid event timestamp",
        )
    })?;
    let level = obj.get("level").and_then(Value::as_i64).ok_or_else(|| {
        error(
            "append_session_delivery_prefix",
            "validation_error",
            "Invalid event level",
        )
    })?;
    let refs = obj
        .get("references")
        .and_then(Value::as_array)
        .filter(|items| {
            items.iter().all(|v| {
                v.as_object().is_some_and(|map| {
                    map.get("type").and_then(Value::as_str).is_some()
                        && map.get("value").and_then(Value::as_str).is_some()
                })
            })
        })
        .ok_or_else(|| {
            error(
                "append_session_delivery_prefix",
                "validation_error",
                "Invalid event references",
            )
        })?;
    let data = obj.get("data").ok_or_else(|| {
        error(
            "append_session_delivery_prefix",
            "validation_error",
            "Missing event data",
        )
    })?;
    let optional_json = |key: &str| obj.get(key).map(Value::to_string);
    let command_id = match obj.get("command_id") {
        None => None,
        Some(value) => Some(decimal_u64(Some(value)).ok_or_else(|| {
            error(
                "append_session_delivery_prefix",
                "validation_error",
                "Invalid command ID",
            )
        })?),
    };
    let state = obj
        .get("state")
        .map(|v| {
            v.as_str().ok_or_else(|| {
                error(
                    "append_session_delivery_prefix",
                    "validation_error",
                    "Invalid event state",
                )
            })
        })
        .transpose()?
        .map(str::to_owned);
    let protocol_version = obj
        .get("protocol_version")
        .map(|v| {
            v.as_i64().ok_or_else(|| {
                error(
                    "append_session_delivery_prefix",
                    "validation_error",
                    "Invalid protocol version",
                )
            })
        })
        .transpose()?;
    let exit_code = obj
        .get("exit_code")
        .map(|v| {
            v.as_i64().ok_or_else(|| {
                error(
                    "append_session_delivery_prefix",
                    "validation_error",
                    "Invalid exit code",
                )
            })
        })
        .transpose()?;
    if let Some(normalized) = &input.normalized_json {
        if !input.persist_event {
            return Err(error(
                "append_session_delivery_prefix",
                "validation_error",
                "Streaming delta must not have durable canonical projection",
            ));
        }
        serde_json::from_str::<Value>(normalized).map_err(|_| {
            error(
                "append_session_delivery_prefix",
                "validation_error",
                "Invalid canonical projection JSON",
            )
        })?;
    }
    // Parse and reserialize the stable input object, ignoring whitespace while
    // retaining insertion order. No claim of general JS BigInt/number parity.
    let encoded = value.to_string();
    Ok(EventColumns {
        id: input.delivery_id.clone(),
        encoded,
        persist_event: input.persist_event,
        kind,
        sequence,
        timestamp_ms,
        source,
        level,
        event_type,
        references_json: Value::Array(refs.clone()).to_string(),
        data_json: data.to_string(),
        normalized_json: input.normalized_json.clone(),
        error_json: optional_json("error"),
        command_id,
        state,
        result_json: optional_json("result"),
        protocol_version,
        exit_code,
    })
}

struct TerminalColumns {
    stream_id: String,
    cursor: i64,
    terminal_id: String,
    command_id: i64,
    bytes: Vec<u8>,
    completed: bool,
    encoded: String,
}

fn decode_terminal(frame: &TerminalFrame) -> Result<TerminalColumns, HHError> {
    if frame.stream_id.is_empty()
        || frame.stream_id.encode_utf16().count() > 160
        || frame.terminal_id.is_empty()
        || frame.cursor == 0
        || frame.cursor > 9_007_199_254_740_991
        || frame.command_id == 0
        || frame.command_id > 9_007_199_254_740_991
    {
        return Err(error(
            "append_session_delivery_prefix",
            "validation_error",
            "Invalid terminal delivery identity",
        ));
    }
    let bytes = BASE64.decode(&frame.bytes_base64).map_err(|_| {
        error(
            "append_session_delivery_prefix",
            "validation_error",
            "Invalid PTY bytes",
        )
    })?;
    if bytes.len() > MAX_TERMINAL_BYTES
        || BASE64.encode(&bytes) != frame.bytes_base64
        || (frame.completed && !bytes.is_empty())
    {
        return Err(error(
            "append_session_delivery_prefix",
            "validation_error",
            "Invalid PTY bytes or final frame",
        ));
    }
    let mut value = Map::new();
    value.insert("stream_id".into(), Value::String(frame.stream_id.clone()));
    value.insert("cursor".into(), json!(frame.cursor));
    value.insert(
        "terminal_id".into(),
        Value::String(frame.terminal_id.clone()),
    );
    value.insert("command_id".into(), json!(frame.command_id));
    value.insert(
        "bytes_base64".into(),
        Value::String(frame.bytes_base64.clone()),
    );
    value.insert("completed".into(), Value::Bool(frame.completed));
    Ok(TerminalColumns {
        stream_id: frame.stream_id.clone(),
        cursor: frame.cursor as i64,
        terminal_id: frame.terminal_id.clone(),
        command_id: frame.command_id as i64,
        bytes,
        completed: frame.completed,
        encoded: Value::Object(value).to_string(),
    })
}

fn decimal_u64(value: Option<&Value>) -> Option<String> {
    let value = value?;
    const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
    if let Some(number) = value.as_u64().filter(|n| *n <= MAX_SAFE_INTEGER) {
        return Some(number.to_string());
    }
    if let Value::Number(number) = value {
        let double = number.as_f64()?;
        if double.is_finite()
            && double >= 0.0
            && double <= MAX_SAFE_INTEGER as f64
            && double.fract() == 0.0
        {
            return Some((double as u64).to_string());
        }
    }
    // Original conversation-store jsonText() represents JS bigint values
    // using a tagged JSON object. Preserve all 64 unsigned bits exactly.
    let tagged = value.as_object()?;
    if tagged.len() != 2 || tagged.get("$hh_type")?.as_str()? != "bigint" {
        return None;
    }
    let decimal = tagged.get("value")?.as_str()?;
    if decimal.is_empty()
        || decimal != "0" && decimal.starts_with('0')
        || !decimal.bytes().all(|v| v.is_ascii_digit())
    {
        return None;
    }
    decimal.parse::<u64>().ok().map(|v| v.to_string())
}

fn checked_dir(path: &Path) -> Result<(), HHError> {
    let metadata =
        fs::symlink_metadata(path).map_err(|e| io_error("open", "symlink_metadata", e))?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(error(
            "open",
            "validation_error",
            "Conversation storage is not a real directory",
        ));
    }
    Ok(())
}

fn unsafe_filename(file: &str) -> bool {
    let lower = file.to_ascii_lowercase();
    let stem = lower.split('.').next().unwrap_or("");
    file.is_empty()
        || file.len() > 255
        || matches!(file, "." | "..")
        || file
            .chars()
            .any(|c| c.is_control() || r#"/\<>:"|?*"#.contains(c))
        || file.ends_with(['.', ' '])
        || ["-wal", "-shm", "-journal"]
            .iter()
            .any(|v| file.to_ascii_lowercase().ends_with(v))
        || ["database_owner.json", "repo.json"]
            .iter()
            .any(|v| v.eq_ignore_ascii_case(file))
        || matches!(stem, "con" | "prn" | "aux" | "nul")
        || (stem.len() == 4
            && (stem.starts_with("com") || stem.starts_with("lpt"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

fn has_column(db: &Connection, table: &str, column: &str) -> Result<bool, HHError> {
    let mut statement = db
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| sqlite("initialize", e))?;
    let mut rows = statement.query([]).map_err(|e| sqlite("initialize", e))?;
    while let Some(row) = rows.next().map_err(|e| sqlite("initialize", e))? {
        let name: String = row.get(1).map_err(|e| sqlite("initialize", e))?;
        if name == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn error(operation: &str, kind: &str, message: &str) -> HHError {
    HHError::new("database", operation, kind, message)
}

fn sqlite(operation: &str, cause: rusqlite::Error) -> HHError {
    let mut result = error(operation, "system_error", &cause.to_string());
    if let rusqlite::Error::SqliteFailure(code, _) = &cause {
        let mut record = BTreeMap::new();
        record.insert("api".into(), JsonValue::String("sqlite3".into()));
        record.insert(
            "code".into(),
            JsonValue::integer(i64::from(code.extended_code)),
        );
        result.data.push(JsonValue::Object(record));
    }
    result
}

fn io_error(operation: &str, api: &str, cause: std::io::Error) -> HHError {
    let mut result = error(operation, "system_error", &cause.to_string());
    let mut record = BTreeMap::new();
    record.insert("api".into(), JsonValue::String(api.into()));
    if let Some(code) = cause.raw_os_error() {
        record.insert("code".into(), JsonValue::integer(i64::from(code)));
    }
    result.data.push(JsonValue::Object(record));
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::Catalog;
    use uuid::Uuid;

    struct Fixture {
        root: PathBuf,
        owner: Conversation,
        store: ConversationEventStore,
    }

    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("hh-rust-event-store-{}", Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            let catalog = Catalog::open(&root, root.join("catalog.sqlite")).unwrap();
            let owner = catalog.create(Some("valid-owner")).unwrap();
            let store = ConversationEventStore::open(&owner).unwrap();
            Self { root, owner, store }
        }

        fn reopen(&self) -> ConversationEventStore {
            ConversationEventStore::open(&self.owner).unwrap()
        }

        fn db(&self) -> Connection {
            Connection::open(self.store.path()).unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn event(n: u64, send: &str, kind: &str) -> PreparedDelivery {
        PreparedDelivery {
            delivery_id: format!("{send}:event:{n}"),
            raw_event_json: json!({
                "kind":"event", "sequence":n, "timestamp_ms":n,
                "source":"sessions_v2", "level":2, "type":kind,
                "references":[{"type":"desktop_run_id","value":send}],
                "data": if kind == "user_message" {json!({"input_id":send, "text":"hello"})} else {json!({"test":n})}
            }).to_string(),
            normalized_json: None,
            persist_event: true,
        }
    }

    fn terminal(cursor: u64, content: &[u8], completed: bool) -> TerminalFrame {
        TerminalFrame {
            stream_id: "stream-1".into(),
            cursor,
            terminal_id: "term-1".into(),
            command_id: 19,
            bytes_base64: BASE64.encode(content),
            completed,
        }
    }

    #[test]
    fn creates_original_event_and_delivery_schema_without_any_send_seal() {
        let f = Fixture::new();
        assert_eq!(f.store.snapshot_position().unwrap(), (0, 0));
        assert!(f.store.path().is_file());
        let db = f.db();
        let required = [
            "events",
            "terminal_command_streams",
            "terminal_stream_chunks",
            "event_delivery_receipts",
            "terminal_delivery_receipts",
            "display_cache_version",
            "display_cache_rows",
            "display_cache_tools",
            "send_finalization_receipts",
            "send_feedback",
            "legacy_send_scopes",
            "legacy_send_loops",
        ];
        for table in required {
            let exists: i64 = db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name=?1 AND type='table')",
                    [table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1, "{table}");
        }
        let mut columns = db.prepare("PRAGMA table_info(events)").unwrap();
        let columns: Vec<String> = columns
            .query_map([], |r| r.get(1))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        for field in [
            "row_position",
            "kind",
            "sequence",
            "timestamp_ms",
            "source",
            "level",
            "type",
            "references_json",
            "data_json",
            "error_json",
            "normalized_json",
            "command_id",
            "state",
            "result_json",
            "protocol_version",
            "exit_code",
        ] {
            assert!(columns.contains(&field.to_owned()), "{field}");
        }
        let seals: i64 = db
            .query_row("SELECT COUNT(*) FROM send_finalization_receipts", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(seals, 0);
    }

    #[test]
    fn atomic_delivery_and_pty_append_replay_across_process_reopen() {
        let f = Fixture::new();
        let events = vec![
            event(1, "send-A", "user_message"),
            event(2, "send-A", "request_start"),
        ];
        let frames = vec![terminal(1, b"abc\x1b[31m", false), terminal(2, b"", true)];
        assert_eq!(
            f.store.append_session_prefix(&events, &frames).unwrap(),
            CommitCount {
                events: 2,
                terminals: 2
            }
        );
        assert_eq!(f.store.snapshot_position().unwrap(), (2, 2));
        assert_eq!(f.store.raw_event_rows().unwrap().len(), 2);
        assert_eq!(
            f.reopen().append_session_prefix(&events, &frames).unwrap(),
            CommitCount::default()
        );
        assert_eq!(f.reopen().snapshot_position().unwrap(), (2, 2));
        let db = f.db();
        let count: i64 = db
            .query_row("SELECT COUNT(*) FROM terminal_stream_chunks", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(count, 1);
        let bytes: Vec<u8> = db
            .query_row("SELECT bytes FROM terminal_stream_chunks", [], |r| r.get(0))
            .unwrap();
        assert_eq!(&bytes, b"abc\x1b[31m");
        let completion: i64 = db
            .query_row("SELECT completed FROM terminal_command_streams", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(completion, 1);
        let sealed: i64 = db
            .query_row("SELECT COUNT(*) FROM send_finalization_receipts", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(sealed, 0);
        assert!(!f.reopen().read_send_states(&["send-A".into()]).unwrap()["send-A"].sealed);
    }

    #[test]
    fn streaming_delta_retains_receipt_but_never_appends_transcript_or_revision() {
        let f = Fixture::new();
        let mut delta = event(1, "send-A", "data");
        delta.raw_event_json = json!({
            "kind":"event", "sequence":1, "timestamp_ms":1,
            "source":"provider", "level":2, "type":"data",
            "references":[], "data":{"raw":"{\"type\":\"response.output_text.delta\",\"delta\":\"abc\"}"}
        }).to_string();
        delta.persist_event = false; // authoritative registry classified delta
        assert_eq!(
            f.store
                .append_session_prefix(&[delta.clone(), event(2, "send-A", "request_start")], &[])
                .unwrap(),
            CommitCount {
                events: 1,
                terminals: 0
            }
        );
        assert_eq!(f.store.snapshot_position().unwrap(), (1, 1));
        let db = f.db();
        let receipts: i64 = db
            .query_row("SELECT COUNT(*) FROM event_delivery_receipts", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(receipts, 2);
        assert_eq!(f.store.raw_event_rows().unwrap().len(), 1);
        assert_eq!(
            f.reopen()
                .append_session_prefix(&[delta.clone()], &[])
                .unwrap(),
            CommitCount::default()
        );
        delta.raw_event_json = delta.raw_event_json.replace("abc", "changed");
        assert_eq!(
            f.store
                .append_session_prefix(&[delta], &[])
                .unwrap_err()
                .r#type,
            "state_error"
        );
        assert_eq!(f.store.snapshot_position().unwrap(), (1, 1));
    }

    #[test]
    fn streaming_delta_with_a_canonical_projection_is_rejected_before_sqlite_write() {
        let f = Fixture::new();
        let mut delta = event(1, "send-A", "data");
        delta.persist_event = false;
        delta.normalized_json = Some(json!({"action":"content"}).to_string());
        assert_eq!(
            f.store
                .append_session_prefix(&[delta], &[])
                .unwrap_err()
                .r#type,
            "validation_error"
        );
        assert_eq!(f.store.snapshot_position().unwrap(), (0, 0));
    }

    #[test]
    fn mid_batch_conflict_rolls_back_all_event_and_pty_mutations() {
        let f = Fixture::new();
        f.store
            .append_session_prefix(
                &[event(1, "s", "user_message")],
                &[terminal(1, b"1", false)],
            )
            .unwrap();
        let mut changed = event(1, "s", "user_message");
        changed.raw_event_json = changed.raw_event_json.replace("hello", "CHANGED");
        let error = f
            .store
            .append_session_prefix(
                &[event(2, "s", "request_start"), changed],
                &[terminal(2, b"next", false)],
            )
            .unwrap_err();
        assert_eq!(error.r#type, "state_error");
        assert_eq!(f.store.snapshot_position().unwrap(), (1, 1));
        assert_eq!(f.store.raw_event_rows().unwrap().len(), 1);
        assert_eq!(
            f.store
                .append_session_prefix(
                    &[event(2, "s", "request_start")],
                    &[terminal(2, b"next", false)]
                )
                .unwrap(),
            CommitCount {
                events: 1,
                terminals: 1
            }
        );
    }

    #[test]
    fn invalid_pty_cursor_rolls_back_inserted_events_and_remains_retryable() {
        let f = Fixture::new();
        let result = f
            .store
            .append_session_prefix(&[event(1, "s", "user_message")], &[terminal(3, b"", true)])
            .unwrap_err();
        assert_eq!(result.r#type, "state_error");
        assert_eq!(f.store.snapshot_position().unwrap(), (0, 0));
        assert!(f.store.raw_event_rows().unwrap().is_empty());
        assert_eq!(
            f.store
                .append_session_prefix(
                    &[event(1, "s", "user_message")],
                    &[terminal(1, b"first", false)]
                )
                .unwrap(),
            CommitCount {
                events: 1,
                terminals: 1
            }
        );
        let mismatch = f
            .store
            .append_session_prefix(&[], &[terminal(1, b"changed", false)])
            .unwrap_err();
        assert_eq!(mismatch.r#type, "state_error");
        assert_eq!(f.store.snapshot_position().unwrap(), (1, 1));
    }

    #[test]
    fn validates_bounded_ingress_pretransaction_without_partial_writes() {
        let f = Fixture::new();
        let mut oversized = event(1, "s", "user_message");
        oversized.delivery_id = "a".repeat(513);
        assert_eq!(
            f.store
                .append_session_prefix(&[oversized], &[])
                .unwrap_err()
                .r#type,
            "validation_error"
        );
        assert_eq!(
            f.store
                .append_session_prefix(&vec![event(1, "s", "user_message"); 129], &[])
                .unwrap_err()
                .r#type,
            "capacity"
        );
        let mut invalid = terminal(1, b"abc", false);
        invalid.bytes_base64 = "YWJj\n".to_owned();
        assert_eq!(
            f.store
                .append_session_prefix(&[], &[invalid])
                .unwrap_err()
                .r#type,
            "validation_error"
        );
        let mut completed_bytes = terminal(1, b"x", true);
        assert_eq!(
            f.store
                .append_session_prefix(&[], &[completed_bytes.clone()])
                .unwrap_err()
                .r#type,
            "validation_error"
        );
        completed_bytes.completed = false;
        completed_bytes.bytes_base64 = BASE64.encode(vec![b'x'; MAX_TERMINAL_BYTES + 1]);
        assert_eq!(
            f.store
                .append_session_prefix(&[], &[completed_bytes])
                .unwrap_err()
                .r#type,
            "validation_error"
        );
        let mut invalid_event = event(1, "s", "user_message");
        invalid_event.raw_event_json = r#"{"kind":"event","source":"fake","sequence":{} }"#.into();
        assert_eq!(
            f.store
                .append_session_prefix(&[invalid_event], &[])
                .unwrap_err()
                .r#type,
            "validation_error"
        );
        assert_eq!(f.store.snapshot_position().unwrap(), (0, 0));
    }

    #[test]
    fn send_states_only_read_receipts_and_never_infer_from_finished_events() {
        let f = Fixture::new();
        f.store
            .append_session_prefix(
                &[
                    event(1, "send1", "user_message"),
                    event(2, "send1", "send_handoff_ready"),
                ],
                &[],
            )
            .unwrap();
        let states = f
            .reopen()
            .read_send_states(&["send1".into(), "unknown".into(), "send1".into()])
            .unwrap();
        assert!(!states["send1"].sealed);
        assert_eq!(states["send1"].through_position, None);
        assert!(!states["unknown"].sealed);
        assert_eq!(states.len(), 2);
        let db = f.db();
        // Simulate an independently committed, source-authoritative receipt;
        // the Rust writer above does not expose any seal operation.
        db.execute(
            "INSERT INTO send_finalization_receipts(send_id,through_position,event_count,sealed_at_ms)
            VALUES('send1',2,2,1000)", []
        ).unwrap();
        db.execute(
            "INSERT INTO send_feedback(send_id,feedback,updated_at_ms) VALUES('send1','like',1000)",
            [],
        )
        .unwrap();
        let states = f.reopen().read_send_states(&["send1".into()]).unwrap();
        assert!(states["send1"].sealed);
        assert_eq!(states["send1"].through_position.as_deref(), Some("2"));
        assert_eq!(states["send1"].feedback.as_deref(), Some("like"));
        db.execute(
            "UPDATE send_finalization_receipts SET event_count=3 WHERE send_id='send1'",
            [],
        )
        .unwrap();
        assert!(!f.store.read_send_states(&["send1".into()]).unwrap()["send1"].sealed);
        db.execute(
            "UPDATE send_finalization_receipts SET event_count=2 WHERE send_id='send1'",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO legacy_send_scopes(send_id,user_position,through_position,source_revision)
             VALUES('send1',1,2,2)",
            [],
        )
        .unwrap();
        let legacy = f.store.read_send_states(&["send1".into()]).unwrap();
        assert!(
            !legacy["send1"].sealed,
            "historical proof is not implemented"
        );
        assert!(legacy["send1"].feedback.is_none());
    }

    #[test]
    fn never_adopts_unsafe_conversation_database_paths() {
        let f = Fixture::new();
        let mut forged = f.owner.clone();
        for file in [
            "../outside.db",
            r"folder\conversation.db",
            "repo.json",
            "database_owner.json",
            "CON",
            "com1.db",
            "LPT9.db",
            "",
        ] {
            forged.database_file = file.into();
            assert_eq!(
                ConversationEventStore::open(&forged).err().unwrap().r#type,
                "validation_error",
                "{file}"
            );
        }
        assert!(f.store.path().is_file());
    }

    #[test]
    fn old_event_and_display_tables_migrate_atomically_without_rewriting_raw_rows() {
        let root = std::env::temp_dir().join(format!("hh-rust-legacy-store-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let catalog = Catalog::open(&root, root.join("catalog.sqlite")).unwrap();
        let owner = catalog.create(Some("legacy")).unwrap();
        let path = owner.directory.join("conversation.db");
        {
            let db = Connection::open(&path).unwrap();
            db.execute_batch(
                "CREATE TABLE events (
                    row_position INTEGER PRIMARY KEY, kind TEXT NOT NULL,
                    sequence TEXT NOT NULL, timestamp_ms TEXT NOT NULL,
                    source TEXT NOT NULL, level INTEGER NOT NULL, type TEXT NOT NULL,
                    references_json TEXT NOT NULL, data_json TEXT NOT NULL,
                    command_id TEXT, state TEXT, result_json TEXT,
                    protocol_version INTEGER, exit_code INTEGER
                 );
                 INSERT INTO events(row_position,kind,sequence,timestamp_ms,source,level,type,references_json,data_json)
                     VALUES(1,'event','1','100','sessions_v2',2,'request_start','[]','{\"original\":true}');
                 CREATE TABLE display_cache_version (
                     id INTEGER PRIMARY KEY, source_revision INTEGER NOT NULL DEFAULT 0,
                     cached_revision INTEGER
                 );
                 INSERT INTO display_cache_version(id,source_revision,cached_revision) VALUES(1,1,1);
                 CREATE TABLE display_cache_tools (
                     row_id TEXT PRIMARY KEY, run_id TEXT NOT NULL,
                     call_id TEXT NOT NULL, snapshot_position INTEGER NOT NULL,
                     name TEXT NOT NULL, arguments_json TEXT NOT NULL,
                     result_json TEXT, terminal_id TEXT, command_id INTEGER
                 );
                 CREATE TABLE legacy_send_scopes (
                     send_id TEXT PRIMARY KEY, user_position INTEGER NOT NULL,
                     through_position INTEGER NOT NULL, source_revision INTEGER NOT NULL
                 );",
            ).unwrap();
        }
        let store = ConversationEventStore::open(&owner).unwrap();
        let db = Connection::open(&path).unwrap();
        for (table, column) in [
            ("events", "error_json"),
            ("events", "normalized_json"),
            ("legacy_send_scopes", "seal_basis"),
            ("display_cache_version", "cached_position"),
            ("display_cache_version", "mutation_epoch"),
            ("display_cache_version", "cached_mutation_epoch"),
            ("display_cache_version", "terminal_revision"),
            ("display_cache_version", "cached_terminal_revision"),
            ("display_cache_tools", "turn_id"),
        ] {
            assert!(has_column(&db, table, column).unwrap(), "{table}.{column}");
        }
        assert_eq!(store.raw_event_rows().unwrap()[0].2, r#"{"original":true}"#);
        let appended = store
            .append_session_prefix(&[event(2, "s", "request_start")], &[])
            .unwrap();
        assert_eq!(appended.events, 1);
        assert_eq!(store.snapshot_position().unwrap(), (2, 2));
        drop(store);
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bounded_batch_requires_real_parent_and_supports_noop_empty_commit() {
        let f = Fixture::new();
        assert_eq!(
            f.store.append_session_prefix(&[], &[]).unwrap(),
            CommitCount::default()
        );
        assert_eq!(f.store.read_send_states(&[]).unwrap(), BTreeMap::new());
        assert_eq!(
            f.store
                .read_send_states(&vec!["abc".to_owned(); 257])
                .unwrap_err()
                .r#type,
            "validation_error"
        );
        let mut forged = f.owner.clone();
        forged.directory = f.root.join("missing");
        assert!(ConversationEventStore::open(&forged).is_err());
    }

    #[test]
    fn tagged_bigint_event_coordinates_are_exact_u64_and_overflow_fails_closed() {
        let f = Fixture::new();
        let mut original = event(1, "s", "request_start");
        let mut value: Value = serde_json::from_str(&original.raw_event_json).unwrap();
        value["sequence"] = json!({"$hh_type":"bigint","value":"18446744073709551615"});
        value["timestamp_ms"] = json!({"$hh_type":"bigint","value":"9007199254740993"});
        value["command_id"] = json!({"$hh_type":"bigint","value":"10000000000000000"});
        original.raw_event_json = value.to_string();
        assert_eq!(
            f.store
                .append_session_prefix(&[original.clone()], &[])
                .unwrap()
                .events,
            1
        );
        let db = f.db();
        let (sequence, timestamp, command): (String, String, String) = db
            .query_row(
                "SELECT sequence,timestamp_ms,command_id FROM events",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(sequence, u64::MAX.to_string());
        assert_eq!(timestamp, "9007199254740993");
        assert_eq!(command, "10000000000000000");
        value["sequence"] = json!({"$hh_type":"bigint","value":"18446744073709551616"});
        original.delivery_id = "s:overflow".into();
        original.raw_event_json = value.to_string();
        assert_eq!(
            f.store
                .append_session_prefix(&[original], &[])
                .unwrap_err()
                .r#type,
            "validation_error"
        );
        assert_eq!(f.store.raw_event_rows().unwrap().len(), 1);
    }

    #[test]
    fn json_number_coordinates_follow_javascript_safe_integer_boundary() {
        let f = Fixture::new();
        let mut value = event(1, "s", "request_start");
        value.raw_event_json = value
            .raw_event_json
            .replace(r#""sequence":1"#, r#""sequence":2.0"#);
        assert_eq!(
            f.store
                .append_session_prefix(&[value.clone()], &[])
                .unwrap()
                .events,
            1
        );
        let db = f.db();
        let sequence: String = db
            .query_row("SELECT sequence FROM events", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sequence, "2");
        value.delivery_id = "s:unsafe".into();
        value.raw_event_json = value
            .raw_event_json
            .replace(r#""sequence":2.0"#, r#""sequence":9007199254740993"#);
        assert_eq!(
            f.store
                .append_session_prefix(&[value], &[])
                .unwrap_err()
                .r#type,
            "validation_error"
        );
        assert_eq!(f.store.snapshot_position().unwrap(), (1, 1));
    }
}
