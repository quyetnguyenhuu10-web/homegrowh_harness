//! RAM-only Session chunk staging, followed by ONE SQLite transaction.
//!
//! The caller owns verified protocol projection, Native EOF evidence and
//! dispatch ordering. No stage, commit, or replay here proves Send closure.
//! Crash recovery must re-stage from a separately fsynced portable journal.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use crate::error::HHError;
use crate::event_store::{CommitCount, ConversationEventStore, SessionBatchChunk};
use crate::sha256::sha256;

pub const MAX_STAGED_SESSIONS: usize = 64;
pub const MAX_STAGED_CHUNKS: usize = 256;
pub const MAX_STAGED_BYTES: usize = 64 * 1024 * 1024;

type SessionKey = (PathBuf, String);

#[derive(Default)]
struct StagedSession {
    chunks: Vec<SessionBatchChunk>,
    protocol: Option<String>,
    bytes: usize,
}

struct CompletedSession {
    count: CommitCount,
    fingerprint: [u8; 32],
}

#[derive(Default)]
struct State {
    pending: HashMap<SessionKey, StagedSession>,
    completed: HashMap<SessionKey, CompletedSession>,
}

/// The Session lifetime is scoped to the authoritative ConversationEventStore
/// (which is opened only from the Root Catalog). No user-supplied DB path.
#[derive(Default)]
pub struct SessionBatchStager {
    state: Mutex<State>,
}

