//! Sequential Native request owner. No implicit approval, retry or Send seal.
//! An ambiguous command outcome poisons this lane; recovery belongs to its owner.
use crate::{
    native_event_pipeline::NativeEventPipeline,
    native_runtime::{NativeCommandResult, NativeRuntime},
    native_session::{uint64_value, NativeEvent, SessionCommand},
    HHError,
};
use serde_json::Value;
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RequestPhase {
    Unregistered,
    Request,
    Declared,
    Streaming(u64),
    RetryAvailable(u64),
    Finished,
    Closed,
    Uncertain,
}

#[derive(Debug, Clone)]
pub struct RequestStatus {
    pub turn_id: u64,
    pub model_finished: bool,
    pub tools_seen: u64,
    pub tools_completed: u64,
    pub raw: Value,
}

fn failure(message: &str) -> HHError {
    HHError::root("request_lifecycle", "protocol_error", message)
}

impl RequestStatus {
    pub fn parse(value: Value) -> Result<Self, HHError> {
        let uint = |k: &str| {
            uint64_value(&value[k]).ok_or_else(|| failure("Invalid request status integer"))
        };
        let ready = |v: &Value| {
            v.is_object() && uint64_value(&v["tool_index"]).is_some() && v["ready"].is_boolean()
        };
        if !value.is_object()
            || value.get("next_tool").is_none()
            || !(value["next_tool"].is_null() || ready(&value["next_tool"]))
            || value.get("ready_tools").is_some_and(|v| {
                !v.as_array().is_some_and(|a| {
                    a.iter()
                        .all(|item| ready(item) && item["tool_call"].is_object())
                })
            })
        {
            return Err(failure("Invalid Native request status tool fields"));
        }
        let turn_id = uint("turn_id")?;
        let tools_seen = uint("tools_seen")?;
        let tools_completed = uint("tools_completed")?;
        if turn_id == 0 || tools_completed > tools_seen {
            return Err(failure("Invalid Native request turn or tool counts"));
        }
        Ok(Self {
            turn_id,
            tools_seen,
            tools_completed,
            model_finished: value["model_finished"]
                .as_bool()
                .ok_or_else(|| failure("Missing model_finished"))?,
            raw: value,
        })
    }
    pub fn can_complete(&self) -> bool {
        self.model_finished && self.tools_seen == self.tools_completed
    }
}

pub struct RequestLifecycle<'a> {
    runtime: &'a mut NativeRuntime,
    pipeline: &'a mut NativeEventPipeline,
    phase: RequestPhase,
    last_status: Option<RequestStatus>,
    deadline: Duration,
    retry_origin: Option<u64>,
    retries: u8,
    retry_maximum: Option<u8>,
    status_activity: bool,
    failed_command_id: Option<u64>,
}

// Match the TypeScript Session event-driven wakeup contract. Provider
// tokens and command acknowledgements cannot trigger a status query.
fn status_activity(event: &NativeEvent) -> bool {
    event.source == "sessions_v2"
        && matches!(
            event.event_type.as_str(),
            "tool_ready"
                | "request_finished"
                | "request_failed"
                | "cancel_finished"
                | "cancel_failed"
                | "session_paused"
                | "session_resumed"
        )
}

