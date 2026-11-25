//! Replay of a fsynced Session journal through bounded RAM staging and one
//! atomic per-conversation SQLite transaction. Never manufactures Native close,
//! dispatcher flush ACK, or a Send seal receipt.

use serde_json::{json, Value};

use crate::error::HHError;
use crate::event_store::{
    CommitCount, ConversationEventStore, PreparedDelivery, SessionBatchChunk, TerminalFrame,
    MAX_BATCH_DELIVERIES, MAX_BATCH_TERMINALS,
};
use crate::journal::{SessionCommitJournal, SessionJournal};
use crate::protocol::{self, ProtocolRules};
use crate::sha256::hex_sha256;
use crate::staging::SessionBatchStager;

/// The authoritative protocol registry must distinguish stream-only deltas
/// from durable events, since the former write ONLY a delivery receipt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProjectionDisposition {
    StreamingDelta,
    Durable { normalized_json: Option<String> },
}

/// Classifier called with the exact RuntimeEvent that will be persisted,
/// including the dispatcher-added desktop_run_id reference.
pub trait DurableEventProjection {
    fn project(&mut self, event: &Value) -> Result<ProjectionDisposition, HHError>;
}

impl<F> DurableEventProjection for F
where
    F: FnMut(&Value) -> Result<ProjectionDisposition, HHError>,
{
    fn project(&mut self, event: &Value) -> Result<ProjectionDisposition, HHError> {
        self(event)
    }
}

/// Production-bound source-backed database rules, not an injectable
/// "everything is durable" test classifier. Every journal RuntimeEvent is
/// validated; only provider/data stream fragments omit a canonical row.
impl DurableEventProjection for ProtocolRules {
    fn project(&mut self, event: &Value) -> Result<ProjectionDisposition, HHError> {
        protocol::validate_runtime_event(event)?;
        if protocol::is_streaming_delta(event, self) {
            return Ok(ProjectionDisposition::StreamingDelta);
        }
        let normalized_json =
            protocol::canonicalize_event(event, self)?.map(|projection| projection.to_string());
        Ok(ProjectionDisposition::Durable { normalized_json })
    }
}

/// Replay a verified, owner-matched portable journal from the actual filesystem.
/// On SQLite or validation failure: retain the original journal, with RAM staging
/// retryable. Delete it only after a successful SQLite transaction / receipt ACK.
pub fn commit_recovered_journal<P: DurableEventProjection>(
    stager: &SessionBatchStager,
    store: &ConversationEventStore,
    spool: &SessionJournal,
    record: &SessionCommitJournal,
    projection: &mut P,
) -> Result<CommitCount, HHError> {
    // Actual Store ownership is already checked through the catalog, but the
    // receipt must not be redirected from a different conversation.
    let owner_dir = store
        .path()
        .parent()
        .ok_or_else(|| error("Invalid Store owner directory"))?;
    if owner_dir != spool.directory()
        || record.version != 1
        || record.owner.is_empty()
        || record.run_id.is_empty()
    {
        return Err(error("Journal and Store owner mismatch"));
    }
    // Do not let an arbitrary caller spoof a journal not present on disk.
    // Re-read and hash-check all bytes, including the owner identity, before
    // any SQLite write. The original record must still match its file.
    let present = spool.read_one(&record.run_id, &record.owner)?;
    if !journal_identity_equal(&present, record) {
        return Err(error("Session journal changed after recovery read"));
    }
    let chunks = prepare_chunks(record, projection)?;
    if !stager.matching_committed_session(store, &record.run_id, &chunks)? {
        for (index, chunk) in chunks.into_iter().enumerate() {
            stager.stage_session_delivery_chunk(store, &record.run_id, index, chunk, None)?;
        }
    }
    let committed = stager.commit_session_delivery(store, &record.run_id)?;
    // A concurrent publisher must not cause cleanup of bytes other than the
    // exact journal whose deliveries were committed. Fail closed on change.
    let still_present = spool.read_one(&record.run_id, &record.owner)?;
    if !journal_identity_equal(&still_present, record) {
        return Err(error("Session journal changed before post-commit cleanup"));
    }
    spool.remove_after_sqlite_ack(&record.run_id)?;
    Ok(committed)
}

fn journal_identity_equal(a: &SessionCommitJournal, b: &SessionCommitJournal) -> bool {
    a.version == b.version
        && a.owner == b.owner
        && a.run_id == b.run_id
        && a.created_at_ms == b.created_at_ms
        && a.events == b.events
        && a.terminal_frames == b.terminal_frames
}