impl SessionBatchStager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn stage_session_delivery_chunk(
        &self,
        store: &ConversationEventStore,
        run_id: &str,
        index: usize,
        chunk: SessionBatchChunk,
        protocol_registry: Option<&str>,
    ) -> Result<(), HHError> {
        validate_run_id(run_id)?;
        if index >= MAX_STAGED_CHUNKS
            || chunk.deliveries.len() > crate::event_store::MAX_BATCH_DELIVERIES
            || chunk.terminals.len() > crate::event_store::MAX_BATCH_TERMINALS
            || protocol_registry.is_some_and(|path| path.len() > 4096)
        {
            return Err(fail(
                "stage_session_delivery_chunk",
                "validation_error",
                "Invalid bounded Session chunk",
            ));
        }
        let chunk_bytes = chunk
            .deliveries
            .iter()
            .try_fold(0usize, |sum, d| {
                sum.checked_add(d.delivery_id.len())
                    .and_then(|n| n.checked_add(d.raw_event_json.len()))
                    .and_then(|n| n.checked_add(d.normalized_json.as_ref().map_or(0, String::len)))
            })
            .and_then(|sum| {
                chunk.terminals.iter().try_fold(sum, |n, t| {
                    n.checked_add(t.stream_id.len())
                        .and_then(|x| x.checked_add(t.terminal_id.len()))
                        .and_then(|x| x.checked_add(t.bytes_base64.len()))
                })
            })
            .ok_or_else(|| {
                fail(
                    "stage_session_delivery_chunk",
                    "capacity",
                    "Session chunk byte count overflow",
                )
            })?;
        if chunk_bytes > MAX_STAGED_BYTES {
            return Err(fail(
                "stage_session_delivery_chunk",
                "capacity",
                "Session chunk exceeds staging memory budget",
            ));
        }
        let key = (store.path().to_path_buf(), run_id.to_owned());
        let mut state = self
            .state
            .lock()
            .map_err(|_| poisoned("stage_session_delivery_chunk"))?;
        if state.completed.contains_key(&key) {
            return Err(fail(
                "stage_session_delivery_chunk",
                "state_error",
                "Session already committed",
            ));
        }
        if !state.pending.contains_key(&key) && state.pending.len() >= MAX_STAGED_SESSIONS {
            return Err(fail(
                "stage_session_delivery_chunk",
                "capacity",
                "Too many staged Sessions",
            ));
        }
        if !state.pending.contains_key(&key) && index != 0 {
            return Err(fail(
                "stage_session_delivery_chunk",
                "state_error",
                "Session chunk sequence has a gap",
            ));
        }
        let stage = state.pending.entry(key).or_insert_with(|| StagedSession {
            protocol: protocol_registry.map(str::to_owned),
            ..StagedSession::default()
        });
        if stage.protocol.as_deref() != protocol_registry {
            return Err(fail(
                "stage_session_delivery_chunk",
                "validation_error",
                "Session protocol changed across chunks",
            ));
        }
        if index < stage.chunks.len() {
            if stage.chunks[index] != chunk {
                return Err(fail(
                    "stage_session_delivery_chunk",
                    "state_error",
                    "Session chunk index reused with different data",
                ));
            }
        } else if index == stage.chunks.len() {
            stage.bytes = stage
                .bytes
                .checked_add(chunk_bytes)
                .filter(|size| *size <= MAX_STAGED_BYTES)
                .ok_or_else(|| {
                    fail(
                        "stage_session_delivery_chunk",
                        "capacity",
                        "Session exceeds staging memory budget",
                    )
                })?;
            stage.chunks.push(chunk);
        } else {
            return Err(fail(
                "stage_session_delivery_chunk",
                "state_error",
                "Session chunk sequence has a gap",
            ));
        }
        Ok(())
    }

    /// All staged chunks are sent to a single SQLite BEGIN IMMEDIATE / COMMIT.
    /// On failure RAM staging and the separate filesystem journal remain intact.
    /// A retry after an uncertain SQLite ACK reuses delivery IDs/cursors and
    /// the Store's actual persisted receipts for exact idempotency.
    pub fn commit_session_delivery(
        &self,
        store: &ConversationEventStore,
        run_id: &str,
    ) -> Result<CommitCount, HHError> {
        validate_run_id(run_id)?;
        let key = (store.path().to_path_buf(), run_id.to_owned());
        // Hold the ownership mutex across the SQLite transaction, so another
        // thread cannot append an unseen chunk while commit is in progress.
        let mut state = self
            .state
            .lock()
            .map_err(|_| poisoned("commit_session_delivery"))?;
        if let Some(committed) = state.completed.get(&key) {
            return Ok(committed.count);
        }
        let pending = state.pending.get(&key).ok_or_else(|| {
            fail(
                "commit_session_delivery",
                "state_error",
                "No staged Session batches",
            )
        })?;
        let fingerprint = fingerprint_chunks(&pending.chunks);
        let committed = store.append_session_chunks(&pending.chunks)?;
        state.pending.remove(&key);
        if state.completed.len() >= 16_384 {
            // This is an optimization only: durable replay correctness belongs
            // to the EventStore receipts, never this process-local cache.
            state.completed.clear();
        }
        state.completed.insert(
            key,
            CompletedSession {
                count: committed,
                fingerprint,
            },
        );
        Ok(committed)
    }

    pub fn pending_chunks(
        &self,
        store: &ConversationEventStore,
        run_id: &str,
    ) -> Result<usize, HHError> {
        let state = self.state.lock().map_err(|_| poisoned("pending_chunks"))?;
        Ok(state
            .pending
            .get(&(store.path().to_path_buf(), run_id.to_owned()))
            .map_or(0, |entry| entry.chunks.len()))
    }

    /// A successful in-process SQLite COMMIT was already acknowledged.
    /// Only useful for completing journal cleanup after an independent
    /// filesystem readback/delete failure; not evidence of Native closure.
    pub fn matching_committed_session(
        &self,
        store: &ConversationEventStore,
        run_id: &str,
        chunks: &[SessionBatchChunk],
    ) -> Result<bool, HHError> {
        validate_run_id(run_id)?;
        let state = self
            .state
            .lock()
            .map_err(|_| poisoned("matching_committed_session"))?;
        let old = state
            .completed
            .get(&(store.path().to_path_buf(), run_id.to_owned()));
        match old {
            None => Ok(false),
            Some(done) if done.fingerprint == fingerprint_chunks(chunks) => Ok(true),
            Some(_) => Err(fail(
                "commit_session_delivery",
                "state_error",
                "Committed Session ID reused with different journal contents",
            )),
        }
    }
}

