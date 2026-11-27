//! Single-owner EventPort -> portable journal -> SQLite lane.
//! Source: backend/internal/session_persistence/src/dispatcher.public.ts.
//! A checkpoint is a persistence boundary requested by the caller, not
//! evidence of Native EOF, Session closure, executor release or Send seal.

use std::{collections::HashMap, path::Path};

use serde_json::Value;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use hh_root_display_projection::{
    dependencies::json_wire::{WireText, WireValue as W},
    display_projection as display,
};

use crate::catalog::Conversation;
use crate::error::HHError;
use crate::event_store::{CommitCount, ConversationEventStore};
use crate::journal::{SessionCommitJournal, SessionJournal};
use crate::native_session::NativeEvent;
use crate::protocol::{self, ProtocolRules};
use crate::recovery::{commit_recovered_journal, project_delivery};
use crate::staging::SessionBatchStager;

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
    retry_rows: Vec<W>,
    image_directory: std::path::PathBuf,
    image_states: std::collections::BTreeMap<String, &'static str>,
    image_seen: std::collections::BTreeSet<String>,
    image_rule: Value,
    image_failure: Option<HHError>,
    image_sequence: u64,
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
            retry_rows: Vec::new(),
            image_directory: owner.directory.clone(),
            image_states: std::collections::BTreeMap::new(),
            image_seen: std::collections::BTreeSet::new(),
            image_rule: generated_image_rule()?,
            image_failure: None,
            image_sequence: 0,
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
    pub(crate) fn image_failure(&self) -> Option<&HHError> { self.image_failure.as_ref() }

    fn image_transition(&mut self, id: &str, status: &'static str, assets: Vec<Value>, at: u64) -> Result<(), HHError> {
        if id.is_empty() || id.len() > 4096 || id.contains('\0') { return Err(image_error("Invalid output item identity")); }
        if !self.image_states.contains_key(id) {
            self.emit_image(id,"running",Vec::new(),at)?;
        }
        let old = self.image_states.get(id).copied().unwrap();
        if matches!(old,"completed"|"failed") || old == status || old == "generating" && status == "running" { return Ok(()); }
        self.emit_image(id,status,assets,at)
    }

    fn emit_image(&mut self, id: &str, status: &'static str, assets: Vec<Value>, at: u64) -> Result<(), HHError> {
        debug_assert_eq!(status == "completed", !assets.is_empty());
        self.image_sequence=at.max(self.image_sequence.checked_add(1).ok_or_else(||image_error("Generated image event sequence exhausted"))?);
        self.ingest_runtime(serde_json::json!({"kind":"event","sequence":crate::native_session::json_uint64(self.image_sequence),"timestamp_ms":at,"source":"chat_workspace","level":1,"type":"generated_image","references":[],"data":{"output_item_id":id,"status":status,"images":assets}}))?;
        self.image_states.insert(id.to_owned(),status);
        Ok(())
    }

    fn observe_output_images(&mut self, raw: &Value) -> Result<(), HHError> {
        let at = crate::native_session::uint64_value(&raw["timestamp_ms"]).ok_or_else(||image_error("Invalid image event timestamp"))?;
        if raw["source"] == "provider" && raw["type"] == "image_generation_activity" && raw["data"]["phase"] == "request" {
            let id = raw["data"]["id"].as_str().filter(|s|!s.is_empty()).ok_or_else(||image_error("Invalid image activity identity"))?;
            let status = match raw["data"]["status"].as_str() { Some("running")=>"running", Some("generating")=>"generating", Some("failed")=>"failed", _=>return Err(image_error("Invalid image activity status")) };
            return self.image_transition(id,status,Vec::new(),at);
        }
        let rule = &self.image_rule;
        if raw["source"] != rule["match"]["source"] || raw["type"] != rule["match"]["type"] || select_image(raw,&rule["phase"]) != Some(&rule["phase"]["equals"]) { return Ok(()); }
        let items = select_image(raw,&rule["images"]).and_then(Value::as_array).ok_or_else(||image_error("Generated image event has no images array"))?;
        // Decode at most one image at a time; the validated Native event is
        // already bounded by EventPort. Do not collect all decoded bytes.
        for item in items {
            let rule = &self.image_rule;
            if select_image(item,&rule["encoding"]) != Some(&rule["encoding"]["equals"]) { return Err(image_error("Invalid generated image encoding")); }
            let input = select_image(item,&rule["payload"]).and_then(Value::as_str).filter(|s| !s.is_empty() && s.len() <= crate::assets::MAX_IMAGE_BYTES.div_ceil(3)*4+4).ok_or_else(||image_error("Invalid or oversized generated image descriptor"))?;
            let explicit = select_image(item,&rule["identity"]).map(|v|v.as_str().filter(|s| !s.is_empty() && s.len()<=4096 && !s.contains('\0')).ok_or_else(||image_error("Invalid generated image identity"))).transpose()?;
            let bytes = BASE64.decode(input).map_err(|_|image_error("Invalid generated image Base64"))?;
            if bytes.is_empty() || bytes.len()>crate::assets::MAX_IMAGE_BYTES || BASE64.encode(&bytes)!=input { return Err(image_error("Invalid or oversized generated image bytes")); }
            let id = explicit.map(str::to_owned).unwrap_or_else(||crate::sha256::hex_sha256(&bytes));
            if self.image_seen.contains(&id) { continue; }
            self.image_seen.insert(id.clone());
            let asset = crate::assets::upload_image(&self.image_directory,&bytes)?;
            if self.image_states.get(&id)==Some(&"failed") { return Err(image_error("Image generation handle was already finalized")); }
            self.image_transition(&id,"completed",vec![asset.to_json()],at)?;
        }
        Ok(())
    }

    pub(crate) fn settle_image_rows(&mut self) -> Result<(), HHError> {
        let active:Vec<_> = self.image_states.iter().filter(|(_,status)|matches!(**status,"running"|"generating")).map(|(id,_)|id.clone()).collect();
        let at=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis().min(9_007_199_254_740_991) as u64;
        for id in active { self.image_transition(&id,"failed",Vec::new(),at)?; }
        Ok(())
    }
    fn publish(&mut self, raw: &Value) {
        if let Some(sink) = self.live_sink.as_mut() {
            // Redaction is exclusively a transport projection. The journal
            // retains the original Native response and exact close history
            // so model replay/fingerprint verification remain unchanged.
            let mut portable;
            let event=if raw["source"]=="provider" && raw["type"]=="data" ||
                raw["source"]=="session_runtime" && raw["type"]=="command_finished" && raw["data"]["command"]=="close" ||
                raw["source"]=="sessions_v2" && raw["type"]=="compaction_session_current" {
                portable=raw.clone();
                redact_provider_image_payload(&mut portable);
                redact_native_image_history(&mut portable);
                &portable
            } else { raw };
            if let Err(e) = sink(event) {
                if self.live_failure.is_none() {
                    self.live_failure = Some(e);
                }
            }
        }
    }

    fn retry_projection_error(e: hh_root_display_projection::dependencies::error_contract::WireHhError) -> HHError {
        serde_json::to_value(&e).ok().as_ref().and_then(crate::native_session::hh_error_from_value)
            .unwrap_or_else(|| error("retry_display", "protocol_error", "Invalid retry projection error"))
    }

    fn observe_retry_row(&mut self, raw: &Value) -> Result<(), HHError> {
        let waiting = raw["source"] == "chat_workspace" && raw["type"] == "retry_waiting";
        let native = raw["source"] == "sessions_v2";
        let model = native && raw["type"] == "model_response_started";
        if !(waiting || model || native && matches!(raw["type"].as_str(),
            Some("request_retry_started" | "request_retry_attempt_failed" | "request_retry_finished" | "request_retry_failed" | "request_retry_exhausted"))) {
            return Ok(());
        }
        let mut portable = raw.clone();
        crate::history::http_integers(&mut portable);
        let event = W::parse_js(&portable.to_string()).map_err(|_| error("retry_display", "protocol_error", "Invalid retry event JSON"))?;
        if model {
            return self.settle_matching_retries("completed", |row| display::retry_model_confirmed(&event, Some(row)));
        }
        let owner = WireText::from(self.record.owner.as_str());
        let run = WireText::from(self.record.run_id.as_str());
        let id = if waiting {
            let origin = event.get("data").and_then(|d| d.get("origin_turn_id")).and_then(W::as_text)
                .ok_or_else(|| error("retry_display", "protocol_error", "Missing retry origin"))?;
            Some(display::retry_row_id(&owner, &run, origin))
        } else { display::retry_event_row_id(&owner, &run, &event).map_err(Self::retry_projection_error)? };
        let Some(id) = id else { return Ok(()); };
        let index = self.retry_rows.iter().position(|row| row.get("id").and_then(W::as_text) == Some(&id));
        let prior = index.map(|i| &self.retry_rows[i]);
        if prior.is_some_and(|row| row.get("lifecycle").and_then(|l| l.get("status")).and_then(W::as_str) != Some("running")) {
            return Ok(());
        }
        let at = crate::native_session::uint64_value(&raw["timestamp_ms"])
            .ok_or_else(|| error("retry_display", "protocol_error", "Invalid retry timestamp"))?;
        let row = display::retry_attempt_failure_row(&owner, &run, &event, at, prior).map_err(Self::retry_projection_error)?
            .or(display::retry_waiting_row(&owner, &run, &event, at, prior).map_err(Self::retry_projection_error)?)
            .or(display::retry_row(&owner, &run, &event, at, prior).map_err(Self::retry_projection_error)?);
        if let Some(row) = row {
            let attempt = |r: &W| r.get("payload").and_then(|p| p.get("attempt")).and_then(W::as_number).and_then(|n| n.safe_u64()).unwrap_or(0);
            if prior.is_some_and(|old| attempt(&row) < attempt(old)) { return Ok(()); }
            if let Some(i) = index { self.retry_rows[i] = row; }
            else { self.retry_rows.push(row); }
        }
        Ok(())
    }

    fn settle_matching_retries(&mut self, status: &str, matches: impl Fn(&W) -> bool) -> Result<(), HHError> {
        for index in 0..self.retry_rows.len() {
            let row = &self.retry_rows[index];
            if row.get("lifecycle").and_then(|l| l.get("status")).and_then(W::as_str) != Some("running") || !matches(row) { continue; }
            let mut row: Value = serde_json::from_str(&row.to_json()).map_err(|_| error("retry_display", "protocol_error", "Invalid retry row JSON"))?;
            let started = row["lifecycle"]["startedAtMs"].as_u64().ok_or_else(|| error("retry_display", "protocol_error", "Missing retry start"))?;
            let at = (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis().min(9_007_199_254_740_991) as u64).max(started);
            row["payload"]["status"] = serde_json::json!(status);
            row["lifecycle"]["status"] = serde_json::json!(status);
            row["lifecycle"]["finishedAtMs"] = serde_json::json!(at);
            let updated = W::parse_js(&row.to_string()).map_err(|_| error("retry_display", "protocol_error", "Invalid settled retry row"))?;
            // Delivery identity includes source/type/sequence, not row ID.
            // Distinct retries can settle within the same millisecond.
            let mut sequence = at;
            for prior in self.record.events.iter().filter(|e| e["source"] == "chat_workspace" && e["type"] == "retry_display_settled") {
                if let Some(previous) = crate::native_session::uint64_value(&prior["sequence"]) {
                    sequence = sequence.max(previous.checked_add(1).ok_or_else(|| error("retry_display", "capacity", "Retry settlement sequence exhausted"))?);
                }
            }
            self.ingest_runtime(serde_json::json!({"kind":"event","sequence":crate::native_session::json_uint64(sequence),"timestamp_ms":at,"source":"chat_workspace","level":2,"type":"retry_display_settled","references":[],"data":{"row":row}}))?;
            self.retry_rows[index] = updated;
        }
        Ok(())
    }

    pub(crate) fn settle_retry_rows(&mut self, failed: bool) -> Result<(), HHError> {
        self.settle_matching_retries(if failed { "failed" } else { "completed" }, |_| true)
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
        if raw["source"] == "provider" && matches!(raw["type"].as_str(),Some("output_images"|"image_generation_activity")) {
            if let Err(e)=self.observe_output_images(&raw) { if self.image_failure.is_none(){ self.image_failure=Some(e); } }
            // The descriptor owner emits metadata events. The original binary
            // descriptor is never put on SSE or into the SQLite journal.
            if raw["type"] == "output_images" { return Ok(()); }
        }
        if !durable_session_event(&raw) {
            self.publish(&raw);
            return Ok(());
        }
        // Like the original Session dispatcher, retain the immutable run
        // snapshots until the final journal is acknowledged. Do not impose a
        // cumulative event/byte budget on an otherwise valid Send.
        self.terminals.observe(&raw)?;
        if raw["source"] == "host_desktop" && raw["type"] == "user_message" {
            self.needs_model_proof = true;
        }
        if raw["source"] == "sessions_v2" && raw["type"] == "model_response_started" {
            self.needs_model_proof = false;
        }
        self.publish(&raw);
        self.record.events.push(raw.clone());
        if !self.needs_model_proof {
            self.proven_through = self.record.events.len();
        }
        if self.proven_through > self.persisted_through && self.active_flush_due.is_none() {
            self.active_flush_due =
                Some(std::time::Instant::now() + std::time::Duration::from_millis(1500));
        }
        if let Err(e) = self.observe_retry_row(&raw) {
            // The original Native frame already belongs to the journal. A
            // projection failure must not drop it or interrupt Native drain.
            if self.live_failure.is_none() { self.live_failure = Some(e); }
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

    /// Commit through the real staging transaction. Failed writes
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
        self.state = PipelineState::Committed;
        self.committed = Some(count);
        Ok(count)
    }
}

