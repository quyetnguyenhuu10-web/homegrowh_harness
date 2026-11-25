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
    /// Exact producer timestamps, present only on a completed frame.
    pub timing: Option<(u64, u64)>,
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

#[derive(Clone, Copy, Debug)]
pub(crate) enum HistorySelector {
    Start(i64),
    After(i64),
    Before(i64),
    Latest,
    Earliest,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct HistoryRange {
    pub snapshot: i64,
    pub first: Option<i64>,
    pub last: Option<i64>,
    pub has_older: bool,
    pub has_newer: bool,
    pub count: usize,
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

    pub(crate) fn writer(&self) -> Result<Connection, HHError> {
        let db = Connection::open(&self.path).map_err(|e| sqlite("open", e))?;
        db.busy_timeout(Duration::from_millis(5000))
            .map_err(|e| sqlite("open", e))?;
        db.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;")
            .map_err(|e| sqlite("open", e))?;
        Ok(db)
    }

    pub(crate) fn reader(&self) -> Result<Connection, HHError> {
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
        for column in ["started_at_ms", "finished_at_ms"] {
            if !has_column(&tx, "terminal_command_streams", column)? {
                tx.execute_batch(&format!("ALTER TABLE terminal_command_streams ADD COLUMN {column} INTEGER"))
                    .map_err(|e| sqlite("initialize", e))?;
            }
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
        // For legacy DBs this installs only empty index tables and write
        // triggers; existing records are indexed exclusively by explicit
        // maintenance, never as a side effect of history restoration.
        tx.execute_batch(include_str!("history_identity_schema.sql"))
            .map_err(|e| sqlite("initialize", e))?;
        tx.execute_batch(include_str!("display_history_schema.sql"))
            .map_err(|e| sqlite("initialize", e))?;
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
                    "UPDATE terminal_command_streams SET completed=1,started_at_ms=?3,finished_at_ms=?4 WHERE terminal_id=?1 AND command_id=?2",
                    params![frame.terminal_id, frame.command_id, frame.timing.map(|p|p.0), frame.timing.map(|p|p.1)]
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
    /// Legacy scopes are checked against historical ownership and end evidence.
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
        let mut proofs = None;
        for id in ids {
            if states.contains_key(id) {
                continue;
            }
            let receipt = send_receipt(&tx, id, "read_send_states", &mut proofs)?;
            let sealed = receipt.is_some();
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
                    through_position: receipt.map(|p| p.to_string()),
                    feedback: if sealed { feedback } else { None },
                },
            );
        }
        tx.commit().map_err(|e| sqlite("read_send_states", e))?;
        Ok(states)
    }

    /// Paged evidence reconstruction from the immutable persisted journal.
    pub fn read_legacy_send_candidates(
        &self,
        after: Option<i64>,
        limit: usize,
    ) -> Result<Value, HHError> {
        const OP: &str = "read_legacy_send_candidates";
        if !(1..=128).contains(&limit) || after.is_some_and(|p| p <= 0) {
            return Err(error(OP, "validation_error", "Invalid legacy page limit"));
        }
        let mut db = self.reader()?;
        let tx = db.transaction().map_err(|e| sqlite(OP, e))?;
        let revision: i64 = tx
            .query_row(
                "SELECT source_revision FROM display_cache_version WHERE id=1",
                [],
                |r| r.get(0),
            )
            .map_err(|e| sqlite(OP, e))?;
        let mut proofs: Vec<_> = legacy_proofs(&tx)?
            .into_values()
            .filter(|p| p.user > after.unwrap_or(0))
            .collect();
        proofs.sort_by_key(|p| p.user);
        let more = proofs.len() > limit;
        proofs.truncate(limit);
        let next = if more {
            proofs.last().map(|p| p.user.to_string())
        } else {
            None
        };
        Ok(
            json!({"source_revision":revision.to_string(),"candidates":proofs.iter().map(LegacyProof::json).collect::<Vec<_>>(),"next_after":next}),
        )
    }