fn fingerprint_chunks(chunks: &[SessionBatchChunk]) -> [u8; 32] {
    fn number(buf: &mut Vec<u8>, number: usize) {
        buf.extend_from_slice(&(number as u64).to_le_bytes());
    }
    fn text(buf: &mut Vec<u8>, value: &str) {
        number(buf, value.len());
        buf.extend_from_slice(value.as_bytes());
    }
    let mut bytes = Vec::new();
    number(&mut bytes, chunks.len());
    for chunk in chunks {
        number(&mut bytes, chunk.deliveries.len());
        number(&mut bytes, chunk.terminals.len());
        for event in &chunk.deliveries {
            text(&mut bytes, &event.delivery_id);
            text(&mut bytes, &event.raw_event_json);
            match &event.normalized_json {
                Some(value) => {
                    bytes.push(1);
                    text(&mut bytes, value);
                }
                None => bytes.push(0),
            }
            bytes.push(u8::from(event.persist_event));
        }
        for frame in &chunk.terminals {
            text(&mut bytes, &frame.stream_id);
            bytes.extend_from_slice(&frame.cursor.to_le_bytes());
            text(&mut bytes, &frame.terminal_id);
            bytes.extend_from_slice(&frame.command_id.to_le_bytes());
            text(&mut bytes, &frame.bytes_base64);
            bytes.push(u8::from(frame.completed));
            if let Some((start,end)) = frame.timing {
                bytes.push(1);
                bytes.extend_from_slice(&start.to_le_bytes());
                bytes.extend_from_slice(&end.to_le_bytes());
            } else {
                bytes.push(0);
            }
        }
    }
    sha256(&bytes)
}

fn validate_run_id(value: &str) -> Result<(), HHError> {
    if value.is_empty() || value.encode_utf16().count() > 256 {
        Err(fail(
            "stage_session_delivery_chunk",
            "validation_error",
            "Invalid Session identity",
        ))
    } else {
        Ok(())
    }
}

