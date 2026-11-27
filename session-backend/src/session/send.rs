use std::collections::{HashMap, HashSet, VecDeque};

use crate::error::HHError;
use crate::identity::{ConversationId, SendId};
use crate::sha256::hex_sha256;

const SEND_RECEIPTS: usize = 8192;
const TOOL_RECEIPTS: usize = 2048;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Admission {
    New,
    Duplicate,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SendStatus {
    Completed,
    Failed,
}

/// Return value only; the caller must publish it once through Root SSE.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TerminalMarker {
    pub conversation_id: ConversationId,
    pub send_id: SendId,
    pub status: SendStatus,
    pub error: Option<HHError>,
    /// Present only if the real Store seal operation returned a sealed receipt.
    pub through_position: Option<String>,
}

/// Presentation checkpoint after verified Native EOF and drained EventPort.
/// This does not authorize releasing an executor lease.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeEof {
    pub conversation_id: ConversationId,
    pub send_id: SendId,
    pub send_started_at_ms: u64,
    pub session_ended_at_ms: u64,
    pub first_ai_row_at_ms: Option<u64>,
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct SendKey {
    conversation: ConversationId,
    send: SendId,
}

#[derive(Debug)]
struct SendRun {
    send: SendId,
    allocated_native: bool,
    live_native_runtimes: HashSet<u64>,
    native_closed: bool,
    native_exited: bool,
    pre_native_failed: bool,
    bridge_finished: bool,
    events_drained: bool,
    responded: bool,
    eof_emitted: bool,
    handoff_ready: bool,
    checkpointed: bool,
    flushed: bool,
    sealed_position: Option<String>,
}

impl SendRun {
    fn new(send: SendId) -> Self {
        Self {
            send,
            allocated_native: false,
            live_native_runtimes: HashSet::new(),
            native_closed: false,
            native_exited: false,
            pre_native_failed: false,
            bridge_finished: false,
            events_drained: false,
            responded: false,
            eof_emitted: false,
            handoff_ready: false,
            checkpointed: false,
            flushed: false,
            sealed_position: None,
        }
    }

    fn has_terminal_authority(&self) -> bool {
        self.native_closed && self.bridge_finished && self.live_native_runtimes.is_empty()
    }
    fn has_exit_authority(&self) -> bool {
        self.native_exited && self.bridge_finished && self.events_drained && self.live_native_runtimes.is_empty()
    }
}

/// Root application-owned, per-process state. Mutating calls must be serialized
/// by the eventual Root HTTP owner (for example, under a Mutex).
///
/// This core never generates Native closure or Store seal evidence. The owner
/// must call the corresponding transition only after its external boundary has
/// returned a verified success.
#[derive(Debug, Default)]
pub struct RootCore {
    owners: HashSet<ConversationId>,
    deleting: HashSet<ConversationId>,
    closing: bool,
    active: HashMap<ConversationId, SendRun>,
    previous_sends: HashMap<SendKey, String>,
    send_order: VecDeque<SendKey>,
}

