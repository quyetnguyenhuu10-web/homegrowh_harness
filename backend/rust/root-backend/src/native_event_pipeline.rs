//! Bounded, single-owner EventPort -> portable journal -> SQLite lane.
//! Source: backend/internal/session_persistence/src/dispatcher.public.ts.
//! A checkpoint is a persistence boundary requested by the caller, not
//! evidence of Native EOF, Session closure, executor release or Send seal.

use std::{collections::HashMap, path::Path};

use serde_json::Value;

use crate::catalog::Conversation;
use crate::error::HHError;
use crate::event_store::{CommitCount, ConversationEventStore};
use crate::journal::{SessionCommitJournal, SessionJournal};
use crate::native_session::NativeEvent;
use crate::protocol::{self, ProtocolRules};
use crate::recovery::{commit_recovered_journal, project_delivery};
use crate::staging::SessionBatchStager;

const MAX_EVENTS: usize = 8192;
const MAX_BYTES: usize = 24 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PipelineState {
    Open,
    CheckpointRequested,
    JournalPublished,
    Committed,
}

/// The dispatcher-level durableSessionEvent filter, separate from the
/// database registry's receipt-only classification.
pub fn durable_session_event(event: &Value) -> bool {
    if event["source"] != "provider" {
        return true;
    }
    if event["type"] == "output_images" {
        return false;
    }
    if event["type"] != "data" {
        return true;
    }
    let Some(raw) = event["data"]["raw"].as_str() else {
        return true;
    };
    if raw == "[DONE]" {
        return true;
    }
    let Ok(packet) = serde_json::from_str::<Value>(raw) else {
        return true;
    };
    if !packet.is_object() || packet["type"] == "response.completed" {
        return true;
    }
    if packet["choices"].as_array().is_some_and(|choices| {
        !choices.is_empty()
            && choices
                .iter()
                .all(|choice| choice.is_object() && choice["delta"].is_object())
    }) {
        return false;
    }
    !packet["type"].as_str().is_some_and(|kind| {
        kind.starts_with("response.output_")
            || kind.starts_with("response.content_part.")
            || matches!(
                kind,
                "response.reasoning_summary_text.delta" | "response.reasoning_text.delta"
            )
    })
}

/// One caller-owned Native Session run. All accepted durable events remain
/// in memory until a journal is verified and SQLite acknowledges the batch.
/// Callers must serialize operations for an owner and supply Catalog-owned
/// paths; no HTTP input or transport receipt grants persistence authority.
pub struct NativeEventPipeline {
    store: ConversationEventStore,
    spool: SessionJournal,
    rules: ProtocolRules,
    stager: SessionBatchStager,
    record: SessionCommitJournal,
    pending_bytes: usize,
    state: PipelineState,
    committed: Option<CommitCount>,
    proven_through: usize,
    persisted_through: usize,
    needs_model_proof: bool,
    active_flush_due: Option<std::time::Instant>,
    active_flush_failure: Option<HHError>,
    active_retry_after: Option<std::time::Instant>,
    terminals: crate::terminal_inbox::TerminalOwnership,
    interventions: Option<Interventions>,
    response_proof: Option<(u64, String)>,
    live_sink: Option<LiveSink>,
    live_failure: Option<HHError>,
}

type LiveSink = Box<dyn FnMut(&Value) -> Result<(), HHError> + Send>;
struct Interventions {
    ledger: crate::session_control::InputLedger,
    model: String,
    provider: String,
    included: HashMap<String, u64>,
}

impl NativeEventPipeline {
    pub fn open(
        owner: &Conversation,
        run_id: &str,
        created_at_ms: u64,
        protocol_registry: &Path,
    ) -> Result<Self, HHError> {
        if run_id.is_empty()
            || run_id.len() > 256
            || run_id.contains('\0')
            || created_at_ms > 9_007_199_254_740_991
        {
            return Err(error(
                "open",
                "validation_error",
                "Invalid Session journal identity",
            ));
        }
        let store = ConversationEventStore::open(owner)?;
        let spool = SessionJournal::new(&owner.directory);
        if spool.journal_path(run_id).exists() {
            return Err(error(
                "open",
                "state_error",
                "Pending journal for run already exists; recover it first",
            ));
        }
        Ok(Self {
            store,
            spool,
            rules: protocol::load_database_projection(protocol_registry)?,
            stager: SessionBatchStager::new(),
            record: SessionCommitJournal {
                version: 1,
                owner: owner.id.clone(),
                run_id: run_id.to_owned(),
                created_at_ms,
                events: Vec::new(),
                terminal_frames: Vec::new(),
            },
            pending_bytes: 0,
            state: PipelineState::Open,
            committed: None,
            proven_through: 0,
            persisted_through: 0,
            needs_model_proof: true,
            active_flush_due: None,
            active_flush_failure: None,
            active_retry_after: None,
            terminals: crate::terminal_inbox::TerminalOwnership::default(),
            interventions: None,
            response_proof: None,
            live_sink: None,
            live_failure: None,
        })
    }

    pub fn state(&self) -> PipelineState {
        self.state
    }
    pub fn pending_events(&self) -> usize {
        self.record.events.len()
    }
    pub(crate) fn owner_matches(&self, conversation: &str, send: &str) -> bool {
        self.record.owner == conversation && self.record.run_id == send
    }
    pub fn store(&self) -> &ConversationEventStore {
        &self.store
    }
    pub fn journal_path(&self) -> std::path::PathBuf {
        self.spool.journal_path(&self.record.run_id)
    }

    pub fn bind_interventions(
        &mut self,
        ledger: crate::session_control::InputLedger,
        model: &str,
        provider: &str,
    ) -> Result<(), HHError> {
        if self.interventions.is_some()
            || self.state != PipelineState::Open
            || model.is_empty()
            || provider.is_empty()
        {
            return Err(error(
                "interventions",
                "state_error",
                "Invalid intervention owner binding",
            ));
        }
        self.interventions = Some(Interventions {
            ledger,
            model: model.into(),
            provider: provider.into(),
            included: HashMap::new(),
        });
        Ok(())
    }

    pub fn bind_live_sink(
        &mut self,
        sink: impl FnMut(&Value) -> Result<(), HHError> + Send + 'static,
    ) -> Result<(), HHError> {
        if self.live_sink.is_some()
            || self.state != PipelineState::Open
            || !self.record.events.is_empty()
        {
            return Err(error(
                "live_sink",
                "state_error",
                "Live publication must be bound before ingest",
            ));
        }
        self.live_sink = Some(Box::new(sink));
        Ok(())
    }
    pub fn live_failure(&self) -> Option<&HHError> {
        self.live_failure.as_ref()
    }
    fn publish(&mut self, raw: &Value) {
        if let Some(sink) = self.live_sink.as_mut() {
            if let Err(e) = sink(raw) {
                if self.live_failure.is_none() {
                    self.live_failure = Some(e);
                }
            }
        }
    }