impl<'a> RequestLifecycle<'a> {
    pub fn new(
        runtime: &'a mut NativeRuntime,
        pipeline: &'a mut NativeEventPipeline,
        deadline: Duration,
    ) -> Self {
        Self {
            runtime,
            pipeline,
            phase: RequestPhase::Unregistered,
            last_status: None,
            deadline,
            retry_origin: None,
            retries: 0,
            retry_maximum: None,
            status_activity: false,
            failed_command_id: None,
        }
    }
    pub fn phase(&self) -> RequestPhase {
        self.phase
    }
    pub(crate) fn failed_command_id(&self) -> Option<u64> {
        self.failed_command_id
    }
    pub(crate) fn cancellation_confirmed(&self) -> bool {
        self.runtime.cancellation_confirmed()
    }
    pub(crate) fn cancel_command_id(&self) -> Option<u64> {
        self.runtime.cancel_command_id()
    }
    pub(crate) fn registration_rejected(&self) -> bool {
        self.runtime.registration_rejected()
    }
    pub(crate) fn confirmed_exit_error(&self) -> Result<Option<HHError>, HHError> {
        self.runtime.confirmed_exit_error()
    }
    pub fn pause_state(&self) -> crate::session_control::PauseState {
        self.runtime.pause_state()
    }
    pub(crate) fn has_status_activity(&self) -> bool {
        self.status_activity
    }
    pub(crate) fn clear_status_activity(&mut self) {
        self.status_activity = false;
    }
    fn require(&self, phase: RequestPhase) -> Result<(), HHError> {
        if self.phase == phase {
            Ok(())
        } else {
            Err(failure("Native request phase does not permit this command"))
        }
    }
    async fn execute(
        &mut self,
        make: impl FnOnce(u64) -> SessionCommand,
    ) -> Result<NativeCommandResult, HHError> {
        let id = self.runtime.next_command_id()?;
        self.failed_command_id = None;
        let command = make(id);
        self.phase = RequestPhase::Uncertain;
        let pipeline = &mut self.pipeline;
        let activity = &mut self.status_activity;
        let result = self
            .runtime
            .execute_command_with_pump(&command, self.deadline, |event| {
                pipeline.pump_active();
                if let Some(event) = event {
                    pipeline.ingest(event)?;
                    *activity |= status_activity(event);
                }
                Ok(())
            })
            .await;
        if result.is_err() && self.runtime.last_dispatched_command_id() == id
            && (matches!(command, SessionCommand::CancelSession { .. }) || self.runtime.cancel_command_id() != Some(id)) {
            self.failed_command_id = Some(id);
        }
        // The event sink has already transferred ownership. Keep SQLite
        // errors separate from rejected EventPort frames.
        pipeline.pump_active();
        if self.runtime.cancellation_confirmed() {
            self.phase = RequestPhase::Closed;
            self.last_status = None;
        }
        result
    }
    pub async fn register(&mut self, config: Value) -> Result<NativeCommandResult, HHError> {
        self.require(RequestPhase::Unregistered)?;
        let result = match self.execute(|command_id| SessionCommand::RegisterSession { command_id, config }).await {
            Ok(receipt) => receipt,
            Err(error) => {
                if self.runtime.registration_rejected() {
                    self.phase = RequestPhase::Closed;
                }
                return Err(error);
            }
        };
        if result.state != "request" || result.result["state"] != "request" {
            return Err(failure("Invalid RegisterSession response"));
        }
        self.phase = RequestPhase::Request;
        Ok(result)
    }
    pub async fn declare(&mut self) -> Result<NativeCommandResult, HHError> {
        self.require(RequestPhase::Request)?;
        let result = self
            .execute(|command_id| SessionCommand::DeclareRequest { command_id })
            .await?;
        let value = &result.result;
        if result.state != "request"
            || !value["compact"].is_boolean()
            || uint64_value(&value["context_usage"]).is_none()
            || uint64_value(&value["context_limit"]).is_none()
            || !value["model"].is_string()
            || !value["provider"].is_string()
        {
            return Err(failure("Invalid DeclareRequest response"));
        }
        self.phase = RequestPhase::Declared;
        Ok(result)
    }
    pub async fn start(&mut self) -> Result<u64, HHError> {
        self.require(RequestPhase::Declared)?;
        let result = self
            .execute(|command_id| SessionCommand::StartRequest { command_id })
            .await?;
        let turn = uint64_value(&result.result["turn_id"])
            .filter(|id| *id > 0)
            .ok_or_else(|| failure("Invalid StartRequest turn ID"))?;
        if result.state != "streaming" {
            return Err(failure("StartRequest did not enter streaming"));
        }
        self.phase = RequestPhase::Streaming(turn);
        self.last_status = None;
        self.retry_origin = Some(turn);
        self.retries = 0;
        self.retry_maximum = None;
        Ok(turn)
    }
    pub async fn status(&mut self) -> Result<RequestStatus, HHError> {
        let RequestPhase::Streaming(turn) = self.phase else {
            return Err(failure("RequestStatus requires a streaming turn"));
        };
        let result = match self
            .execute(|command_id| SessionCommand::RequestStatus { command_id })
            .await
        {
            Ok(r) => r,
            Err(e) => {
                self.last_status = None;
                if self.phase != RequestPhase::Closed && retry_proof(&e, turn) {
                    self.phase = RequestPhase::RetryAvailable(turn);
                }
                return Err(e);
            }
        };
        let status = RequestStatus::parse(result.result)?;
        if result.state != "streaming" || status.turn_id != turn {
            return Err(failure("RequestStatus does not match active turn"));
        }
        self.phase = RequestPhase::Streaming(turn);
        self.last_status = Some(status.clone());
        Ok(status)
    }