    /// Explicit idle Host repair operation. The caller owns the idle fence;
    /// this Store independently rechecks the complete SQLite display revision
    /// and every submitted proof. No raw event or tool payload is changed.
    pub fn materialize_legacy_send_history(
        &self,
        revision: &str,
        entries: &[Value],
    ) -> Result<Value, HHError> {
        const OP: &str = "materialize_legacy_send_history";
        if revision.is_empty()
            || !revision.bytes().all(|b| b.is_ascii_digit())
            || entries.len() > 128
        {
            return Err(error(OP, "validation_error", "Invalid legacy repair batch"));
        }
        let revision = revision
            .parse::<i64>()
            .map_err(|_| error(OP, "validation_error", "Invalid source revision"))?;
        let mut db = self.writer()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| sqlite(OP, e))?;
        let version:(i64,Option<i64>,i64,Option<i64>,i64,i64)=tx.query_row(
            "SELECT source_revision,cached_revision,mutation_epoch,cached_mutation_epoch,terminal_revision,cached_terminal_revision FROM display_cache_version WHERE id=1",
            [], |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?))
        ).map_err(|e|sqlite(OP,e))?;
        if version.0 != revision
            || version.1 != Some(revision)
            || version.3 != Some(version.2)
            || version.4 != version.5
        {
            return Err(error(
                OP,
                "state_error",
                "Source or display cache changed before legacy repair",
            ));
        }
        let proofs = legacy_proofs(&tx)?;
        retract_legacy_receipts(&tx, &proofs)?;
        tx.execute_batch("CREATE TEMP TABLE legacy_duration_moves(row_id TEXT PRIMARY KEY,sort_ordinal INTEGER NOT NULL);
            CREATE TEMP TABLE legacy_duration_inserts(row_id TEXT PRIMARY KEY,next_user_id TEXT,user_position INTEGER,row_json TEXT NOT NULL);")
            .map_err(|e|sqlite(OP,e))?;
        let mut changed = std::collections::BTreeSet::new();
        let mut sealed = 0usize;
        let mut added = 0usize;
        let mut updated = 0usize;
        for entry in entries {
            let row_id = entry["row_id"]
                .as_str()
                .filter(|s| s.starts_with("session-duration:"))
                .ok_or_else(|| error(OP, "validation_error", "Invalid legacy Send row"))?;
            let id = entry["proof"]["send_id"]
                .as_str()
                .ok_or_else(|| error(OP, "validation_error", "Invalid legacy Send proof"))?;
            if changed.contains(id) {
                return Err(error(OP, "validation_error", "Duplicate legacy Send row"));
            }
            let proof = proofs
                .get(id)
                .filter(|p| p.json() == entry["proof"])
                .ok_or_else(|| {
                    error(
                        OP,
                        "state_error",
                        "Persisted events do not prove this Send completed",
                    )
                })?;
            let payload = &entry["row"];
            if !payload.is_object()
                || payload["type"] != "session_duration"
                || payload["id"] != row_id
                || payload["sendId"] != id
                || payload["sendStartedAtMs"] != proof.started
                || payload["firstAiRowAtMs"] != proof.first_ai
                || payload["sessionEndedAtMs"] != proof.ended
                || payload["finalized"] == true
            {
                return Err(error(
                    OP,
                    "validation_error",
                    "Invalid DB-derived duration row",
                ));
            }
            let owner: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM display_cache_rows WHERE row_id=?1)",
                    [id],
                    |r| r.get(0),
                )
                .map_err(|e| sqlite(OP, e))?;
            if !owner {
                continue;
            }
            changed.insert(id.to_owned());
            // Reuse the already derived proof rather than scanning all events
            // again for each legacy entry.
            let old = legacy_receipt_from_proofs(&tx, id, &proofs)?;
            if old.is_none() {
                tx.execute("INSERT INTO legacy_send_scopes(send_id,user_position,through_position,source_revision,seal_basis)
                    VALUES(?1,?2,?3,?4,'loop_snapshot') ON CONFLICT(send_id) DO UPDATE SET
                    user_position=excluded.user_position,through_position=excluded.through_position,
                    source_revision=excluded.source_revision,seal_basis=excluded.seal_basis",
                    params![id,proof.user,proof.scope,revision]).map_err(|e|sqlite(OP,e))?;
                tx.execute("DELETE FROM legacy_send_loops WHERE send_id=?1", [id])
                    .map_err(|e| sqlite(OP, e))?;
                for loop_id in &proof.loops {
                    let wrote=tx.execute("INSERT INTO legacy_send_loops(loop_id,send_id,source_revision)
                        VALUES(?1,?2,?3) ON CONFLICT(loop_id) DO UPDATE SET source_revision=excluded.source_revision
                        WHERE legacy_send_loops.send_id=excluded.send_id",
                        params![loop_id,id,revision]).map_err(|e|sqlite(OP,e))?;
                    if wrote != 1 {
                        return Err(error(
                            OP,
                            "state_error",
                            "Native loop ID already belongs to another Send",
                        ));
                    }
                }
                let count:i64=tx.query_row(&format!("SELECT COUNT(*) FROM events WHERE {SEND_EVENT_MATCH} AND row_position<=?2"),
                    params![id,proof.through],|r|r.get(0)).map_err(|e|sqlite(OP,e))?;
                if count < 1 {
                    return Err(error(
                        OP,
                        "state_error",
                        "No canonical events for proven legacy Send",
                    ));
                }
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_err(|e| error(OP, "system_error", &e.to_string()))?;
                let now = i64::try_from(now.as_millis())
                    .map_err(|_| error(OP, "system_error", "Timestamp out of range"))?;
                tx.execute("INSERT INTO send_finalization_receipts(send_id,through_position,event_count,sealed_at_ms)
                    VALUES(?1,?2,?3,?4) ON CONFLICT(send_id) DO UPDATE SET
                    through_position=excluded.through_position,event_count=excluded.event_count,sealed_at_ms=excluded.sealed_at_ms",
                    params![id,proof.through,count,now]).map_err(|e|sqlite(OP,e))?;
                sealed += 1;
            }
            let old_row: Option<(i64, String)> = tx
                .query_row(
                    "SELECT ordinal,row_json FROM display_cache_rows WHERE row_id=?1",
                    [row_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| sqlite(OP, e))?;
            let found:Option<i64>=tx.query_row("SELECT MAX(ordinal) FROM display_cache_rows WHERE row_id<>?1
                AND json_extract(row_json,'$.sendId')=?2 AND json_extract(row_json,'$.type')<>'session_duration'",
                params![row_id,id],|r|r.get(0)).map_err(|e|sqlite(OP,e))?;
            let tail: Option<i64> = if proof.next_user.is_none() {
                tx.query_row("SELECT MAX(ordinal) FROM display_cache_rows", [], |r| {
                    r.get(0)
                })
                .map_err(|e| sqlite(OP, e))?
            } else {
                None
            };
            let target = found.max(tail);
            let moved = target.is_some_and(|t| old_row.as_ref().is_none_or(|(o, _)| t > *o));
            if moved {
                tx.execute(
                    "INSERT INTO legacy_duration_moves(row_id,sort_ordinal) VALUES(?1,?2)",
                    params![row_id, target],
                )
                .map_err(|e| sqlite(OP, e))?;
            }
            if let Some((_, raw)) = old_row {
                let mut row: Value = serde_json::from_str(&raw)
                    .map_err(|e| error(OP, "protocol_error", &e.to_string()))?;
                if row["type"] != "session_duration" || row["sendId"] != id {
                    return Err(error(
                        OP,
                        "state_error",
                        "Historical duration ID collides with another row",
                    ));
                }
                let different = row["sendStartedAtMs"] != proof.started
                    || row["firstAiRowAtMs"] != proof.first_ai
                    || row["sessionEndedAtMs"] != proof.ended
                    || row["finalized"] == true;
                if different {
                    row["sendStartedAtMs"] = json!(proof.started);
                    row["firstAiRowAtMs"] = json!(proof.first_ai);
                    row["sessionEndedAtMs"] = json!(proof.ended);
                    row["finalized"] = json!(false);
                    row["rating"] = Value::Null;
                    tx.execute(
                        "UPDATE display_cache_rows SET row_json=?1 WHERE row_id=?2",
                        params![row.to_string(), row_id],
                    )
                    .map_err(|e| sqlite(OP, e))?;
                }
                if different || moved {
                    updated += 1;
                }
            } else {
                tx.execute("INSERT INTO legacy_duration_inserts(row_id,next_user_id,user_position,row_json) VALUES(?1,?2,?3,?4)",
                    params![row_id,proof.next_user,proof.user,payload.to_string()]).map_err(|e|sqlite(OP,e))?;
                added += 1;
            }
        }
        let positions_changed: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM legacy_duration_moves)",
                [],
                |r| r.get(0),
            )
            .map_err(|e| sqlite(OP, e))?;
        if added > 0 || positions_changed {
            tx.execute_batch("CREATE TEMP TABLE legacy_reindexed_cache(ordinal INTEGER PRIMARY KEY,row_id TEXT NOT NULL UNIQUE,row_json TEXT NOT NULL);
                INSERT INTO legacy_reindexed_cache(ordinal,row_id,row_json)
                SELECT ROW_NUMBER() OVER(ORDER BY sort_ordinal,priority,sort_position),row_id,row_json FROM (
                  SELECT COALESCE(m.sort_ordinal,original.ordinal) AS sort_ordinal,
                    CASE WHEN m.row_id IS NOT NULL THEN 2 ELSE 1 END AS priority,original.ordinal AS sort_position,
                    original.row_id,original.row_json FROM display_cache_rows original LEFT JOIN legacy_duration_moves m ON m.row_id=original.row_id
                  UNION ALL SELECT COALESCE(m.sort_ordinal,(SELECT ordinal FROM display_cache_rows found WHERE found.row_id=i.next_user_id),
                    (SELECT COALESCE(MAX(ordinal),0)+1 FROM display_cache_rows)),
                    CASE WHEN m.row_id IS NOT NULL THEN 2 ELSE 0 END,i.user_position,i.row_id,i.row_json
                    FROM legacy_duration_inserts i LEFT JOIN legacy_duration_moves m ON m.row_id=i.row_id
                ) ORDER BY sort_ordinal,priority,sort_position;
                DELETE FROM display_cache_rows;
                INSERT INTO display_cache_rows(ordinal,row_id,row_json) SELECT ordinal,row_id,row_json FROM legacy_reindexed_cache ORDER BY ordinal;
                DROP TABLE legacy_reindexed_cache;").map_err(|e|sqlite(OP,e))?;
        }
        tx.execute_batch("DROP TABLE legacy_duration_inserts; DROP TABLE legacy_duration_moves;")
            .map_err(|e| sqlite(OP, e))?;
        tx.commit().map_err(|e| sqlite(OP, e))?;
        Ok(json!({"sealed":sealed,"rows_added":added,"rows_updated":updated}))
    }

    /// Returns the original Store JSON-lines page, bounded in UTF-8 bytes.
    /// The cursor's offset is in UTF-16 code units to match the TS client.
    pub fn read_send_raw_page(
        &self,
        id: &str,
        after: Option<(i64, usize)>,
        limit: usize,
    ) -> Result<Value, HHError> {
        const OP: &str = "read_send_raw_page";
        const MAX_BYTES: usize = 512 * 1024;
        validate_send_id(id, OP)?;
        if !(1..=64).contains(&limit)
            || after.is_some_and(|(position, offset)| {
                position <= 0 || offset as u64 > 9_007_199_254_740_991
            })
        {
            return Err(error(OP, "validation_error", "Invalid page limit"));
        }
        let mut db = self.reader()?;
        let tx = db.transaction().map_err(|e| sqlite(OP, e))?;
        let through = verified_send_receipt(&tx, id, OP)?;
        let first: Option<i64> = tx.query_row(
            &format!("SELECT MIN(row_position) FROM events WHERE type='user_message' AND {SEND_EVENT_MATCH}"),
            [id], |r| r.get(0)
        ).map_err(|e| sqlite(OP,e))?;
        let first = first
            .filter(|p| *p > 0)
            .ok_or_else(|| error(OP, "state_error", "Sealed Send has no user message"))?;
        let (position, offset) = after.unwrap_or((0, 0));
        let comparison = if offset > 0 { ">=" } else { ">" };
        let query = format!(
            "SELECT row_position,kind,sequence,timestamp_ms,source,level,type,references_json,data_json,
             error_json,command_id,state,result_json,protocol_version,exit_code FROM events
             WHERE row_position {comparison} ?2 AND row_position >= ?3 AND row_position <= ?4
             AND {SEND_EVENT_MATCH}
             AND NOT (source IN ('root','chat_workspace') AND type='send_handoff_ready')
             ORDER BY row_position LIMIT ?5"
        );
        let mut statement = tx.prepare(&query).map_err(|e| sqlite(OP, e))?;
        let mut rows = statement
            .query(params![id, position, first, through, (limit + 1) as i64])
            .map_err(|e| sqlite(OP, e))?;
        let mut text = String::new();
        let mut last = None;
        let mut more = false;
        let mut consumed = 0;
        while let Some(row) = rows.next().map_err(|e| sqlite(OP, e))? {
            if consumed == limit {
                more = true;
                break;
            }
            let row_position: i64 = row.get(0).map_err(|e| sqlite(OP, e))?;
            let serialized = serialize_transcript_row(row)?;
            let start_units = if row_position == position { offset } else { 0 };
            let start = utf16_byte_index(&serialized, start_units)
                .filter(|index| *index < serialized.len())
                .ok_or_else(|| error(OP, "validation_error", "Invalid intra-row cursor"))?;
            let rest = &serialized[start..];
            let remaining = MAX_BYTES - text.len();
            if rest.len() <= remaining {
                text.push_str(rest);
                last = Some((row_position, 0));
                consumed += 1;
                continue;
            }
            more = true;
            if remaining < 4 && !text.is_empty() {
                break;
            }
            let mut end = remaining;
            while !rest.is_char_boundary(end) {
                end -= 1;
            }
            if end != 0 {
                text.push_str(&rest[..end]);
                last = Some((
                    row_position,
                    start_units + rest[..end].encode_utf16().count(),
                ));
            }
            break;
        }
        let next_cursor = if more {
            let (p, o) =
                last.ok_or_else(|| error(OP, "capacity_error", "Raw-copy page cannot advance"))?;
            Some(format!("{p}:{o}"))
        } else {
            None
        };
        Ok(json!({"text":text,"next_cursor":next_cursor,"has_more":more}))
    }

    /// The feedback mutation and its receipt check share one transaction.
    pub fn set_send_feedback(&self, id: &str, feedback: Option<&str>) -> Result<Value, HHError> {
        const OP: &str = "set_send_feedback";
        validate_send_id(id, OP)?;
        if feedback.is_some_and(|rating| !matches!(rating, "like" | "dislike")) {
            return Err(error(OP, "validation_error", "Invalid feedback value"));
        }
        let mut db = self.writer()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| sqlite(OP, e))?;
        verified_send_receipt(&tx, id, OP)?;
        if let Some(rating) = feedback {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| error(OP, "system_error", &e.to_string()))?;
            let now = i64::try_from(now.as_millis())
                .map_err(|_| error(OP, "system_error", "Feedback timestamp out of range"))?;
            tx.execute("INSERT INTO send_feedback(send_id,feedback,updated_at_ms) VALUES(?1,?2,?3)
                ON CONFLICT(send_id) DO UPDATE SET feedback=excluded.feedback,updated_at_ms=excluded.updated_at_ms",
                params![id,rating,now]).map_err(|e| sqlite(OP,e))?;
        } else {
            tx.execute("DELETE FROM send_feedback WHERE send_id=?1", [id])
                .map_err(|e| sqlite(OP, e))?;
        }
        tx.commit().map_err(|e| sqlite(OP, e))?;
        Ok(json!({"feedback":feedback}))
    }

    /// Online SQLite backup (including committed WAL changes) into an owned
    /// fresh snapshot location supplied by the Root resource adapter.
    pub(crate) fn backup_to(&self, destination: &Path) -> Result<(), HHError> {
        const OP: &str = "export_database";
        let source = self.reader()?;
        let mut output = Connection::open(destination).map_err(|e| sqlite(OP, e))?;
        let backup =
            rusqlite::backup::Backup::new(&source, &mut output).map_err(|e| sqlite(OP, e))?;
        backup
            .run_to_completion(128, Duration::from_millis(5), None)
            .map_err(|e| sqlite(OP, e))?;
        Ok(())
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
        Ok(Self::read_canonical_rows(&db, None)?.0)
    }

    /// Re-materialize independently owned canonical fragments from immutable
    /// raw rows only when a pre-normalized/aggregate legacy column requires it.
    /// The configured Root protocol registry is supplied by the caller.
    pub fn ensure_normalized_history(
        &self,
        rules: &crate::protocol::ProtocolRules,
    ) -> Result<(), HHError> {
        let mut db = self.writer()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| sqlite("materialize_normalized_history", e))?;
        let (history, changed) = Self::read_canonical_rows(&tx, Some(rules))?;
        if changed {
            // Verify reconstructed messages and tool pairing before committing
            // any derived change. Never rewrite original data_json.
            history.messages()?;
            let mut update = tx
                .prepare("UPDATE events SET normalized_json=?1 WHERE row_position=?2")
                .map_err(|e| sqlite("materialize_normalized_history", e))?;
            for (event, fragment) in history.events.iter().zip(&history.fragments) {
                let position = crate::native_session::uint64_value(&event["row_position"])
                    .and_then(|n| i64::try_from(n).ok())
                    .ok_or_else(|| {
                        error(
                            "materialize_normalized_history",
                            "protocol_error",
                            "Invalid history position",
                        )
                    })?;
                update
                    .execute(params![fragment.as_ref().map(Value::to_string), position])
                    .map_err(|e| sqlite("materialize_normalized_history", e))?;
            }
        }
        tx.commit()
            .map_err(|e| sqlite("materialize_normalized_history", e))?;
        Ok(())
    }

    fn read_canonical_rows(
        db: &Connection,
        rules: Option<&crate::protocol::ProtocolRules>,
    ) -> Result<(crate::history::CanonicalHistory, bool), HHError> {
        let mut statement = db.prepare("SELECT row_position,kind,sequence,timestamp_ms,source,level,type,references_json,data_json,error_json,command_id,state,result_json,protocol_version,exit_code,normalized_json FROM events ORDER BY row_position")
            .map_err(|e| sqlite("read_canonical_events",e))?;
        let mut rows = statement
            .query([])
            .map_err(|e| sqlite("read_canonical_events", e))?;
        let mut history = crate::history::CanonicalHistory::default();
        let mut changed = false;
        let mut bytes = 0usize;
        while let Some(row) = rows
            .next()
            .map_err(|e| sqlite("read_canonical_events", e))?
        {
            let (event, fragment, row_changed) = Self::decode_canonical_row(row, rules)?;
            changed |= row_changed;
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
        Ok((history, changed))
    }

    /// Decode exactly one durable row, sharing the legacy reader's validation
    /// and normalization semantics without collecting the conversation.
    fn decode_canonical_row(
        row: &rusqlite::Row<'_>,
        rules: Option<&crate::protocol::ProtocolRules>,
    ) -> Result<(Value, Option<Value>, bool), HHError> {
        let event = Self::decode_runtime_row(row)?;
        let mut changed = false;
        let invalid = || {
            error(
                "read_canonical_events",
                "validation_error",
                "Invalid stored event or canonical fragment",
            )
        };
        let parse = |text: &str| serde_json::from_str::<Value>(text).map_err(|_| invalid());
        let stored = row.get::<_, Option<String>>(15)
            .map_err(|e| sqlite("read_canonical_events", e))?;
        let fragment = match stored.as_deref() {
            Some(s) => match parse(s) {
                Ok(v) if crate::protocol::is_canonical_event(&v) => Some(v),
                _ if rules.is_some() => {
                    changed = true;
                    crate::protocol::canonicalize_event(&event, rules.unwrap())?
                }
                _ => return Err(invalid()),
            },
            None => {
                let fragment = rules
                    .map(|r| crate::protocol::canonicalize_event(&event, r))
                    .transpose()?
                    .flatten();
                changed |= fragment.is_some();
                fragment
            }
        };
        Ok((event, fragment, changed))
    }

    pub(crate) fn decode_runtime_row(row: &rusqlite::Row<'_>) -> Result<Value, HHError> {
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
        Ok(event)
    }

    /// Freeze an append-only row-position boundary. Existing raw rows are
    /// immutable; legacy normalization is derived from the same Root registry
    /// per row, without backfilling or materializing the conversation.
    pub(crate) fn history_range(&self, requested: Option<i64>, selector: HistorySelector, limit: usize) -> Result<HistoryRange, HHError> {
        let db = self.reader()?;
        let high: i64 = db.query_row("SELECT COALESCE(MAX(row_position),0) FROM events", [], |r| r.get(0))
            .map_err(|e| sqlite("history_stream", e))?;
        let snapshot = requested.unwrap_or(high);
        if snapshot < 0 || snapshot > high || !(1..=1024).contains(&limit) {
            return Err(error("history_stream", "invalid_cursor", "Invalid history snapshot or cursor"));
        }
        // Only the row identifiers participate in the bounded inner query.
        // The INTEGER PRIMARY KEY supports range seeks and reverse traversal.
        let (condition, direction, anchor) = match selector {
            HistorySelector::Start(row) => ("row_position>=?2", "ASC", row),
            HistorySelector::After(row) => ("row_position>?2", "ASC", row),
            HistorySelector::Before(row) => ("row_position<?2", "DESC", row),
            HistorySelector::Latest => ("row_position>=?2", "DESC", 0),
            HistorySelector::Earliest => ("row_position>=?2", "ASC", 0),
        };
        if anchor < 0 {
            return Err(error("history_stream", "invalid_cursor", "Invalid history snapshot or cursor"));
        }
        let sql = format!("SELECT MIN(row_position),MAX(row_position),COUNT(*) FROM (SELECT row_position FROM events WHERE row_position<=?1 AND {condition} ORDER BY row_position {direction} LIMIT ?3)");
        let (first,last,count): (Option<i64>,Option<i64>,i64) = db.query_row(&sql, params![snapshot,anchor,limit as i64], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)))
            .map_err(|e| sqlite("history_stream",e))?;
        let count = usize::try_from(count).ok().filter(|n| *n <= limit)
            .ok_or_else(|| error("history_stream","state_error","Invalid history range count"))?;
        let exists = |comparison: &str, row: i64| -> Result<bool, HHError> {
            let sql = format!("SELECT EXISTS(SELECT 1 FROM events WHERE row_position<=?1 AND row_position {comparison} ?2)");
            db.query_row(&sql, params![snapshot,row], |r| r.get(0)).map_err(|e| sqlite("history_stream",e))
        };
        let (has_older,has_newer) = match (first,last) {
            (Some(first),Some(last)) => (exists("<",first)?,exists(">",last)?),
            (None,None) => match selector {
                HistorySelector::Start(row) => (exists("<",row)?, false),
                HistorySelector::After(row) => (exists("<=",row)?, false),
                HistorySelector::Before(row) => (false, exists(">=",row)?),
                HistorySelector::Latest | HistorySelector::Earliest => (false,false),
            },
            _ => return Err(error("history_stream","state_error","Invalid history range bounds")),
        };
        Ok(HistoryRange { snapshot,first,last,has_older,has_newer,count })
    }

    /// Explicit offline maintenance for legacy databases. Each transaction
    /// indexes at most 1024 existing durable rows, retaining only a cursor.
    /// New writes are independently covered by the installed SQL triggers.
    /// A failed/interrupted migration leaves the complete flag false.
    pub fn migrate_history_tool_index(&self) -> Result<(), HHError> {
        const OP: &str = "migrate_history_tool_index";
        let mut db = self.writer()?;
        let (complete,high): (bool,i64) = db.query_row(
            "SELECT complete,(SELECT COALESCE(MAX(row_position),0) FROM events) FROM history_tool_index_state WHERE id=1",
            [],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|e|sqlite(OP,e))?;
        if complete { return Ok(()); }
        let mut cursor = 0;
        loop {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e|sqlite(OP,e))?;
            let last: Option<i64> = tx.query_row(
                "SELECT MAX(row_position) FROM (SELECT row_position FROM events WHERE row_position>?1 AND row_position<=?2 ORDER BY row_position LIMIT 1024)",
                params![cursor,high],|r|r.get(0)).map_err(|e|sqlite(OP,e))?;
            if let Some(last) = last {
                tx.execute("INSERT OR IGNORE INTO history_tool_snapshots(run_id,call_id,turn_id,row_position)
                    SELECT run_id,call_id,turn_id,row_position FROM history_tool_snapshot_candidates WHERE row_position>?1 AND row_position<=?2",
                    params![cursor,last]).map_err(|e|sqlite(OP,e))?;
                tx.commit().map_err(|e|sqlite(OP,e))?;
                cursor = last;
            } else {
                tx.execute("UPDATE history_tool_index_state SET complete=1 WHERE id=1",[]).map_err(|e|sqlite(OP,e))?;
                tx.commit().map_err(|e|sqlite(OP,e))?;
                return Ok(());
            }
        }
    }

    /// Resolve one ready raw Native snapshot strictly before a correlated
    /// result, with no lookup into Chat render/cache state.
    pub(crate) fn history_tool_snapshot(&self, snapshot: i64, before: i64, run: &str, call: &str, turn: Option<&str>) -> Result<HistoryRange, HHError> {
        const OP: &str = "history_lookup";
        let db = self.reader()?;
        let (complete,high): (bool,i64) = db.query_row(
            "SELECT complete,(SELECT COALESCE(MAX(row_position),0) FROM events) FROM history_tool_index_state WHERE id=1",
            [],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|e|sqlite(OP,e))?;
        if snapshot < 0 || snapshot > high || before <= 0 || before > snapshot {
            return Err(error(OP,"invalid_cursor","Invalid history lookup boundary"));
        }
        if !complete {
            return Err(error(OP,"unavailable","Legacy history tool identity index requires explicit migration"));
        }
        let resolved_turn = if let Some(turn) = turn {
            Some(turn.to_owned())
        } else {
            // One entry per turn, with the earliest ready snapshot indexed by
            // row position. LIMIT 2 detects ambiguity without scanning every
            // repeated snapshot or a future turn outside the boundary.
            let mut query = db.prepare("SELECT turn_id FROM history_tool_turns WHERE run_id=?1 AND call_id=?2 AND first_position<?3 ORDER BY first_position LIMIT 2").map_err(|e|sqlite(OP,e))?;
            let mut rows = query.query(params![run,call,before]).map_err(|e|sqlite(OP,e))?;
            let first: Option<String> = rows.next().map_err(|e|sqlite(OP,e))?.map(|r|r.get(0)).transpose().map_err(|e|sqlite(OP,e))?;
            if rows.next().map_err(|e|sqlite(OP,e))?.is_some() {
                return Err(error(OP,"conflict","Tool call identity is ambiguous across Native turns"));
            }
            first
        };
        let position = match resolved_turn {
            Some(turn) => db.query_row("SELECT row_position FROM history_tool_snapshots WHERE run_id=?1 AND call_id=?2 AND turn_id=?3 AND row_position<?4 ORDER BY row_position DESC LIMIT 1",
                params![run,call,turn,before],|r|r.get(0)).optional().map_err(|e|sqlite(OP,e))?,
            None => None,
        };
        Ok(HistoryRange {snapshot,first:position,last:position,has_older:false,has_newer:false,count:usize::from(position.is_some())})
    }

    /// One indexed keyset read at a time. Release SQLite's read statement
    /// before awaiting downstream capacity, so a slow client does not hold
    /// a read lock over Native persistence. Root's owner guard prevents deletion.
    pub(crate) fn stream_history_range(
        &self, range: &HistoryRange,
        rules: &crate::protocol::ProtocolRules,
        mut emit: impl FnMut(i64, Value, Option<Value>) -> Result<(), HHError>,
    ) -> Result<usize, HHError> {
        let (Some(first),Some(last)) = (range.first,range.last) else { return Ok(0); };
        let db = self.reader()?;
        let mut cursor = first;
        let mut query = db.prepare("SELECT row_position,kind,sequence,timestamp_ms,source,level,type,references_json,data_json,error_json,command_id,state,result_json,protocol_version,exit_code,normalized_json FROM events WHERE row_position>=?1 AND row_position<=?2 ORDER BY row_position LIMIT 1")
            .map_err(|e| sqlite("history_stream", e))?;
        for index in 0..range.count {
            let record = {
                let mut rows = query.query(params![cursor, last]).map_err(|e| sqlite("history_stream", e))?;
                match rows.next().map_err(|e| sqlite("history_stream", e))? {
                    Some(row) => {
                        let position: i64 = row.get(0).map_err(|e| sqlite("history_stream", e))?;
                        let (event, fragment, _) = Self::decode_canonical_row(row, Some(rules))?;
                        Some((position,event,fragment))
                    }
                    None => None,
                }
            };
            let Some((position,event,fragment)) = record else {
                return Err(error("history_stream","state_error","History range changed while streaming"));
            };
            if (index == 0 && position != first) || (index + 1 == range.count) != (position == last) {
                return Err(error("history_stream","state_error","History range changed while streaming"));
            }
            emit(position,event,fragment)?;
            if index + 1 < range.count {
                cursor = position.checked_add(1).ok_or_else(|| error("history_stream","state_error","History cursor overflow"))?;
            }
        }
        Ok(range.count)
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
        let mut db = self.reader()?;
        let tx = db
            .transaction()
            .map_err(|e| sqlite("read_terminal_stream", e))?;
        let value = Self::read_terminal_stream_in(&tx, terminal_id, command_id)?;
        tx.commit().map_err(|e| sqlite("read_terminal_stream", e))?;
        Ok(value)
    }
    pub(crate) fn read_terminal_stream_in(
        db: &Connection,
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
        let state: Option<(i64,Option<i64>,Option<i64>)> = db.query_row(
            "SELECT completed,started_at_ms,finished_at_ms FROM terminal_command_streams WHERE terminal_id=?1 AND command_id=?2",
            params![terminal_id,command_id as i64], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))
        ).optional().map_err(|e| sqlite("read_terminal_stream",e))?;
        let mut chunks = Vec::new();
        let mut size = 0usize;
        {
            let mut statement = db.prepare("SELECT bytes FROM terminal_stream_chunks WHERE terminal_id=?1 AND command_id=?2 ORDER BY id DESC LIMIT 2048")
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
        let mut bytes = Vec::with_capacity(size);
        for chunk in chunks.into_iter().rev() {
            bytes.extend(chunk);
        }
        let mut result = json!({"ansiBase64":BASE64.encode(bytes),"completed":state.is_some_and(|s|s.0 == 1)});
        match state {
            Some((1,Some(start),Some(end))) if (0..=9_007_199_254_740_991).contains(&start)
                && (start..=9_007_199_254_740_991).contains(&end) => {
                result["startedAtMs"] = json!(start);
                result["finishedAtMs"] = json!(end);
            }
            None | Some((_,None,None)) => {}
            _ => return Err(error("read_terminal_stream","state_error","Invalid persisted terminal timing")),
        }
        Ok(result)
    }
}