    /// Suitable as NativeRuntime::execute_command_with_events' sink.
    /// Successful acceptance is memory ownership, not a storage ACK.
    pub fn ingest(&mut self, event: &NativeEvent) -> Result<(), HHError> {
        if event.source == "sessions_v2" && event.event_type == "model_response_started" {
            self.response_proof = crate::native_session::uint64_value(&event.data["turn_id"])
                .zip(event.data["loop_id"].as_str().map(str::to_owned));
        }
        if event.source == "sessions_v2" && event.event_type == "user_message_request_accepted" {
            let id = event.data["input_id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or_else(|| {
                    error(
                        "interventions",
                        "protocol_error",
                        "Missing native input identity",
                    )
                })?;
            let turn = crate::native_session::uint64_value(&event.data["turn_id"])
                .filter(|n| *n > 0)
                .ok_or_else(|| {
                    error(
                        "interventions",
                        "protocol_error",
                        "Invalid input inclusion turn",
                    )
                })?;
            if self
                .response_proof
                .as_ref()
                .is_none_or(|(t, l)| *t != turn || event.data["loop_id"].as_str() != Some(l))
                || event
                    .references
                    .iter()
                    .any(|r| r.r#type == "input_id" && r.value != id)
            {
                return Err(error(
                    "interventions",
                    "protocol_error",
                    "Native inclusion has no matching response proof",
                ));
            }
            let binding = self.interventions.as_ref().ok_or_else(|| {
                error(
                    "interventions",
                    "state_error",
                    "Missing caller input ledger",
                )
            })?;
            if let Some(previous) = binding.included.get(id) {
                if *previous != turn {
                    return Err(error(
                        "interventions",
                        "protocol_error",
                        "Input inclusion changed turn",
                    ));
                }
            } else {
                let content = binding.ledger.text(id)?.ok_or_else(|| {
                    error("interventions", "protocol_error", "Unknown caller input ID")
                })?;
                let host = serde_json::json!({"kind":"event","sequence":crate::native_session::json_uint64(event.sequence),
                    "timestamp_ms":crate::native_session::json_uint64(event.timestamp_ms),"source":"host_desktop","level":2,
                    "type":"user_message","references":[{"type":"input_id","value":id}],
                    "data":{"input_id":id,"role":"user","content":content,"model_id":binding.model,"provider":binding.provider,
                        "send_started_at_ms":crate::native_session::json_uint64(event.timestamp_ms)}});
                self.ingest_runtime(host)?;
                // The matching model_response_started preceded this input
                // inclusion event. No extra provider response is required.
                self.needs_model_proof = false;
                self.proven_through = self.record.events.len();
                self.interventions
                    .as_mut()
                    .unwrap()
                    .included
                    .insert(id.into(), turn);
            }
        }
        self.ingest_runtime(event.to_runtime_value())
    }

    /// Owner-generated host input and Native events use one durable sequence
    /// of delivery snapshots. Never call this with arbitrary HTTP events.
    pub fn ingest_runtime(&mut self, mut raw: Value) -> Result<(), HHError> {
        if self.state != PipelineState::Open {
            return Err(error(
                "ingest",
                "state_error",
                "Session journal input is frozen",
            ));
        }
        protocol::validate_runtime_event(&raw)?;
        let refs = raw["references"]
            .as_array_mut()
            .expect("validated references");
        refs.retain(|r| r["type"] != "desktop_run_id");
        refs.push(serde_json::json!({"type":"desktop_run_id","value":self.record.run_id}));
        if !durable_session_event(&raw) {
            self.publish(&raw);
            return Ok(());
        }
        let weight = raw.to_string().len().saturating_add(256);
        if self.record.events.len() >= MAX_EVENTS
            || self
                .pending_bytes
                .checked_add(weight)
                .is_none_or(|n| n > MAX_BYTES)
        {
            return Err(error(
                "ingest",
                "capacity",
                "Bounded Native Session event queue is full",
            ));
        }
        self.terminals.observe(&raw)?;
        if raw["source"] == "host_desktop" && raw["type"] == "user_message" {
            self.needs_model_proof = true;
        }
        if raw["source"] == "sessions_v2" && raw["type"] == "model_response_started" {
            self.needs_model_proof = false;
        }
        self.pending_bytes += weight;
        self.publish(&raw);
        self.record.events.push(raw);
        if !self.needs_model_proof {
            self.proven_through = self.record.events.len();
        }
        if self.proven_through > self.persisted_through && self.active_flush_due.is_none() {
            self.active_flush_due =
                Some(std::time::Instant::now() + std::time::Duration::from_millis(1500));
        }
        Ok(())
    }

    pub fn active_positions(&self) -> (usize, usize) {
        (self.proven_through, self.persisted_through)
    }

    pub fn terminal_ownership(&self) -> &crate::terminal_inbox::TerminalOwnership {
        &self.terminals
    }

    pub fn persist_terminal_inbox(&mut self, batch: &Value) -> Result<u64, HHError> {
        crate::terminal_inbox::persist_inbox_batch(
            &self.store,
            &self.record.owner,
            batch,
            &mut self.terminals,
        )
    }

    /// Like dispatcher.persistActivePrefix, keep the original queue snapshots
    /// until the immutable final journal is acknowledged. Only SQLite ACK
    /// advances persistedThrough. Final commit deduplicates the same IDs.
    pub fn flush_active(&mut self) -> Result<CommitCount, HHError> {
        if self.state != PipelineState::Open {
            return Err(error(
                "flush_active",
                "state_error",
                "Active prefix requires an open Session",
            ));
        }
        let mut count = CommitCount::default();
        while self.persisted_through < self.proven_through {
            let end = self
                .proven_through
                .min(self.persisted_through + crate::event_store::MAX_BATCH_DELIVERIES);
            let deliveries = self.record.events[self.persisted_through..end]
                .iter()
                .map(|event| project_delivery(&self.record.run_id, event, &mut self.rules))
                .collect::<Result<Vec<_>, _>>()?;
            let ack = self.store.append_session_prefix(&deliveries, &[])?;
            self.persisted_through = end;
            count.events += ack.events;
        }
        self.active_flush_due = None;
        self.active_flush_failure = None;
        self.active_retry_after = None;
        Ok(count)
    }

    /// The owner pumps this from the Native command/receive lane. No new
    /// worker is spawned; there is only one SQLite lane for this pipeline.
    pub fn flush_active_if_due(&mut self) -> Result<CommitCount, HHError> {
        if self.state == PipelineState::Open
            && self.proven_through > self.persisted_through
            && (self.proven_through - self.persisted_through
                >= crate::event_store::MAX_BATCH_DELIVERIES
                || self
                    .active_flush_due
                    .is_some_and(|due| std::time::Instant::now() >= due))
        {
            return self.flush_active();
        }
        Ok(CommitCount::default())
    }

    /// A storage failure is not a Native failure. Preserve the proven
    /// snapshots, expose the original storage error, and retry on later
    /// dispatcher ticks instead of dropping an in-flight command result.
    pub fn pump_active(&mut self) {
        let now = std::time::Instant::now();
        if self.active_retry_after.is_some_and(|retry| now < retry) {
            return;
        }
        if let Err(error) = self.flush_active_if_due() {
            self.active_flush_failure = Some(error);
            self.active_retry_after = Some(now + std::time::Duration::from_secs(2));
        }
    }
    pub fn active_flush_failure(&self) -> Option<&HHError> {
        self.active_flush_failure.as_ref()
    }