    pub(crate) fn record_retry_waiting(&mut self, maximum: u8, upcoming: u8, at: u64, deadline: u64, original: &HHError) -> Result<(), HHError> {
        let RequestPhase::RetryAvailable(failed) = self.phase else { return Err(failure("Retry waiting requires Native proof")); };
        let origin = self.retry_origin.ok_or_else(|| failure("Missing retry origin"))?;
        if upcoming != self.retries + 1 || maximum > 5 || upcoming > maximum || deadline < at {
            return Err(failure("Invalid retry waiting policy"));
        }
        let error: Value = serde_json::from_str(&original.to_json()).map_err(|_| failure("Invalid Native error"))?;
        self.pipeline.ingest_runtime(serde_json::json!({"kind":"event","sequence":at,"timestamp_ms":at,"source":"chat_workspace","level":2,"type":"retry_waiting",
            "references":[],"data":{"upcoming_attempt":upcoming,"maximum":maximum,"failed_turn_id":failed.to_string(),"origin_turn_id":origin.to_string(),"wait_until_ms":deadline,"error":error}}))
    }

    /// The caller supplies policy/backoff; Native alone determines whether
    /// the prior request is eligible for a retry before model output.
    pub async fn retry(&mut self, maximum: u8) -> Result<u64, HHError> {
        let RequestPhase::RetryAvailable(failed_turn_id) = self.phase else {
            return Err(failure(
                "Retry requires Native request_retry_available proof",
            ));
        };
        let origin_turn_id = self
            .retry_origin
            .ok_or_else(|| failure("Missing retry origin"))?;
        if maximum == 0 || maximum > 5 || self.retry_maximum.is_some_and(|prior| prior != maximum) {
            return Err(failure("Invalid or changed Native retry maximum"));
        }
        let attempt = self
            .retries
            .checked_add(1)
            .filter(|n| *n <= maximum)
            .ok_or_else(|| failure("Retry policy exhausted"))?;
        let result = self
            .execute(|command_id| SessionCommand::RetryRequest {
                command_id,
                failed_turn_id,
                origin_turn_id,
                attempt,
                maximum,
            })
            .await?;
        let turn = uint64_value(&result.result["turn_id"])
            .filter(|n| *n > failed_turn_id && *n != origin_turn_id)
            .ok_or_else(|| failure("Native retry did not allocate a new turn"))?;
        if result.state != "streaming" {
            return Err(failure("Native retry did not enter streaming"));
        }
        self.phase = RequestPhase::Streaming(turn);
        self.retries = attempt;
        self.retry_maximum = Some(maximum);
        self.last_status = None;
        Ok(turn)
    }