fn error(operation: &str, kind: &str, message: &str) -> HHError {
    HHError::new("native_event_pipeline", operation, kind, message)
}

fn image_error(message:&str)->HHError { error("image_output","validation_error",message) }

fn generated_image_rule()->Result<Value,HHError> {
    let document:Value=serde_json::from_str(include_str!("../../lib/display_projection/assets/tool_status.json")).map_err(|_|image_error("Invalid generated image DSL"))?;
    let rule=&document["events"]["generatedImage"];
    if ["source","type"].iter().any(|k|rule["match"][*k].as_str().is_none_or(str::is_empty)) ||
        ["phase","images","encoding","payload","identity"].iter().any(|k|rule[*k]["path"].as_array().is_none_or(|a|a.is_empty()||a.iter().any(|v|v.as_str().is_none_or(str::is_empty)))) ||
        ["phase","encoding"].iter().any(|k|rule[*k]["equals"].as_str().is_none()) {
        return Err(image_error("Invalid generated image DSL selector"));
    }
    Ok(rule.clone())
}

fn select_image<'a>(mut value:&'a Value,selector:&Value)->Option<&'a Value> {
    for key in selector["path"].as_array()? { value=value.as_object()?.get(key.as_str()?)?; }
    Some(value)
}

/// Live-only: keep provider proof and unrelated response items, but remove
/// binary output-image fields from the known Native Responses event shape.
/// The original journal is not changed.
fn redact_provider_image_payload(raw:&mut Value) {
    if raw["source"]!="provider" || raw["type"]!="data" { return; }
    fn item(v:&mut Value)->bool {
        if v["type"]=="image_generation_call" {
            if let Some(m)=v.as_object_mut() {
                if m.remove("result").is_some() {
                    m.insert("hh_image_result_redacted".into(),Value::Bool(true));
                    return true;
                }
            }
        }
        false
    }
    fn items(v:&mut Value)->bool {
        let mut changed=false;
        if let Some(a)=v.as_array_mut(){for v in a {changed|=item(v);}}
        changed
    }
    if let Some(native)=raw["data"].get_mut("native_output") {items(native);}
    let Some(text)=raw["data"]["raw"].as_str() else{return;};
    let Ok(mut packet)=serde_json::from_str::<Value>(text) else{return;};
    let mut changed=false;
    match packet["type"].as_str() {
        Some("response.output_item.added"|"response.output_item.done")=>{if let Some(v)=packet.get_mut("item"){changed|=item(v);}},
        Some("response.completed")=>{if let Some(v)=packet.get_mut("response").and_then(|r|r.get_mut("output")){changed|=items(v);}},
        Some("response.image_generation_call.partial_image")=>{if let Some(m)=packet.as_object_mut(){changed|=m.remove("partial_image_b64").is_some();}},
        _=>{}
    }
    if changed {raw["data"]["raw"]=Value::String(packet.to_string());}
}