const MODERN_SEND_MATCH: &str = "(EXISTS (
    SELECT 1 FROM json_each(events.references_json) AS ref
    WHERE json_extract(ref.value,'$.type')='desktop_run_id'
      AND json_extract(ref.value,'$.value')=?1
) OR (events.type='user_message'
    AND json_extract(events.data_json,'$.input_id')=?1))";

// Exact TS Store ownership predicate, including persisted legacy scope/loop indexes.
const SEND_EVENT_MATCH: &str = "(EXISTS (
    SELECT 1 FROM json_each(events.references_json) AS ref
    WHERE json_extract(ref.value,'$.type')='desktop_run_id'
      AND json_extract(ref.value,'$.value')=?1
) OR (events.type='user_message' AND json_extract(events.data_json,'$.input_id')=?1)
OR EXISTS (SELECT 1 FROM legacy_send_scopes AS scope
    WHERE scope.send_id=?1
      AND NOT EXISTS (SELECT 1 FROM json_each(events.references_json) AS ref
        WHERE json_extract(ref.value,'$.type')='desktop_run_id')
      AND ((events.row_position >= scope.user_position AND events.row_position <= scope.through_position)
        OR EXISTS (SELECT 1 FROM legacy_send_loops AS loop WHERE loop.send_id=scope.send_id AND (
           EXISTS (SELECT 1 FROM json_each(events.references_json) AS ref
             WHERE json_extract(ref.value,'$.type')='loop_id' AND json_extract(ref.value,'$.value')=loop.loop_id)
           OR (events.source IN ('sessions_v2','sessions','session_runtime') AND
             json_extract(events.data_json,'$.loop_id')=loop.loop_id))))))";