fn prepare_chunks<P: DurableEventProjection>(
    record: &SessionCommitJournal,
    projection: &mut P,
) -> Result<Vec<SessionBatchChunk>, HHError> {
    let count = record
        .events
        .len()
        .div_ceil(MAX_BATCH_DELIVERIES)
        .max(record.terminal_frames.len().div_ceil(MAX_BATCH_TERMINALS));
    if count == 0 || count > crate::staging::MAX_STAGED_CHUNKS {
        return Err(error("Invalid pending Session journal batch size"));
    }
    let mut chunks = Vec::with_capacity(count);
    for index in 0..count {
        let mut chunk = SessionBatchChunk::default();
        for raw in record
            .events
            .iter()
            .skip(index * MAX_BATCH_DELIVERIES)
            .take(MAX_BATCH_DELIVERIES)
        {
            // The projector is authoritative for classifying durable events.
            // A rejected/streaming delta remains in the journal, NOT the DB.
            chunk
                .deliveries
                .push(project_delivery(&record.run_id, raw, projection)?);
        }
        for frame in record
            .terminal_frames
            .iter()
            .skip(index * MAX_BATCH_TERMINALS)
            .take(MAX_BATCH_TERMINALS)
        {
            if frame.frame.conversation_id != record.owner {
                return Err(error("PTY frame owner differs from the Session journal"));
            }
            let completed = match frame.frame.kind.as_str() {
                "output" => false,
                "completed" => true,
                _ => return Err(error("Unsupported terminal frame kind")),
            };
            chunk.terminals.push(TerminalFrame {
                stream_id: frame.stream_id.clone(),
                cursor: frame.cursor,
                terminal_id: frame.frame.terminal_id.clone(),
                // Original dispatcher maps every PTY journal command to 1
                // (the original per-frame commandId is not in the contract).
                command_id: 1,
                bytes_base64: frame.frame.bytes_base64.clone(),
                completed,
                timing: None,
            });
        }
        chunks.push(chunk);
    }
    Ok(chunks)
}

/// Both active-prefix and final journal delivery use the exact same ID and
/// projection. No additional receipt domain is created for active writes.
pub fn project_delivery<P: DurableEventProjection>(
    run_id: &str,
    raw: &Value,
    projection: &mut P,
) -> Result<PreparedDelivery, HHError> {
    let mut delivery = delivery_for(run_id, raw, None)?;
    let augmented: Value = serde_json::from_str(&delivery.raw_event_json)
        .map_err(|_| error("Invalid augmented runtime event JSON"))?;
    match projection.project(&augmented)? {
        ProjectionDisposition::StreamingDelta => delivery.persist_event = false,
        ProjectionDisposition::Durable { normalized_json } => {
            delivery.normalized_json = normalized_json
        }
    }
    Ok(delivery)
}

/// Exact ID computation from session_persistence/dispatcher.public.ts:
/// sha256(JSON.stringify([runId,kind,uint64(sequence),source,type,commandId|null])).
/// The completed event is tagged with the unambiguous desktop_run_id ref.
pub fn delivery_for(
    run_id: &str,
    raw: &Value,
    normalized_json: Option<String>,
) -> Result<PreparedDelivery, HHError> {
    let raw_object = raw
        .as_object()
        .ok_or_else(|| error("Session event is not an object"))?;
    let field = |key: &str| {
        raw_object
            .get(key)
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| error("Invalid Session event identity"))
    };
    let kind = field("kind")?;
    let source = field("source")?;
    let event_type = field("type")?;
    let sequence = exact_uint64(raw_object.get("sequence"))
        .ok_or_else(|| error("Invalid Session sequence identity"))?;
    let command = raw_object
        .get("command_id")
        .filter(|v| !v.is_null())
        .or_else(|| {
            raw_object
                .get("data")
                .and_then(Value::as_object)
                .and_then(|data| data.get("command_id"))
                .filter(|v| !v.is_null())
        })
        .map(|v| exact_uint64(Some(v)).ok_or_else(|| error("Invalid Session command identity")))
        .transpose()?;
    let key = json!([run_id, kind, sequence, source, event_type, command]);
    let delivery_id = hex_sha256(key.to_string().as_bytes());
    let mut event = raw_object.clone();
    let mut references = raw_object
        .get("references")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    references.retain(|reference| {
        reference.get("type").and_then(Value::as_str) != Some("desktop_run_id")
    });
    references.push(json!({"type":"desktop_run_id","value":run_id}));
    event.insert("references".into(), Value::Array(references));
    Ok(PreparedDelivery {
        delivery_id,
        raw_event_json: Value::Object(event).to_string(),
        normalized_json,
        persist_event: true,
    })
}