    /// The caller is the trusted Session coordinator, not the model. Match
    /// the exact call in the latest Native status before issuing opcode 11.
    pub async fn approve_tool(
        &mut self,
        tool_index: u64,
        expected_call: &Value,
    ) -> Result<RequestStatus, HHError> {
        let RequestPhase::Streaming(turn_id) = self.phase else {
            return Err(failure("Tool approval requires a streaming turn"));
        };
        let status = self
            .last_status
            .as_ref()
            .ok_or_else(|| failure("Missing Native status before approval"))?;
        let next = &status.raw["next_tool"];
        if next["ready"] != true
            || uint64_value(&next["tool_index"]) != Some(tool_index)
            || &next["tool_call"] != expected_call
            || !expected_call.is_object()
        {
            return Err(failure(
                "Tool approval does not match the next ready Native call",
            ));
        }
        let result = self
            .execute(|command_id| SessionCommand::ApproveTool {
                command_id,
                turn_id,
                tool_index,
            })
            .await?;
        self.accept_tool_status(turn_id, result)
    }

    /// Native opcode 19 only for a contiguous prefix of ordinary ready tools.
    pub(crate) async fn stage_external_result(
        &mut self,
        index: u64,
        call: &Value,
        result: Value,
    ) -> Result<(), HHError> {
        let RequestPhase::Streaming(turn_id) = self.phase else {
            return Err(failure("External result requires streaming"));
        };
        let status = self
            .last_status
            .as_ref()
            .ok_or_else(|| failure("Missing ready Native status"))?;
        let next = &status.raw["next_tool"];
        if next["ready"] != true
            || uint64_value(&next["tool_index"]) != Some(index)
            || &next["tool_call"] != call
        {
            return Err(failure("External result does not match ready call"));
        }
        let tool_call_id = call["id"]
            .as_str()
            .ok_or_else(|| failure("Missing call ID"))?
            .to_owned();
        let tool_name = call["function"]["name"]
            .as_str()
            .ok_or_else(|| failure("Missing tool name"))?
            .to_owned();
        let receipt = self
            .execute(|command_id| SessionCommand::ExternalToolResult {
                command_id,
                turn_id,
                tool_index: index,
                tool_call_id,
                tool_name,
                result,
            })
            .await?;
        if receipt.state != "streaming" {
            return Err(failure("External result changed Native turn state"));
        }
        self.phase = RequestPhase::Streaming(turn_id);
        Ok(())
    }

    /// Native opcode 19 only for a contiguous prefix of ordinary ready tools.
    /// Special permission/management tools must remain on the single lane.
    pub async fn approve_tools(
        &mut self,
        calls: &[(u64, Value)],
    ) -> Result<RequestStatus, HHError> {
        let RequestPhase::Streaming(turn_id) = self.phase else {
            return Err(failure("Batch tool approval requires a streaming turn"));
        };
        let status = self
            .last_status
            .as_ref()
            .ok_or_else(|| failure("Missing Native status before approval"))?;
        let ready = status.raw["ready_tools"]
            .as_array()
            .ok_or_else(|| failure("Missing Native ready tools"))?;
        if !status.model_finished
            || calls.len() < 2
            || calls.len() > 64
            || calls.len() > ready.len()
            || !calls.iter().zip(ready).all(|((index, call), entry)| {
                entry["ready"] == true
                    && uint64_value(&entry["tool_index"]) == Some(*index)
                    && &entry["tool_call"] == call
                    && ordinary_tool(call)
            })
            || !calls
                .windows(2)
                .all(|w| w[0].0.checked_add(1) == Some(w[1].0))
        {
            return Err(failure(
                "Batch approval is not an ordinary contiguous Native ready prefix",
            ));
        }
        let tool_indices = calls.iter().map(|(i, _)| *i).collect();
        let result = self
            .execute(|command_id| SessionCommand::ApproveTools {
                command_id,
                turn_id,
                tool_indices,
            })
            .await?;
        self.accept_tool_status(turn_id, result)
    }

    fn accept_tool_status(
        &mut self,
        turn: u64,
        result: NativeCommandResult,
    ) -> Result<RequestStatus, HHError> {
        let status = RequestStatus::parse(result.result)?;
        if result.state != "streaming" || status.turn_id != turn {
            return Err(failure("Tool approval result changed active Native turn"));
        }
        self.phase = RequestPhase::Streaming(turn);
        self.last_status = Some(status.clone());
        Ok(status)
    }