#[derive(Debug)]
struct HistoricalRun {
    id: String,
    user: i64,
    started: u64,
    last: i64,
    scope: i64,
    frozen: bool,
    next_user: Option<String>,
    first_ai: Option<u64>,
    native_end: Option<u64>,
    handoff: Option<u64>,
    loops: std::collections::BTreeSet<String>,
    loop_last: Option<i64>,
    loop_at: Option<u64>,
}

#[derive(Debug, Clone)]
struct LegacyProof {
    id: String,
    user: i64,
    through: i64,
    scope: i64,
    started: u64,
    first_ai: u64,
    ended: u64,
    next_user: Option<String>,
    evidence: &'static str,
    loops: std::collections::BTreeSet<String>,
    loop_last: Option<i64>,
}

impl LegacyProof {
    fn json(&self) -> Value {
        json!({
            "send_id":self.id, "user_position":self.user.to_string(),
            "through_position":self.through.to_string(), "scope_through_position":self.scope.to_string(),
            "send_started_at_ms":self.started, "first_ai_at_ms":self.first_ai,
            "session_ended_at_ms":self.ended, "next_user_id":self.next_user,
            "evidence":self.evidence, "loop_ids":self.loops,
            "loop_last_position":self.loop_last.map(|p|p.to_string())
        })
    }
}