fn exact_uint64(value: Option<&Value>) -> Option<String> {
    let value = value?;
    const MAX_SAFE: u64 = 9_007_199_254_740_991;
    if let Some(s) = value.as_str() {
        return parse_decimal(s);
    }
    if let Some(n) = value.as_u64().filter(|n| *n <= MAX_SAFE) {
        return Some(n.to_string());
    }
    if let Value::Number(n) = value {
        let n = n.as_f64()?;
        if n.is_finite() && n >= 0.0 && n <= MAX_SAFE as f64 && n.fract() == 0.0 {
            return Some((n as u64).to_string());
        }
    }
    let fields = value.as_object()?;
    if fields.len() == 2 && fields.get("$hh_type")?.as_str()? == "bigint" {
        parse_decimal(fields.get("value")?.as_str()?)
    } else {
        None
    }
}
fn parse_decimal(s: &str) -> Option<String> {
    if s.is_empty()
        || s.len() > 20
        || s.len() > 1 && s.starts_with('0')
        || !s.bytes().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    s.parse::<u64>().ok().map(|n| n.to_string())
}
fn error(message: &str) -> HHError {
    HHError::new("desktop_dispatcher", "recover", "validation_error", message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::Catalog;
    use crate::journal::{JournalTerminalFrame, JournalTerminalPayload};
    use serde_json::json;
    use std::fs;
    use uuid::Uuid;

    #[test]
    fn stable_delivery_id_uses_original_dispatcher_array_fingerprint_and_tagged_uint64() {
        let event = json!({"kind":"event","sequence":{"$hh_type":"bigint","value":"18446744073709551615"},
          "timestamp_ms":1,"source":"sessions_v2","level":2,"type":"request_start",
          "references":[],"data":{}});
        let delivery = delivery_for("run-1", &event, None).unwrap();
        let canonical = json!([
            "run-1",
            "event",
            "18446744073709551615",
            "sessions_v2",
            "request_start",
            null
        ])
        .to_string();
        assert_eq!(delivery.delivery_id, hex_sha256(canonical.as_bytes()));
        // Independently computed using Node's createHash + JSON.stringify.
        assert_eq!(
            delivery.delivery_id,
            "e16ce2b6d565d764461539bc9f0eab16d8752589ca00998e321d72633892fb8c"
        );
        let replay = delivery_for("run-1", &event, None).unwrap();
        assert_eq!(delivery, replay);
        assert_eq!(
            serde_json::from_str::<Value>(&delivery.raw_event_json).unwrap()["references"][0]
                ["value"],
            "run-1"
        );
    }

    #[test]
    fn actual_file_recovery_commits_atomic_receipts_and_removes_only_after_sqlite_ack() {
        let root = std::env::temp_dir().join(format!("hh-rust-replay-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let catalog = Catalog::open(&root, root.join("catalog.sqlite")).unwrap();
        let owner = catalog.create(Some("replay")).unwrap();
        let store = ConversationEventStore::open(&owner).unwrap();
        let spool = SessionJournal::new(&owner.directory);
        let record = SessionCommitJournal {
            version: 1,
            owner: owner.id.clone(),
            run_id: "native-run".into(),
            created_at_ms: 100,
            events: vec![json!({"kind":"event","sequence":1,"timestamp_ms":1,
                "source":"sessions_v2","level":2,"type":"request_start",
                "references":[],"data":{"message":"hi"}})],
            terminal_frames: vec![JournalTerminalFrame {
                stream_id: "pty-stream".into(),
                cursor: 1,
                frame: JournalTerminalPayload {
                    conversation_id: owner.id.clone(),
                    terminal_id: "pty".into(),
                    bytes_base64: "b2s=".into(),
                    kind: "output".into(),
                },
            }],
        };
        spool.write(&record).unwrap();
        let recovered = spool.read(&owner.id).unwrap();
        let stager = SessionBatchStager::new();
        let mut projector = |_: &Value| {
            Ok(ProjectionDisposition::Durable {
                normalized_json: None,
            })
        };
        assert_eq!(
            commit_recovered_journal(&stager, &store, &spool, &recovered[0], &mut projector)
                .unwrap(),
            CommitCount {
                events: 1,
                terminals: 1
            }
        );
        assert!(spool.read(&owner.id).unwrap().is_empty());
        assert_eq!(store.snapshot_position().unwrap(), (1, 1));
        assert!(!store.read_send_states(&["native-run".into()]).unwrap()["native-run"].sealed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn failing_sqlite_commit_preserves_original_journal_for_restart() {
        let root = std::env::temp_dir().join(format!("hh-rust-rollback-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let catalog = Catalog::open(&root, root.join("catalog.sqlite")).unwrap();
        let owner = catalog.create(Some("rollback")).unwrap();
        let store = ConversationEventStore::open(&owner).unwrap();
        let spool = SessionJournal::new(&owner.directory);
        let record = SessionCommitJournal {
            version: 1,
            owner: owner.id.clone(),
            run_id: "bad-pty".into(),
            created_at_ms: 5,
            events: vec![json!({"kind":"event","sequence":1,
            "timestamp_ms":1,"source":"sessions_v2","level":2,"type":"request_start",
            "references":[],"data":{}})],
            terminal_frames: vec![JournalTerminalFrame {
                stream_id: "stream".into(),
                cursor: 3,
                frame: JournalTerminalPayload {
                    conversation_id: owner.id.clone(),
                    terminal_id: "term".into(),
                    bytes_base64: "".into(),
                    kind: "completed".into(),
                },
            }],
        };
        spool.write(&record).unwrap();
        let stager = SessionBatchStager::new();
        let mut projector = |_: &Value| {
            Ok(ProjectionDisposition::Durable {
                normalized_json: None,
            })
        };
        assert_eq!(
            commit_recovered_journal(&stager, &store, &spool, &record, &mut projector)
                .unwrap_err()
                .r#type,
            "state_error"
        );
        assert_eq!(store.snapshot_position().unwrap(), (0, 0));
        assert_eq!(spool.read(&owner.id).unwrap().len(), 1);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn replay_after_sqlite_ack_can_finish_cleanup_without_staging_again() {
        let root = std::env::temp_dir().join(format!("hh-rust-ack-retry-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let catalog = Catalog::open(&root, root.join("catalog.sqlite")).unwrap();
        let owner = catalog.create(Some("retry")).unwrap();
        let store = ConversationEventStore::open(&owner).unwrap();
        let spool = SessionJournal::new(&owner.directory);
        let record = SessionCommitJournal {
            version: 1,
            owner: owner.id.clone(),
            run_id: "cleanup-retry".into(),
            created_at_ms: 10,
            events: vec![json!({"kind":"event","sequence":1,"timestamp_ms":1,
                "source":"sessions_v2","level":2,"type":"request_start",
                "references":[],"data":{}})],
            terminal_frames: vec![],
        };
        spool.write(&record).unwrap();
        let stager = SessionBatchStager::new();
        let mut projection = |_: &Value| {
            Ok(ProjectionDisposition::Durable {
                normalized_json: None,
            })
        };
        let chunks = prepare_chunks(&record, &mut projection).unwrap();
        stager
            .stage_session_delivery_chunk(&store, &record.run_id, 0, chunks[0].clone(), None)
            .unwrap();
        assert_eq!(
            stager
                .commit_session_delivery(&store, &record.run_id)
                .unwrap()
                .events,
            1
        );
        // Equivalent to process observing a successful SQLite ACK but losing
        // its journal removal step (no forged filesystem success).
        assert_eq!(spool.read(&owner.id).unwrap().len(), 1);
        assert_eq!(
            commit_recovered_journal(&stager, &store, &spool, &record, &mut projection)
                .unwrap()
                .events,
            1
        );
        assert!(spool.read(&owner.id).unwrap().is_empty());
        assert_eq!(store.snapshot_position().unwrap(), (1, 1));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn delta_journal_recovery_records_receipt_without_transcript_event() {
        let root = std::env::temp_dir().join(format!("hh-rust-delta-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let catalog = Catalog::open(&root, root.join("catalog.sqlite")).unwrap();
        let owner = catalog.create(Some("delta")).unwrap();
        let store = ConversationEventStore::open(&owner).unwrap();
        let spool = SessionJournal::new(&owner.directory);
        let record = SessionCommitJournal {
            version: 1,
            owner: owner.id.clone(),
            run_id: "delta-run".into(),
            created_at_ms: 11,
            events: vec![
                json!({"kind":"event","sequence":1,"timestamp_ms":1,"source":"provider",
                    "level":2,"type":"data","references":[],
                    "data":{"raw":"{\"type\":\"response.output_text.delta\",\"delta\":\"abc\"}"}}),
                json!({"kind":"event","sequence":2,"timestamp_ms":2,"source":"sessions_v2",
                    "level":2,"type":"request_start","references":[],"data":{}}),
            ],
            terminal_frames: vec![],
        };
        spool.write(&record).unwrap();
        let stager = SessionBatchStager::new();
        // The real source-backed registry classifies the delta, not a mock.
        let registry = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("configs/model_protocol.json");
        let mut projection = protocol::load_database_projection(&registry).unwrap();
        let count =
            commit_recovered_journal(&stager, &store, &spool, &record, &mut projection).unwrap();
        assert_eq!(
            count,
            CommitCount {
                events: 1,
                terminals: 0
            }
        );
        assert_eq!(store.snapshot_position().unwrap(), (1, 1));
        assert_eq!(store.raw_event_rows().unwrap().len(), 1);
        let db = rusqlite::Connection::open(store.path()).unwrap();
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM event_delivery_receipts", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM send_finalization_receipts", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        let normalized: String = db
            .query_row("SELECT normalized_json FROM events LIMIT 1", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&normalized).unwrap()["action"],
            "request_start"
        );
        let _ = fs::remove_dir_all(root);
    }
}