impl RootCore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Call after an authoritative Catalog create/read, never a directory scan.
    pub fn register_owner(&mut self, id: ConversationId) {
        self.owners.insert(id);
    }

    pub fn is_closing(&self) -> bool {
        self.closing
    }

    pub fn begin_shutdown(&mut self) {
        self.closing = true;
    }

    pub fn active_send(&self, conversation: &ConversationId) -> Option<&SendId> {
        self.active.get(conversation).map(|run| &run.send)
    }

    pub fn send_receipt_count(&self) -> usize {
        self.previous_sends.len()
    }

    pub fn begin_delete(&mut self, conversation: &ConversationId) -> Result<(), HHError> {
        self.check_owner(conversation)?;
        if self.active.contains_key(conversation) || !self.deleting.insert(conversation.clone()) {
            return Err(conflict("delete_conversation", "Conversation is busy"));
        }
        Ok(())
    }

    /// Caller invokes on a failed Catalog deletion after independently
    /// rolling back any filesystem staging.
    pub fn abandon_delete(&mut self, conversation: &ConversationId) {
        self.deleting.remove(conversation);
    }

    /// Caller invokes only after successful authoritative Catalog deletion.
    pub fn complete_delete(&mut self, conversation: &ConversationId) -> Result<(), HHError> {
        if !self.deleting.remove(conversation) {
            return Err(conflict("delete_conversation", "Deletion was not reserved"));
        }
        self.owners.remove(conversation);
        Ok(())
    }

    fn check_owner(&self, conversation: &ConversationId) -> Result<(), HHError> {
        if !self.owners.contains(conversation) || self.deleting.contains(conversation) {
            return Err(HHError::root(
                "conversation",
                "not_found",
                "Conversation is unavailable",
            ));
        }
        Ok(())
    }

    /// Call after exact envelope/model validation and authorized owner/image
    /// checks. The bytes are the exact UTF-8 rootJson(input) representation:
    /// no key reordering, normalization or reconstruction is performed here.
    pub fn admit_prepared_send(
        &mut self,
        conversation: ConversationId,
        send: SendId,
        exact_root_json: &str,
    ) -> Result<Admission, HHError> {
        if self.closing {
            return Err(HHError::root(
                "send",
                "unavailable",
                "Root is shutting down",
            ));
        }
        self.check_owner(&conversation)?;
        let key = SendKey {
            conversation: conversation.clone(),
            send: send.clone(),
        };
        let fingerprint = hex_sha256(exact_root_json.as_bytes());
        if let Some(previous) = self.previous_sends.get(&key) {
            return if previous == &fingerprint {
                Ok(Admission::Duplicate)
            } else {
                Err(conflict(
                    "send",
                    "Send ID was already used with different input",
                ))
            };
        }
        if self.active.contains_key(&conversation) {
            return Err(conflict("send", "Conversation has an active Send"));
        }
        self.active.insert(conversation, SendRun::new(send));
        self.previous_sends.insert(key.clone(), fingerprint);
        self.send_order.push_back(key);
        if self.send_order.len() > SEND_RECEIPTS {
            if let Some(expired) = self.send_order.pop_front() {
                self.previous_sends.remove(&expired);
            }
        }
        Ok(Admission::New)
    }

    fn run_mut(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
    ) -> Result<&mut SendRun, HHError> {
        let run = self.active.get_mut(conversation).ok_or_else(not_active)?;
        if run.send != *send {
            return Err(not_active());
        }
        Ok(run)
    }

    /// Root-local Native adapter calls after successful persistent runtime
    /// allocation; zero is not a valid Native runtime id.
    pub fn native_runtime_started(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
        runtime_id: u64,
    ) -> Result<(), HHError> {
        let run = self.run_mut(conversation, send)?;
        if runtime_id == 0
            || run.native_closed
            || run.native_exited
            || run.pre_native_failed
            || !run.live_native_runtimes.insert(runtime_id)
        {
            return Err(conflict("send", "Invalid Native runtime allocation"));
        }
        run.allocated_native = true;
        Ok(())
    }

    /// Only the Native adapter may report a confirmed runtime close. The
    /// presence/absence of an HTTP ACK, provider EOF, or OS child PID is not
    /// sufficient to call this method.
    pub fn native_runtime_closed(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
        runtime_id: u64,
    ) -> Result<(), HHError> {
        let run = self.run_mut(conversation, send)?;
        if !run.live_native_runtimes.remove(&runtime_id) {
            return Err(conflict("send", "Unknown Native runtime close"));
        }
        Ok(())
    }

    /// Verified OS exit is abnormal termination evidence, never a Native
    /// close receipt. The coordinator must still drain and persist the run.
    pub(crate) fn confirm_native_process_exited(&mut self, conversation: &ConversationId, send: &SendId, runtime_id: u64) -> Result<(), HHError> {
        let run = self.run_mut(conversation, send)?;
        if run.native_closed || run.native_exited || run.live_native_runtimes.len() != 1 || !run.live_native_runtimes.remove(&runtime_id) {
            return Err(unconfirmed());
        }
        run.native_exited = true;
        Ok(())
    }

    /// Call only after Native Session has settled its own close and all
    /// allocated runtimes have reported successful closure.
    pub fn confirm_native_session_closed(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
    ) -> Result<(), HHError> {
        let run = self.run_mut(conversation, send)?;
        if !run.allocated_native
            || !run.live_native_runtimes.is_empty()
            || run.native_closed
            || run.native_exited
            || run.pre_native_failed
        {
            return Err(unconfirmed());
        }
        run.native_closed = true;
        Ok(())
    }

    /// Failure before any Native runtime allocation is a separate,
    /// unambiguous terminal path; it must never be used after allocation.
    pub fn confirm_pre_native_failure(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
    ) -> Result<(), HHError> {
        let run = self.run_mut(conversation, send)?;
        if run.allocated_native || run.native_closed {
            return Err(unconfirmed());
        }
        run.pre_native_failed = true;
        run.native_closed = true;
        Ok(())
    }

    /// Confirmation from the Root-owned per-Send tool bridge release.
    pub fn confirm_bridge_finished(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
    ) -> Result<(), HHError> {
        let run = self.run_mut(conversation, send)?;
        if run.bridge_finished {
            return Err(conflict("send", "Bridge was already finished"));
        }
        run.bridge_finished = true;
        Ok(())
    }

    /// Provider response is observation only, not Native/Send completion.
    pub fn observe_model_response(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
    ) -> Result<(), HHError> {
        let run = self.run_mut(conversation, send)?;
        if run.pre_native_failed {
            return Err(conflict("send", "Model response after pre-Native failure"));
        }
        run.responded = true;
        Ok(())
    }

    /// Called when the authoritative Native EventPort reader has drained.
    pub fn confirm_native_events_drained(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
    ) -> Result<(), HHError> {
        let run = self.run_mut(conversation, send)?;
        if (!run.native_closed && !run.native_exited) || run.pre_native_failed {
            return Err(unconfirmed());
        }
        run.events_drained = true;
        Ok(())
    }

    /// Emits exactly once, after all observed Native rows but before
    /// checkpoint/flush/seal. Never authorizes terminal completion itself.
    pub fn native_eof(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
        started_at_ms: u64,
        ended_at_ms: u64,
        first_ai_row_at_ms: Option<u64>,
    ) -> Result<NativeEof, HHError> {
        let run = self.run_mut(conversation, send)?;
        if !run.has_terminal_authority()
            || !run.events_drained
            || !run.responded
            || run.eof_emitted
            || ended_at_ms < started_at_ms
            || first_ai_row_at_ms.is_some_and(|first| first > ended_at_ms)
        {
            return Err(unconfirmed());
        }
        run.eof_emitted = true;
        Ok(NativeEof {
            conversation_id: conversation.clone(),
            send_id: send.clone(),
            send_started_at_ms: started_at_ms,
            session_ended_at_ms: ended_at_ms,
            first_ai_row_at_ms,
        })
    }

    pub fn mark_handoff_ready(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
    ) -> Result<(), HHError> {
        let run = self.run_mut(conversation, send)?;
        if !run.has_terminal_authority() || !run.eof_emitted || run.handoff_ready {
            return Err(unconfirmed());
        }
        run.handoff_ready = true;
        Ok(())
    }

    pub fn checkpoint_succeeded(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
    ) -> Result<(), HHError> {
        let run = self.run_mut(conversation, send)?;
        if (!run.has_terminal_authority() && !run.has_exit_authority())
            || run.checkpointed
            || (run.responded && !run.handoff_ready && !run.native_exited)
        {
            return Err(unconfirmed());
        }
        run.checkpointed = true;
        Ok(())
    }

    pub fn flush_succeeded(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
    ) -> Result<(), HHError> {
        let run = self.run_mut(conversation, send)?;
        if !run.checkpointed || run.flushed {
            return Err(conflict("send", "Flush requires a completed checkpoint"));
        }
        run.flushed = true;
        Ok(())
    }

    /// Complete the real SQLite seal only after the original lifecycle
    /// authority transitions and the same owner's committed pipeline.
    pub fn seal_flushed_send(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
        pipeline: &crate::native_event_pipeline::NativeEventPipeline,
        now_ms: u64,
    ) -> Result<String, HHError> {
        let run = self.run_mut(conversation, send)?;
        if !run.has_terminal_authority()
            || !run.events_drained
            || !run.responded
            || !run.handoff_ready
            || !run.checkpointed
            || !run.flushed
            || run.sealed_position.is_some()
            || pipeline.state() != crate::native_event_pipeline::PipelineState::Committed
            || !pipeline.owner_matches(conversation.as_str(), send.as_str())
        {
            return Err(unconfirmed());
        }
        let through = pipeline.store().seal_flushed_send(send.as_str(), now_ms)?;
        self.record_store_seal(conversation, send, &through)?;
        Ok(through)
    }

    /// This is called only after real Store seal_send returned sealed=true and
    /// a nonempty through_position. Never derive it from SSE or Native EOF.
    pub fn record_store_seal(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
        through_position: &str,
    ) -> Result<(), HHError> {
        let run = self.run_mut(conversation, send)?;
        if !run.responded
            || run.native_exited
            || !run.flushed
            || run.sealed_position.is_some()
            || through_position.is_empty()
        {
            return Err(conflict("seal_send", "Invalid Store seal receipt"));
        }
        run.sealed_position = Some(through_position.to_owned());
        Ok(())
    }

    /// Completed terminal marker requires Native closure, released bridge and
    /// actual durable seal. Both fence release and marker construction happen
    /// in this single synchronous owner transition.
    pub fn finish_completed(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
    ) -> Result<TerminalMarker, HHError> {
        let run = self.run_mut(conversation, send)?;
        if !run.has_terminal_authority()
            || !run.events_drained
            || !run.eof_emitted
            || !run.handoff_ready
            || !run.checkpointed
            || !run.flushed
            || !run.responded
            || run.sealed_position.is_none()
        {
            return Err(unconfirmed());
        }
        let through_position = run.sealed_position.clone();
        self.active.remove(conversation);
        Ok(TerminalMarker {
            conversation_id: conversation.clone(),
            send_id: send.clone(),
            status: SendStatus::Completed,
            error: None,
            through_position,
        })
    }

    /// Failure may finalize before Native allocation, or after confirmed
    /// Native close even if SQLite checkpoint/flush/seal fails. Unknown Native
    /// closure never generates a marker and always retains the active fence.
    pub fn finish_failed(
        &mut self,
        conversation: &ConversationId,
        send: &SendId,
        original_error: HHError,
    ) -> Result<TerminalMarker, HHError> {
        let run = self.run_mut(conversation, send)?;
        if !run.has_terminal_authority() && !(run.has_exit_authority() && run.checkpointed && run.flushed) {
            return Err(unconfirmed());
        }
        let through_position = run.sealed_position.clone();
        self.active.remove(conversation);
        Ok(TerminalMarker {
            conversation_id: conversation.clone(),
            send_id: send.clone(),
            status: SendStatus::Failed,
            error: Some(original_error),
            through_position,
        })
    }
}