fn clock(value: &Value) -> Option<u64> {
    let number = if let Some(s) = value.as_str() {
        if s.is_empty() || !s.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        s.parse::<u64>().ok()
    } else if value["$hh_type"] == "bigint" {
        value["value"].as_str()?.parse::<u64>().ok()
    } else if let Some(n) = value.as_u64() {
        Some(n)
    } else {
        value
            .as_f64()
            .filter(|n| n.is_finite() && *n >= 0.0 && n.fract() == 0.0)
            .map(|n| n as u64)
    };
    number.filter(|n| *n <= 9_007_199_254_740_991)
}

fn valid_loop(value: Option<&str>) -> Option<&str> {
    value.filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
}

/// Derive evidence in persisted order. Never assign untagged overlapping
/// events or interpret a provider request end as a native Session end.
fn legacy_proofs(db: &Connection) -> Result<BTreeMap<String, LegacyProof>, HHError> {
    const OP: &str = "read_legacy_send_candidates";
    let mut statement = db.prepare(
        "SELECT row_position,timestamp_ms,source,type,references_json,
        CASE WHEN type IN ('user_message','user_message_applied') THEN data_json ELSE NULL END,
        CASE WHEN source IN ('sessions_v2','sessions','session_runtime') THEN json_extract(data_json,'$.loop_id') ELSE NULL END
        FROM events ORDER BY row_position"
    ).map_err(|e|sqlite(OP,e))?;
    let mut rows = statement.query([]).map_err(|e| sqlite(OP, e))?;
    let mut runs: Vec<HistoricalRun> = Vec::new();
    let mut by_id: BTreeMap<String, usize> = BTreeMap::new();
    let mut by_loop: BTreeMap<String, usize> = BTreeMap::new();
    let mut final_loop: Option<String> = None;
    let mut untagged: Option<usize> = None;
    let mut active = std::collections::BTreeSet::<usize>::new();
    let mut no_next: Option<usize> = None;
    let parse = |s: &str| {
        serde_json::from_str::<Value>(s).map_err(|e| error(OP, "protocol_error", &e.to_string()))
    };
    while let Some(row) = rows.next().map_err(|e| sqlite(OP, e))? {
        let position: i64 = row.get(0).map_err(|e| sqlite(OP, e))?;
        if position <= 0 {
            return Err(error(
                OP,
                "protocol_error",
                "Invalid legacy Send event position",
            ));
        }
        let timestamp: String = row.get(1).map_err(|e| sqlite(OP, e))?;
        let Some(at) = clock(&Value::String(timestamp)) else {
            continue;
        };
        let source: String = row.get(2).map_err(|e| sqlite(OP, e))?;
        let kind: String = row.get(3).map_err(|e| sqlite(OP, e))?;
        let refs: String = row.get(4).map_err(|e| sqlite(OP, e))?;
        let refs = parse(&refs)?;
        let reference = |key: &str| {
            refs.as_array()
                .and_then(|r| r.iter().find(|v| v["type"] == key))
                .and_then(|r| r["value"].as_str())
        };
        let run_id = reference("desktop_run_id");
        let ref_loop = valid_loop(reference("loop_id"));
        let data_loop = valid_loop(row.get_ref(6).map_err(|e| sqlite(OP, e))?.as_str().ok());
        if ref_loop.is_some() && data_loop.is_some() && ref_loop != data_loop {
            return Err(error(OP, "protocol_error", "Conflicting native loop IDs"));
        }
        let loop_id = ref_loop.or(data_loop);
        let proof_json: Option<String> = row.get(5).map_err(|e| sqlite(OP, e))?;
        let data = proof_json
            .as_deref()
            .map(parse)
            .transpose()?
            .unwrap_or(Value::Null);
        if kind == "user_message"
            && data["content"].is_string()
            && data["user_message_failure_stage"] != "before_request"
        {
            let incoming = data["input_id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("db:{position}"));
            if let Some(parent) = run_id.filter(|id| *id != incoming) {
                if let Some(index) = by_id.get(parent) {
                    runs[*index].last = position.max(runs[*index].last);
                }
                continue;
            }
            if let Some(index) = no_next.take() {
                runs[index].next_user = Some(incoming.clone());
            }
            if incoming.encode_utf16().count() > 256 || by_id.contains_key(&incoming) {
                untagged = None;
                continue;
            }
            let started = clock(&data["send_started_at_ms"])
                .filter(|n| *n <= at)
                .unwrap_or(at);
            let pending = !active.is_empty();
            let index = runs.len();
            by_id.insert(incoming.clone(), index);
            runs.push(HistoricalRun {
                id: incoming,
                user: position,
                started,
                last: position,
                scope: position,
                frozen: pending,
                next_user: None,
                first_ai: None,
                native_end: None,
                handoff: None,
                loops: Default::default(),
                loop_last: None,
                loop_at: None,
            });
            active.insert(index);
            no_next = Some(index);
            untagged = if pending { None } else { Some(index) };
            continue;
        }
        let tagged = run_id.and_then(|id| by_id.get(id)).copied();
        let loop_owner = loop_id.and_then(|id| by_loop.get(id)).copied();
        if tagged.is_some() && loop_owner.is_some() && tagged != loop_owner {
            return Err(error(
                OP,
                "protocol_error",
                "Native loop_id maps to two different Sends",
            ));
        }
        let applied = if kind == "user_message_applied" {
            data["input_id"]
                .as_str()
                .and_then(|id| by_id.get(id))
                .copied()
        } else {
            None
        };
        let Some(index) =
            tagged
                .or(loop_owner)
                .or(applied)
                .or(if run_id.is_none() { untagged } else { None })
        else {
            continue;
        };
        let run = &mut runs[index];
        if let Some(loop_id) = loop_id {
            if !by_loop.contains_key(loop_id) {
                by_loop.insert(loop_id.to_owned(), index);
                final_loop = Some(loop_id.to_owned());
            }
            run.loops.insert(loop_id.to_owned());
            run.loop_last = Some(position);
            run.loop_at = Some(at);
        }
        run.last = run.last.max(position);
        if run_id.is_none() && !run.frozen && run.next_user.is_none() {
            run.scope = position;
        }
        let native = matches!(
            source.as_str(),
            "sessions_v2" | "sessions" | "session_runtime"
        ) && matches!(
            kind.as_str(),
            "session_finished" | "session_failed" | "cancel_finished"
        );
        let handoff = matches!(source.as_str(), "root" | "chat_workspace")
            && kind == "send_handoff_ready"
            && run_id == Some(run.id.as_str());
        if native {
            run.native_end = Some(at);
        }
        if handoff {
            run.handoff = Some(at);
        }
        let provider = source == "provider"
            && matches!(
                kind.as_str(),
                "content_snapshot"
                    | "reasoning_snapshot"
                    | "protocol_snapshot"
                    | "response_completed"
                    | "response_finished"
            );
        let output = matches!(source.as_str(), "sessions_v2" | "sessions")
            && matches!(
                kind.as_str(),
                "tool_snapshot" | "tool_result" | "tool_batch_snapshot" | "tool_batch_result"
            );
        if provider || output || source == "chat_workspace" && kind == "first_ai_row_started" {
            run.first_ai.get_or_insert(at);
        }
        if native || handoff {
            active.remove(&index);
            untagged = if active.len() == 1 {
                active
                    .iter()
                    .next()
                    .copied()
                    .filter(|i| !runs[*i].frozen && runs[*i].next_user.is_none())
            } else {
                None
            };
        }
    }
    let mut proofs = BTreeMap::new();
    for run in runs {
        let Some(ended) = run
            .loop_at
            .or(run.native_end)
            .or(run.handoff)
            .filter(|end| *end >= run.started)
        else {
            continue;
        };
        let evidence = if run.handoff.is_some() {
            "durable_handoff"
        } else if run.native_end.is_some() {
            "native_end"
        } else if final_loop.as_ref().is_some_and(|id| run.loops.contains(id)) {
            "loop_tail"
        } else {
            "loop_boundary"
        };
        proofs.insert(
            run.id.clone(),
            LegacyProof {
                id: run.id,
                user: run.user,
                through: run.last,
                scope: run.scope,
                started: run.started,
                first_ai: ended.min(run.first_ai.unwrap_or(run.started)),
                ended,
                next_user: run.next_user,
                evidence,
                loops: run.loops,
                loop_last: run.loop_last,
            },
        );
    }
    Ok(proofs)
}

fn legacy_receipt_from_proofs(
    db: &Connection,
    id: &str,
    proofs: &BTreeMap<String, LegacyProof>,
) -> Result<Option<i64>, HHError> {
    const OP: &str = "materialize_legacy_send_history";
    let receipt: Option<i64> = db
        .query_row(
            "SELECT through_position FROM send_finalization_receipts WHERE send_id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| sqlite(OP, e))?;
    let Some(position) = receipt else {
        return Ok(None);
    };
    let scope:Option<(i64,i64,String)>=db.query_row("SELECT user_position,through_position,seal_basis FROM legacy_send_scopes WHERE send_id=?1",
        [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(|e|sqlite(OP,e))?;
    // Modern receipts belong exclusively to the native completion owner.
    let Some((user, scope, basis)) = scope else {
        return Ok(Some(position));
    };
    Ok(proofs
        .get(id)
        .filter(|p| {
            p.user == user
                && p.through == position
                && p.scope == scope
                && (basis == "loop_snapshot"
                    || matches!(p.evidence, "native_end" | "durable_handoff"))
        })
        .map(|_| position))
}

fn retract_legacy_receipts(
    db: &Connection,
    proofs: &BTreeMap<String, LegacyProof>,
) -> Result<(), HHError> {
    const OP: &str = "materialize_legacy_send_history";
    let mut stmt = db
        .prepare("SELECT send_id,seal_basis FROM legacy_send_scopes")
        .map_err(|e| sqlite(OP, e))?;
    let scoped = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| sqlite(OP, e))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| sqlite(OP, e))?;
    drop(stmt);
    for (id, basis) in scoped {
        let proof = proofs.get(&id);
        if proof.is_some_and(|p| {
            basis == "loop_snapshot" || matches!(p.evidence, "native_end" | "durable_handoff")
        }) {
            continue;
        }
        db.execute(
            "DELETE FROM send_finalization_receipts WHERE send_id=?1",
            [&id],
        )
        .map_err(|e| sqlite(OP, e))?;
        db.execute("DELETE FROM legacy_send_scopes WHERE send_id=?1", [&id])
            .map_err(|e| sqlite(OP, e))?;
        db.execute("DELETE FROM legacy_send_loops WHERE send_id=?1", [&id])
            .map_err(|e| sqlite(OP, e))?;
        if proof.is_none() {
            db.execute("DELETE FROM display_cache_rows WHERE json_extract(row_json,'$.type')='session_duration' AND json_extract(row_json,'$.sendId')=?1",[&id])
                .map_err(|e|sqlite(OP,e))?;
        }
    }
    Ok(())
}

fn validate_send_id(id: &str, operation: &str) -> Result<(), HHError> {
    if id.is_empty() || id.encode_utf16().count() > 256 {
        return Err(error(
            operation,
            "validation_error",
            "Invalid Send identity",
        ));
    }
    Ok(())
}

// Revalidate previously materialized legacy receipts against immutable events;
// never unlock a loop-only receipt from an older migration generation.
fn send_receipt(
    db: &Connection,
    id: &str,
    operation: &str,
    proofs: &mut Option<BTreeMap<String, LegacyProof>>,
) -> Result<Option<i64>, HHError> {
    let receipt: Option<(i64, i64)> = db
        .query_row(
            "SELECT through_position,event_count FROM send_finalization_receipts WHERE send_id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| sqlite(operation, e))?;
    let Some((position, count)) = receipt else {
        return Ok(None);
    };
    if position <= 0 || count <= 0 {
        return Ok(None);
    }
    let scope:Option<(i64,i64,String)>=db.query_row(
        "SELECT user_position,through_position,seal_basis FROM legacy_send_scopes WHERE send_id=?1",
        [id], |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))
    ).optional().map_err(|e|sqlite(operation,e))?;
    if let Some((user, scope_end, basis)) = scope {
        if user <= 0 || scope_end <= 0 {
            return Ok(None);
        }
        if proofs.is_none() {
            *proofs = Some(legacy_proofs(db)?);
        }
        let valid = proofs.as_ref().and_then(|p| p.get(id)).is_some_and(|p| {
            p.user == user
                && p.through == position
                && p.scope == scope_end
                && (basis == "loop_snapshot"
                    || matches!(p.evidence, "native_end" | "durable_handoff"))
        });
        return Ok(valid.then_some(position));
    }
    Ok(has_matching_send_history(db, id, position, count)?.then_some(position))
}

fn verified_send_receipt(db: &Connection, id: &str, operation: &str) -> Result<i64, HHError> {
    send_receipt(db, id, operation, &mut None)?
        .ok_or_else(|| error(operation, "state_error", "Send is not durably finalized"))
}

fn utf16_byte_index(text: &str, offset: usize) -> Option<usize> {
    let mut units = 0;
    for (index, ch) in text.char_indices() {
        if units == offset {
            return Some(index);
        }
        units += ch.len_utf16();
        if units > offset {
            return None;
        }
    }
    (units == offset).then_some(text.len())
}

fn serialize_transcript_row(row: &rusqlite::Row<'_>) -> Result<String, HHError> {
    const OP: &str = "read_send_raw_page";
    let str_col = |i| row.get::<_, String>(i).map_err(|e| sqlite(OP, e));
    let number = |i| row.get::<_, i64>(i).map_err(|e| sqlite(OP, e));
    let opt_str = |i| row.get::<_, Option<String>>(i).map_err(|e| sqlite(OP, e));
    let parse = |text: &str| {
        serde_json::from_str::<Value>(text).map_err(|e| error(OP, "protocol_error", &e.to_string()))
    };
    let mut value = json!({
        "row_position":number(0)?.to_string(), "kind":str_col(1)?,
        "sequence":str_col(2)?, "timestamp_ms":str_col(3)?,
        "source":str_col(4)?, "level":number(5)?, "type":str_col(6)?,
        "references":parse(&str_col(7)?)?, "data":parse(&str_col(8)?)?
    });
    // Preserve the TS object's field order; Cargo enables preserve_order.
    if let Some(s) = opt_str(9)? {
        value["error"] = parse(&s)?;
    }
    if let Some(s) = opt_str(10)? {
        value["command_id"] = json!(s);
    }
    if let Some(s) = opt_str(11)? {
        value["state"] = json!(s);
    }
    if let Some(s) = opt_str(12)? {
        value["result"] = parse(&s)?;
    }
    for (key, index) in [("protocol_version", 13), ("exit_code", 14)] {
        if let Some(n) = row
            .get::<_, Option<i64>>(index)
            .map_err(|e| sqlite(OP, e))?
        {
            value[key] = json!(n);
        }
    }
    Ok(format!("{value}\n"))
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
    let query = format!(
        "SELECT COUNT(*),MAX(events.row_position),
        SUM(CASE WHEN events.type='user_message' THEN 1 ELSE 0 END)
        FROM events WHERE {MODERN_SEND_MATCH}"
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
    timing: Option<(i64, i64)>,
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
    let timing = match frame.timing {
        None => None,
        Some((start,end)) if frame.completed && start <= end && end <= 9_007_199_254_740_991 => {
            value.insert("started_at_ms".into(), json!(start));
            value.insert("finished_at_ms".into(), json!(end));
            Some((start as i64,end as i64))
        }
        _ => return Err(error("append_session_delivery_prefix","validation_error","Invalid terminal completion timing")),
    };
    Ok(TerminalColumns {
        stream_id: frame.stream_id.clone(),
        cursor: frame.cursor as i64,
        terminal_id: frame.terminal_id.clone(),
        command_id: frame.command_id as i64,
        bytes,
        completed: frame.completed,
        timing,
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
            timing: None,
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
    fn terminal_timing_is_durable_exact_and_legacy_compatible() {
        let f = Fixture::new();
        let legacy = terminal(1,b"",true);
        // Simulate a legacy schema and retain its original receipt bytes.
        f.store.append_terminal_delta(&legacy).unwrap();
        f.db().execute_batch("ALTER TABLE terminal_command_streams DROP COLUMN started_at_ms; ALTER TABLE terminal_command_streams DROP COLUMN finished_at_ms;").unwrap();
        let store=f.reopen();
        assert_eq!(store.read_terminal_stream("term-1",19).unwrap(),json!({"ansiBase64":"","completed":true}));
        assert_eq!(store.append_terminal_delta(&legacy).unwrap(),json!({"duplicate":true}));
        let mut frame=terminal(2,b"",true);
        frame.command_id=20;
        frame.timing=Some((100,119));
        let before:i64=f.db().query_row("SELECT terminal_revision FROM display_cache_version",[],|r|r.get(0)).unwrap();
        assert_eq!(store.append_terminal_delta(&frame).unwrap(),json!({"duplicate":false}));
        let after:i64=f.db().query_row("SELECT terminal_revision FROM display_cache_version",[],|r|r.get(0)).unwrap();
        assert!(after>before);
        assert_eq!(f.reopen().read_terminal_stream("term-1",20).unwrap(),json!({"ansiBase64":"","completed":true,"startedAtMs":100,"finishedAtMs":119}));
        assert_eq!(f.reopen().append_terminal_delta(&frame).unwrap(),json!({"duplicate":true}));
        frame.timing=Some((100,120));
        assert!(store.append_terminal_delta(&frame).is_err());
        frame.cursor=3;
        frame.command_id=21;
        frame.completed=false;
        assert!(store.append_terminal_delta(&frame).is_err());
        frame.completed=true;
        frame.timing=Some((120,100));
        assert!(store.append_terminal_delta(&frame).is_err());
        frame.timing=Some((0,9_007_199_254_740_992));
        assert!(store.append_terminal_delta(&frame).is_err());
        assert_eq!(store.terminal_cursor("stream-1").unwrap(),2);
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

    fn old_event(
        db: &Connection,
        position: i64,
        source: &str,
        kind: &str,
        refs: Value,
        data: Value,
    ) {
        db.execute("INSERT INTO events(row_position,kind,sequence,timestamp_ms,source,level,type,references_json,data_json)
            VALUES(?1,'event',?2,?2,?3,2,?4,?5,?6)",
            params![position,position.to_string(),source,kind,refs.to_string(),data.to_string()]).unwrap();
    }

    #[test]
    fn legacy_loop_repair_requires_revision_and_rechecks_old_receipts() {
        let f = Fixture::new();
        let db = f.db();
        old_event(
            &db,
            1,
            "database",
            "user_message",
            json!([]),
            json!({"content":"first","input_id":"s1"}),
        );
        old_event(
            &db,
            2,
            "sessions_v2",
            "tool_snapshot",
            json!([{"type":"loop_id","value":"loop1"}]),
            json!({}),
        );
        old_event(
            &db,
            3,
            "database",
            "user_message",
            json!([]),
            json!({"content":"second","input_id":"s2"}),
        );
        old_event(
            &db,
            4,
            "provider",
            "content_snapshot",
            json!([]),
            json!({"content":"ambiguous"}),
        );
        old_event(
            &db,
            5,
            "sessions_v2",
            "tool_snapshot",
            json!([{"type":"loop_id","value":"loop1"}]),
            json!({}),
        );
        old_event(
            &db,
            6,
            "sessions_v2",
            "session_finished",
            json!([{"type":"desktop_run_id","value":"s2"}]),
            json!({}),
        );
        let candidates = f.store.read_legacy_send_candidates(None, 1).unwrap();
        let proof = candidates["candidates"][0].clone();
        assert_eq!(proof["send_id"], "s1");
        assert_eq!(proof["scope_through_position"], "2");
        assert_eq!(proof["through_position"], "5");
        assert_eq!(proof["evidence"], "loop_tail");
        assert_eq!(candidates["next_after"], "1");
        assert_eq!(
            f.store.read_legacy_send_candidates(Some(1), 1).unwrap()["candidates"][0]["evidence"],
            "native_end"
        );
        db.execute_batch("INSERT INTO legacy_send_scopes(send_id,user_position,through_position,source_revision,seal_basis) VALUES('s1',1,2,6,'unknown');
            INSERT INTO send_finalization_receipts VALUES('s1',5,3,10);
            INSERT INTO display_cache_rows(ordinal,row_id,row_json) VALUES(1,'s1','{\"type\":\"user\",\"sendId\":\"s1\"}'),
            (2,'s2','{\"type\":\"user\",\"sendId\":\"s2\"}'),(3,'tool-1','{\"type\":\"tool\",\"sendId\":\"s1\"}');").unwrap();
        assert!(!f.store.read_send_states(&["s1".into()]).unwrap()["s1"].sealed);
        let entry = json!({"proof":proof,"row_id":"session-duration:s1","row":{"id":"session-duration:s1","type":"session_duration","sendId":"s1",
            "sendStartedAtMs":1,"firstAiRowAtMs":2,"sessionEndedAtMs":5}});
        assert_eq!(
            f.store
                .materialize_legacy_send_history("6", std::slice::from_ref(&entry))
                .unwrap_err()
                .r#type,
            "state_error"
        );
        db.execute_batch("UPDATE display_cache_version SET cached_revision=source_revision,cached_mutation_epoch=mutation_epoch,cached_terminal_revision=terminal_revision").unwrap();
        assert_eq!(
            f.store
                .materialize_legacy_send_history("6", std::slice::from_ref(&entry))
                .unwrap()["sealed"],
            1
        );
        assert!(f.store.read_send_states(&["s1".into()]).unwrap()["s1"].sealed);
        assert_eq!(
            f.store.set_send_feedback("s1", Some("like")).unwrap()["feedback"],
            "like"
        );
        let text = f.store.read_send_raw_page("s1", None, 32).unwrap()["text"]
            .as_str()
            .unwrap()
            .to_owned();
        let positions = text
            .lines()
            .map(|line| {
                serde_json::from_str::<Value>(line).unwrap()["row_position"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect::<Vec<_>>();
        assert_eq!(positions, vec!["1", "2", "5"]);
        assert_eq!(
            db.query_row(
                "SELECT ordinal FROM display_cache_rows WHERE row_id='session-duration:s1'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            4
        );
        assert_eq!(
            f.store
                .materialize_legacy_send_history("6", &[entry])
                .unwrap()["sealed"],
            0
        );
    }

    #[test]
    fn legacy_aggregate_normalization_backfills_without_rewriting_raw_rows() {
        let f = Fixture::new();
        let db = f.db();
        old_event(
            &db,
            1,
            "database",
            "user_message",
            json!([]),
            json!({"content":"hello","provider":"p","model_id":"m"}),
        );
        let raw: String = db
            .query_row("SELECT data_json FROM events", [], |r| r.get(0))
            .unwrap();
        db.execute(
            "UPDATE events SET normalized_json=?1",
            ["{\"messages\":[]}"],
        )
        .unwrap();
        assert!(f.store.read_canonical_events().is_err());
        let rules = crate::protocol::load_database_projection(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("configs/model_protocol.json"),
        )
        .unwrap();
        f.store.ensure_normalized_history(&rules).unwrap();
        let history = f.store.read_canonical_events().unwrap();
        assert!(history.fragments[0]
            .as_ref()
            .is_some_and(crate::protocol::is_canonical_event));
        assert_eq!(
            db.query_row("SELECT data_json FROM events", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            raw
        );
        f.store.ensure_normalized_history(&rules).unwrap();
    }

    #[test]
    fn raw_copy_and_feedback_require_verified_receipt_and_preserve_unicode_cursor() {
        let f = Fixture::new();
        let big = "🦀".repeat(150_000);
        let mut user = event(1, "send1", "user_message");
        let mut payload: Value = serde_json::from_str(&user.raw_event_json).unwrap();
        payload["data"]["text"] = json!(big);
        user.raw_event_json = payload.to_string();
        let mut handoff = event(2, "send1", "send_handoff_ready");
        let mut payload: Value = serde_json::from_str(&handoff.raw_event_json).unwrap();
        payload["source"] = json!("root");
        payload["data"] = json!({"version":1});
        handoff.raw_event_json = payload.to_string();
        f.store
            .append_session_prefix(&[user, handoff, event(3, "other", "user_message")], &[])
            .unwrap();
        assert_eq!(
            f.store
                .read_send_raw_page("send1", None, 32)
                .unwrap_err()
                .r#type,
            "state_error"
        );
        assert_eq!(
            f.store
                .set_send_feedback("send1", Some("like"))
                .unwrap_err()
                .r#type,
            "state_error"
        );
        f.store.seal_flushed_send("send1", 42).unwrap();
        let first = f.store.read_send_raw_page("send1", None, 32).unwrap();
        assert!(first["text"].as_str().unwrap().len() <= 512 * 1024);
        assert_eq!(first["has_more"], true);
        let offset = first["next_cursor"]
            .as_str()
            .unwrap()
            .split_once(':')
            .unwrap()
            .1
            .parse::<usize>()
            .unwrap();
        assert_eq!(
            offset,
            first["text"].as_str().unwrap().encode_utf16().count()
        );
        let second = f
            .store
            .read_send_raw_page("send1", Some((1, offset)), 32)
            .unwrap();
        assert_eq!(second["has_more"], false);
        let raw = format!(
            "{}{}",
            first["text"].as_str().unwrap(),
            second["text"].as_str().unwrap()
        );
        let lines: Vec<_> = raw.lines().collect();
        assert_eq!(lines.len(), 1);
        let row: Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(row["data"]["text"], big);
        assert_eq!(row["row_position"], "1");
        assert_eq!(
            f.store.set_send_feedback("send1", Some("like")).unwrap()["feedback"],
            "like"
        );
        assert_eq!(
            f.store.set_send_feedback("send1", Some("dislike")).unwrap()["feedback"],
            "dislike"
        );
        assert_eq!(
            f.reopen().read_send_states(&["send1".into()]).unwrap()["send1"]
                .feedback
                .as_deref(),
            Some("dislike")
        );
        assert_eq!(
            f.store.set_send_feedback("send1", None).unwrap()["feedback"],
            Value::Null
        );
        assert_eq!(
            f.reopen().read_send_states(&["send1".into()]).unwrap()["send1"].feedback,
            None
        );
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
