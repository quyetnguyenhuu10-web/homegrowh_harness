//! Composed Root operation owner. Chat already owns the executor lease
//! before /v1/send. SSE carries the original Native tool requests back to it.
//! Special Host operations without a registered owner fail closed.
use crate::{
    catalog::{Catalog, CatalogOperations, Conversation},
    error::HHError,
    event_store::{ConversationEventStore, HistorySelector},
    http::{Route, ValidatedJson},
    journal::SessionJournal,
    native_event_pipeline::NativeEventPipeline,
    native_registration::{PreparedModel, ProtocolRegistry},
    native_session::uint64_value,
    protocol::load_database_projection,
    recovery::commit_recovered_journal,
    request_lifecycle::{ordinary_tool, RequestLifecycle, RequestPhase},
    resident_pool::ResidentPool,
    send::{Admission, RootCore, SendStatus, TerminalMarker},
    session_control::{NativeControlHandle, PauseState},
    staging::SessionBatchStager,
    static_config::RootConfig,
    tool_broker::{SendOwner, ToolBrokerRoutes},
    transport::{
        OperationFuture, ResourceFuture, ResourceReply, RootEventPublisher, RootOperations,
    },
    ConversationId, SendId,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{OwnedRwLockReadGuard, RwLock};
fn fault(op: &str, kind: &str, msg: &str) -> HHError {
    HHError::root(op, kind, msg)
}
fn poisoned() -> HHError {
    fault("coordinator", "state_error", "Root owner state poisoned")
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(9_007_199_254_740_991) as u64
}
fn err_value(e: &HHError) -> Value {
    serde_json::from_str(&e.to_json()).expect("HHError JSON")
}
fn required<'a>(v: &'a Value, k: &str) -> Result<&'a str, HHError> {
    v[k].as_str().ok_or_else(|| {
        fault(
            "send",
            "validation_error",
            "Missing or invalid request field",
        )
    })
}
fn cancel_origin(v: &Value) -> Result<(&str, Option<String>), HHError> {
    let invalid = || fault("control", "validation_error", "Invalid cancel reason or requestId");
    let reason = match v.get("reason") {
        None => "user",
        Some(value) => value.as_str().filter(|v| matches!(*v, "user" | "workspace_error")).ok_or_else(invalid)?,
    };
    let request_id = v.get("requestId").map(|value| value.as_str()
        .filter(|s| !s.is_empty() && s.len() <= 256 && !s.contains('\0'))
        .map(str::to_owned).ok_or_else(invalid)).transpose()?;
    Ok((reason, request_id))
}
fn publish(p: &RootEventPublisher, mut v: Value) -> Result<(), HHError> {
    crate::history::http_integers(&mut v);
    p.publish_json(&v.to_string()).map(|_| ())
}
fn terminal(p: &RootEventPublisher, marker: TerminalMarker, retract: bool, occurrence: Option<&str>) -> Result<(), HHError> {
    let mut v = json!({"kind":"send_finished","conversationId":marker.conversation_id.as_str(),"sendId":marker.send_id.as_str(),
        "status":if marker.status==SendStatus::Completed{"completed"}else{"failed"}});
    if let Some(e) = marker.error {
        v["error"] = err_value(&e);
    }
    if let Some(pos) = marker.through_position {
        v["throughPosition"] = json!(pos);
    }
    if retract && marker.status == SendStatus::Failed {
        v["retractUserMessage"] = json!(true);
    }
    if let Some(id) = occurrence {
        v["errorOccurrenceId"] = json!(id);
    }
    publish(p, v)
}
fn retry_budget(request: &Value, default: u8) -> Result<u8, HHError> {
    match request.get("maxRequestRetries") {
        None => Ok(default),
        Some(v) => v.as_u64().filter(|n| *n <= 5).map(|n| n as u8)
            .ok_or_else(|| fault("send", "validation_error", "maxRequestRetries must be an integer from 0 to 5")),
    }
}
fn retry_error<'a>(error: &'a HHError, kind: &str) -> Option<&'a HHError> {
    if error.source == "sessions_v2" && error.r#type == kind {
        Some(error)
    } else {
        error.causes.iter().find_map(|cause| retry_error(cause, kind))
    }
}
fn retry_terminal_error(
    conversation: &str, send: &str, retries: u8, maximum: u8,
    mut prior: Vec<HHError>, latest: HHError,
) -> HHError {
    let message = format!("{} — Thử lại thất bại sau {} lần thử lại.",
        prior.first().unwrap_or(&latest).message, retries);
    let mut error = HHError::new("desktop_session", "retry_request", "dependency_error", message);
    error.data.push(crate::JsonValue::Object(std::collections::BTreeMap::from([
        ("conversation_id".into(), crate::JsonValue::String(conversation.into())),
        ("send_id".into(), crate::JsonValue::String(send.into())),
        ("retries".into(), crate::JsonValue::unsigned(u64::from(retries))),
        ("maximum".into(), crate::JsonValue::unsigned(u64::from(maximum))),
    ])));
    prior.push(latest);
    error.causes = prior;
    error
}
#[cfg(test)]
mod registry_contract_tests {
    use super::*;
    #[test]
    fn cancel_origin_is_optional_and_rejects_invalid_values_before_latching() {
        assert_eq!(cancel_origin(&json!({})).unwrap(), ("user", None));
        assert_eq!(cancel_origin(&json!({"reason":"workspace_error","requestId":"actual-42"})).unwrap(),
            ("workspace_error", Some("actual-42".into())));
        for invalid in [json!({"reason":"unknown"}), json!({"reason":null}), json!({"requestId":""}),
            json!({"requestId":123}), json!({"requestId":"a\0b"}), json!({"requestId":"a".repeat(257)})] {
            assert_eq!(cancel_origin(&invalid).unwrap_err().r#type, "validation_error");
        }
    }
    #[test]
    fn send_retry_policy_is_bounded_and_overrides_only_when_present() {
        assert_eq!(retry_budget(&json!({}),3).unwrap(),3);
        for n in 0..=5 { assert_eq!(retry_budget(&json!({"maxRequestRetries":n}),0).unwrap(),n as u8); }
        for bad in [json!(-1),json!(6),json!(1.5),json!("2"),json!(true),Value::Null] {
            assert_eq!(retry_budget(&json!({"maxRequestRetries":bad}),2).unwrap_err().r#type,"validation_error");
        }
    }
    #[test]
    fn retry_exhaustion_preserves_first_provider_error_and_every_attempt() {
        let first = HHError::new("provider", "request", "http_error", "No capacity");
        let second = HHError::new("provider", "request", "system_error", "Connection reset");
        let mut available = HHError::new("sessions_v2", "request_status", "request_retry_available", "Retry available");
        available.causes.push(first.clone());
        let mut wrapper = HHError::root("request_status", "dependency_error", "Native status");
        wrapper.causes.push(available);
        let nested = retry_error(&wrapper, "request_retry_available").unwrap();
        assert_eq!(nested.causes.first(), Some(&first));
        let mut latest = HHError::new("sessions_v2", "request_status", "request_retry_exhausted", "Retry exhausted");
        latest.causes.push(HHError::new("provider", "request", "http_error", "503"));
        let result = retry_terminal_error("owner", "send", 2, 2, vec![first.clone(), second.clone()], latest.clone());
        assert_eq!(result.source, "desktop_session");
        assert_eq!(result.operation, "retry_request");
        assert_eq!(result.r#type, "dependency_error");
        assert_eq!(result.message, "No capacity — Thử lại thất bại sau 2 lần thử lại.");
        assert_eq!(result.causes, vec![first, second, latest]);
        assert_eq!(err_value(&result)["data"], json!([{"conversation_id":"owner","send_id":"send","retries":2,"maximum":2}]));
        assert!(retry_error(&result, "request_retry_exhausted").is_some());
        assert!(retry_error(&result, "request_retry_available").is_none());
    }
    #[test]
    fn error_occurrences_keep_identity_and_nested_error_not_message_dedup() {
        let error=json!({"source":"provider","operation":"request","type":"system_error","message":"Tiếng Việt","data":[{"exact":"18446744073709551615"}],"causes":[{"source":"native","operation":"read","type":"system_error","message":"cause","data":[],"causes":[]}]});
        let mut event=json!({"source":"sessions_v2","type":"request_failed","sequence":1,"data":{"error":error}});
        assert_eq!(native_error_occurrence(&event),Some(("native:1".into(),error.clone())));
        event["sequence"]=json!(2);
        assert_eq!(native_error_occurrence(&event),Some(("native:2".into(),error.clone())));
        event["type"]=json!("tool_result");
        assert!(native_error_occurrence(&event).is_none());
        event["type"]=json!("retry_waiting");
        assert!(native_error_occurrence(&event).is_none());
    }
}
fn native_error_occurrence(event: &Value) -> Option<(String, Value)> {
    let error = &event["data"]["error"];
    if matches!(event["type"].as_str(), Some("tool_result" | "retry_waiting" | "retry_display_settled"))
        || !crate::native_session::is_hh_error(error) {
        return None;
    }
    let sequence = uint64_value(&event["sequence"])?;
    let id = event["data"]["occurrenceId"].as_str()
        .filter(|_| event["source"] == "root" && event["type"] == "send_error")
        .map(str::to_owned).unwrap_or_else(|| format!("native:{sequence}"));
    Some((id, error.clone()))
}
fn emit_error(p: &RootEventPublisher, conv: &ConversationId, send: &SendId, occurrence: &str, error: Value, event: Option<&Value>) -> Result<(), HHError> {
    let mut frame = json!({"kind":"send_error","conversationId":conv.as_str(),"sendId":send.as_str(),"occurrenceId":occurrence,"error":error});
    if let Some(event) = event {
        frame["event"] = event.clone();
    }
    publish(p, frame)
}
struct Run {
    send: SendId,
    control: Option<NativeControlHandle>,
    cancelled: Arc<AtomicBool>,
    trace: Arc<SendTrace>,
}
#[derive(Clone)]
struct CancelAttempt {
    id: String,
    trigger: String,
    operation: String,
    request_id: Option<String>,
}
struct TraceState {
    phase: &'static str,
    activity: &'static str,
    active_request_id: Option<String>,
    cancel: Option<CancelAttempt>,
    request_frame: Option<Value>,
    request_published: bool,
    settled: bool,
    confirmed: bool,
    failures: Vec<(&'static str, Option<u64>)>,
}
struct SendTrace {
    publisher: RootEventPublisher,
    conversation: ConversationId,
    send: SendId,
    state: Mutex<TraceState>,
}
impl SendTrace {
    fn new(publisher: RootEventPublisher, conversation: ConversationId, send: SendId) -> Self {
        Self { publisher, conversation, send, state: Mutex::new(TraceState {
            phase: "pre_native", activity: "preflight", active_request_id: None,
            cancel: None, request_frame: None, request_published: false, settled: false,
            confirmed: false, failures: Vec::new(),
        }) }
    }
    fn phase(&self, phase: &'static str) {
        if let Ok(mut state) = self.state.lock() { state.phase = phase; }
    }
    fn activity(&self, activity: &'static str, request_id: Option<String>) {
        if let Ok(mut state) = self.state.lock() {
            state.activity = activity;
            state.active_request_id = request_id;
        }
    }
    fn publish_request(&self, state: &mut TraceState) -> Result<(), HHError> {
        if !state.request_published {
            if let Some(frame) = &state.request_frame {
                publish(&self.publisher, frame.clone())?;
                state.request_published = true;
            }
        }
        Ok(())
    }
    fn frame(&self, state: &TraceState, kind: &str, trigger: &str, operation: &str) -> Value {
        let mut frame = json!({"kind":kind,"conversationId":self.conversation.as_str(),
            "sendId":self.send.as_str(),"occurrenceId":format!("root:{}",uuid::Uuid::new_v4()),
            "timestampMs":now(),"phase":state.phase,"trigger":trigger,"operation":operation});
        frame["activity"] = json!(state.activity);
        if let Some(cancel) = &state.cancel {
            frame["cancelId"] = json!(cancel.id);
            if let Some(id) = &cancel.request_id { frame["requestId"] = json!(id); }
        }
        if let Some(id) = &state.active_request_id { frame["activeRequestId"] = json!(id); }
        frame
    }
    fn request_cancel(&self, trigger: &str, operation: &str, request_id: Option<String>, error: Option<&HHError>) -> Result<bool, HHError> {
        let mut state = self.state.lock().map_err(|_| poisoned())?;
        if state.settled { return Ok(false); }
        if state.cancel.is_some() {
            self.publish_request(&mut state)?;
            return Ok(true);
        }
        let request_id = request_id.or_else(|| if trigger == "execution_failure" { state.active_request_id.clone() } else { None });
        state.cancel = Some(CancelAttempt { id: format!("root:{}", uuid::Uuid::new_v4()),
            trigger: trigger.into(), operation: operation.into(), request_id });
        let mut frame = self.frame(&state,"send_cancel_requested",trigger,operation);
        if let Some(e) = error { frame["error"] = err_value(e); }
        state.request_frame = Some(frame);
        self.publish_request(&mut state)?;
        Ok(true)
    }
    fn cancel_outcome(&self, proof: Option<&str>, command: Option<u64>, error: Option<&HHError>) -> Result<(), HHError> {
        self.cancel_outcome_at("settlement", proof, command, error)
    }
    fn cancel_outcome_at(&self, stage: &'static str, proof: Option<&str>, command: Option<u64>, error: Option<&HHError>) -> Result<(), HHError> {
        let mut state = self.state.lock().map_err(|_| poisoned())?;
        if state.cancel.is_none() || state.confirmed { return Ok(()); }
        if proof.is_none() && state.failures.contains(&(stage, command)) { return Ok(()); }
        self.publish_request(&mut state)?;
        let attempt = state.cancel.as_ref().expect("checked");
        let mut frame = self.frame(&state, if proof.is_some() {"send_cancel_confirmed"} else {"send_cancel_failed"},
            &attempt.trigger, &attempt.operation);
        if let Some(id) = command { frame["commandId"] = json!(id.to_string()); }
        if let Some(proof) = proof { frame["proof"] = json!(proof); }
        frame["stage"] = json!(stage);
        if let Some(e) = error { frame["error"] = err_value(e); }
        publish(&self.publisher, frame)?;
        if proof.is_some() { state.confirmed = true; } else { state.failures.push((stage, command)); }
        Ok(())
    }
    fn settled(&self) {
        if let Ok(mut state) = self.state.lock() { state.settled = true; }
    }
    fn abort_frame(&self, error: &HHError, command: Option<u64>) -> Result<Value, HHError> {
        let mut state = self.state.lock().map_err(|_| poisoned())?;
        self.publish_request(&mut state)?;
        let trigger = state.cancel.as_ref().map_or("execution_failure", |c| c.trigger.as_str());
        let mut frame = self.frame(&state, "send_aborted", trigger, &error.operation);
        frame["error"] = err_value(error);
        if let Some(id) = command { frame["commandId"] = json!(id.to_string()); }
        Ok(frame)
    }
}
#[derive(Default)]
struct State {
    core: RootCore,
    runs: HashMap<ConversationId, Run>,
}
struct Inner {
    config: RootConfig,
    retry_maximum: u8,
    registry: ProtocolRegistry,
    catalog: Arc<Catalog>,
    catalog_ops: CatalogOperations,
    pool: ResidentPool,
    tools: ToolBrokerRoutes,
    external_tools: crate::external_tool::ExternalToolRoutes,
    state: Mutex<State>,
    publisher: Mutex<Option<RootEventPublisher>>,
    closing: AtomicBool,
    lifecycle: Arc<RwLock<()>>,
    failures: Mutex<Vec<HHError>>,
}
#[derive(Clone)]
pub struct RootCoordinator(Arc<Inner>);
struct Job {
    owner: Conversation,
    conversation: ConversationId,
    send: SendId,
    text: String,
    images: Vec<crate::assets::ImageAttachment>,
    model: PreparedModel,
    retry_maximum: u8,
    external_tool_control: bool,
    errors: Arc<Mutex<Vec<(String, Value)>>>,
    publisher: RootEventPublisher,
    cancelled: Arc<AtomicBool>,
    trace: Arc<SendTrace>,
    abort_published: AtomicBool,
    process_exit_published: Arc<AtomicBool>,
}
// The observation belongs to this exact Send lease. Cancel the observer
// before releasing/dropping the resident so its later lifetime cannot be
// attributed to this Send.
struct SendProcessObserver(tokio::task::JoinHandle<()>);
impl Drop for SendProcessObserver {
    fn drop(&mut self) { self.0.abort(); }
}
fn emit_process_exit(trace: &SendTrace, published: &AtomicBool, error: &HHError) -> Result<(), HHError> {
    if published.swap(true, Ordering::AcqRel) { return Ok(()); }
    let value = err_value(error);
    let result = (|| {
        let state = trace.state.lock().map_err(|_| poisoned())?;
        let mut frame = trace.frame(&state,"native_process_exited","native_process_exit","runtime_process");
        frame["processId"] = value["data"][0]["processId"].clone();
        frame["exitCode"] = value["data"][0]["exitCode"].clone();
        frame["error"] = value;
        publish(&trace.publisher, frame)
    })();
    if result.is_err() { published.store(false, Ordering::Release); }
    result
}
#[derive(Default)]
struct Observed {
    responded: bool,
    first: Option<u64>,
    last: Option<u64>,
    ended: Option<u64>,
}
impl RootCoordinator {
    pub fn open(config: RootConfig) -> Result<Self, HHError> {
        Self::open_with_retries(config, 0)
    }
    pub fn open_with_retries(config: RootConfig, retry_maximum: u8) -> Result<Self, HHError> {
        if retry_maximum > 5 {
            return Err(fault(
                "config",
                "validation_error",
                "Request retries must be between 0 and 5",
            ));
        }
        let catalog = Arc::new(Catalog::open(
            &config.database_root,
            &config.catalog_db_path,
        )?);
        let registry = ProtocolRegistry::load(&config.protocol_path)?;
        let pool = ResidentPool::new(&config.native_executable, &config.runtime_path, 128)?;
        Ok(Self(Arc::new(Inner {
            config,
            retry_maximum,
            registry,
            catalog: catalog.clone(),
            catalog_ops: CatalogOperations::from_shared(catalog),
            pool,
            tools: ToolBrokerRoutes::new(),
            external_tools: Default::default(),
            state: Mutex::new(State::default()),
            publisher: Mutex::new(None),
            closing: AtomicBool::new(false),
            lifecycle: Arc::new(RwLock::new(())),
            failures: Mutex::new(Vec::new()),
        })))
    }
    fn record(&self, e: HHError) {
        eprintln!("{}", e.to_json());
        if let Ok(mut errors) = self.0.failures.lock() {
            if errors.len() < 128 {
                errors.push(e);
            }
        }
    }
    async fn admit(&self, input: ValidatedJson) -> Result<Value, HHError> {
        let guard = self.0.lifecycle.clone().read_owned().await;
        let v = &input.value;
        let r = &v["request"];
        if v.as_object().is_none_or(|m| m.len() != 2)
            || r.as_object().is_none_or(|m| {
                m.keys()
                    .any(|k| !matches!(k.as_str(), "conversationId" | "sendId" | "text" | "images" | "maxRequestRetries" | "externalToolControl"))
            })
        {
            return Err(fault(
                "send",
                "validation_error",
                "Expected Send request and prepared model",
            ));
        }
        let retry_maximum = retry_budget(r, self.0.retry_maximum)?;
        let external_tool_control = match r.get("externalToolControl") {
            None => false,
            Some(value) => value.as_bool().ok_or_else(|| fault("send", "validation_error", "externalToolControl must be boolean"))?,
        };
        let images = crate::assets::parse_send_images(r.get("images"))?;
        let conversation = ConversationId::parse(required(r, "conversationId")?)?;
        let send = SendId::parse(required(r, "sendId")?)?;
        let text = required(r, "text")?.to_owned();
        let owner = self.0.catalog.owner(conversation.as_str())?;
        crate::assets::check_send_images(&owner.directory, &images)?;
        let model = PreparedModel::from_chat(&v["model"], &self.0.registry, &self.0.config)?;
        let publisher = self
            .0
            .publisher
            .lock()
            .map_err(|_| poisoned())?
            .clone()
            .ok_or_else(poisoned)?;
        let cancelled = Arc::new(AtomicBool::new(false));
        let trace = Arc::new(SendTrace::new(publisher.clone(), conversation.clone(), send.clone()));
        {
            let mut state = self.0.state.lock().map_err(|_| poisoned())?;
            if self.0.closing.load(Ordering::Acquire) {
                return Err(fault("send", "unavailable", "Root is shutting down"));
            }
            state.core.register_owner(conversation.clone());
            match state.core.admit_prepared_send(
                conversation.clone(),
                send.clone(),
                &input.received_utf8,
            )? {
                Admission::Duplicate => return Ok(json!({"accepted":true,"sendId":send.as_str()})),
                Admission::New => {}
            }
            state.runs.insert(
                conversation.clone(),
                Run {
                    send: send.clone(),
                    control: None,
                    cancelled: cancelled.clone(),
                    trace: trace.clone(),
                },
            );
        }
        let this = self.clone();
        let accepted = json!({"accepted":true,"sendId":send.as_str()});
        tokio::spawn(async move {
            this.run(
                Job {
                    owner,
                    conversation,
                    send,
                    text,
                    images,
                    model,
                    retry_maximum,
                    external_tool_control,
                    errors: Arc::new(Mutex::new(Vec::new())),
                    publisher,
                    cancelled,
                    trace,
                    abort_published: AtomicBool::new(false),
                    process_exit_published: Arc::new(AtomicBool::new(false)),
                },
                guard,
            )
            .await;
        });
        Ok(accepted)
    }
    fn transition<T>(
        &self,
        f: impl FnOnce(&mut RootCore) -> Result<T, HHError>,
    ) -> Result<T, HHError> {
        f(&mut self.0.state.lock().map_err(|_| poisoned())?.core)
    }
    fn pre_native_failure(&self, j: &Job, e: HHError) -> Result<(), HHError> {
        j.trace.settled();
        if let Err(publish_error) = j.trace.cancel_outcome(Some("no_native_session"), None, None) { self.record(publish_error); }
        if let Err(publish_error) = self.publish_abort(j, &e, None) { self.record(publish_error); }
        self.finish(j, true, |c| {
            c.confirm_pre_native_failure(&j.conversation, &j.send)?;
            c.confirm_bridge_finished(&j.conversation, &j.send)?;
            c.finish_failed(&j.conversation, &j.send, e)
        })
    }
    // UI activity ends as soon as the owner abandons execution. This does
    // not confirm Session close, durable handoff or executor lease release.
    fn publish_abort(&self, j: &Job, error: &HHError, command: Option<u64>) -> Result<(), HHError> {
        fn process_error(e: &HHError) -> Option<&HHError> {
            if e.source == "native_session_runtime" && e.operation == "runtime_process" && e.r#type == "process_error" { Some(e) }
            else { e.causes.iter().find_map(process_error) }
        }
        if let Some(exit) = process_error(error) {
            emit_process_exit(&j.trace, &j.process_exit_published, exit)?;
        }
        if !j.abort_published.load(Ordering::Acquire) {
            publish(&j.publisher, j.trace.abort_frame(error, command)?)?;
            j.abort_published.store(true, Ordering::Release);
        }
        Ok(())
    }
    fn finish(
        &self,
        j: &Job,
        retract: bool,
        make: impl FnOnce(&mut RootCore) -> Result<TerminalMarker, HHError>,
    ) -> Result<(), HHError> {
        // Keep admission serialized until the terminal frame is enqueued.
        let mut state = self.0.state.lock().map_err(|_| poisoned())?;
        let marker = make(&mut state.core)?;
        let result = marker.error.as_ref().map(|e| self.error_occurrence(j, e)).transpose()
            .and_then(|occurrence| terminal(&j.publisher, marker, retract, occurrence.as_deref()));
        state.runs.remove(&j.conversation);
        result
    }
    fn error_occurrence(&self, j: &Job, error: &HHError) -> Result<String, HHError> {
        let value = err_value(error);
        let mut errors = j.errors.lock().map_err(|_| poisoned())?;
        if let Some((id, _)) = errors.iter().rev().find(|(_, e)| *e == value) {
            return Ok(id.clone());
        }
        // A combined terminal wrapper is not another Native occurrence.
        if let Some((id, _)) = errors.iter().rev().find(|(_, e)| value["causes"].as_array().is_some_and(|c| c.contains(e))) {
            return Ok(id.clone());
        }
        let id = format!("root:{}", uuid::Uuid::new_v4());
        emit_error(&j.publisher, &j.conversation, &j.send, &id, value.clone(), None)?;
        errors.push((id.clone(), value));
        Ok(id)
    }
    async fn run(&self, j: Job, _guard: OwnedRwLockReadGuard<()>) {
        if let Err(e) = self.run_inner(&j).await {
            // Closure may be uncertain: only notify UI, retain the fence.
            if let Ok(mut s) = self.0.state.lock() {
                if let Some(run) = s.runs.get_mut(&j.conversation).filter(|r| r.send == j.send) {
                    run.control = None;
                    let _ = self.error_occurrence(&j, &e);
                    j.trace.settled();
                    let _ = j.trace.cancel_outcome(None, None, Some(&e));
                    let _ = self.publish_abort(&j, &e, None);
                }
            }
            self.record(e);
        }
    }
    async fn run_inner(&self, j: &Job) -> Result<(), HHError> {
        let start = now();
        let preflight = (|| {
            recover(&j.owner, &self.0.config.protocol_path)?;
            if j.cancelled.load(Ordering::Acquire) {
                return Err(fault(
                    "send",
                    "cancelled",
                    "Send cancelled before Native allocation",
                ));
            }
            // Verify existing history before creating any Native Session.
            let store = ConversationEventStore::open(&j.owner)?;
            let rules = load_database_projection(&self.0.config.protocol_path)?;
            store.ensure_normalized_history(&rules)?;
            store.read_normalized_history_all()?;
            NativeEventPipeline::open(
                &j.owner,
                j.send.as_str(),
                start,
                &self.0.config.protocol_path,
            )
        })();
        let mut pipe = match preflight {
            Ok(p) => p,
            Err(e) => return self.pre_native_failure(j, e),
        };
        // Acquire the bridge before Native, so a failed bridge startup is
        // an unambiguous pre-Native failure.
        let owner = SendOwner {
            conversation: j.conversation.clone(),
            send: j.send.clone(),
        };
        j.trace.activity("tool_bridge_open", None);
        let (broker, handle) = match self
            .0
            .tools
            .open(owner, &self.0.config.native_executable)
            .await
        {
            Ok(x) => x,
            Err(e) => return self.pre_native_failure(j, e),
        };
        j.trace.activity("prepare_registration", None);
        let current = match crate::native_registration::session_current_from_input(
            j.send.as_str(),
            &j.text,
            j.model.model_id(),
            j.model.provider(),
            &j.images,
        ) {
            Ok(v) => v,
            Err(e) => {
                drop(broker);
                self.0.tools.retire(&handle)?;
                return self.pre_native_failure(j, e);
            }
        };
        let config =
            match j
                .model
                .build_registration_from_store(&j.owner, &current, broker.endpoint(), None)
            {
                Ok(v) => v,
                Err(e) => {
                    drop(broker);
                    self.0.tools.retire(&handle)?;
                    return self.pre_native_failure(j, e);
                }
            };
        if j.cancelled.load(Ordering::Acquire) {
            drop(broker);
            self.0.tools.retire(&handle)?;
            return self.pre_native_failure(j, fault("send", "cancelled", "Send cancelled before Native allocation"));
        }
        j.trace.activity("native_allocate", None);
        let mut lease = match self
            .0
            .pool
            .acquire(j.conversation.clone(), j.send.clone())
            .await
        {
            Ok(l) => l,
            Err(e) => {
                drop(broker);
                self.0.tools.retire(&handle)?;
                if e.source == "native_session_runtime" && e.operation == "runtime_process" && e.r#type == "process_error" {
                    return self.pre_native_failure(j, e);
                }
                return Err(e);
            }
        };
        if j.cancelled.load(Ordering::Acquire) {
            lease.release()?;
            drop(broker);
            self.0.tools.retire(&handle)?;
            return self.pre_native_failure(j, fault("send", "cancelled", "Send cancelled before Native registration"));
        }
        let control = lease.cancel_handle();
        j.trace.phase("native");
        j.trace.activity("register_session", None);
        lease.runtime().bind_cancel_intent(j.cancelled.clone());
        let pid = lease.runtime().child_pid();
        let notification = lease.runtime().process_exit_notification();
        let process_trace = j.trace.clone();
        let process_published = j.process_exit_published.clone();
        let coordinator = self.clone();
        let process_observer = SendProcessObserver(tokio::spawn(async move {
            match notification.await {
                Ok(exit) => if let Err(e) = emit_process_exit(&process_trace, &process_published, &exit) { coordinator.record(e); },
                Err(e) => coordinator.record(e),
            }
        }));
        self.transition(|c| c.native_runtime_started(&j.conversation, &j.send, u64::from(pid)))?;
        pipe.bind_interventions(
            control.input_ledger(),
            j.model.model_id(),
            j.model.provider(),
        )?;
        let observed = Arc::new(Mutex::new(Observed::default()));
        let obs = observed.clone();
        let p = j.publisher.clone();
        let conv = j.conversation.clone();
        let send = j.send.clone();
        let errors = j.errors.clone();
        pipe.bind_live_sink(move|event|{
            {
                let mut o=obs.lock().map_err(|_|poisoned())?;
                let ty=event["type"].as_str().unwrap_or("");
                let src=event["source"].as_str().unwrap_or("");
                if src=="sessions_v2" && ty=="model_response_started"{o.responded=true;}
                if let Some(t)=uint64_value(&event["timestamp_ms"]).filter(|t|*t>=start){
                    o.last=Some(t);
                    if o.first.is_none() && (matches!(ty,"tool_snapshot"|"tool_batch_snapshot") || src=="provider" && matches!(ty,"content_snapshot"|"reasoning_snapshot"|"data")){o.first=Some(t);}
                    if o.ended.is_none() && src=="sessions_v2" && matches!(ty,"session_finished"|"session_failed"|"cancel_finished"){o.ended=Some(t);}
                }
            }
            if event["type"]!="send_handoff_ready"{
                publish(&p,json!({"conversationId":conv.as_str(),"sendId":send.as_str(),"event":event}))?;
            }
            if let Some((id, error)) = native_error_occurrence(event) {
                // Retry waiting copies the original error for presentation;
                // it is not a new Native error occurrence.
                if event["source"] != "chat_workspace" {
                    let mut seen = errors.lock().map_err(|_| poisoned())?;
                    if let Some((_, prior)) = seen.iter().find(|(key, _)| key == &id) {
                        if prior != &error { return Err(fault("send", "protocol_error", "Conflicting Native error occurrence")); }
                    } else {
                        emit_error(&p, &conv, &send, &id, error.clone(), Some(event))?;
                        seen.push((id, error));
                    }
                }
            }
            if event["source"]=="sessions_v2" && event["type"]=="user_message_request_accepted"{
                let turn=uint64_value(&event["data"]["turn_id"]).ok_or_else(poisoned)?;
                publish(&p,json!({"kind":"input_included","conversationId":conv.as_str(),"sendId":send.as_str(),"inputId":event["data"]["input_id"],"turnId":turn.to_string()}))?;
            }
            Ok(())
        })?;
        let mut input_event = json!({"kind":"event","sequence":start,"timestamp_ms":start,"source":"host_desktop","level":2,"type":"user_message","references":[{"type":"conversation_id","value":j.conversation.as_str()}],"data":{"input_id":j.send.as_str(),"role":"user","content":j.text,"model_id":j.model.model_id(),"provider":j.model.provider(),"send_started_at_ms":start}});
        if !j.images.is_empty() {
            input_event["data"]["images"] =
                json!(j.images.iter().map(|i| i.to_json()).collect::<Vec<_>>());
        }
        pipe.ingest_runtime(input_event)?;
        if !lease.reused() {
            pipe.ingest(lease.runtime().ready_event())?;
        }
        if let Some(receipt) = crate::native_registration::context_config_receipt(&config) {
            pipe.ingest_runtime(json!({"kind":"event","sequence":now(),"timestamp_ms":now(),"source":"root","level":2,"type":"session_context_config","references":[],"data":receipt}))?;
        }
        let pub_tool = j.publisher.clone();
        let actor = tokio::spawn(broker.run(pid, move |frame| publish(&pub_tool, frame.clone())));
        let mut failure;
        let mut abnormal_exit = None;
        {
            let mut lifecycle =
                RequestLifecycle::new(lease.runtime(), &mut pipe, Duration::from_secs(3600));
            let outcome = async {
                let receipt = lifecycle.register(config).await?;
                publish(&j.publisher, json!({"kind":"send_accepted","conversationId":j.conversation.as_str(),"sendId":j.send.as_str(),
                    "commandId":receipt.command_id.to_string(),"receipt":{"state":receipt.state,"result":receipt.result}}))?;
                {
                    let mut state = self.0.state.lock().map_err(|_| poisoned())?;
                    state
                        .runs
                        .get_mut(&j.conversation)
                        .ok_or_else(poisoned)?
                        .control = Some(control.clone());
                }
                drive(&mut lifecycle, &j, &self.0.external_tools).await
            }
            .await;
            failure = outcome.err();
            if let Some(e) = failure.as_ref() {
                if lifecycle.phase() != RequestPhase::Closed && matches!(lifecycle.confirmed_exit_error(), Ok(None)) {
                    if let Err(publish_error) = j.trace.request_cancel("execution_failure", &e.operation, None, Some(e)) { self.record(publish_error); }
                }
                if let Some((id, error)) = control.failed_cancel_submission() {
                    if let Err(publish_error) = j.trace.cancel_outcome_at("submission", None, Some(id), Some(&error)) { self.record(publish_error); }
                }
                if let Err(publish_error) = self.publish_abort(j, e, lifecycle.failed_command_id()) { self.record(publish_error); }
            }
            let settled = async {
                abnormal_exit = lifecycle.drain_exited().await?;
                if abnormal_exit.is_none() && failure.is_some() && lifecycle.phase() != RequestPhase::Closed {
                    j.trace.activity("cancel_session", None);
                    if let Err(e) = lifecycle.settle_failure().await {
                        if let Err(publish_error) = j.trace.cancel_outcome(None, lifecycle.cancel_command_id(), Some(&e)) { self.record(publish_error); }
                        abnormal_exit = lifecycle.drain_exited().await?;
                        if abnormal_exit.is_none() { return Err(e); }
                        if let Some(original) = failure.as_mut() { original.causes.push(e); }
                    }
                }
                if abnormal_exit.is_none() && lifecycle.phase() != RequestPhase::Closed {
                    return Err(fault("send", "state_error", "Native closure not confirmed"));
                }
                j.trace.settled();
                let proof = if lifecycle.cancellation_confirmed() { Some("native_cancel_receipt") }
                    else if lifecycle.registration_rejected() { Some("no_native_session") } else { None };
                if let Some(proof) = proof {
                    if let Err(e) = j.trace.cancel_outcome(Some(proof), lifecycle.cancel_command_id(), None) { self.record(e); }
                } else {
                    let unavailable = fault("cancel_session", "state_error", "Session ended without Native cancellation proof");
                    if let Err(e) = j.trace.cancel_outcome(None, lifecycle.cancel_command_id(), Some(abnormal_exit.as_ref().unwrap_or(&unavailable))) { self.record(e); }
                }
                Ok::<(), HHError>(())
            }.await;
            if let Err(e) = settled {
                    let _ = handle.stop().await;
                    let _ = actor.await;
                    let _ = self.0.tools.retire(&handle);
                    let mut combined = fault(
                        "send",
                        "dependency_error",
                        "Session execution or cleanup failed",
                    );
                    if let Some(original) = failure.take() {
                        combined.causes.push(original);
                    }
                    // Publish the actual cleanup error even if its original
                    // command had no Native event; do not release the fence.
                    let _ = self.error_occurrence(j, &e);
                    let _ = self.publish_abort(j, &e, lifecycle.failed_command_id());
                    combined.causes.push(e);
                    return Err(combined);
            }
        }
        let stop = handle.stop().await;
        let joined = actor
            .await
            .map_err(|_| fault("tool_bridge", "system_error", "Tool bridge task failed"))?;
        self.0.tools.retire(&handle)?;
        if abnormal_exit.is_none() {
            abnormal_exit = lease.runtime().confirmed_exit_error()?;
            if abnormal_exit.is_some() {
                lease.runtime().drain_after_process_exit(|event| pipe.ingest(event)).await?;
            }
        }
        if let Some(exit) = abnormal_exit.as_ref() {
            if let Err(e) = self.publish_abort(j, exit, None) { self.record(e); }
            if let Some(original) = failure.as_mut() { if original != exit { original.causes.push(exit.clone()); } }
            else { failure = Some(exit.clone()); }
        }
        drop(process_observer);
        j.trace.phase("post_native");
        j.trace.activity("durable_handoff", None);
        if abnormal_exit.is_some() { lease.retire_exited()?; } else { lease.release()?; }
        self.transition(|c| {
            if abnormal_exit.is_some() {
                c.confirm_native_process_exited(&j.conversation, &j.send, u64::from(pid))?;
            } else {
                c.native_runtime_closed(&j.conversation, &j.send, u64::from(pid))?;
                c.confirm_native_session_closed(&j.conversation, &j.send)?;
            }
            c.confirm_bridge_finished(&j.conversation, &j.send)?;
            c.confirm_native_events_drained(&j.conversation, &j.send)
        })?;
        if let Err(e) = stop.and(joined) {
            failure.get_or_insert(e);
        }
        let (responded, first, ended) = {
            let o = observed.lock().map_err(|_| poisoned())?;
            (
                o.responded,
                o.first,
                o.ended.or(o.last).unwrap_or_else(now).max(start),
            )
        };
        if !responded {
            failure.get_or_insert_with(|| {
                fault(
                    "send",
                    "provider_error",
                    "Native Session finished without a model response",
                )
            });
        }
        if let Err(e)=pipe.settle_image_rows() {
            if let Some(original)=failure.as_mut(){original.causes.push(e);}else{failure=Some(e);}
        }
        if let Some(e)=pipe.image_failure().cloned(){
            if let Some(original)=failure.as_mut(){original.causes.push(e);}else{failure=Some(e);}
        }
        if let Err(e) = pipe.settle_retry_rows(failure.is_some()) {
            if let Some(original) = failure.as_mut() { original.causes.push(e); }
            else { failure = Some(e); }
        }
        // Preserve a real coordinator error alongside raw Native events
        // before freezing the journal; use the same occurrence in terminal.
        if let Some(e) = failure.as_ref() {
            let value = err_value(e);
            let already = j.errors.lock().map_err(|_| poisoned())?.iter().any(|(_, v)| *v == value);
            if !already {
                pipe.ingest_runtime(json!({"kind":"event","sequence":now(),"timestamp_ms":now(),"source":"root","level":4,"type":"send_error",
                    "references":[],"data":{"occurrenceId":format!("root:{}",uuid::Uuid::new_v4()),"error":value}}))?;
            }
        }
        let mut retract = false;
        let finalized = (|| {
            if responded && abnormal_exit.is_none() {
                self.transition(|c| c.observe_model_response(&j.conversation, &j.send))?;
                let eof = self.transition(|c| {
                    c.native_eof(
                        &j.conversation,
                        &j.send,
                        start,
                        ended,
                        first.filter(|t| *t <= ended),
                    )
                })?;
                let mut frame = json!({"kind":"native_eof","conversationId":j.conversation.as_str(),"sendId":j.send.as_str(),"sendStartedAtMs":eof.send_started_at_ms,"sessionEndedAtMs":eof.session_ended_at_ms});
                if let Some(t) = eof.first_ai_row_at_ms {
                    frame["firstAiRowAtMs"] = json!(t);
                }
                publish(&j.publisher, frame)?;
                self.transition(|c| c.mark_handoff_ready(&j.conversation, &j.send))?;
                pipe.ingest_runtime(json!({"kind":"event","sequence":2,"timestamp_ms":now(),"source":"root","level":2,"type":"send_handoff_ready","references":[],"data":{"version":1}}))?;
            } else if !responded {
                retract = pipe.mark_failed_user_message(j.send.as_str())?;
            }
            pipe.checkpoint()?;
            self.transition(|c| c.checkpoint_succeeded(&j.conversation, &j.send))?;
            pipe.flush()?;
            self.transition(|c| c.flush_succeeded(&j.conversation, &j.send))?;
            if responded && abnormal_exit.is_none() {
                self.transition(|c| c.seal_flushed_send(&j.conversation, &j.send, &pipe, now()))?;
            }
            if let Some(e) = pipe.live_failure() {
                return Err(e.clone());
            }
            Ok(())
        })();
        let durable = finalized.is_ok();
        if let Err(e) = finalized {
            if abnormal_exit.is_some() { return Err(e); }
            failure.get_or_insert(e);
        }
        if let Some(e) = failure.as_ref() {
            if let Err(publish_error) = self.publish_abort(j, e, None) { self.record(publish_error); }
        }
        self.finish(j, retract && durable, |c| match failure {
            Some(e) => c.finish_failed(&j.conversation, &j.send, e),
            None => c.finish_completed(&j.conversation, &j.send),
        })
    }
    async fn control(&self, route: Route, v: Value) -> Result<Value, HHError> {
        let conversation = ConversationId::parse(required(&v, "conversationId")?)?;
        let send = SendId::parse(required(&v, "sendId")?)?;
        let action = if route == Route::Control {
            required(&v, "action")?
        } else {
            "input"
        };
        let (reason, request_id) = if action == "cancel" {
            cancel_origin(&v)?
        } else {
            ("user", None)
        };
        let (handle, trace) = {
            let s = self.0.state.lock().map_err(|_| poisoned())?;
            let r = s
                .runs
                .get(&conversation)
                .filter(|r| r.send == send)
                .ok_or_else(|| fault("control", "not_found", "Send is not active"))?;
            if action == "cancel" {
                match r.trace.request_cancel(reason, "session_control", request_id, None) {
                    Ok(false) => return Err(fault("control", "conflict", "Session already settled")),
                    Ok(true) => {},
                    Err(e) => self.record(e),
                }
                r.cancelled.store(true, Ordering::Release);
                if r.control.is_none() {
                    return Ok(json!(true));
                }
            }
            let handle = r.control
                .clone()
                .ok_or_else(|| fault("control", "conflict", "Native controls not available"))?;
            (handle, r.trace.clone())
        };
        match action {
            "cancel" => {
                if let Err(e) = handle.submit().await {
                    if let Some((id, original)) = handle.failed_cancel_submission() {
                        if let Err(publish_error) = trace.cancel_outcome_at("submission", None, Some(id), Some(&original)) { self.record(publish_error); }
                    } else if let Err(publish_error) = trace.cancel_outcome_at("submission", None, None, Some(&e)) {
                        self.record(publish_error);
                    }
                    return Err(e);
                }
                Ok(json!(true))
            }
            "pause" => {
                handle.pause().await?;
                Ok(json!(true))
            }
            "resume" => {
                handle.resume().await?;
                Ok(json!(true))
            }
            "input" => {
                handle
                    .enqueue(required(&v, "inputId")?, required(&v, "text")?)
                    .await
            }
            _ => Err(fault(
                "control",
                "validation_error",
                "Unsupported control action",
            )),
        }
    }
    async fn delete(&self, v: Value) -> Result<Value, HHError> {
        let conversation = ConversationId::parse(required(&v, "conversationId")?)?;
        // An active Send owns a read guard until finalization. Reject rather
        // than waiting indefinitely for a tool/provider.
        let _guard = self.0.lifecycle.clone().try_write_owned().map_err(|_| {
            fault(
                "delete_conversation",
                "conflict",
                "Root has active operations",
            )
        })?;
        if self.0.closing.load(Ordering::Acquire) {
            return Err(fault(
                "delete_conversation",
                "unavailable",
                "Root is closing",
            ));
        }
        let owner = self.0.catalog.owner(conversation.as_str())?;
        self.transition(|core| {
            core.register_owner(conversation.clone());
            core.begin_delete(&conversation)
        })?;
        let outcome = async {
            recover(&owner, &self.0.config.protocol_path)?;
            self.0.pool.close_idle(&conversation).await?;
            self.0.catalog.remove_closed_owner(&owner)?;
            self.transition(|c| c.complete_delete(&conversation))?;
            Ok(json!({"deletedId":conversation.as_str()}))
        }
        .await;
        // On uncertainty leave the owner fenced. A normal failure before the
        // staging step can be retried after restart/recovery.
        outcome
    }
}
fn recover(owner: &Conversation, registry: &Path) -> Result<(), HHError> {
    let spool = SessionJournal::new(&owner.directory);
    let pending = spool.read_recovering(&owner.id)?;
    if !pending.invalid.is_empty() {
        let mut e = fault("recover", "dependency_error", "Unresolved Session journals");
        e.causes = pending.invalid.into_iter().map(|r| r.error).collect();
        return Err(e);
    }
    let store = ConversationEventStore::open(owner)?;
    let mut rules = load_database_projection(registry)?;
    let stager = SessionBatchStager::new();
    for record in pending.records {
        commit_recovered_journal(&stager, &store, &spool, &record, &mut rules)?;
    }
    Ok(())
}
async fn pump(l: &mut RequestLifecycle<'_>) -> Result<(), HHError> {
    match l.receive(Duration::from_millis(100)).await {
        Ok(_) => Ok(()),
        Err(e) if e.r#type == "timeout" => Ok(()),
        Err(e) => Err(e),
    }
}
// Wait on the existing Native EventPort/control pump rather than inventing
// another status scheduler. The pending receipt is removed on any exit.
async fn external_stage(
    l: &mut RequestLifecycle<'_>, job: &Job,
    external: &crate::external_tool::ExternalToolRoutes,
    turn: u64, index: u64, call: &Value,
) -> Result<Option<Value>, HHError> {
    let Some(plan) = crate::tool_policy::extension_plan(call) else { return Ok(None); };
    let parent = call["id"].as_str().ok_or_else(|| fault("external_tool", "validation_error", "Missing parent tool call ID"))?;
    let mut children = Vec::new();
    for item in plan {
        let mut result = item.fallback;
        if job.external_tool_control && result["error"]["type"] == "dependency_error" {
            let mut identity = json!({"conversationId":job.conversation.as_str(),"sendId":job.send.as_str(),
                "turnId":turn.to_string(),"toolIndex":index.to_string(),"toolCallId":parent});
            if let Some((position, id)) = &item.child {
                identity["toolCallId"] = json!(format!("{parent}/child/{position}"));
                identity["parentToolCallId"] = json!(parent);
                identity["childId"] = json!(id);
            }
            let mut pending = external.open(identity, &item.name, &item.arguments, job.cancelled.clone())?;
            job.trace.activity("external_tool_wait", pending.frame["requestId"].as_str().map(str::to_owned));
            publish(&job.publisher, pending.frame.clone())?;
            let deadline = tokio::time::Instant::now() + Duration::from_secs(300);
            loop {
                if job.cancelled.load(Ordering::Acquire) || l.phase() == RequestPhase::Closed {
                    return Err(fault("external_tool", "cancelled", "Send cancelled during external tool"));
                }
                match pending.reply.try_recv() {
                    Ok(value) => { result = value; break; }
                    Err(tokio::sync::oneshot::error::TryRecvError::Closed) => return Err(fault("external_tool", "cancelled", "External tool owner ended")),
                    Err(tokio::sync::oneshot::error::TryRecvError::Empty) => {}
                }
                if tokio::time::Instant::now() >= deadline {
                    // Do not stage a fabricated Host outcome or allow a late receipt.
                    return Err(fault("external_tool", "timeout", "External tool receipt deadline expired"));
                }
                pump(l).await?;
            }
        }
        if job.cancelled.load(Ordering::Acquire) || l.phase() == RequestPhase::Closed {
            return Err(fault("external_tool", "cancelled", "Send cancelled before external staging"));
        }
        if let Some((_, id)) = item.child {
            result["id"] = json!(id);
            children.push(result);
        } else {
            return Ok(Some(result));
        }
    }
    Ok(Some(json!({"value":{"results":children},"error":null})))
}
async fn drive(
    l: &mut RequestLifecycle<'_>,
    job: &Job,
    external: &crate::external_tool::ExternalToolRoutes,
) -> Result<(), HHError> {
    let cancel = &job.cancelled;
    let maximum = job.retry_maximum;
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(fault("send", "cancelled", "Send cancelled"));
        }
        job.trace.activity("declare_request", None);
        l.declare().await?;
        if cancel.load(Ordering::Acquire) {
            return Err(fault("send", "cancelled", "Send cancelled before request start"));
        }
        job.trace.activity("start_request", None);
        l.start().await?;
        let mut retries = 0u8;
        let mut retry_errors = Vec::new();
        let mut next_status = None;
        loop {
            if cancel.load(Ordering::Acquire) {
                return Err(fault("send", "cancelled", "Send cancelled"));
            }
            if l.phase() == RequestPhase::Closed {
                return Err(fault("send", "cancelled", "Native Session cancelled"));
            }
            if matches!(l.pause_state(), PauseState::Paused | PauseState::Resuming) {
                next_status = None;
                job.trace.activity("paused_receive", None);
                pump(l).await?;
                continue;
            }
            let status = match if let Some(status) = next_status.take() {
                Ok(status)
            } else {
                // Clear before the command, not after: the same EventPort
                // may deliver a readiness event while the receipt is pending.
                l.clear_status_activity();
                job.trace.activity("request_status", None);
                l.status().await
            } {
                Ok(s) => s,
                Err(e)
                    if matches!(l.phase(), RequestPhase::RetryAvailable(_))
                        && retries < maximum =>
                {
                    let available = retry_error(&e, "request_retry_available");
                    retry_errors.push(available.and_then(|a| a.causes.first()).unwrap_or(&e).clone());
                    retries += 1;
                    let delay = Duration::from_secs(5 * u64::from(retries));
                    let deadline = tokio::time::Instant::now() + delay;
                    let failure_at = now();
                    job.trace.activity("retry_backoff", None);
                    l.record_retry_waiting(maximum, retries, failure_at, failure_at + delay.as_millis() as u64, &e)?;
                    while tokio::time::Instant::now() < deadline {
                        if cancel.load(Ordering::Acquire) {
                            return Err(fault(
                                "send",
                                "cancelled",
                                "Send cancelled during retry backoff",
                            ));
                        }
                        pump(l).await?;
                    }
                    if cancel.load(Ordering::Acquire) || l.phase() == RequestPhase::Closed {
                        return Err(fault("send", "cancelled", "Send cancelled during retry backoff"));
                    }
                    job.trace.activity("retry_request", None);
                    l.retry(maximum).await?;
                    continue;
                }
                Err(e) => {
                    if retries > 0 && retries == maximum && !cancel.load(Ordering::Acquire)
                        && (matches!(l.phase(), RequestPhase::RetryAvailable(_))
                            || retry_error(&e, "request_retry_exhausted").is_some())
                    {
                        job.trace.activity("retry_exhausted", None);
                        return Err(retry_terminal_error(job.conversation.as_str(), job.send.as_str(), retries, maximum, retry_errors, e));
                    }
                    return Err(e);
                },
            };
            if cancel.load(Ordering::Acquire) {
                return Err(fault("send", "cancelled", "Send cancelled before Native work"));
            }
            if status.can_complete() {
                job.trace.activity("complete_request", None);
                l.complete().await?;
                break;
            }
            if status.model_finished {
                let batch: Vec<_> = status.raw["ready_tools"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .take_while(|e| e["ready"] == true && ordinary_tool(&e["tool_call"]))
                    .take(64)
                    .filter_map(|e| {
                        uint64_value(&e["tool_index"]).map(|i| (i, e["tool_call"].clone()))
                    })
                    .collect();
                if batch.len() > 1 {
                    l.clear_status_activity();
                    job.trace.activity("approve_tools", None);
                    next_status = Some(l.approve_tools(&batch).await?);
                    continue;
                }
            }
            let next = &status.raw["next_tool"];
            if (status.model_finished || status.raw.get("ready_tools").is_none())
                && next["ready"] == true
            {
                let index = uint64_value(&next["tool_index"]).ok_or_else(poisoned)?;
                l.clear_status_activity();
                let call = &next["tool_call"];
                // Prepared Root does not stage Conversation Tools. Native
                // dispatches their canonical child calls via the existing port.
                if let Some(result) = external_stage(l, job, external, status.turn_id, index, call).await? {
                    job.trace.activity("external_tool_result", None);
                    l.stage_external_result(index, call, result).await?;
                }
                job.trace.activity("approve_tool", None);
                next_status = Some(l.approve_tool(index, &next["tool_call"]).await?);
                continue;
            }
            // The receive timeout only services control/flush deadlines;
            // it must never schedule request_status on its own.
            job.trace.activity("event_receive", None);
            while !l.has_status_activity()
                && !cancel.load(Ordering::Acquire)
                && l.phase() != RequestPhase::Closed
                && !matches!(l.pause_state(), PauseState::Paused | PauseState::Resuming)
            {
                pump(l).await?;
            }
        }
        if l.phase() == RequestPhase::Finished {
            job.trace.activity("close_session", None);
            l.close().await?;
            return Ok(());
        }
    }
}
impl RootOperations for RootCoordinator {
    fn history_stream(&self, route: Route, input: ValidatedJson) -> crate::transport::HistoryStreamFuture<'_> {
        Box::pin(async move {
            use base64::Engine as _;
            if route == Route::DisplayHistory {
                let request=crate::display_history::DisplayRequest::parse(input.value)?;
                let guard=self.0.lifecycle.clone().read_owned().await;
                if self.0.closing.load(Ordering::Acquire) {return Err(fault("display_history","unavailable","Root is shutting down"));}
                let catalog=self.0.catalog.clone();
                let (tx,rx)=tokio::sync::mpsc::channel::<String>(1);
                let (ready_tx,ready_rx)=tokio::sync::oneshot::channel();
                tokio::task::spawn_blocking(move || {
                    let _guard=guard;
                    let store=catalog.owner(request.conversation.as_str()).and_then(|owner|ConversationEventStore::open(&owner));
                    match store {
                        Ok(store)=>crate::display_history::produce(store,request,tx,ready_tx),
                        Err(e)=>{let _=ready_tx.send(Err(e));}
                    }
                });
                ready_rx.await.map_err(|_|fault("display_history","system_error","Display history producer exited before opening"))??;
                return Ok(rx);
            }
            let value = input.value;
            let lookup = route == Route::LookupHistory;
            let invalid = || fault(if lookup {"history_lookup"} else {"history_stream"}, "validation_error", "Invalid history request");
            let fields = value.as_object().ok_or_else(invalid)?;
            if fields.keys().any(|k| if lookup {
                !matches!(k.as_str(),"conversationId"|"snapshotPosition"|"beforePosition"|"runId"|"callId"|"turnId")
            } else {
                !matches!(k.as_str(),"conversationId"|"selector"|"startRow"|"snapshotPosition"|"rowCount")
            }) {
                return Err(invalid());
            }
            let conversation = ConversationId::parse(value["conversationId"].as_str().ok_or_else(invalid)?)?;
            let parse_cursor = |name: &str| -> Result<Option<i64>, HHError> {
                fields.get(name).map(|v| {
                    let s = v.as_str().ok_or_else(invalid)?;
                    s.parse::<i64>().ok().filter(|n| *n>=0 && n.to_string()==s).ok_or_else(invalid)
                }).transpose()
            };
            let requested = parse_cursor("snapshotPosition")?;
            // Select either a contiguous row range or exactly one correlated
            // raw Native snapshot. Both use the same bounded SSE framing.
            let (selector_name, selection, identity) = if lookup {
                let required_id = |name: &str| value[name].as_str().filter(|s| !s.is_empty() && s.len()<=4096).map(str::to_owned).ok_or_else(invalid);
                let turn = fields.get("turnId").map(|v| {
                    let s = v.as_str().ok_or_else(invalid)?;
                    s.parse::<u64>().ok().filter(|n| n.to_string()==s).map(|_|s.to_owned()).ok_or_else(invalid)
                }).transpose()?;
                let identity = (requested.ok_or_else(invalid)?,parse_cursor("beforePosition")?.ok_or_else(invalid)?,required_id("runId")?,required_id("callId")?,turn);
                ("tool_snapshot".to_owned(),None,Some(identity))
            } else {
                let selector_name = value["selector"].as_str().ok_or_else(invalid)?.to_owned();
                let selector = match (selector_name.as_str(),parse_cursor("startRow")?) {
                    ("start",Some(row)) => HistorySelector::Start(row),
                    ("after",Some(row)) => HistorySelector::After(row),
                    ("before",Some(row)) => HistorySelector::Before(row),
                    ("latest",None) => HistorySelector::Latest,
                    ("earliest",None) => HistorySelector::Earliest,
                    _ => return Err(invalid()),
                };
                let limit = value["rowCount"].as_u64().filter(|n| (1..=1024).contains(n)).ok_or_else(invalid)? as usize;
                (selector_name,Some((selector,limit)),None)
            };
            let guard = self.0.lifecycle.clone().read_owned().await;
            if self.0.closing.load(Ordering::Acquire) { return Err(fault("history_stream","unavailable","Root is shutting down")); }
            let catalog = self.0.catalog.clone();
            let registry = self.0.config.protocol_path.clone();
            // Single-frame queue: producer cannot read ahead the full range.
            let (tx, rx) = tokio::sync::mpsc::channel::<String>(1);
            let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
            tokio::task::spawn_blocking(move || {
                let _guard = guard;
                let prepare = (|| {
                    let owner = catalog.owner(conversation.as_str())?;
                    let store = ConversationEventStore::open(&owner)?;
                    let rules = load_database_projection(&registry)?;
                    let range = if let Some((snapshot,before,run,call,turn))=identity {
                        store.history_tool_snapshot(snapshot,before,&run,&call,turn.as_deref())?
                    } else if let Some((selector,limit))=selection {
                        store.history_range(requested,selector,limit)?
                    } else { return Err(poisoned()); };
                    Ok::<_, HHError>((store,rules,range))
                })();
                let (store,rules,range) = match prepare {
                    Ok(v) => v,
                    Err(e) => { let _ = ready_tx.send(Err(e)); return; }
                };
                if ready_tx.send(Ok(())).is_err() { return; }
                let emit = |v: Value| tx.blocking_send(v.to_string()).map_err(|_| fault("history_stream","cancelled","History consumer disconnected"));
                let id = conversation.as_str();
                let boundary = range.snapshot.to_string();
                let first = range.first.map(|n| n.to_string());
                let last = range.last.map(|n| n.to_string());
                let outcome = (|| {
                    emit(json!({"kind":"history_begin","conversationId":id,"snapshotPosition":boundary,"selector":selector_name,
                        "firstPosition":first,"lastPosition":last,"hasOlder":range.has_older,"hasNewer":range.has_newer}))?;
                    let count = store.stream_history_range(&range,&rules,|position,event,fragment| {
                        let mut pair = json!({"event":event,"fragment":fragment});
                        crate::history::http_integers(&mut pair);
                        let bytes = serde_json::to_vec(&pair).map_err(|_| fault("history_stream","protocol_error","Cannot encode stored history record"))?;
                        const CHUNK: usize = 48*1024;
                        for (i, part) in bytes.chunks(CHUNK).enumerate() {
                            emit(json!({"kind":"history_chunk","conversationId":id,"snapshotPosition":boundary,
                                "rowPosition":position.to_string(),"offset":i*CHUNK,"totalBytes":bytes.len(),
                                "bytesBase64":base64::engine::general_purpose::STANDARD.encode(part)}))?;
                        }
                        Ok(())
                    })?;
                    emit(json!({"kind":"history_end","conversationId":id,"snapshotPosition":boundary,"selector":selector_name,
                        "firstPosition":first,"lastPosition":last,"hasOlder":range.has_older,"hasNewer":range.has_newer,"rowCount":count}))
                })();
                if let Err(e) = outcome {
                    if !tx.is_closed() {
                        let _ = emit(json!({"kind":"history_error","conversationId":id,"snapshotPosition":boundary,"error":err_value(&e)}));
                    }
                }
            });
            ready_rx.await.map_err(|_| fault("history_stream","system_error","History producer exited before opening"))??;
            Ok(rx)
        })
    }
    fn bind_events(&self, p: RootEventPublisher) -> Result<(), HHError> {
        let mut slot = self.0.publisher.lock().map_err(|_| poisoned())?;
        if slot.is_some() {
            return Err(poisoned());
        }
        *slot = Some(p);
        Ok(())
    }
    fn execute(&self, route: Route, input: Option<ValidatedJson>) -> OperationFuture<'_> {
        Box::pin(async move {
            match route {
                Route::Send => self.admit(input.ok_or_else(poisoned)?).await,
                Route::Control | Route::Input => {
                    self.control(route, input.ok_or_else(poisoned)?.value).await
                }
                Route::ExternalToolResult => self.0.external_tools.complete(input.ok_or_else(poisoned)?.value),
                Route::ToolProgress | Route::ToolResult => {
                    self.0
                        .tools
                        .execute(route, input.ok_or_else(poisoned)?.value)
                        .await
                }
                Route::DeleteConversation => {
                    let this = self.clone();
                    let value = input.ok_or_else(poisoned)?.value;
                    tokio::spawn(async move { this.delete(value).await })
                        .await
                        .map_err(|_| poisoned())?
                }
                Route::ReadHistory | Route::Transcript | Route::Feedback => {
                    let guard = self.0.lifecycle.clone().read_owned().await;
                    let catalog = self.0.catalog.clone();
                    let registry = self.0.config.protocol_path.clone();
                    let value = input.ok_or_else(poisoned)?.value;
                    tokio::task::spawn_blocking(move || {
                        let _guard = guard;
                        match route {
                            Route::ReadHistory => {
                                let owner = catalog.owner(required(&value, "conversationId")?)?;
                                let store = ConversationEventStore::open(&owner)?;
                                store.ensure_normalized_history(&load_database_projection(
                                    &registry,
                                )?)?;
                                Ok(store.read_canonical_events()?.wire())
                            }
                            Route::Transcript => crate::store_routes::transcript(&catalog, &value),
                            _ => crate::store_routes::feedback(&catalog, &value),
                        }
                    })
                    .await
                    .map_err(|_| poisoned())?
                }
                _ => {
                    let guard = self.0.lifecycle.clone().read_owned().await;
                    let operations = self.0.catalog_ops.clone();
                    tokio::spawn(async move {
                        let _guard = guard;
                        operations.execute(route, input).await
                    })
                    .await
                    .map_err(|_| poisoned())?
                }
            }
        })
    }
    fn resource(&self, route: Route, body: Vec<u8>) -> ResourceFuture<'_> {
        Box::pin(async move {
            let guard = self.0.lifecycle.clone().read_owned().await;
            if self.0.closing.load(Ordering::Acquire) {
                return Err(fault("request", "unavailable", "Root is closing"));
            }
            let catalog = self.0.catalog.clone();
            tokio::task::spawn_blocking(move || {
                let _guard = guard;
                match route {
                    Route::UploadImage { conversation_id } => {
                        let owner = catalog.owner(&conversation_id)?;
                        Ok(ResourceReply::Json(
                            crate::assets::upload_image(&owner.directory, &body)?.to_json(),
                        ))
                    }
                    Route::ReadImage {
                        conversation_id,
                        sha256,
                    } => {
                        let owner = catalog.owner(&conversation_id)?;
                        let (bytes, mime) = crate::assets::read_image(&owner.directory, &sha256)?;
                        Ok(ResourceReply::Image { bytes, mime })
                    }
                    Route::ExportDatabase { conversation_id } => Ok(ResourceReply::Database(
                        crate::store_routes::export_database(&catalog, &conversation_id)?,
                    )),
                    _ => Err(fault(
                        "request",
                        "validation_error",
                        "Invalid resource route",
                    )),
                }
            })
            .await
            .map_err(|_| poisoned())?
        })
    }
    fn fence(&self) {
        self.0.closing.store(true, Ordering::Release);
        self.0.catalog_ops.fence();
        if let Ok(mut s) = self.0.state.lock() {
            s.core.begin_shutdown();
            for run in s.runs.values() {
                match run.trace.request_cancel("shutdown", "shutdown", None, None) {
                    Ok(false) => {},
                    Ok(true) => run.cancelled.store(true, Ordering::Release),
                    Err(e) => { self.record(e); run.cancelled.store(true, Ordering::Release); },
                }
            }
        }
    }
    fn drain(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), HHError>> + Send + '_>> {
        Box::pin(async move {
            self.fence();
            let controls = self
                .0
                .state
                .lock()
                .map_err(|_| poisoned())?
                .runs
                .values()
                .filter(|r| r.cancelled.load(Ordering::Acquire))
                .filter_map(|r| r.control.clone().map(|control| (control, r.trace.clone())))
                .collect::<Vec<_>>();
            for (control, trace) in controls {
                let coordinator = self.clone();
                tokio::spawn(async move {
                    if let Err(e) = control.submit().await {
                        if let Some((id, original)) = control.failed_cancel_submission() {
                            if let Err(publish_error) = trace.cancel_outcome_at("submission", None, Some(id), Some(&original)) { coordinator.record(publish_error); }
                        } else if let Err(publish_error) = trace.cancel_outcome_at("submission", None, None, Some(&e)) {
                            coordinator.record(publish_error);
                        }
                        coordinator.record(e);
                    }
                });
            }
            let _guard = self.0.lifecycle.write().await;
            self.0.tools.fence()?;
            self.0.catalog_ops.drain().await?;
            self.0.pool.drain().await?;
            if !self.0.state.lock().map_err(|_| poisoned())?.runs.is_empty() {
                return Err(fault(
                    "close",
                    "state_error",
                    "Unconfirmed Send remains fenced",
                ));
            }
            Ok(())
        })
    }
}