    /// Failed pre-response input must not rewrite a snapshot that has
    /// already been proven or published into SQLite or the final journal.
    pub fn mark_failed_user_message(&mut self, input_id: &str) -> Result<bool, HHError> {
        if self.state != PipelineState::Open || input_id.is_empty() {
            return Err(error(
                "mark_failed_user_message",
                "state_error",
                "Cannot mark frozen or invalid input",
            ));
        }
        for (index, event) in self.record.events.iter_mut().enumerate() {
            if event["source"] == "host_desktop"
                && event["type"] == "user_message"
                && event["data"]["input_id"] == input_id
            {
                if index < self.proven_through {
                    return Err(error(
                        "mark_failed_user_message",
                        "state_error",
                        "Cannot rewrite proven user input",
                    ));
                }
                event["data"]["user_message_failed"] = Value::Bool(true);
                event["data"]["user_message_failure_stage"] =
                    Value::String("before_request".into());
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Freeze exactly one immutable journal for the run, publish and verify
    /// it on disk. A failed attempt never allows appending further events.
    /// Only the external lifecycle owner decides WHEN checkpoint is allowed.
    pub fn checkpoint(&mut self) -> Result<(), HHError> {
        if matches!(
            self.state,
            PipelineState::JournalPublished | PipelineState::Committed
        ) {
            return Ok(());
        }
        self.state = PipelineState::CheckpointRequested;
        if !self.record.events.is_empty() {
            self.spool.write(&self.record)?;
            let actual = self
                .spool
                .read_one(&self.record.run_id, &self.record.owner)?;
            if actual != self.record {
                return Err(error(
                    "checkpoint",
                    "state_error",
                    "Journal readback changed Session content",
                ));
            }
        }
        self.state = PipelineState::JournalPublished;
        Ok(())
    }

    /// Commit through the real bounded staging transaction. Failed writes
    /// keep the journal intact; cleanup follows only the actual SQLite ACK.
    /// No terminal/seal receipt is manufactured.
    pub fn flush(&mut self) -> Result<CommitCount, HHError> {
        if let Some(count) = self.committed {
            return Ok(count);
        }
        if self.state != PipelineState::JournalPublished {
            return Err(error(
                "flush",
                "state_error",
                "Durable checkpoint required before flush",
            ));
        }
        let count = if self.record.events.is_empty() {
            CommitCount::default()
        } else {
            commit_recovered_journal(
                &self.stager,
                &self.store,
                &self.spool,
                &self.record,
                &mut self.rules,
            )?
        };
        self.record.events.clear();
        self.pending_bytes = 0;
        self.state = PipelineState::Committed;
        self.committed = Some(count);
        Ok(count)
    }
}

fn error(operation: &str, kind: &str, message: &str) -> HHError {
    HHError::new("native_event_pipeline", operation, kind, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::Catalog;
    use crate::native_session::parse_event;
    use serde_json::json;
    use std::fs;
    use std::path::PathBuf;
    use uuid::Uuid;

    struct TestOwner {
        root: PathBuf,
        owner: Conversation,
        registry: PathBuf,
    }

    impl TestOwner {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("hh-g4-event-pipeline-{}", Uuid::new_v4()));
            fs::create_dir_all(&root).unwrap();
            let catalog = Catalog::open(&root, root.join("catalog.sqlite")).unwrap();
            let owner = catalog.create(Some("native_pipeline")).unwrap();
            let registry =
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../configs/model_protocol.json");
            Self {
                root,
                owner,
                registry,
            }
        }
        fn pipeline(&self) -> NativeEventPipeline {
            NativeEventPipeline::open(&self.owner, "native-run", 100, &self.registry).unwrap()
        }
    }
    impl Drop for TestOwner {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn event(sequence: u64, source: &str, kind: &str, data: Value) -> NativeEvent {
        parse_event(&json!([sequence, 1, source, 2, kind, [], data])).unwrap()
    }

    #[test]
    fn dispatcher_filter_matches_original_source_boundary() {
        let provider = |raw: &str| json!({"source":"provider","type":"data","data":{"raw":raw}});
        for raw in [
            r#"{"type":"response.output_text.delta"}"#,
            r#"{"type":"response.content_part.done"}"#,
            r#"{"type":"response.reasoning_text.delta"}"#,
            r#"{"choices":[{"delta":{}}]}"#,
        ] {
            assert!(!durable_session_event(&provider(raw)));
        }
        for raw in [
            "[DONE]",
            "not valid JSON",
            "null",
            r#"{"type":"response.completed"}"#,
            r#"{"choices":[]}"#,
            r#"{"choices":[{"delta":null}]}"#,
        ] {
            assert!(durable_session_event(&provider(raw)));
        }
        assert!(!durable_session_event(
            &json!({"source":"provider","type":"output_images"})
        ));
        assert!(durable_session_event(
            &json!({"source":"sessions_v2","type":"content_snapshot"})
        ));
    }

    #[test]
    fn checkpoint_is_immutable_and_only_flush_writes_sqlite() {
        let fixture = TestOwner::new();
        let mut pipe = fixture.pipeline();
        let durable = event(1, "sessions_v2", "request_start", json!({}));
        let delta = event(
            2,
            "provider",
            "data",
            json!({"raw":"{\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}"}),
        );
        pipe.ingest(&durable).unwrap();
        pipe.ingest(&delta).unwrap();
        assert_eq!(pipe.pending_events(), 1);
        assert!(pipe.flush().is_err());
        pipe.checkpoint().unwrap();
        assert!(pipe.journal_path().is_file());
        let original = fs::read(pipe.journal_path()).unwrap();
        assert_eq!(pipe.store().snapshot_position().unwrap(), (0, 0));
        assert!(pipe.ingest(&durable).is_err());
        pipe.checkpoint().unwrap();
        assert_eq!(fs::read(pipe.journal_path()).unwrap(), original);
        let committed = pipe.flush().unwrap();
        assert_eq!(committed.events, 1);
        assert_eq!(pipe.flush().unwrap(), committed);
        assert_eq!(pipe.state(), PipelineState::Committed);
        assert_eq!(pipe.store().snapshot_position().unwrap(), (1, 1));
        assert!(!pipe.journal_path().exists());
    }

    #[test]
    fn failed_sqlite_transaction_retains_journal_and_events_for_retry() {
        let fixture = TestOwner::new();
        let mut pipe = fixture.pipeline();
        pipe.ingest(&event(1, "sessions_v2", "request_start", json!({})))
            .unwrap();
        pipe.checkpoint().unwrap();
        let original = fs::read(pipe.journal_path()).unwrap();
        let db = rusqlite::Connection::open(pipe.store().path()).unwrap();
        db.execute_batch("CREATE TRIGGER inject_pipeline_failure BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'test-owned injected failure'); END;").unwrap();
        assert!(pipe.flush().is_err());
        assert_eq!(pipe.state(), PipelineState::JournalPublished);
        assert_eq!(pipe.pending_events(), 1);
        assert_eq!(pipe.store().snapshot_position().unwrap(), (0, 0));
        assert_eq!(fs::read(pipe.journal_path()).unwrap(), original);
        db.execute_batch("DROP TRIGGER inject_pipeline_failure")
            .unwrap();
        assert_eq!(pipe.flush().unwrap().events, 1);
        assert_eq!(pipe.store().snapshot_position().unwrap(), (1, 1));
        let seals: i64 = db
            .query_row("SELECT COUNT(*) FROM send_finalization_receipts", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(seals, 0);
        assert!(!pipe.journal_path().exists());
    }

    #[test]
    fn live_prefix_waits_for_model_proof_and_replays_final_journal() {
        let fixture = TestOwner::new();
        let mut pipe = fixture.pipeline();
        pipe.ingest(&event(
            1,
            "host_desktop",
            "user_message",
            json!({"input_id":"input-a","role":"user","content":"hello"}),
        ))
        .unwrap();
        assert_eq!(pipe.flush_active().unwrap().events, 0);
        pipe.ingest(&event(
            2,
            "sessions_v2",
            "model_response_started",
            json!({}),
        ))
        .unwrap();
        assert_eq!(pipe.active_positions(), (2, 0));
        let db = rusqlite::Connection::open(pipe.store().path()).unwrap();
        db.execute_batch("CREATE TRIGGER fail_live BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
        assert!(pipe.flush_active().is_err());
        assert_eq!(pipe.active_positions(), (2, 0));
        db.execute_batch("DROP TRIGGER fail_live").unwrap();
        assert_eq!(pipe.flush_active().unwrap().events, 2);
        assert_eq!(pipe.active_positions(), (2, 2));
        assert!(pipe.mark_failed_user_message("input-a").is_err());
        pipe.ingest(&event(
            3,
            "host_desktop",
            "user_message",
            json!({"input_id":"input-b","role":"user","content":"later"}),
        ))
        .unwrap();
        assert_eq!(pipe.flush_active().unwrap().events, 0);
        assert!(pipe.mark_failed_user_message("input-b").unwrap());
        pipe.checkpoint().unwrap();
        assert_eq!(pipe.flush().unwrap().events, 1);
        let rows = pipe.store().raw_event_rows().unwrap();
        assert_eq!(rows.len(), 3);
        assert!(rows[2].2.contains("user_message_failed"));
    }

    #[test]
    fn terminal_inbox_commit_before_ack_preserves_binary_and_ownership() {
        let fixture = TestOwner::new();
        let mut pipe = fixture.pipeline();
        pipe.ingest(&event(
            1,
            "sessions_v2",
            "tool_snapshot",
            json!({"tool_call":{"id":"call-a","function":{"name":"TerminalRun","arguments":"{}"}}}),
        ))
        .unwrap();
        pipe.ingest(&event(
            2,
            "sessions_v2",
            "terminal_started",
            json!({"tool_call_id":"call-a","terminal_id":"term-a","pty":false}),
        ))
        .unwrap();
        assert!(pipe
            .terminal_ownership()
            .owns_active_run("call-a", "term-a"));
        let batch = json!({"streamId":"pty-fixture","after":0,"through":2,"frames":[
            {"conversationId":fixture.owner.id,"terminalId":"term-a","kind":"output","bytesBase64":"AP8b"},
            {"conversationId":fixture.owner.id,"terminalId":"term-a","kind":"completed","bytesBase64":""}
        ]});
        let mut invalid = batch.clone();
        invalid["frames"][1]["conversationId"] = json!("another");
        assert!(pipe.persist_terminal_inbox(&invalid).is_err());
        assert!(pipe
            .terminal_ownership()
            .owns_active_run("call-a", "term-a"));
        assert_eq!(
            pipe.store().read_terminal_stream("term-a", 1).unwrap(),
            json!({"ansiBase64":"","completed":false})
        );
        assert_eq!(pipe.persist_terminal_inbox(&batch).unwrap(), 2);
        assert_eq!(pipe.persist_terminal_inbox(&batch).unwrap(), 2);
        assert!(!pipe
            .terminal_ownership()
            .owns_active_run("call-a", "term-a"));
        assert_eq!(
            pipe.store().read_terminal_stream("term-a", 1).unwrap(),
            json!({"ansiBase64":"AP8b","completed":true})
        );
        let mut changed = batch;
        changed["frames"][0]["bytesBase64"] = json!("AA==");
        assert!(pipe.persist_terminal_inbox(&changed).is_err());
    }

    /// Actual Native Request against a loopback-only SSE provider. The unique
    /// synthetic credential is created/deleted through the Native credential CLI.
    #[cfg(windows)]
    #[tokio::test]
    async fn real_native_prepared_model_request_lifecycle() {
        run_native_request_fixture(false, false, false, false).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn real_native_tool_broker_single_and_batch() {
        run_native_request_fixture(true, false, false, false).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn real_native_cancel_during_blocked_tool_and_reuse() {
        run_native_request_fixture(true, true, false, false).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn real_native_pause_intervention_resume_and_send_seal() {
        run_native_request_fixture(true, false, true, false).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn real_http_rust_root_send_and_tool_roundtrip() {
        run_native_request_fixture(true, false, false, true).await;
    }

    #[cfg(windows)]
    async fn run_http_coordinator(
        root: crate::static_config::RootConfig,
        fixture: &TestOwner,
        model: Value,
    ) {
        use crate::coordinator::RootCoordinator;
        use crate::http::ListenerConfig;
        use crate::transport::{RootHttpOptions, RootHttpServer};
        use http_body_util::{BodyExt, Full};
        use hyper::{body::Bytes, Request};
        use hyper_util::rt::TokioIo;
        use std::{net::SocketAddr, sync::Arc, time::Duration};
        use tokio::net::TcpStream;
        async fn request(
            addr: SocketAddr,
            method: &str,
            path: &str,
            body: Value,
        ) -> hyper::Response<hyper::body::Incoming> {
            request_bytes(
                addr,
                method,
                path,
                "application/json",
                if method == "GET" {
                    Bytes::new()
                } else {
                    Bytes::from(body.to_string())
                },
            )
            .await
        }
        async fn request_bytes(
            addr: SocketAddr,
            method: &str,
            path: &str,
            mime: &str,
            bytes: Bytes,
        ) -> hyper::Response<hyper::body::Incoming> {
            let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(
                TcpStream::connect(addr).await.unwrap(),
            ))
            .await
            .unwrap();
            tokio::spawn(async move {
                let _ = connection.await;
            });
            sender
                .send_request(
                    Request::builder()
                        .method(method)
                        .uri(path)
                        .header("host", addr.to_string())
                        .header("content-type", mime)
                        .body(Full::new(bytes))
                        .unwrap(),
                )
                .await
                .unwrap()
        }
        async fn post(addr: SocketAddr, path: &str, v: Value, expected: u16) -> Value {
            let response = request(addr, "POST", path, v).await;
            let status = response.status().as_u16();
            let body: Value =
                serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes())
                    .unwrap();
            assert_eq!(status, expected, "{body}");
            assert!(body["error"].is_null(), "{body}");
            body["value"].clone()
        }
        let mut root_server = RootHttpServer::open(RootHttpOptions {
            listener: ListenerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                token: None,
                tls_enabled: false,
            },
            tls: None,
            operations: Some(Arc::new(RootCoordinator::open(root).unwrap())),
        })
        .await
        .unwrap();
        let addr = root_server.local_addr();
        // Minimal valid 1x1 PNG, actual binary HTTP roundtrip.
        use base64::Engine as _;
        let png=base64::engine::general_purpose::STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/w8sAAAAASUVORK5CYII=").unwrap();
        let image_path = format!("/v1/conversation/{}/image", fixture.owner.id);
        let response = request_bytes(
            addr,
            "POST",
            &image_path,
            "application/octet-stream",
            Bytes::copy_from_slice(&png),
        )
        .await;
        assert_eq!(response.status().as_u16(), 200);
        let uploaded: Value =
            serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        assert!(uploaded["error"].is_null(), "{uploaded}");
        let image = uploaded["value"].clone();
        let response = request(
            addr,
            "GET",
            &format!("{image_path}/{}", image["id"].as_str().unwrap()),
            Value::Null,
        )
        .await;
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(response.headers()["content-type"], "image/png");
        assert_eq!(
            response
                .into_body()
                .collect()
                .await
                .unwrap()
                .to_bytes()
                .as_ref(),
            png
        );
        let stream = request(addr, "GET", "/session-events", Value::Null).await;
        assert_eq!(stream.status().as_u16(), 200);
        let mut stream = stream.into_body();
        let payload = json!({"request":{"conversationId":fixture.owner.id,"sendId":"http-native-run","text":"fixture","images":[image]},"model":model});
        assert_eq!(
            post(addr, "/v1/session/send", payload.clone(), 202).await,
            json!({"accepted":true,"sendId":"http-native-run"})
        );
        assert_eq!(
            post(addr, "/v1/session/send", payload, 202).await,
            json!({"accepted":true,"sendId":"http-native-run"})
        );
        let mut raw = Vec::new();
        let mut calls = 0;
        let mut finished = false;
        let mut eof = false;
        let mut through = String::new();
        tokio::time::timeout(Duration::from_secs(25),async{
            while !finished{
                let frame=stream.frame().await.expect("Root SSE closed").unwrap();
                if let Ok(data)=frame.into_data(){raw.extend_from_slice(&data);}
                while let Some(end)=raw.windows(2).position(|b|b==b"\n\n"){
                    let data=String::from_utf8(raw.drain(..end+2).collect()).unwrap();
                    let Some(line)=data.lines().find_map(|l|l.strip_prefix("data: ")) else{continue;};
                    let frame:Value=serde_json::from_str(line).unwrap();
                    assert_eq!(frame["conversationId"],fixture.owner.id);
                    assert_eq!(frame["sendId"],"http-native-run");
                    match frame["kind"].as_str(){
                        Some("tool_request")=>{
                            let args=&frame["args"];
                            let native_id=&args["packet"]["id"];
                            let mut reply=json!({"requestId":frame["requestId"],"operation":frame["operation"],"conversationId":frame["conversationId"],"sendId":frame["sendId"]});
                            if frame["operation"]=="executor.tool_dispatch"{
                                calls+=1;
                                for k in ["turnId","toolIndex","toolCallId"]{reply[k]=args[k].clone();}
                                reply["packet"]=json!({"version":1,"id":native_id,"operation":"executed","events":[],"error":null,
                                    "value":{"tool_call":args["packet"]["call"],"result_message":{"role":"tool","tool_call_id":args["toolCallId"],"content":"{\"modelText\":\"G4_HTTP_TOOL_OK\"}"}}});
                            }else{
                                assert_eq!(frame["operation"],"executor.tool_finish");
                                reply["packet"]=json!({"version":1,"id":native_id,"operation":"finished","events":[],"value":true,"error":null});
                            }
                            assert_eq!(post(addr,"/v1/tool/result",reply,200).await,true);
                        }
                        Some("native_eof")=>{assert!(!eof);eof=true;}
                        Some("send_finished")=>{
                            assert!(eof,"{frame}");
                            assert_eq!(frame["status"],"completed","{frame}");
                            through=frame["throughPosition"].as_str().unwrap().to_owned();finished=true;
                        }
                        _=>{}
                    }
                }
            }
        }).await.unwrap();
        assert_eq!(calls, 3);
        let states = post(
            addr,
            "/v1/session/states",
            json!({"conversationId":fixture.owner.id,"sendIds":["http-native-run"]}),
            200,
        )
        .await;
        assert_eq!(states["http-native-run"]["sealed"], true);
        assert_eq!(states["http-native-run"]["through_position"], through);
        let history = post(
            addr,
            "/v1/conversation/history",
            json!({"conversationId":fixture.owner.id}),
            200,
        )
        .await;
        let status_queries = history["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["type"] == "command_finished" && e["data"]["command"] == "request_status")
            .count();
        assert!(
            (2..=8).contains(&status_queries),
            "expected event-driven status queries, got {status_queries}"
        );
        eprintln!("HTTP coordinator delayed-provider status queries: {status_queries}");
        assert!(history["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["type"] == "content_snapshot"
                && e["data"].to_string().contains("G4_NATIVE_REQUEST_OK")));
        let user = history["events"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["type"] == "user_message" && e["data"]["input_id"] == "http-native-run")
            .unwrap();
        assert_eq!(user["data"]["images"][0]["id"], image["id"]);
        let messages = ConversationEventStore::open(&fixture.owner)
            .unwrap()
            .read_normalized_history_all()
            .unwrap();
        assert!(messages.iter().any(|m| m["role"] == "user"
            && m["content"].as_array().is_some_and(|a| a.iter().any(
                |p| p["image_url"] == format!("hhasset:{}.png", image["id"].as_str().unwrap())
            ))));
        let feedback = post(
            addr,
            "/v1/session/feedback",
            json!({"conversationId":fixture.owner.id,"sendId":"http-native-run","rating":"like"}),
            200,
        )
        .await;
        assert_eq!(feedback, json!({"rating":"like"}));
        let transcript = post(
            addr,
            "/v1/session/transcript",
            json!({"conversationId":fixture.owner.id,"sendId":"http-native-run"}),
            200,
        )
        .await;
        assert!(!transcript["text"].as_str().unwrap().is_empty());
        // Chat remains the PTY owner; this is the real persisted terminal
        // output API used by its existing presentation pump.
        let terminal_id = "term-http-fixture";
        assert!(post(addr,"/v1/conversation/terminal/output",json!({"conversationId":fixture.owner.id,"frame":{"stream_id":"http-terminal","cursor":1,"terminal_id":terminal_id,"command_id":1,"bytes_base64":"AP8b","completed":false}}),200).await.is_object());
        let terminal = post(
            addr,
            "/v1/conversation/terminal/history",
            json!({"conversationId":fixture.owner.id,"terminal_id":terminal_id,"command_id":1}),
            200,
        )
        .await;
        assert_eq!(terminal["ansiBase64"], "AP8b");
        let response = request(
            addr,
            "GET",
            &format!("/v1/conversation/{}/database", fixture.owner.id),
            Value::Null,
        )
        .await;
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(
            response.headers()["content-type"],
            "application/vnd.sqlite3"
        );
        let database = response.into_body().collect().await.unwrap().to_bytes();
        assert!(database.starts_with(b"SQLite format 3\0"));
        let snapshot = fixture.root.join("downloaded.sqlite");
        fs::write(&snapshot, &database).unwrap();
        let db = rusqlite::Connection::open(&snapshot).unwrap();
        let count: i64 = db
            .query_row(
                "SELECT count(*) FROM send_finalization_receipts WHERE send_id='http-native-run'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
        drop(db);
        let deleted = post(
            addr,
            "/v1/conversation/delete",
            json!({"conversationId":fixture.owner.id}),
            200,
        )
        .await;
        assert_eq!(deleted["deletedId"], fixture.owner.id);
        assert!(!fixture.owner.directory.exists());
        drop(stream);
        root_server.close().await.unwrap();
        println!("Actual Rust HTTP Send -> Native provider + 3 tool replies via HTTP -> SSE EOF -> SQLite seal {through}");
    }

    #[cfg(windows)]
    async fn run_native_request_fixture(
        with_tools: bool,
        cancel_tool: bool,
        intervention: bool,
        http_coordinator: bool,
    ) {
        use crate::http::Route;
        use crate::native_registration::{PreparedModel, ProtocolRegistry};
        use crate::request_lifecycle::{RequestLifecycle, RequestPhase};
        use crate::resident_pool::ResidentPool;
        use crate::static_config::RootConfig;
        use crate::tool_broker::{SendOwner, ToolBrokerRoutes};
        use crate::{ConversationId, SendId};
        use http_body_util::{BodyExt, Full};
        use hyper::{body::Bytes, service::service_fn, Response};
        use hyper_util::rt::TokioIo;
        use std::{
            io::Write,
            process::{Command, Stdio},
            time::Duration,
        };

        let Some(executable) = std::env::var_os("HH_G4_NATIVE_EXE") else {
            return;
        };
        let executable = PathBuf::from(executable);
        static FIXTURE_CREDENTIAL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _credential_owner = FIXTURE_CREDENTIAL_LOCK.lock().await;
        struct Credential {
            executable: PathBuf,
            signature: String,
        }
        impl Credential {
            fn operation(&self, operation: &str) -> bool {
                let mut packet = json!({"operation":operation,"signature":self.signature});
                if operation == "set" {
                    packet["value"] = json!("synthetic-loopback-fixture");
                }
                let Ok(mut child) = Command::new(&self.executable)
                    .args(["--", "credential"])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                else {
                    return false;
                };
                let wrote = child.stdin.take().is_some_and(|mut stdin| {
                    stdin.write_all(packet.to_string().as_bytes()).is_ok()
                });
                let output = child.wait_with_output();
                wrote
                    && output.is_ok_and(|o| {
                        o.status.success()
                            && serde_json::from_slice::<Value>(&o.stdout).is_ok_and(|v| {
                                v["value"] == true && v["error"]["type"] == "success"
                            })
                    })
            }
        }
        impl Drop for Credential {
            fn drop(&mut self) {
                let _ = self.operation("erase");
            }
        }
        let credential = Credential {
            executable: executable.clone(),
            signature: format!("hh/test/g4-request-{}", Uuid::new_v4()),
        };
        assert!(credential.operation("set"));
        assert!(credential.operation("exists"));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for request_index in 0..if with_tools && !cancel_tool { 2 } else { 1 } {
                let (socket, _) = listener.accept().await.unwrap();
                hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(socket),
                service_fn(move |request: hyper::Request<hyper::body::Incoming>| async move {
                    let body = request.into_body().collect().await.unwrap().to_bytes();
                    let request_json: Value = serde_json::from_slice(&body).unwrap();
                    if http_coordinator{
                        assert!(request_json["messages"].as_array().unwrap().iter().any(|m|
                            m["role"] == "system" && m["content"] == include_str!("../../../src/prompt/GUIDE_TOOL.md").trim()),
                            "Provider must receive the original Root guide");
                        // A slow provider must not trigger repeated status commands.
                        tokio::time::sleep(Duration::from_millis(1200)).await;
                        // Native materialized the stored reference into an
                        // actual provider image payload, not a path or stub.
                        assert!(request_json["messages"].to_string().contains("data:image/png;base64,"),"Native HTTP request did not carry image bytes");
                    }
                    assert!(request_json["messages"].as_array().unwrap().iter().any(|m|
                        m["role"] == "user" && m["content"] == "G4_PRIOR_USER"));
                    assert!(request_json["messages"].as_array().unwrap().iter().any(|m|
                        m["role"] == "assistant" && m["content"] == "G4_PRIOR_ASSISTANT"));
                    if intervention && request_index==1 {
                        assert!(request_json["messages"].as_array().unwrap().iter().any(|m|
                            m["role"]=="user" && m["content"]=="G4_INTERVENTION"));
                    }
                    let payload = if with_tools && request_index == 0 {
                        concat!(
                            "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"fixture-read-0\",\"type\":\"function\",\"function\":{\"name\":\"read\",\"arguments\":\"{\\\"filePath\\\":\\\"fixture-0.txt\\\"}\"}},{\"index\":1,\"id\":\"fixture-read-1\",\"type\":\"function\",\"function\":{\"name\":\"read\",\"arguments\":\"{\\\"filePath\\\":\\\"fixture-1.txt\\\"}\"}},{\"index\":2,\"id\":\"fixture-read-2\",\"type\":\"function\",\"function\":{\"name\":\"read\",\"arguments\":\"{\\\"filePath\\\":\\\"fixture-2.txt\\\"}\"}}]}}]}\n\n",
                            "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":20,\"total_tokens\":30}}\n\n",
                            "data: [DONE]\n\n")
                    } else { concat!(
                        "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"G4_NATIVE_REQUEST_OK\"}}]}\n\n",
                        "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":4,\"total_tokens\":14}}\n\n",
                        "data: [DONE]\n\n") };
                    Ok::<_, std::convert::Infallible>(Response::builder().header("content-type","text/event-stream")
                        .header("connection","close").body(Full::new(Bytes::from_static(payload.as_bytes()))).unwrap())
                })).await.unwrap();
            }
        });
        let fixture = TestOwner::new();
        // A committed prior Send is reconstructed from SQLite, rather than
        // injected directly into the registration payload.
        let mut prior =
            NativeEventPipeline::open(&fixture.owner, "prior-run", 99, &fixture.registry).unwrap();
        prior.ingest(&event(1,"host_desktop","user_message",json!({"input_id":"prior-run","model_id":"g4-native-request","provider":"openai","content":"G4_PRIOR_USER"}))).unwrap();
        prior
            .ingest(&event(
                2,
                "provider",
                "content_snapshot",
                json!({"phase":"request","content":"G4_PRIOR_ASSISTANT"}),
            ))
            .unwrap();
        prior.checkpoint().unwrap();
        assert_eq!(prior.flush().unwrap().events, 2);
        let mut pipe = fixture.pipeline();
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let root = RootConfig {
            root: repo.clone(),
            runtime_path: repo.join("configs/runtimev2.toml"),
            backend_config_path: repo.join("configs/backend.toml"),
            database_root: fixture.root.clone(),
            catalog_db_path: fixture.root.join("catalog.sqlite"),
            protocol_path: fixture.registry.clone(),
            native_executable: executable.clone(),
        };
        let registry = ProtocolRegistry::load(&root.protocol_path).unwrap();
        let definitions = if with_tools {
            let all: Value = serde_json::from_slice(
                &fs::read(repo.join("package/tools/src/tool_groups/standard.json")).unwrap(),
            )
            .unwrap();
            let definitions: Vec<_> = all
                .as_array()
                .unwrap()
                .iter()
                .filter(|d| d["function"]["name"] == "read")
                .cloned()
                .collect();
            assert_eq!(definitions.len(), 1);
            definitions
        } else {
            vec![]
        };
        let mut prepared = json!({"provider":"openai","profile":{"vendor":"openai","endpoint":"chat_completions"},
        "staticConfig":{
            "model":{"id":"g4-native-request","url":format!("http://{address}/v1/chat/completions"),
                "credential_signature":credential.signature,"provider_id":"hh-stress","protocol_id":"mock_chat","transport_id":"http_sse","transcript":false},
            "protocol":{"include_thinking_in_history":false},
            "conversation":{"compaction_prompt":"Summarize.","context_prompt":""},
            "tools":{"definitions":definitions,"result_timeout_ms":5000},
            "context":{"limit_tokens":8192,"compact_threshold_tokens":4096},
            "runtime":{"session_timeout_ms":15000}
        }});
        if http_coordinator {
            prepared["staticConfig"]["model"]["multimodal"] = json!(["image"]);
        }
        if http_coordinator {
            drop(pipe);
            run_http_coordinator(root, &fixture, prepared).await;
            server.await.unwrap();
            assert!(credential.operation("erase"));
            return;
        }
        let model = PreparedModel::from_chat(&prepared, &registry, &root).unwrap();
        let current = json!({"model_id":"g4-native-request","messages":[{"role":"user","content":"fixture"}]});
        let owner = SendOwner {
            conversation: ConversationId::parse(&fixture.owner.id).unwrap(),
            send: SendId::parse("native-run").unwrap(),
        };
        let conversation_id = owner.conversation.clone();
        let pool = ResidentPool::new(&executable, &root.runtime_path, 4).unwrap();
        let mut lease = pool
            .acquire(conversation_id.clone(), owner.send.clone())
            .await
            .unwrap();
        let cancel = lease.cancel_handle();
        let stale_cancel = cancel.clone();
        let mut core = crate::send::RootCore::new();
        let send_id = owner.send.clone();
        core.register_owner(conversation_id.clone());
        core.admit_prepared_send(conversation_id.clone(), send_id.clone(), "fixture")
            .unwrap();
        pipe.bind_interventions(cancel.input_ledger(), "g4-native-request", "openai")
            .unwrap();
        let live = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let capture = live.clone();
        pipe.bind_live_sink(move |event| {
            capture.lock().unwrap().push(event.clone());
            Ok(())
        })
        .unwrap();
        pipe.ingest_runtime(json!({"kind":"event","sequence":1000000,"timestamp_ms":1,"source":"host_desktop","level":2,"type":"user_message","references":[],"data":{"input_id":"native-run","role":"user","model_id":"g4-native-request","provider":"openai","content":"fixture"}})).unwrap();
        assert!(pool
            .acquire(conversation_id.clone(), SendId::parse("overlap").unwrap())
            .await
            .is_err());
        let routes = std::sync::Arc::new(ToolBrokerRoutes::new());
        let (broker, handle) = routes.open(owner, &executable).await.unwrap();
        let config = model
            .build_registration_from_store(&fixture.owner, &current, broker.endpoint(), None)
            .unwrap();
        let runtime = lease.runtime();
        let native_pid = runtime.child_pid();
        core.native_runtime_started(&conversation_id, &send_id, u64::from(native_pid))
            .unwrap();
        let (emit, mut frames) = tokio::sync::mpsc::unbounded_channel::<Value>();
        let broker_task = tokio::spawn(broker.run(native_pid, move |frame| {
            emit.send(frame.clone())
                .map_err(|_| HHError::root("fixture", "closed", "Fixture executor closed"))
        }));
        let executor_routes = routes.clone();
        let resume_control = cancel.clone();
        let resumer = tokio::spawn(async move {
            if intervention {
                let mut updates = resume_control.pause_updates();
                tokio::time::timeout(
                    Duration::from_secs(15),
                    updates.wait_for(|p| *p == crate::session_control::PauseState::Paused),
                )
                .await
                .unwrap()
                .unwrap();
                eprintln!("fixture pause observed; requesting resume");
                resume_control.resume().await.unwrap();
                eprintln!("fixture resume acknowledged");
            }
        });
        let executor_task = tokio::spawn(async move {
            let mut calls = 0;
            let mut last = Value::Null;
            while let Some(frame) = frames.recv().await {
                let args = &frame["args"];
                let mut result = json!({"requestId":frame["requestId"],"operation":frame["operation"],"conversationId":frame["conversationId"],"sendId":frame["sendId"]});
                let native_id = &args["packet"]["id"];
                if frame["operation"] == "executor.tool_dispatch" {
                    calls += 1;
                    if cancel_tool {
                        // The Native worker is blocked waiting for THIS reply.
                        // Do not manufacture any tool output to unblock it.
                        let id = cancel.submit().await?;
                        assert!(id > 1);
                        continue;
                    }
                    if intervention && calls == 1 {
                        let receipt = cancel.enqueue("intervention-a", "G4_INTERVENTION").await?;
                        assert_eq!(receipt["status"], "queued");
                        assert_eq!(
                            cancel.enqueue("intervention-a", "G4_INTERVENTION").await?["status"],
                            "duplicate"
                        );
                        assert!(cancel.enqueue("intervention-a", "different").await.is_err());
                        cancel.pause().await?;
                        assert_eq!(
                            cancel.pause_state(),
                            crate::session_control::PauseState::Pausing
                        );
                    }
                    let event = json!({"source":"fixture_executor","type":"fixture_progress","level":2,"references":[],"data":{"call_id":args["toolCallId"]}});
                    for key in ["turnId", "toolIndex", "toolCallId"] {
                        result[key] = args[key].clone();
                    }
                    let mut progress = result.clone();
                    progress["requestId"] = native_id.clone();
                    progress["offset"] = json!(0);
                    progress["events"] = json!([event]);
                    executor_routes
                        .execute(Route::ToolProgress, progress.clone())
                        .await?;
                    executor_routes
                        .execute(Route::ToolProgress, progress)
                        .await?;
                    result["packet"] = json!({"version":1,"id":native_id,"operation":"executed","events":[event],
                        "error":null,"value":{"tool_call":args["packet"]["call"],"result_message":{
                            "role":"tool","tool_call_id":args["toolCallId"],"content":"{\"modelText\":\"G4_FIXTURE_TOOL_OK\"}"}}});
                } else {
                    assert_eq!(frame["operation"], "executor.tool_finish");
                    result["packet"] = json!({"version":1,"id":native_id,"operation":"finished","events":[],"value":true,"error":null});
                }
                executor_routes
                    .execute(Route::ToolResult, result.clone())
                    .await?;
                executor_routes
                    .execute(Route::ToolResult, result.clone())
                    .await?;
                last = result;
            }
            Ok::<_, HHError>((calls, last))
        });
        pipe.ingest(runtime.ready_event()).unwrap();
        let result: Result<(), HHError> = async {
            let mut lifecycle = RequestLifecycle::new(runtime, &mut pipe, Duration::from_secs(8));
            lifecycle.register(config.clone()).await?;
            for request_index in 0..if with_tools { 2 } else { 1 } {
                lifecycle.declare().await?;
                let turn = lifecycle.start().await?;
                let end = tokio::time::Instant::now() + Duration::from_secs(15);
                loop {
                    if intervention
                        && matches!(
                            lifecycle.pause_state(),
                            crate::session_control::PauseState::Paused
                                | crate::session_control::PauseState::Resuming
                        )
                    {
                        if tokio::time::Instant::now() >= end {
                            return Err(HHError::root(
                                "test",
                                "timeout",
                                "Resume boundary not reached",
                            ));
                        }
                        match lifecycle.receive(Duration::from_millis(250)).await {
                            Ok(_) => {}
                            Err(e) if e.r#type == "timeout" => {}
                            Err(e) => return Err(e),
                        }
                        continue;
                    }
                    let status = lifecycle.status().await?;
                    assert_eq!(status.turn_id, turn);
                    if status.can_complete() {
                        lifecycle.flush_active()?;
                        break;
                    }
                    if with_tools
                        && request_index == 0
                        && status.model_finished
                        && status.tools_completed == 0
                    {
                        let next = &status.raw["next_tool"];
                        let index =
                            crate::native_session::uint64_value(&next["tool_index"]).unwrap();
                        let approval = lifecycle.approve_tool(index, &next["tool_call"]).await;
                        if cancel_tool {
                            let error =
                                approval.expect_err("blocked Native approval must be interrupted");
                            assert_eq!(error.r#type, "cancelled", "{error:?}");
                            assert_eq!(lifecycle.phase(), RequestPhase::Closed);
                            lifecycle.flush_active()?;
                            return Ok(());
                        }
                        let after = approval?;
                        assert_eq!(after.tools_completed, 1);
                        let ready: Vec<_> = after.raw["ready_tools"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|entry| {
                                (
                                    crate::native_session::uint64_value(&entry["tool_index"])
                                        .unwrap(),
                                    entry["tool_call"].clone(),
                                )
                            })
                            .collect();
                        assert_eq!(ready.len(), 2);
                        let after = lifecycle.approve_tools(&ready).await?;
                        assert_eq!(after.tools_completed, 3);
                        assert!(after.can_complete());
                        lifecycle.flush_active()?;
                        break;
                    }
                    if tokio::time::Instant::now() >= end {
                        return Err(HHError::root(
                            "test",
                            "timeout",
                            "Native request did not complete",
                        ));
                    }
                    match lifecycle.receive(Duration::from_millis(250)).await {
                        Ok(_) => {}
                        Err(e) if e.r#type == "timeout" => {}
                        Err(e) => return Err(e),
                    }
                }
                lifecycle.complete().await?;
                if with_tools && request_index == 0 {
                    assert_eq!(lifecycle.phase(), RequestPhase::Request);
                }
            }
            assert_eq!(lifecycle.phase(), RequestPhase::Finished);
            lifecycle.close().await?;
            assert_eq!(lifecycle.phase(), RequestPhase::Closed);
            Ok(())
        }
        .await;
        if let Err(e) = &result {
            eprintln!("Native fixture failed before cleanup: {}", e.to_json());
            eprintln!("fixture pause state: {:?}", stale_cancel.pause_state());
            if intervention {
                let observed = live.lock().unwrap();
                for event in observed.iter().rev().take(12).rev() {
                    eprintln!(
                        "last event {} {} {}",
                        event["source"], event["type"], event["data"]
                    );
                }
            }
            executor_task.abort();
            resumer.abort();
        }
        let broker_stop = handle.stop().await;
        let broker_result = broker_task.await.unwrap();
        server.abort();
        result.unwrap();
        let calls = executor_task.await.unwrap();
        resumer.await.unwrap();
        broker_stop.unwrap();
        broker_result.unwrap();
        let (calls, last) = calls.unwrap();
        assert_eq!(
            calls,
            if cancel_tool {
                1
            } else if with_tools {
                3
            } else {
                0
            }
        );
        routes.retire(&handle).unwrap();
        if !last.is_null() {
            assert_eq!(
                routes
                    .execute(Route::ToolResult, last.clone())
                    .await
                    .unwrap(),
                json!(true)
            );
            let mut changed = last;
            changed["packet"]["value"] = json!("changed");
            assert!(routes.execute(Route::ToolResult, changed).await.is_err());
        }
        let next_id = lease.runtime().next_command_id().unwrap();
        lease.release().unwrap();
        core.native_runtime_closed(&conversation_id, &send_id, u64::from(native_pid))
            .unwrap();
        core.confirm_native_session_closed(&conversation_id, &send_id)
            .unwrap();
        core.confirm_bridge_finished(&conversation_id, &send_id)
            .unwrap();
        core.confirm_native_events_drained(&conversation_id, &send_id)
            .unwrap();
        assert!(live
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["source"] == "sessions_v2" && e["type"] == "model_response_started"));
        core.observe_model_response(&conversation_id, &send_id)
            .unwrap();
        core.native_eof(&conversation_id, &send_id, 1, 2, None)
            .unwrap();
        core.mark_handoff_ready(&conversation_id, &send_id).unwrap();
        pipe.ingest_runtime(json!({"kind":"event","sequence":1000001,"timestamp_ms":2,"source":"root","level":2,"type":"send_handoff_ready","references":[],"data":{"version":1}})).unwrap();
        assert!(core
            .seal_flushed_send(&conversation_id, &send_id, &pipe, 2)
            .is_err());
        // The old control handle is closed and cannot affect the next Send.
        assert!(stale_cancel.submit().await.is_err());
        let active_rows = pipe.store().raw_event_rows().unwrap().len() - 2;
        assert!(active_rows > 0);
        pipe.checkpoint().unwrap();
        core.checkpoint_succeeded(&conversation_id, &send_id)
            .unwrap();
        let committed = pipe.flush().unwrap();
        core.flush_succeeded(&conversation_id, &send_id).unwrap();
        let through = core
            .seal_flushed_send(&conversation_id, &send_id, &pipe, 2)
            .unwrap();
        let marker = core.finish_completed(&conversation_id, &send_id).unwrap();
        assert_eq!(marker.through_position.as_deref(), Some(through.as_str()));
        assert!(
            pipe.store()
                .read_send_states(&[send_id.as_str().to_owned()])
                .unwrap()[send_id.as_str()]
            .sealed
        );
        assert!(active_rows + committed.events >= 7);
        let rows = pipe.store().raw_event_rows().unwrap();
        assert_eq!(rows.len(), 2 + active_rows + committed.events);
        if intervention {
            let live = live.lock().unwrap();
            let pause = live
                .iter()
                .position(|e| e["type"] == "session_paused")
                .unwrap();
            let resume = live
                .iter()
                .position(|e| e["type"] == "session_resumed")
                .unwrap();
            let host = live
                .iter()
                .position(|e| {
                    e["type"] == "user_message" && e["data"]["input_id"] == "intervention-a"
                })
                .unwrap();
            let proof = live
                .iter()
                .position(|e| e["type"] == "user_message_request_accepted")
                .unwrap();
            assert!(pause < resume && resume < host && host < proof);
            assert_eq!(
                live.iter()
                    .filter(|e| e["type"] == "user_message"
                        && e["data"]["input_id"] == "intervention-a")
                    .count(),
                1
            );
            let history = pipe.store().read_normalized_history_all().unwrap();
            assert_eq!(
                history
                    .iter()
                    .filter(|m| m["role"] == "user" && m["content"] == "G4_INTERVENTION")
                    .count(),
                1
            );
            println!(
                "Native pause/resume + input inclusion + actual SQLite Send seal at {through}"
            );
        }
        if with_tools && !cancel_tool {
            assert_eq!(
                rows.iter()
                    .filter(|(_, kind, _)| kind == "tool_result")
                    .count(),
                3
            );
            assert_eq!(
                rows.iter()
                    .filter(|(_, kind, _)| kind == "fixture_progress")
                    .count(),
                3
            );
        }
        if !cancel_tool {
            assert!(rows
                .iter()
                .any(|(_, _, data)| data.contains("G4_NATIVE_REQUEST_OK")));
            let messages = pipe.store().read_normalized_history_all().unwrap();
            assert_eq!(
                messages[0],
                json!({"role":"user","content":"G4_PRIOR_USER"})
            );
            assert_eq!(
                messages[1],
                json!({"role":"assistant","content":"G4_PRIOR_ASSISTANT"})
            );
            assert!(messages
                .iter()
                .any(|m| m["role"] == "assistant" && m["content"] == "G4_NATIVE_REQUEST_OK"));
            assert_eq!(
                messages.iter().filter(|m| m["role"] == "tool").count(),
                if with_tools { 3 } else { 0 }
            );
        } else {
            assert!(rows.iter().any(|(_, kind, _)| kind == "cancel_finished"));
        }
        println!(
            "Native loopback Request -> SQLite: {} active + {} final = {} events",
            active_rows,
            committed.events,
            rows.len() - 2
        );
        let mut next = pool
            .acquire(
                conversation_id.clone(),
                SendId::parse("resident-next").unwrap(),
            )
            .await
            .unwrap();
        assert!(next.reused());
        assert_eq!(next.runtime().child_pid(), native_pid);
        assert_eq!(next.runtime().next_command_id().unwrap(), next_id);
        let mut next_pipe =
            NativeEventPipeline::open(&fixture.owner, "resident-next", 101, &fixture.registry)
                .unwrap();
        // New Session, same process, new local executor route.
        let (next_broker, next_handle) = routes
            .open(
                SendOwner {
                    conversation: conversation_id.clone(),
                    send: SendId::parse("resident-next").unwrap(),
                },
                &executable,
            )
            .await
            .unwrap();
        let mut config = config;
        config["runtime"]["tool_executor"]["endpoint"] = json!(next_broker.endpoint());
        let task = tokio::spawn(next_broker.run(native_pid, |_| Ok(())));
        let mut lifecycle =
            RequestLifecycle::new(next.runtime(), &mut next_pipe, Duration::from_secs(8));
        lifecycle.register(config).await.unwrap();
        lifecycle.close().await.unwrap();
        next_handle.stop().await.unwrap();
        task.await.unwrap().unwrap();
        routes.retire(&next_handle).unwrap();
        next.release().unwrap();
        next_pipe.checkpoint().unwrap();
        next_pipe.flush().unwrap();
        pool.drain().await.unwrap();
        println!("Resident PID={native_pid} reused at command_id={next_id}, graceful process exit confirmed; cancelled={cancel_tool}");
        assert!(credential.operation("erase"));
    }

    /// No provider request or tool call is issued. Native registration and
    /// close are real commands; the credential/route are test-only values.
    /// The child remains resident after close; forced process termination
    /// below is test cleanup, not evidence of production Send completion.
    #[cfg(windows)]
    #[tokio::test]
    async fn real_native_registration_and_close_eventport_to_sqlite() {
        use crate::native_bridge::HubTransportLayout;
        use crate::native_runtime::NativeRuntime;
        use crate::native_session::SessionCommand;
        use std::ffi::OsString;
        use std::time::Duration;

        let Some(executable) = std::env::var_os("HH_G4_NATIVE_EXE") else {
            return;
        };
        let fixture = TestOwner::new();
        let mut pipe = fixture.pipeline();
        let config_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../configs");
        let config = json!({
            "model": {
                "id": "g4-registration-only", "url": "http://127.0.0.1:1/v1/responses",
                "credential_signature": "g4-unused-test-signature",
                "provider_id": "mock", "protocol_id": "mock_responses", "transport_id": "http_sse",
                "transcript": false
            },
            "protocol": {"registry_path": fixture.registry.to_string_lossy()},
            "conversation": {
                "history": [], "current": {"messages": [{"role":"user","content":"registration-only smoke"}]},
                "compaction_prompt": "Summarize.", "context_prompt": ""
            },
            "tools": {"definitions": [], "groups": {}, "result_timeout_ms": 5000},
            "context": {"limit_tokens": 8192, "compact_threshold_tokens": 4096},
            "runtime": {
                "runtime_path": config_root.join("runtimev2.toml").to_string_lossy(),
                "session_timeout_ms": 10000,
                "tool_executor": {
                    "endpoint": format!(r"\\.\pipe\hh-session-tool-{}", Uuid::new_v4()),
                    "address": "tool.execution"
                }
            }
        });
        let mut runtime = tokio::time::timeout(
            Duration::from_secs(25),
            NativeRuntime::open(
                Path::new(&executable),
                HubTransportLayout::Multicall,
                &[OsString::from("--"), OsString::from("session_runtime_v2")],
            ),
        )
        .await
        .unwrap()
        .unwrap();
        pipe.ingest(runtime.ready_event()).unwrap();
        let register = runtime
            .execute_command_with_events(
                &SessionCommand::RegisterSession {
                    command_id: 1,
                    config,
                },
                Duration::from_secs(8),
                |event| pipe.ingest(event),
            )
            .await
            .unwrap_or_else(|error| panic!("native registration: {:?}", error));
        assert_eq!(register.command_id, 1);
        assert_eq!(register.state, "request");
        let closed = runtime
            .execute_command_with_events(
                &SessionCommand::CloseSession { command_id: 2 },
                Duration::from_secs(8),
                |event| pipe.ingest(event),
            )
            .await
            .unwrap_or_else(|error| panic!("native close: {:?}", error));
        assert_eq!(closed.command_id, 2);
        assert_eq!(closed.state, "closed");
        assert!(closed.result["history"].is_array());
        assert_eq!(
            runtime
                .drain_buffered_events(|event| pipe.ingest(event))
                .unwrap(),
            0
        );
        assert_eq!(
            runtime.observed_process_exit().unwrap(),
            None,
            "Session close does not imply resident runtime exit"
        );
        assert!(pipe.pending_events() >= 3);
        pipe.checkpoint().unwrap();
        assert!(pipe.journal_path().is_file());
        assert_eq!(pipe.store().snapshot_position().unwrap(), (0, 0));
        let record = pipe
            .spool
            .read_one("native-run", &fixture.owner.id)
            .unwrap();
        assert!(record.events.iter().any(|e| e["kind"] == "ready"));
        assert!(record
            .events
            .iter()
            .any(|e| e["kind"] == "command_finished" && e["command_id"] == 1));
        assert!(record
            .events
            .iter()
            .any(|e| e["kind"] == "command_finished" && e["command_id"] == 2));
        let committed = pipe.flush().unwrap();
        assert_eq!(committed.events, record.events.len());
        assert_eq!(
            pipe.store().raw_event_rows().unwrap().len(),
            committed.events
        );
        assert!(!pipe.journal_path().exists());
        assert_eq!(pipe.flush().unwrap(), committed);
        let db = rusqlite::Connection::open(pipe.store().path()).unwrap();
        let seals: i64 = db
            .query_row("SELECT COUNT(*) FROM send_finalization_receipts", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(seals, 0);
        println!(
            "Native PID={} register={} close={} events={} SQLite_ACK={} no_seal={}",
            runtime.child_pid(),
            register.state,
            closed.state,
            record.events.len(),
            committed.events,
            seals
        );
        runtime.force_terminate_owned().await.unwrap();
    }
}