    /// Sequential cancellation. Concurrent interrupt during a blocked command
    /// requires the independent command owner, which is not supplied here.
    pub async fn cancel(&mut self) -> Result<NativeCommandResult, HHError> {
        if !matches!(
            self.phase,
            RequestPhase::Request
                | RequestPhase::Declared
                | RequestPhase::Streaming(_)
                | RequestPhase::RetryAvailable(_)
        ) {
            return Err(failure(
                "CancelSession requires a known registered active Session",
            ));
        }
        let result = self
            .execute(|command_id| SessionCommand::CancelSession { command_id })
            .await?;
        if result.state != "closed" || result.result["cancel_requested"] != true {
            return Err(failure("Invalid Native cancellation receipt"));
        }
        self.phase = RequestPhase::Closed;
        self.last_status = None;
        Ok(result)
    }
    /// Keep consuming EventPort frames and servicing controls while idle.
    pub async fn receive(&mut self, timeout: Duration) -> Result<usize, HHError> {
        self.failed_command_id = None;
        let pipeline = &mut self.pipeline;
        let activity = &mut self.status_activity;
        let mut fatal = None;
        let result = self
            .runtime
            .receive_into(timeout, |event| {
                pipeline.ingest(event)?;
                *activity |= status_activity(event);
                if matches!(event.kind.as_str(), "runtime_failed" | "protocol_error") {
                    fatal = Some(
                        event
                            .error
                            .clone()
                            .unwrap_or_else(|| failure("Fatal Native event omitted error")),
                    );
                }
                Ok(())
            })
            .await;
        pipeline.pump_active();
        if self.runtime.cancellation_confirmed() {
            self.phase = RequestPhase::Closed;
            self.last_status = None;
        }
        if let Some(error) = fatal {
            return Err(error);
        }
        result
    }
    pub async fn await_cancel(&mut self) -> Result<(), HHError> {
        let pipeline = &mut self.pipeline;
        self.runtime
            .await_cancel_with_events(self.deadline, |event| pipeline.ingest(event))
            .await?;
        self.phase = RequestPhase::Closed;
        self.last_status = None;
        Ok(())
    }
    /// A coordinator error must not release the lease until Native itself
    /// has settled. Even a failed ordinary command can leave a registered
    /// Session which needs a real cancellation.
    pub(crate) async fn drain_exited(&mut self) -> Result<Option<HHError>, HHError> {
        let Some(exit) = self.runtime.confirmed_exit_error()? else { return Ok(None); };
        let pipeline = &mut self.pipeline;
        self.runtime.drain_after_process_exit(|event| pipeline.ingest(event)).await?;
        Ok(Some(exit))
    }
    pub async fn settle_failure(&mut self) -> Result<(), HHError> {
        if self.phase == RequestPhase::Closed {
            return Ok(());
        }
        if self.runtime.cancellation_pending() {
            return self.await_cancel().await;
        }
        if !self.runtime.can_cancel() {
            return Err(failure("Native closure remains uncertain"));
        }
        let receipt = self
            .execute(|command_id| SessionCommand::CancelSession { command_id })
            .await?;
        if receipt.state != "closed" || !self.runtime.cancellation_confirmed() {
            return Err(failure("Native cancellation unconfirmed"));
        }
        self.phase = RequestPhase::Closed;
        Ok(())
    }
    /// Explicit live persistence boundary, not request completion.
    pub fn flush_active(&mut self) -> Result<crate::event_store::CommitCount, HHError> {
        self.pipeline.flush_active()
    }
    pub async fn complete(&mut self) -> Result<NativeCommandResult, HHError> {
        let RequestPhase::Streaming(turn_id) = self.phase else {
            return Err(failure("CompleteRequest requires a streaming turn"));
        };
        if !self
            .last_status
            .as_ref()
            .is_some_and(|s| s.turn_id == turn_id && s.can_complete())
        {
            return Err(failure(
                "Request has no completed model and tool status proof",
            ));
        }
        let result = self
            .execute(|command_id| SessionCommand::CompleteRequest {
                command_id,
                turn_id,
            })
            .await?;
        if !result.result.as_object().is_some_and(|m| m.is_empty()) {
            return Err(failure("Invalid CompleteRequest result"));
        }
        self.phase = match result.state.as_str() {
            "request" => RequestPhase::Request,
            "finished" => RequestPhase::Finished,
            _ => return Err(failure("Invalid CompleteRequest state")),
        };
        self.last_status = None;
        Ok(result)
    }
    /// Returns the real close receipt, not process-exit or Send-finalization proof.
    pub async fn close(&mut self) -> Result<NativeCommandResult, HHError> {
        if !matches!(
            self.phase,
            RequestPhase::Request | RequestPhase::Declared | RequestPhase::Finished
        ) {
            return Err(failure("CloseSession requires an eligible known phase"));
        }
        let result = self
            .execute(|command_id| SessionCommand::CloseSession { command_id })
            .await?;
        if result.state != "closed" || !result.result["history"].is_array() {
            return Err(failure("Invalid CloseSession receipt"));
        }
        self.phase = RequestPhase::Closed;
        Ok(result)
    }
}