fn redact_native_image_history(raw:&mut Value) {
    // Close carries an exact count/fingerprint plus history for diagnostics.
    // Keep the closure proof and all non-image messages, but do not leak the
    // duplicated provider result bytes through the public event stream.
    fn messages(value:&mut Value) {
        if let Some(rows)=value.as_array_mut(){
            for row in rows {
                if let Some(item)=row.get_mut("response_item").and_then(Value::as_object_mut) {
                    if item.get("type").and_then(Value::as_str)==Some("image_generation_call") && item.remove("result").is_some(){
                        item.insert("hh_image_result_redacted".into(),Value::Bool(true));
                    }
                }
            }
        }
    }
    if raw["source"]=="session_runtime" && raw["type"]=="command_finished" && raw["data"]["command"]=="close" {
        if let Some(history)=raw["data"]["result"].get_mut("history"){messages(history);}
        if let Some(history)=raw.get_mut("result").and_then(|r|r.get_mut("history")){messages(history);}
    }
    if raw["source"]=="sessions_v2" && raw["type"]=="compaction_session_current" {
        if let Some(current)=raw["data"].get_mut("messages"){messages(current);}
    }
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
                Path::new(env!("CARGO_MANIFEST_DIR")).join("configs/model_protocol.json");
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
    fn generated_image_assets_are_acknowledged_before_safe_durable_metadata() {
        let fixture=TestOwner::new();
        let mut pipe=fixture.pipeline();
        let published=std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink=published.clone();
        pipe.bind_live_sink(move|e|{sink.lock().unwrap().push(e.clone());Ok(())}).unwrap();
        let b64="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/w8sAAAAASUVORK5CYII=";
        let activity=|seq,status|event(seq,"provider","image_generation_activity",json!({"phase":"request","id":"img-a","status":status}));
        pipe.ingest(&activity(1,"running")).unwrap();
        pipe.ingest(&activity(2,"generating")).unwrap();
        pipe.ingest(&activity(3,"running")).unwrap();
        let descriptor=|seq|event(seq,"provider","output_images",json!({"phase":"request","images":[{"id":"img-a","encoding":"base64","data":b64}]}));
        pipe.ingest(&descriptor(4)).unwrap();
        pipe.ingest(&descriptor(5)).unwrap();
        let items=json!([{"type":"image_generation_call","id":"img-a","status":"completed","result":b64},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"preserve me"}]}]);
        pipe.ingest(&event(6,"provider","data",json!({"phase":"request","raw":json!({"type":"response.completed","response":{"status":"completed","output":items}}).to_string(),"native_output":items}))).unwrap();
        pipe.ingest(&activity(7,"failed")).unwrap();
        pipe.settle_image_rows().unwrap();
        assert!(pipe.image_failure().is_none());
        let rows:Vec<_>=pipe.record.events.iter().filter(|e|e["type"]=="generated_image").cloned().collect();
        assert_eq!(rows.len(),3);
        assert_eq!(rows.iter().map(|r|r["data"]["status"].as_str().unwrap()).collect::<Vec<_>>(),vec!["running","generating","completed"]);
        assert!(rows.windows(2).all(|w|w[0]["sequence"]!=w[1]["sequence"]));
        let asset=&rows[2]["data"]["images"][0];
        let (bytes,mime)=crate::assets::read_image(&fixture.owner.directory,asset["id"].as_str().unwrap()).unwrap();
        assert_eq!(mime,"image/png");
        assert_eq!(bytes,BASE64.decode(b64).unwrap());
        assert!(!pipe.record.events.iter().filter(|r|r["type"]=="generated_image"||r["type"]=="output_images").any(|r|r.to_string().contains(b64)));
        assert_eq!(pipe.record.events.iter().find(|r|r["type"]=="data").unwrap()["data"]["native_output"],items);
        assert!(!published.lock().unwrap().iter().any(|r|r.to_string().contains(b64)||r["type"]=="output_images"));
        pipe.checkpoint().unwrap();pipe.flush().unwrap();
        let restored=pipe.store().read_canonical_events().unwrap();
        let restored_rows:Vec<_>=restored.events.iter().filter(|e|e["type"]=="generated_image").map(|e|e["data"].clone()).collect();
        assert_eq!(restored_rows,rows.iter().map(|r|r["data"].clone()).collect::<Vec<_>>());
        assert!(restored.fragments.iter().flatten().any(|f|f["action"]=="generated_image"));
        let messages=restored.messages().unwrap();
        assert_eq!(messages.iter().filter(|m|m["response_item"]["type"]=="image_generation_call").count(),1);
        assert!(messages.iter().any(|m|m["content"]=="preserve me"));
        assert!(messages.iter().any(|m|m["response_item"]["result"]==b64));
    }

    #[test]
    fn invalid_generated_image_cannot_claim_asset_completion() {
        let fixture=TestOwner::new();let mut pipe=fixture.pipeline();
        pipe.ingest(&event(1,"provider","image_generation_activity",json!({"phase":"request","id":"bad-image","status":"running"}))).unwrap();
        pipe.ingest(&event(2,"provider","output_images",json!({"phase":"request","images":[{"id":"bad-image","encoding":"base64","data":"YWJj"}]}))).unwrap();
        assert!(pipe.image_failure().is_some());
        pipe.settle_image_rows().unwrap();
        let statuses:Vec<_>=pipe.record.events.iter().filter(|e|e["type"]=="generated_image").map(|e|e["data"]["status"].as_str().unwrap()).collect();
        assert_eq!(statuses,vec!["running","failed"]);
        assert!(pipe.record.events.iter().filter(|e|e["type"]=="generated_image").all(|e|e["data"]["images"].as_array().is_some_and(Vec::is_empty)));
    }

    #[test]
    fn summary_tagged_sequence_and_stream_identity_survive_sqlite() {
        let fixture=TestOwner::new();let mut pipe=fixture.pipeline();
        for (seq,ty,at,data) in [(u64::MAX-2,"summary_started",100,json!({"phase":"summary","started_at_ms":90})),(u64::MAX-1,"summary_finished",120,json!({"phase":"summary","duration_ms":30}))] {
            pipe.ingest_runtime(json!({"kind":"event","sequence":crate::native_session::tagged_uint64(seq),"timestamp_ms":at,"source":"sessions_v2","level":2,"type":ty,"references":[{"type":"stream_id","value":"summary-stream"}],"data":data})).unwrap();
        }
        pipe.checkpoint().unwrap();pipe.flush().unwrap();
        let history=pipe.store().read_canonical_events().unwrap();
        assert_eq!(history.events.len(),2);
        let owner=WireText::from(fixture.owner.id.as_str());let run=WireText::from("native-run");
        let mut prior=None;
        for mut raw in history.events {
            crate::history::http_integers(&mut raw);
            let at=raw["timestamp_ms"].as_u64().unwrap();
            let wire=W::parse_js(&raw.to_string()).unwrap();
            prior=display::summary_row(&owner,&run,&wire,at,prior.as_ref()).unwrap();
        }
        let row:Value=serde_json::from_str(&prior.unwrap().to_json()).unwrap();
        assert_eq!(row["id"],format!("summary:{}:native-run:summary-stream",fixture.owner.id));
        assert_eq!(row["lifecycle"],json!({"status":"completed","startedAtMs":90,"finishedAtMs":120}));
    }

    #[test]
    fn retry_display_settlement_follows_exact_response_and_survives_reload() {
        let fixture = TestOwner::new();
        let mut pipe = fixture.pipeline();
        let waiting = |seq, origin: &str| serde_json::json!({"kind":"event","sequence":seq,"timestamp_ms":100,"source":"chat_workspace","level":2,"type":"retry_waiting","references":[],"data":{"upcoming_attempt":1,"maximum":3,"failed_turn_id":origin,"origin_turn_id":origin,"wait_until_ms":5100}});
        pipe.ingest_runtime(waiting(1, "10")).unwrap();
        pipe.ingest(&event(2,"sessions_v2","request_retry_started",serde_json::json!({"origin_turn_id":10,"previous_turn_id":10,"turn_id":11,"attempt":1,"maximum":3}))).unwrap();
        pipe.ingest(&event(3,"sessions_v2","model_response_started",serde_json::json!({"turn_id":12}))).unwrap();
        assert!(!pipe.record.events.iter().any(|e| e["type"] == "retry_display_settled"));
        pipe.ingest(&event(4,"sessions_v2","model_response_started",serde_json::json!({"turn_id":11}))).unwrap();
        let settled = pipe.record.events.last().unwrap().clone();
        assert_eq!(settled["type"], "retry_display_settled");
        assert_eq!(settled["data"]["row"]["payload"]["status"], "completed");
        assert_eq!(settled["data"]["row"]["payload"]["attempt"], 1);
        assert_eq!(settled["data"]["row"]["payload"]["turnId"], "11");
        pipe.ingest(&event(5,"sessions_v2","request_retry_finished",serde_json::json!({"origin_turn_id":10,"turn_id":11,"attempt":1,"maximum":3}))).unwrap();
        pipe.ingest_runtime(waiting(6, "20")).unwrap();
        pipe.settle_retry_rows(true).unwrap();
        pipe.settle_retry_rows(true).unwrap();
        assert!(pipe.live_failure().is_none());
        let settlements: Vec<_> = pipe.record.events.iter().filter(|e| e["type"] == "retry_display_settled").cloned().collect();
        assert_eq!(settlements.len(), 2);
        assert_eq!(settlements[0], settled);
        assert_eq!(settlements[1]["data"]["row"]["payload"]["status"], "failed");
        assert_eq!(settlements[1]["data"]["row"]["payload"]["attempt"], 0);
        assert_eq!(settlements[1]["data"]["row"]["payload"]["waitUntilMs"], 5100);
        pipe.checkpoint().unwrap();
        pipe.flush().unwrap();
        let restored = pipe.store().read_canonical_events().unwrap();
        let rows: Vec<_> = restored.events.iter().filter(|e| e["type"] == "retry_display_settled").map(|e| &e["data"]["row"]).collect();
        assert_eq!(rows, vec![&settlements[0]["data"]["row"], &settlements[1]["data"]["row"]]);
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
    fn long_send_crosses_original_event_cap_after_active_sqlite_ack() {
        let fixture = TestOwner::new();
        let mut pipe = fixture.pipeline();
        pipe.ingest(&event(1, "sessions_v2", "model_response_started", json!({}))).unwrap();
        for sequence in 2..=8193 {
            pipe.ingest(&event(sequence, "sessions_v2", "request_start", json!({}))).unwrap();
            if sequence % 128 == 0 {
                pipe.flush_active().unwrap();
            }
        }
        assert_eq!(pipe.pending_events(), 8193);
        assert_eq!(pipe.active_positions(), (8193, 8192));
        pipe.checkpoint().unwrap();
        pipe.flush().unwrap();
        assert_eq!(pipe.state(), PipelineState::Committed);
        assert_eq!(pipe.store().snapshot_position().unwrap(), (8193, 8193));
        assert!(!pipe.journal_path().exists());
    }

    #[test]
    fn durable_ingest_crosses_original_byte_cap() {
        let fixture = TestOwner::new();
        let mut pipe = fixture.pipeline();
        let payload = "x".repeat(1024 * 1024);
        for sequence in 1..=25 {
            pipe.ingest(&event(sequence, "sessions_v2", "request_start", json!({"payload":payload}))).unwrap();
        }
        assert_eq!(pipe.pending_events(), 25);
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

    #[tokio::test]
    async fn root_history_range_sse_selectors_and_snapshot() {
        use base64::Engine as _;
        use crate::{coordinator::RootCoordinator, http::ListenerConfig, static_config::RootConfig, transport::{RootHttpOptions, RootHttpServer}};
        use http_body_util::{BodyExt, Full};
        use hyper::{body::Bytes, Request};
        use hyper_util::rt::TokioIo;
        use std::{net::SocketAddr, sync::Arc};
        async fn request(addr: SocketAddr, query: Value) -> hyper::Response<hyper::body::Incoming> {
            request_on(addr,"/v1/conversation/history/stream",query).await
        }
        async fn request_on(addr: SocketAddr, path: &str, query: Value) -> hyper::Response<hyper::body::Incoming> {
            let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(
                tokio::net::TcpStream::connect(addr).await.unwrap()
            )).await.unwrap();
            tokio::spawn(async move { connection.await.unwrap(); });
            sender.send_request(Request::builder().method("POST").uri(path)
                .header("host",addr.to_string()).header("content-type","application/json")
                .header("authorization",format!("Bearer {}","a".repeat(64)))
                .body(Full::new(Bytes::from(query.to_string()))).unwrap()).await.unwrap()
        }
        let f = TestOwner::new();
        let store = ConversationEventStore::open(&f.owner).unwrap();
        let db = rusqlite::Connection::open(store.path()).unwrap();
        let append = |row: i64, content: &str| {
            db.execute("INSERT INTO events(row_position,kind,sequence,timestamp_ms,source,level,type,references_json,data_json) VALUES(?1,'event','1',?2,'database',2,'user_message','[]',?3)",
                rusqlite::params![row,(100-row).to_string(),json!({"content":content,"input_id":format!("input-{row}")}).to_string()]).unwrap();
        };
        let large = "Tiếng Việt🙂".repeat(15000);
        append(2,"first"); append(7,"second"); append(19,&large); append(42,"last");
        let mut server = RootHttpServer::open(RootHttpOptions {
            listener: ListenerConfig {host:"127.0.0.1".into(),port:0,token:Some("a".repeat(64)),tls_enabled:false},
            tls:None,
            operations:Some(Arc::new(RootCoordinator::open(RootConfig {
                root:f.root.clone(),runtime_path:f.registry.clone(),backend_config_path:f.registry.clone(),
                database_root:f.root.clone(),catalog_db_path:f.root.join("catalog.sqlite"),
                protocol_path:f.registry.clone(),native_executable:std::env::current_exe().unwrap(),
            }).unwrap())),
        }).await.unwrap();
        let addr = server.local_addr();
        async fn check(addr:SocketAddr, query:Value, positions:&[&str], snapshot:&str, older:bool,newer:bool, large:&str) {
            let response=request(addr,query.clone()).await;
            assert_eq!(response.status().as_u16(),200);
            assert_eq!(response.headers()["content-type"],"text/event-stream; charset=utf-8");
            let wire=String::from_utf8(response.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
            let frames:Vec<Value>=wire.lines().filter_map(|l|l.strip_prefix("data: ")).map(|l|serde_json::from_str(l).unwrap()).collect();
            let first=frames.first().unwrap(); let end=frames.last().unwrap();
            assert_eq!(first["kind"],"history_begin"); assert_eq!(end["kind"],"history_end","{end}");
            for boundary in [first,end] {
                assert_eq!(boundary["selector"],query["selector"]);
                assert_eq!(boundary["snapshotPosition"],snapshot);
                assert_eq!(boundary["firstPosition"],json!(positions.first()));
                assert_eq!(boundary["lastPosition"],json!(positions.last()));
                assert_eq!(boundary["hasOlder"],older); assert_eq!(boundary["hasNewer"],newer);
            }
            assert_eq!(end["rowCount"],positions.len());
            let mut bytes=Vec::new(); let mut actual=Vec::new(); let mut split=false;
            for frame in &frames[1..frames.len()-1] {
                assert_eq!(frame["kind"],"history_chunk");
                assert_eq!(frame["conversationId"],query["conversationId"]);
                assert_eq!(frame["snapshotPosition"],snapshot);
                assert_eq!(frame["rowPosition"],positions[actual.len()]);
                assert_eq!(frame["offset"],bytes.len());
                let chunk=base64::engine::general_purpose::STANDARD.decode(frame["bytesBase64"].as_str().unwrap()).unwrap();
                assert!(chunk.len()<=48*1024); bytes.extend(chunk);
                let total=frame["totalBytes"].as_u64().unwrap() as usize;
                assert!(bytes.len()<=total);
                if bytes.len()==total {
                    let pair:Value=serde_json::from_slice(&bytes).unwrap();
                    let position=crate::native_session::uint64_value(&pair["event"]["row_position"]).unwrap().to_string();
                    assert_eq!(position,positions[actual.len()]);
                    assert_eq!(pair["fragment"]["action"],"user");
                    assert_eq!(pair["fragment"]["message"]["role"],"user");
                    assert_eq!(pair["fragment"]["message"]["content"],pair["event"]["data"]["content"]);
                    if position=="19" { assert_eq!(pair["event"]["data"]["content"],large); }
                    actual.push(position); bytes.clear();
                } else { split=true; }
            }
            assert!(bytes.is_empty()); assert_eq!(actual,positions);
            assert_eq!(split,positions.contains(&"19"));
        }
        let query=|selector:&str,anchor:Option<&str>,count:usize,snapshot:Option<&str>| {
            let mut q=json!({"conversationId":f.owner.id,"selector":selector,"rowCount":count});
            if let Some(v)=anchor { q["startRow"]=json!(v); }
            if let Some(v)=snapshot { q["snapshotPosition"]=json!(v); }
            q
        };
        check(addr,query("latest",None,2,None),&["19","42"],"42",true,false,&large).await;
        append(50,"live");
        check(addr,query("earliest",None,2,Some("42")),&["2","7"],"42",false,true,&large).await;
        check(addr,query("start",Some("7"),2,Some("42")),&["7","19"],"42",true,true,&large).await;
        check(addr,query("start",Some("8"),2,Some("42")),&["19","42"],"42",true,false,&large).await;
        check(addr,query("before",Some("19"),2,Some("42")),&["2","7"],"42",false,true,&large).await;
        check(addr,query("after",Some("7"),2,Some("42")),&["19","42"],"42",true,false,&large).await;
        check(addr,query("before",Some("2"),2,Some("42")),&[],"42",false,true,&large).await;
        check(addr,query("after",Some("42"),2,Some("42")),&[],"42",true,false,&large).await;
        check(addr,query("after",Some("42"),2,None),&["50"],"50",true,false,&large).await;
        check(addr,query("latest",None,1,Some("0")),&[],"0",false,false,&large).await;
        let catalog=Catalog::open(&f.root,f.root.join("catalog.sqlite")).unwrap();
        let empty=catalog.create(Some("empty")).unwrap();
        check(addr,json!({"conversationId":empty.id,"selector":"latest","rowCount":10}),&[],"0",false,false,&large).await;
        for q in [query("start",None,2,None),query("latest",Some("2"),2,None),query("latest",None,0,None),query("latest",None,1025,None),query("after",Some("07"),2,None)] {
            let res=request(addr,q).await; assert_eq!(res.status().as_u16(),400);
        }
        assert_eq!(request(addr,query("latest",None,2,Some("51"))).await.status().as_u16(),409);
        let backfilled: i64 = db.query_row("SELECT COUNT(*) FROM events WHERE normalized_json IS NOT NULL",[],|r|r.get(0)).unwrap();
        assert_eq!(backfilled,0,"history range must not backfill legacy rows");
        let insert_tool = |db: &rusqlite::Connection,row:i64,run:&str,turn:Value,ready:bool| {
            db.execute("INSERT INTO events(row_position,kind,sequence,timestamp_ms,source,level,type,references_json,data_json) VALUES(?1,'event','1','100','sessions_v2',2,'tool_snapshot',?2,?3)",
                rusqlite::params![row,json!([{"type":"desktop_run_id","value":run}]).to_string(),
                    json!({"turn_id":turn,"tool_index":0,"ready":ready,"tool_call":{"id":"shared","type":"function","function":{"name":"read","arguments":"{}"}}}).to_string()]).unwrap();
        };
        insert_tool(&db,60,"run-a",json!(9),true);
        insert_tool(&db,61,"run-a",json!(9),true);
        insert_tool(&db,62,"run-a",json!(9),false);
        insert_tool(&db,65,"other-run",json!(9),true);
        insert_tool(&db,80,"run-a",crate::native_session::tagged_uint64(u64::MAX),true);
        append(90,"after tools");
        let lookup = |conversation:&str,before:&str,snapshot:&str,run:&str,turn:Option<&str>| {
            let mut q=json!({"conversationId":conversation,"snapshotPosition":snapshot,"beforePosition":before,"runId":run,"callId":"shared"});
            if let Some(turn)=turn {q["turnId"]=json!(turn);}
            q
        };
        async fn lookup_position(addr:SocketAddr, query:Value, expected:Option<&str>) {
            let response=request_on(addr,"/v1/conversation/history/lookup",query.clone()).await;
            assert_eq!(response.status().as_u16(),200);
            let wire=String::from_utf8(response.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
            let frames:Vec<Value>=wire.lines().filter_map(|l|l.strip_prefix("data: ")).map(|l|serde_json::from_str(l).unwrap()).collect();
            assert_eq!(frames[0]["selector"],"tool_snapshot");
            let end=frames.last().unwrap();
            assert_eq!(end["kind"],"history_end","{wire}");
            for f in [&frames[0],end] {
                assert_eq!(f["firstPosition"],json!(expected)); assert_eq!(f["lastPosition"],json!(expected));
                assert_eq!(f["hasOlder"],false); assert_eq!(f["hasNewer"],false);
                assert_eq!(f["snapshotPosition"],query["snapshotPosition"]);
                assert_eq!(f["conversationId"],query["conversationId"]);
            }
            assert_eq!(end["rowCount"],usize::from(expected.is_some()));
            if let Some(position)=expected {
                let frame=&frames[1]; assert_eq!(frame["rowPosition"],position);
                let bytes=base64::engine::general_purpose::STANDARD.decode(frame["bytesBase64"].as_str().unwrap()).unwrap();
                let pair:Value=serde_json::from_slice(&bytes).unwrap();
                assert_eq!(pair["event"]["type"],"tool_snapshot");
                assert_eq!(pair["event"]["references"][0]["value"],query["runId"]);
                assert_eq!(pair["event"]["data"]["tool_call"]["id"],query["callId"]);
                assert_eq!(pair["event"]["data"]["ready"],true);
            } else { assert_eq!(frames.len(),2); }
        }
        lookup_position(addr,lookup(&f.owner.id,"65","65","run-a",None),Some("61")).await;
        lookup_position(addr,lookup(&f.owner.id,"61","90","run-a",None),Some("60")).await;
        lookup_position(addr,lookup(&f.owner.id,"90","90","run-a",Some("9")),Some("61")).await;
        lookup_position(addr,lookup(&f.owner.id,"90","90","run-a",Some("18446744073709551615")),Some("80")).await;
        lookup_position(addr,lookup(&f.owner.id,"90","90","other-run",None),Some("65")).await;
        lookup_position(addr,lookup(&f.owner.id,"90","90","missing-run",None),None).await;
        let ambiguous=request_on(addr,"/v1/conversation/history/lookup",lookup(&f.owner.id,"90","90","run-a",None)).await;
        assert_eq!(ambiguous.status().as_u16(),409);
        // Old DB fixture: no new tables/triggers yet. Opening the range does
        // not index legacy rows. Explicit migration is the only backfill path.
        let legacy=catalog.create(Some("legacy-tool-history")).unwrap();
        let legacy_db=rusqlite::Connection::open(legacy.directory.join(&legacy.database_file)).unwrap();
        legacy_db.execute_batch(include_str!("../storage/event_store_schema.sql")).unwrap();
        insert_tool(&legacy_db,2,"legacy-run",json!(9),true);
        legacy_db.execute("INSERT INTO events(row_position,kind,sequence,timestamp_ms,source,level,type,references_json,data_json) VALUES(5,'event','1','100','database',2,'user_message','[]','{\"content\":\"legacy\"}')",[]).unwrap();
        check(addr,json!({"conversationId":legacy.id,"selector":"latest","rowCount":1}),&["5"],"5",true,false,&large).await;
        let unavailable=request_on(addr,"/v1/conversation/history/lookup",lookup(&legacy.id,"5","5","legacy-run",None)).await;
        assert_eq!(unavailable.status().as_u16(),503);
        let indexed:i64=legacy_db.query_row("SELECT COUNT(*) FROM history_tool_snapshots",[],|r|r.get(0)).unwrap();
        assert_eq!(indexed,0);
        let legacy_store=ConversationEventStore::open(&legacy).unwrap();
        legacy_store.migrate_history_tool_index().unwrap();
        legacy_store.migrate_history_tool_index().unwrap();
        lookup_position(addr,lookup(&legacy.id,"5","5","legacy-run",None),Some("2")).await;
        // Index maintenance handles an actual raw-row change and removal.
        db.execute("DELETE FROM events WHERE row_position=80",[]).unwrap();
        lookup_position(addr,lookup(&f.owner.id,"90","90","run-a",None),Some("61")).await;
        db.execute("UPDATE events SET data_json=json_set(data_json,'$.ready',json('false')) WHERE row_position=61",[]).unwrap();
        lookup_position(addr,lookup(&f.owner.id,"90","90","run-a",None),Some("60")).await;
        server.close().await.unwrap();
    }

    /// Actual Native Request against a loopback-only SSE provider. The unique
    /// synthetic credential is created/deleted through the Native credential CLI.
    #[cfg(windows)]
    #[tokio::test]
    async fn real_native_prepared_model_request_lifecycle() {
        run_native_request_fixture(false, false, false, false, None).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn real_native_tool_broker_single_and_batch() {
        run_native_request_fixture(true, false, false, false, None).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn real_native_cancel_during_blocked_tool_and_reuse() {
        run_native_request_fixture(true, true, false, false, None).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn real_native_pause_intervention_resume_and_send_seal() {
        run_native_request_fixture(true, false, true, false, None).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn real_http_rust_root_send_and_tool_roundtrip() {
        run_native_request_fixture(true, false, false, true, None).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn real_http_rust_root_process_exit_during_request() {
        run_native_request_fixture(true, false, false, true, Some("request_exit")).await;
    }
    #[cfg(windows)]
    #[tokio::test]
    async fn real_http_rust_root_process_exit_during_tool_wait() {
        run_native_request_fixture(true, false, false, true, Some("tool_exit")).await;
    }
    #[cfg(windows)]
    #[tokio::test]
    async fn real_http_rust_root_cancel_during_tool_wait() {
        run_native_request_fixture(true, false, false, true, Some("cancel")).await;
    }

    #[cfg(windows)]
    async fn run_http_coordinator(
        root: crate::static_config::RootConfig,
        fixture: &TestOwner,
        model: Value,
        failure_case: Option<&str>,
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
        let payload = json!({"request":{"conversationId":fixture.owner.id,"sendId":"http-native-run","text":"fixture","images":[image],"maxRequestRetries":0},"model":model});
        let mut invalid = payload.clone();
        invalid["request"]["maxRequestRetries"] = json!(6);
        let bad = request(addr,"POST","/v1/session/send",invalid).await;
        assert_eq!(bad.status().as_u16(),400);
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
        let mut accepted = None;
        let mut register_receipt = None;
        let mut finished = false;
        let mut eof = false;
        let mut through = String::new();
        let mut pid = None;
        let mut interrupted = false;
        let mut exited = false;
        let mut aborted = false;
        let mut cancel_id = None;
        let mut cancel_confirmed = false;
        let mut lifecycle_occurrences = std::collections::HashSet::new();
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
                    if frame["event"]["kind"] == "ready" {
                        pid = crate::native_session::uint64_value(&frame["event"]["data"]["process_id"]);
                    }
                    let trigger = !interrupted && match failure_case {
                        Some("request_exit") => frame["event"]["type"] == "request_start",
                        Some("tool_exit" | "cancel") => frame["kind"] == "tool_request" && frame["operation"] == "executor.tool_dispatch",
                        _ => false,
                    };
                    if trigger {
                        interrupted = true;
                        if failure_case == Some("cancel") {
                            let bad = request(addr,"POST","/v1/session/control",json!({"conversationId":fixture.owner.id,"sendId":"http-native-run","action":"cancel","reason":"invalid"})).await;
                            assert_eq!(bad.status().as_u16(),400);
                            assert_eq!(post(addr,"/v1/session/control",json!({"conversationId":fixture.owner.id,"sendId":"http-native-run","action":"cancel","reason":"workspace_error","requestId":"fixture-workspace-cancel"}),200).await,true);
                        } else {
                            let status=tokio::process::Command::new("taskkill.exe").args(["/F","/PID",&pid.expect("fixture PID").to_string()]).status().await.unwrap();
                            assert!(status.success());
                        }
                        continue;
                    }
                    if frame["event"]["type"] == "command_finished" && frame["event"]["data"]["command"] == "register_session" {
                        register_receipt = crate::native_session::uint64_value(&frame["event"]["command_id"]).map(|n|n.to_string());
                    }
                    if frame["event"]["type"] == "request_start" {
                        assert!(accepted.is_some(), "Native acceptance must precede model request");
                    }
                    if matches!(frame["kind"].as_str(), Some("send_cancel_requested" | "send_cancel_confirmed" | "send_cancel_failed" | "send_aborted" | "native_process_exited")) {
                        assert!(lifecycle_occurrences.insert(frame["occurrenceId"].as_str().expect("occurrence identity").to_owned()));
                        assert!(frame["timestampMs"].is_u64());
                        for key in ["phase","trigger","operation","activity"] { assert!(frame[key].is_string(), "{frame}"); }
                    }
                    match frame["kind"].as_str(){
                        Some("send_accepted")=>{
                            assert!(accepted.is_none(),"duplicate Native acceptance");
                            assert_eq!(frame["receipt"]["state"],"request");
                            assert_eq!(frame["receipt"]["result"]["state"],"request");
                            accepted=frame["commandId"].as_str().map(str::to_owned);
                            assert_eq!(accepted,register_receipt);
                        }
                        Some("send_error") if failure_case.is_none()=>panic!("Unexpected physical Send error: {frame}"),
                        Some("native_process_exited")=>{
                            assert!(matches!(failure_case,Some("request_exit" | "tool_exit")), "{frame}");
                            assert_eq!(frame["processId"].as_u64(),pid);
                            assert!(!exited,"duplicate process marker");
                            assert_eq!(frame["trigger"],"native_process_exit");
                            exited=true;
                        }
                        Some("send_cancel_requested")=>{
                            assert_eq!(failure_case,Some("cancel"));
                            assert!(cancel_id.is_none());
                            assert_eq!(frame["trigger"],"workspace_error");
                            assert_eq!(frame["requestId"],"fixture-workspace-cancel");
                            cancel_id=Some(frame["cancelId"].as_str().unwrap().to_owned());
                        }
                        Some("send_cancel_confirmed")=>{
                            assert_eq!(failure_case,Some("cancel"));
                            assert_eq!(frame["cancelId"].as_str(),cancel_id.as_deref());
                            assert_eq!(frame["proof"],"native_cancel_receipt");
                            assert!(frame["commandId"].as_str().unwrap().parse::<u64>().is_ok());
                            assert_eq!(frame["requestId"],"fixture-workspace-cancel");
                            cancel_confirmed=true;
                        }
                        Some("send_cancel_failed")=>panic!("Unexpected cancel failure: {frame}"),
                        Some("send_aborted")=>{
                            assert!(failure_case.is_some(), "{frame}");
                            assert!(!aborted,"duplicate abort marker");
                            assert!(frame["error"].is_object());
                            if failure_case == Some("cancel") {
                                assert_eq!(frame["cancelId"].as_str(),cancel_id.as_deref());
                                assert_eq!(frame["requestId"],"fixture-workspace-cancel");
                            }
                            aborted=true;
                        }
                        Some("tool_request")=>{
                            if interrupted { continue; }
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
                            if failure_case.is_some() {
                                assert!(aborted,"abort UI marker must precede durable completion");
                                assert_eq!(frame["status"],"failed");
                                if failure_case != Some("cancel") {
                                    assert!(exited && !eof,"process exit must not forge Native EOF");
                                    assert!(frame.get("throughPosition").is_none(),"process exit must not forge a seal");
                                }
                                finished=true;
                                break;
                            }
                            assert!(eof,"{frame}");
                            assert_eq!(frame["status"],"completed","{frame}");
                            through=frame["throughPosition"].as_str().unwrap().to_owned();finished=true;
                        }
                        _=>{}
                    }
                }
            }
        }).await.unwrap();
        if let Some(case) = failure_case {
            assert!(interrupted && aborted);
            if case != "cancel" {
                assert!(exited && !eof);
                let states=post(addr,"/v1/session/states",json!({"conversationId":fixture.owner.id,"sendIds":["http-native-run"]}),200).await;
                assert_ne!(states["http-native-run"]["sealed"],true);
            } else {
                assert!(cancel_id.is_some() && cancel_confirmed);
            }
            drop(stream);
            let result=tokio::time::timeout(Duration::from_secs(15),root_server.close()).await.expect("Root cleanup deadline");
            result.unwrap();
            return;
        }
        assert_eq!(calls, 3);
        assert!(accepted.is_some());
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
        // Verify the actual HTTP SSE history endpoint is ordered and paged
        // against the same persisted event/fragment pairs. Append after the
        // first page: subsequent pages must respect the original boundary.
        let store = ConversationEventStore::open(&fixture.owner).unwrap();
        let mut large = event(900001,"fixture","large_history_record",json!({"text":"Tiếng Việt🙂".repeat(12000)})).to_runtime_value();
        large["references"] = json!([{"type":"desktop_run_id","value":"history-fixture"}]);
        let raw = large.to_string();
        store.append_session_prefix(&[crate::event_store::PreparedDelivery{
            delivery_id:"history-fixture:large".into(),raw_event_json:raw,normalized_json:None,persist_event:true
        }],&[]).unwrap();
        let expected = store.read_canonical_events().unwrap().wire();
        let mut after = "0".to_owned();
        let mut snapshot = None;
        let mut restored_events = Vec::<Value>::new();
        let mut restored_fragments = Vec::<Value>::new();
        let mut split = false;
        let mut pages = 0;
        loop {
            let mut query = json!({"conversationId":fixture.owner.id,"selector":"after","startRow":after,"rowCount":5});
            if let Some(ref s) = snapshot { query["snapshotPosition"]=json!(s); }
            let response = request(addr,"POST","/v1/conversation/history/stream",query).await;
            assert_eq!(response.status().as_u16(),200);
            assert_eq!(response.headers()["content-type"],"text/event-stream; charset=utf-8");
            let wire = String::from_utf8(response.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
            let frames:Vec<Value> = wire.lines().filter_map(|l|l.strip_prefix("data: ")).map(|l|serde_json::from_str(l).unwrap()).collect();
            assert_eq!(frames.first().unwrap()["kind"],"history_begin");
            let boundary=frames[0]["snapshotPosition"].as_str().unwrap().to_owned();
            if let Some(ref old) = snapshot { assert_eq!(old,&boundary); }
            else { snapshot=Some(boundary.clone()); }
            assert_eq!(frames[0]["selector"],"after");
            let mut count = 0;
            let mut bytes=Vec::new();
            let mut row_position=String::new();
            for f in &frames[1..frames.len()-1] {
                assert_eq!(f["kind"],"history_chunk","{f}");
                assert_eq!(f["conversationId"],fixture.owner.id);
                assert_eq!(f["snapshotPosition"],boundary);
                let row=f["rowPosition"].as_str().unwrap();
                if bytes.is_empty() { row_position=row.to_owned(); }
                assert_eq!(row,row_position);
                assert_eq!(f["offset"].as_u64().unwrap() as usize,bytes.len());
                let chunk=base64::engine::general_purpose::STANDARD.decode(f["bytesBase64"].as_str().unwrap()).unwrap();
                assert!(chunk.len()<=48*1024);
                bytes.extend_from_slice(&chunk);
                let total=f["totalBytes"].as_u64().unwrap() as usize;
                assert!(bytes.len()<=total);
                if bytes.len()==total {
                    let pair:Value=serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(crate::native_session::uint64_value(&pair["event"]["row_position"]).unwrap().to_string(),row_position);
                    restored_events.push(pair["event"].clone());
                    restored_fragments.push(pair["fragment"].clone());
                    count += 1;
                    bytes.clear();
                } else { split=true; }
            }
            assert!(bytes.is_empty());
            let end=frames.last().unwrap();
            assert_eq!(end["kind"],"history_end","{end}");
            assert_eq!(end["snapshotPosition"],boundary);
            assert_eq!(end["rowCount"],count);
            assert_eq!(end["firstPosition"],frames[0]["firstPosition"]);
            assert_eq!(end["lastPosition"],frames[0]["lastPosition"]);
            assert_eq!(end["hasOlder"],frames[0]["hasOlder"]);
            assert_eq!(end["hasNewer"],frames[0]["hasNewer"]);
            after=end["lastPosition"].as_str().unwrap().to_owned();
            pages+=1;
            if pages==1 {
                let later=event(900002,"fixture","post_snapshot",json!({"text":"excluded"})).to_runtime_value();
                store.append_session_prefix(&[crate::event_store::PreparedDelivery{
                    delivery_id:"history-fixture:later".into(),raw_event_json:later.to_string(),normalized_json:None,persist_event:true
                }],&[]).unwrap();
            }
            if end["hasNewer"]==false { break; }
            assert!(pages<100);
        }
        assert!(pages>1 && split);
        assert_eq!(json!(restored_events),expected["events"]);
        assert_eq!(json!(restored_fragments),expected["fragments"]);
        println!("History SSE: {pages} ordered pages, large Unicode row fragmented, post-snapshot append excluded");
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
        assert!(terminal.get("startedAtMs").is_none());
        let timed = json!({"conversationId":fixture.owner.id,"frame":{"stream_id":"http-terminal","cursor":2,"terminal_id":terminal_id,"command_id":1,"bytes_base64":"","completed":true,"started_at_ms":10,"finished_at_ms":29}});
        assert_eq!(post(addr,"/v1/conversation/terminal/output",timed.clone(),200).await,json!({"duplicate":false}));
        assert_eq!(post(addr,"/v1/conversation/terminal/output",timed,200).await,json!({"duplicate":true}));
        assert_eq!(post(addr,"/v1/conversation/terminal/history",json!({"conversationId":fixture.owner.id,"terminal_id":terminal_id,"command_id":1}),200).await,
            json!({"ansiBase64":"AP8b","completed":true,"startedAtMs":10,"finishedAtMs":29}));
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
        failure_case: Option<&str>,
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
        let interrupted_fixture = failure_case.is_some();
        let server = tokio::spawn(async move {
            for request_index in 0..if with_tools && !cancel_tool { 2 } else { 1 } {
                let (socket, _) = listener.accept().await.unwrap();
                hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(socket),
                service_fn(move |request: hyper::Request<hyper::body::Incoming>| async move {
                    let body = request.into_body().collect().await.unwrap().to_bytes();
                    let request_json: Value = serde_json::from_slice(&body).unwrap();
                    if http_coordinator{
                        assert!(request_json["messages"].as_array().unwrap().iter().any(|m|
                            m["role"] == "system" && m["content"] == "  G4 Chat guide: Tiếng Việt\n\n  "),
                            "Provider must receive the exact Chat guide");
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
                })).await.unwrap_or_else(|e| { if !interrupted_fixture { panic!("fixture provider: {e}"); } });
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
        let repo = Path::new(env!("CARGO_MANIFEST_DIR"));
        let runtime_path = PathBuf::from(std::env::var_os("HH_G4_RUNTIME_CONFIG")
            .expect("Native fixture requires explicit HH_G4_RUNTIME_CONFIG"));
        let root = RootConfig {
            root: repo.into(),
            runtime_path,
            backend_config_path: repo.join("configs/backend.toml"),
            database_root: fixture.root.clone(),
            catalog_db_path: fixture.root.join("catalog.sqlite"),
            protocol_path: fixture.registry.clone(),
            native_executable: executable.clone(),
        };
        let registry = ProtocolRegistry::load(&root.protocol_path).unwrap();
        let definitions = if with_tools {
            let all: Value = serde_json::from_slice(
                &fs::read(std::env::var_os("HH_G4_TOOL_DEFINITIONS")
                    .expect("Tool fixture requires explicit HH_G4_TOOL_DEFINITIONS")).unwrap(),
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
            "conversation":{"compaction_prompt":"Summarize.","context_prompt":"  G4 Chat guide: Tiếng Việt\n\n  "},
            "tools":{"definitions":definitions,"result_timeout_ms":5000},
            "context":{"limit_tokens":8192,"compact_threshold_tokens":4096},
            "runtime":{"session_timeout_ms":15000}
        }});
        if http_coordinator {
            prepared["staticConfig"]["model"]["multimodal"] = json!(["image"]);
        }
        if http_coordinator {
            drop(pipe);
            run_http_coordinator(root, &fixture, prepared, failure_case).await;
            if failure_case.is_some() { server.abort(); } else { server.await.unwrap(); }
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
        let runtime_path = PathBuf::from(std::env::var_os("HH_G4_RUNTIME_CONFIG")
            .expect("Native fixture requires explicit HH_G4_RUNTIME_CONFIG"));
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
                "runtime_path": runtime_path.to_string_lossy(),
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
        let notification = runtime.process_exit_notification();
        runtime.force_terminate_owned().await.unwrap();
        let exit = notification.await.unwrap();
        assert_eq!(exit.operation, "runtime_process");
        assert!(runtime.observed_process_exit().unwrap().is_some());
        assert!(!runtime.reusable().unwrap(), "exited resident must not be reused after Session close");
    }
}