fn conflict(operation: &str, message: &str) -> HHError {
    HHError::root(operation, "conflict", message)
}

fn not_active() -> HHError {
    HHError::root("send", "not_found", "The specified Send is not active")
}

fn unconfirmed() -> HHError {
    HHError::root(
        "send",
        "unavailable",
        "Native runtime closure or handoff is unconfirmed",
    )
}

#[derive(Debug, Clone, Eq, Hash, PartialEq)]
struct ToolKey {
    conversation: ConversationId,
    send: SendId,
    request_id: String,
}

/// Post-validation HTTP tool-result receipts only. Request coordinates,
/// packet identity, original tool call, and Native result must already have
/// been checked by Root's per-Send broker. A cache hit is never tool execution.
#[derive(Debug, Default)]
pub struct ToolReceiptCache {
    receipts: HashMap<ToolKey, String>,
    insertion_order: VecDeque<ToolKey>,
}

impl ToolReceiptCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.receipts.len()
    }

    pub fn is_empty(&self) -> bool {
        self.receipts.is_empty()
    }

    pub fn record_validated(
        &mut self,
        conversation: ConversationId,
        send: SendId,
        request_id: &str,
        exact_packet_json: &str,
    ) -> Result<Admission, HHError> {
        if request_id.is_empty() {
            return Err(HHError::root(
                "tool_result",
                "validation_error",
                "Tool request ID is required",
            ));
        }
        let key = ToolKey {
            conversation,
            send,
            request_id: request_id.to_owned(),
        };
        let digest = hex_sha256(exact_packet_json.as_bytes());
        if let Some(existing) = self.receipts.get(&key) {
            return if existing == &digest {
                Ok(Admission::Duplicate)
            } else {
                Err(conflict("tool_result", "Changed tool-result replay"))
            };
        }
        self.receipts.insert(key.clone(), digest);
        self.insertion_order.push_back(key);
        if self.insertion_order.len() > TOOL_RECEIPTS {
            if let Some(expired) = self.insertion_order.pop_front() {
                self.receipts.remove(&expired);
            }
        }
        Ok(Admission::New)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids() -> (ConversationId, SendId) {
        (
            ConversationId::parse("conv_A").unwrap(),
            SendId::parse("send-1").unwrap(),
        )
    }

    fn prepared_core() -> (RootCore, ConversationId, SendId) {
        let (conversation, send) = ids();
        let mut core = RootCore::new();
        core.register_owner(conversation.clone());
        assert_eq!(
            core.admit_prepared_send(conversation.clone(), send.clone(), "{\"model\":1}"),
            Ok(Admission::New)
        );
        (core, conversation, send)
    }

    #[test]
    fn duplicate_and_conflict_with_active_send_and_other_conversation() {
        let (mut core, conversation, send) = prepared_core();
        assert_eq!(
            core.admit_prepared_send(conversation.clone(), send.clone(), "{\"model\":1}"),
            Ok(Admission::Duplicate)
        );
        assert_eq!(
            core.admit_prepared_send(conversation.clone(), send.clone(), "{\"model\":2}")
                .unwrap_err()
                .r#type,
            "conflict"
        );
        assert_eq!(
            core.admit_prepared_send(
                conversation.clone(),
                SendId::parse("send-2").unwrap(),
                "{\"model\":1}"
            )
            .unwrap_err()
            .r#type,
            "conflict"
        );
        let other = ConversationId::parse("conv_B").unwrap();
        core.register_owner(other.clone());
        assert_eq!(
            core.admit_prepared_send(other.clone(), send, "{\"model\":1}"),
            Ok(Admission::New)
        );
        assert_eq!(core.active_send(&conversation).unwrap().as_str(), "send-1");
        assert!(core.active_send(&other).is_some());
    }

    #[test]
    fn response_and_provider_eof_cannot_fake_native_closure() {
        let (mut core, conversation, send) = prepared_core();
        core.native_runtime_started(&conversation, &send, 15)
            .unwrap();
        core.observe_model_response(&conversation, &send).unwrap();
        core.confirm_bridge_finished(&conversation, &send).unwrap();
        assert!(core
            .confirm_native_session_closed(&conversation, &send)
            .is_err());
        assert!(core
            .native_eof(&conversation, &send, 100, 101, None)
            .is_err());
        assert!(core.finish_completed(&conversation, &send).is_err());
        assert!(core
            .finish_failed(
                &conversation,
                &send,
                HHError::root("native", "system_error", "lost child"),
            )
            .is_err());
        assert_eq!(core.active_send(&conversation), Some(&send));
        assert!(core
            .admit_prepared_send(conversation.clone(), SendId::parse("other").unwrap(), "{}")
            .is_err());
    }

    #[test]
    fn success_requires_real_closure_drained_events_checkpoint_flush_and_seal() {
        let (mut core, conversation, send) = prepared_core();
        core.native_runtime_started(&conversation, &send, 42)
            .unwrap();
        core.observe_model_response(&conversation, &send).unwrap();
        core.confirm_bridge_finished(&conversation, &send).unwrap();
        core.native_runtime_closed(&conversation, &send, 42)
            .unwrap();
        core.confirm_native_session_closed(&conversation, &send)
            .unwrap();
        assert!(core
            .native_eof(&conversation, &send, 100, 200, Some(150))
            .is_err());
        core.confirm_native_events_drained(&conversation, &send)
            .unwrap();
        assert_eq!(
            core.native_eof(&conversation, &send, 100, 200, Some(150))
                .unwrap()
                .first_ai_row_at_ms,
            Some(150)
        );
        assert!(core.finish_completed(&conversation, &send).is_err());
        assert!(core.checkpoint_succeeded(&conversation, &send).is_err());
        core.mark_handoff_ready(&conversation, &send).unwrap();
        core.checkpoint_succeeded(&conversation, &send).unwrap();
        core.flush_succeeded(&conversation, &send).unwrap();
        assert!(core.finish_completed(&conversation, &send).is_err());
        core.record_store_seal(&conversation, &send, "502").unwrap();
        let marker = core.finish_completed(&conversation, &send).unwrap();
        assert_eq!(marker.status, SendStatus::Completed);
        assert_eq!(marker.through_position.as_deref(), Some("502"));
        assert_eq!(core.active_send(&conversation), None);
    }

    #[test]
    fn unconfirmed_native_fence_survives_every_failed_terminal_attempt() {
        let (mut core, conversation, send) = prepared_core();
        core.native_runtime_started(&conversation, &send, 55)
            .unwrap();
        core.confirm_bridge_finished(&conversation, &send).unwrap();
        let issue = HHError::root("native", "system_error", "shutdown failed");
        for _ in 0..3 {
            let error = core
                .finish_failed(&conversation, &send, issue.clone())
                .unwrap_err();
            assert_eq!(error.r#type, "unavailable");
            assert_eq!(core.active_send(&conversation), Some(&send));
        }
    }

    #[test]
    fn os_exit_authorizes_only_persisted_failure_and_new_send() {
        let (mut core, conversation, send) = prepared_core();
        let error = HHError::root("runtime_process", "process_error", "Native child exited");
        core.native_runtime_started(&conversation, &send, 42).unwrap();
        core.observe_model_response(&conversation, &send).unwrap();
        assert!(core.confirm_native_process_exited(&conversation, &send, 43).is_err());
        core.confirm_native_process_exited(&conversation, &send, 42).unwrap();
        assert!(core.confirm_native_session_closed(&conversation, &send).is_err());
        assert!(core.finish_failed(&conversation, &send, error.clone()).is_err());
        core.confirm_bridge_finished(&conversation, &send).unwrap();
        assert!(core.checkpoint_succeeded(&conversation, &send).is_err());
        core.confirm_native_events_drained(&conversation, &send).unwrap();
        assert!(core.native_eof(&conversation, &send, 1, 2, None).is_err());
        core.checkpoint_succeeded(&conversation, &send).unwrap();
        assert!(core.finish_failed(&conversation, &send, error.clone()).is_err());
        core.flush_succeeded(&conversation, &send).unwrap();
        assert!(core.record_store_seal(&conversation, &send, "12").is_err());
        assert!(core.finish_completed(&conversation, &send).is_err());
        let marker = core.finish_failed(&conversation, &send, error.clone()).unwrap();
        assert_eq!(marker.error, Some(error));
        assert_eq!(marker.status, SendStatus::Failed);
        assert!(marker.through_position.is_none());
        assert_eq!(core.admit_prepared_send(conversation, SendId::parse("send-next").unwrap(), "{}"), Ok(Admission::New));
    }

    #[test]
    fn native_closure_then_failed_sqlite_seal_allows_failed_terminal_without_receipt() {
        let (mut core, conversation, send) = prepared_core();
        core.native_runtime_started(&conversation, &send, 5)
            .unwrap();
        core.native_runtime_closed(&conversation, &send, 5).unwrap();
        core.confirm_native_session_closed(&conversation, &send)
            .unwrap();
        core.confirm_bridge_finished(&conversation, &send).unwrap();
        core.observe_model_response(&conversation, &send).unwrap();
        core.confirm_native_events_drained(&conversation, &send)
            .unwrap();
        core.native_eof(&conversation, &send, 100, 200, None)
            .unwrap();
        core.mark_handoff_ready(&conversation, &send).unwrap();
        core.checkpoint_succeeded(&conversation, &send).unwrap();
        core.flush_succeeded(&conversation, &send).unwrap();
        let issue = HHError::root("store", "seal_send", "transaction failed");
        let marker = core
            .finish_failed(&conversation, &send, issue.clone())
            .unwrap();
        assert_eq!(marker.status, SendStatus::Failed);
        assert_eq!(marker.error, Some(issue));
        assert_eq!(marker.through_position, None);
        assert!(core.active_send(&conversation).is_none());
    }

    #[test]
    fn failure_before_native_allocation_is_authorized_without_eof() {
        let (mut core, conversation, send) = prepared_core();
        core.confirm_pre_native_failure(&conversation, &send)
            .unwrap();
        core.confirm_bridge_finished(&conversation, &send).unwrap();
        assert!(core.native_eof(&conversation, &send, 0, 1, None).is_err());
        let marker = core
            .finish_failed(
                &conversation,
                &send,
                HHError::root("send", "validation_error", "preflight failed"),
            )
            .unwrap();
        assert_eq!(marker.status, SendStatus::Failed);
        assert!(marker.through_position.is_none());
    }

    #[test]
    fn deletion_and_shutdown_fences() {
        let (mut core, conversation, send) = prepared_core();
        assert!(core.begin_delete(&conversation).is_err());
        core.confirm_pre_native_failure(&conversation, &send)
            .unwrap();
        core.confirm_bridge_finished(&conversation, &send).unwrap();
        core.finish_failed(&conversation, &send, HHError::root("run", "error", "fail"))
            .unwrap();
        core.begin_delete(&conversation).unwrap();
        assert!(core
            .admit_prepared_send(conversation.clone(), send.clone(), "{}")
            .is_err());
        core.abandon_delete(&conversation);
        core.begin_shutdown();
        assert!(core.is_closing());
        assert!(core.admit_prepared_send(conversation, send, "{}").is_err());
    }

    #[test]
    fn bounded_send_receipts_fifo_eviction() {
        let mut core = RootCore::new();
        for number in 0..=SEND_RECEIPTS {
            let conversation = ConversationId::parse(&format!("c{number}")).unwrap();
            let send = SendId::parse("s").unwrap();
            core.register_owner(conversation.clone());
            core.admit_prepared_send(conversation.clone(), send.clone(), "{}")
                .unwrap();
            core.confirm_pre_native_failure(&conversation, &send)
                .unwrap();
            core.confirm_bridge_finished(&conversation, &send).unwrap();
            core.finish_failed(
                &conversation,
                &send,
                HHError::root("send", "error", "failed"),
            )
            .unwrap();
        }
        assert_eq!(core.send_receipt_count(), SEND_RECEIPTS);
        assert_eq!(
            core.admit_prepared_send(
                ConversationId::parse("c0").unwrap(),
                SendId::parse("s").unwrap(),
                "{\"other\":1}"
            ),
            Ok(Admission::New)
        );
    }

    #[test]
    fn bounded_validated_tool_receipts_and_changed_replay() {
        let mut cache = ToolReceiptCache::new();
        let (conversation, send) = ids();
        assert_eq!(
            cache.record_validated(conversation.clone(), send.clone(), "request-1", "{\"v\":1}"),
            Ok(Admission::New)
        );
        assert_eq!(
            cache.record_validated(conversation.clone(), send.clone(), "request-1", "{\"v\":1}"),
            Ok(Admission::Duplicate)
        );
        assert_eq!(
            cache
                .record_validated(conversation.clone(), send.clone(), "request-1", "{\"v\":2}")
                .unwrap_err()
                .r#type,
            "conflict"
        );
        for n in 2..=TOOL_RECEIPTS {
            cache
                .record_validated(
                    conversation.clone(),
                    send.clone(),
                    &format!("request-{n}"),
                    "{}",
                )
                .unwrap();
        }
        assert_eq!(cache.len(), TOOL_RECEIPTS);
        cache
            .record_validated(conversation.clone(), send.clone(), "request-new", "{}")
            .unwrap();
        assert_eq!(cache.len(), TOOL_RECEIPTS);
        assert_eq!(
            cache.record_validated(conversation, send, "request-1", "{\"v\":2}"),
            Ok(Admission::New)
        );
    }
}