fn retry_proof(error: &HHError, turn: u64) -> bool {
    if error.source == "sessions_v2"
        && error.operation == "request_status"
        && error.r#type == "request_retry_available"
        && !error.causes.is_empty()
    {
        if let Ok(v) = serde_json::from_str::<Value>(&error.to_json()) {
            if v["data"]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| uint64_value(&v["turn_id"]) == Some(turn)))
            {
                return true;
            }
        }
    }
    error.causes.iter().any(|cause| retry_proof(cause, turn))
}

pub(crate) fn ordinary_tool(call: &Value) -> bool {
    call["function"]["name"].as_str().is_some_and(|name| {
        !name.is_empty()
            && !name.starts_with("Computer")
            && !name.starts_with("Terminal")
            && !matches!(
                name,
                "ToolCatalog"
                    | "Execute"
                    | "TerminalRun"
                    | "RequestWorkspaceAccess"
                    | "ExtensionDeploy"
                    | "ExtensionList"
                    | "LoadTool"
                    | "LoadMcp"
                    | "ListMcp"
                    | "SendMessage"
                    | "ListConversations"
            )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn status_requires_exact_native_coordinates_and_completion() {
        let mut value = json!({"turn_id":{"$hh_type":"bigint","value":"18446744073709551615"},"model_finished":true,"tools_seen":2,"tools_completed":1,"next_tool":null});
        let status = RequestStatus::parse(value.clone()).unwrap();
        assert_eq!(status.turn_id, u64::MAX);
        assert!(!status.can_complete());
        value["tools_completed"] = json!(2);
        assert!(RequestStatus::parse(value.clone()).unwrap().can_complete());
        value["tools_completed"] = json!(3);
        assert!(RequestStatus::parse(value).is_err());
    }

    #[test]
    fn retry_requires_native_status_proof_for_this_turn() {
        use crate::JsonValue;
        let mut e = HHError::new(
            "sessions_v2",
            "request_status",
            "request_retry_available",
            "unconfirmed provider request",
        );
        e.data
            .push(JsonValue::Object(std::collections::BTreeMap::from([(
                "turn_id".to_owned(),
                JsonValue::unsigned(3),
            )])));
        assert!(!retry_proof(&e, 3));
        e.causes.push(HHError::new(
            "provider",
            "request",
            "system_error",
            "connection reset",
        ));
        assert!(retry_proof(&e, 3));
        assert!(!retry_proof(&e, 4));
        let mut exhausted = e.clone();
        exhausted.r#type = "request_retry_exhausted".into();
        assert!(!retry_proof(&exhausted, 3));
        let mut wrapped =
            HHError::root("request_status", "dependency_error", "native status failed");
        wrapped.causes.push(e);
        assert!(retry_proof(&wrapped, 3));
    }
}