fn poisoned(operation: &str) -> HHError {
    fail(operation, "state_error", "Session staging lock poisoned")
}
fn fail(operation: &str, kind: &str, message: &str) -> HHError {
    HHError::new("database", operation, kind, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{Catalog, Conversation};
    use crate::event_store::{PreparedDelivery, TerminalFrame};
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use serde_json::json;
    use std::fs;
    use uuid::Uuid;

    struct Fixture {
        root: PathBuf,
        owner: Conversation,
        store: ConversationEventStore,
    }
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("hh-rust-staging-{}", Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            let catalog = Catalog::open(&root, root.join("catalog.sqlite")).unwrap();
            let owner = catalog.create(Some("stage-owner")).unwrap();
            let store = ConversationEventStore::open(&owner).unwrap();
            Self { root, owner, store }
        }
        fn reopen(&self) -> ConversationEventStore {
            ConversationEventStore::open(&self.owner).unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
    fn event(n: u64, run: &str) -> PreparedDelivery {
        PreparedDelivery {
            delivery_id: format!("{run}:{n}"),
            raw_event_json: json!({
                "kind":"event", "sequence":n, "timestamp_ms":n,
                "source":"sessions_v2", "level":2, "type":"request_start",
                "references":[{"type":"desktop_run_id","value":run}],
                "data":{"index":n}
            })
            .to_string(),
            normalized_json: None,
            persist_event: true,
        }
    }
    fn terminal(cursor: u64, data: &[u8], completed: bool) -> TerminalFrame {
        TerminalFrame {
            stream_id: "stream-1".into(),
            cursor,
            terminal_id: "term-1".into(),
            command_id: 1,
            bytes_base64: STANDARD.encode(data),
            completed,
            timing: None,
        }
    }
    fn chunk(n: u64, cursor: u64, bytes: &[u8], completed: bool) -> SessionBatchChunk {
        SessionBatchChunk {
            deliveries: vec![event(n, "run")],
            terminals: vec![terminal(cursor, bytes, completed)],
        }
    }

    #[test]
    fn staging_is_ram_only_and_two_chunks_commit_in_one_sqlite_transaction() {
        let f = Fixture::new();
        let stage = SessionBatchStager::new();
        let first = chunk(1, 1, b"one", false);
        stage
            .stage_session_delivery_chunk(&f.store, "run", 0, first.clone(), None)
            .unwrap();
        stage
            .stage_session_delivery_chunk(&f.store, "run", 0, first, None)
            .unwrap();
        stage
            .stage_session_delivery_chunk(&f.store, "run", 1, chunk(2, 2, b"", true), None)
            .unwrap();
        assert_eq!(f.store.snapshot_position().unwrap(), (0, 0));
        assert_eq!(stage.pending_chunks(&f.store, "run").unwrap(), 2);
        assert_eq!(
            stage.commit_session_delivery(&f.store, "run").unwrap(),
            CommitCount {
                events: 2,
                terminals: 2
            }
        );
        assert_eq!(f.store.snapshot_position().unwrap(), (2, 2));
        assert_eq!(
            stage.commit_session_delivery(&f.store, "run").unwrap(),
            CommitCount {
                events: 2,
                terminals: 2
            }
        );
        assert_eq!(f.reopen().raw_event_rows().unwrap().len(), 2);
        assert!(!f.store.read_send_states(&["run".into()]).unwrap()["run"].sealed);
    }

    #[test]
    fn invalid_final_chunk_causes_whole_session_rollback_then_retry() {
        let f = Fixture::new();
        let stage = SessionBatchStager::new();
        stage
            .stage_session_delivery_chunk(&f.store, "run", 0, chunk(1, 1, b"good", false), None)
            .unwrap();
        stage
            .stage_session_delivery_chunk(&f.store, "run", 1, chunk(2, 3, b"", true), None)
            .unwrap();
        let err = stage.commit_session_delivery(&f.store, "run").unwrap_err();
        assert_eq!(err.r#type, "state_error");
        assert_eq!(f.store.snapshot_position().unwrap(), (0, 0));
        assert_eq!(stage.pending_chunks(&f.store, "run").unwrap(), 2);
        let second = SessionBatchStager::new();
        second
            .stage_session_delivery_chunk(
                &f.store,
                "other",
                0,
                SessionBatchChunk {
                    deliveries: vec![event(3, "other")],
                    terminals: vec![terminal(1, b"new", false)],
                },
                None,
            )
            .unwrap();
        assert_eq!(
            second
                .commit_session_delivery(&f.store, "other")
                .unwrap()
                .events,
            1
        );
    }

    #[test]
    fn staging_rejects_gap_mismatched_duplicate_and_changed_protocol() {
        let f = Fixture::new();
        let stage = SessionBatchStager::new();
        let first = chunk(1, 1, b"x", false);
        assert_eq!(
            stage
                .stage_session_delivery_chunk(&f.store, "run", 2, first.clone(), None)
                .unwrap_err()
                .r#type,
            "state_error"
        );
        assert_eq!(stage.pending_chunks(&f.store, "run").unwrap(), 0);
        let next = SessionBatchStager::new();
        next.stage_session_delivery_chunk(&f.store, "run", 0, first, Some("a"))
            .unwrap();
        assert_eq!(
            next.stage_session_delivery_chunk(
                &f.store,
                "run",
                0,
                chunk(8, 1, b"x", false),
                Some("a")
            )
            .unwrap_err()
            .r#type,
            "state_error"
        );
        assert_eq!(
            next.stage_session_delivery_chunk(
                &f.store,
                "run",
                1,
                chunk(2, 2, b"", true),
                Some("b")
            )
            .unwrap_err()
            .r#type,
            "validation_error"
        );
        assert_eq!(f.store.snapshot_position().unwrap(), (0, 0));
    }

    #[test]
    fn recreated_stager_replays_sqlite_receipts_without_duplicate_rows() {
        let f = Fixture::new();
        let stage = SessionBatchStager::new();
        let batch = chunk(1, 1, b"persist", false);
        stage
            .stage_session_delivery_chunk(&f.store, "run", 0, batch.clone(), None)
            .unwrap();
        stage.commit_session_delivery(&f.store, "run").unwrap();
        assert!(stage
            .matching_committed_session(&f.store, "run", std::slice::from_ref(&batch))
            .unwrap());
        let mut different = batch.clone();
        different.deliveries[0].normalized_json = Some("{\"action\":\"changed\"}".into());
        assert_eq!(
            stage
                .matching_committed_session(&f.store, "run", &[different])
                .unwrap_err()
                .r#type,
            "state_error"
        );
        let fresh = SessionBatchStager::new();
        fresh
            .stage_session_delivery_chunk(&f.reopen(), "run", 0, batch, None)
            .unwrap();
        assert_eq!(
            fresh.commit_session_delivery(&f.reopen(), "run").unwrap(),
            CommitCount::default()
        );
        assert_eq!(f.store.snapshot_position().unwrap(), (1, 1));
    }
}
