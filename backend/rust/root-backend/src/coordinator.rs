//! Composed Root operation owner. Chat already owns the executor lease
//! before /v1/send. SSE carries the original Native tool requests back to it.
//! Unsupported special Host tools and image admission fail closed.
use crate::{
    catalog::{Catalog, CatalogOperations, Conversation},
    error::HHError,
    event_store::ConversationEventStore,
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
    transport::{OperationFuture, RootEventPublisher, RootOperations},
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
fn publish(p: &RootEventPublisher, mut v: Value) -> Result<(), HHError> {
    crate::history::http_integers(&mut v);
    p.publish_json(&v.to_string()).map(|_| ())
}
fn terminal(p: &RootEventPublisher, marker: TerminalMarker) -> Result<(), HHError> {
    let mut v = json!({"kind":"send_finished","conversationId":marker.conversation_id.as_str(),"sendId":marker.send_id.as_str(),
        "status":if marker.status==SendStatus::Completed{"completed"}else{"failed"}});
    if let Some(e) = marker.error {
        v["error"] = err_value(&e);
    }
    if let Some(pos) = marker.through_position {
        v["throughPosition"] = json!(pos);
    }
    publish(p, v)
}
struct Run {
    send: SendId,
    control: Option<NativeControlHandle>,
    cancelled: Arc<AtomicBool>,
}
#[derive(Default)]
struct State {
    core: RootCore,
    runs: HashMap<ConversationId, Run>,
}
struct Inner {
    config: RootConfig,
    registry: ProtocolRegistry,
    catalog: Arc<Catalog>,
    catalog_ops: CatalogOperations,
    pool: ResidentPool,
    tools: ToolBrokerRoutes,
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
    model: PreparedModel,
    publisher: RootEventPublisher,
    cancelled: Arc<AtomicBool>,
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
        let catalog = Arc::new(Catalog::open(
            &config.database_root,
            &config.catalog_db_path,
        )?);
        let registry = ProtocolRegistry::load(&config.protocol_path)?;
        let pool = ResidentPool::new(&config.native_executable, &config.runtime_path, 128)?;
        Ok(Self(Arc::new(Inner {
            config,
            registry,
            catalog: catalog.clone(),
            catalog_ops: CatalogOperations::from_shared(catalog),
            pool,
            tools: ToolBrokerRoutes::new(),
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
                    .any(|k| !matches!(k.as_str(), "conversationId" | "sendId" | "text" | "images"))
            })
        {
            return Err(fault(
                "send",
                "validation_error",
                "Expected Send request and prepared model",
            ));
        }
        if r.get("images")
            .is_some_and(|v| v.as_array().is_none_or(|a| !a.is_empty()))
        {
            return Err(fault(
                "send",
                "unavailable",
                "Rust image admission is not installed",
            ));
        }
        let conversation = ConversationId::parse(required(r, "conversationId")?)?;
        let send = SendId::parse(required(r, "sendId")?)?;
        let text = required(r, "text")?.to_owned();
        let owner = self.0.catalog.owner(conversation.as_str())?;
        let model = PreparedModel::from_chat(&v["model"], &self.0.registry, &self.0.config)?;
        let publisher = self
            .0
            .publisher
            .lock()
            .map_err(|_| poisoned())?
            .clone()
            .ok_or_else(poisoned)?;
        let cancelled = Arc::new(AtomicBool::new(false));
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
                    model,
                    publisher,
                    cancelled,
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
        self.finish(j, |c| {
            c.confirm_pre_native_failure(&j.conversation, &j.send)?;
            c.confirm_bridge_finished(&j.conversation, &j.send)?;
            c.finish_failed(&j.conversation, &j.send, e)
        })
    }
    fn finish(
        &self,
        j: &Job,
        make: impl FnOnce(&mut RootCore) -> Result<TerminalMarker, HHError>,
    ) -> Result<(), HHError> {
        // Keep admission serialized until the terminal frame is enqueued.
        let mut state = self.0.state.lock().map_err(|_| poisoned())?;
        let marker = make(&mut state.core)?;
        let result = terminal(&j.publisher, marker);
        state.runs.remove(&j.conversation);
        result
    }
    async fn run(&self, j: Job, _guard: OwnedRwLockReadGuard<()>) {
        if let Err(e) = self.run_inner(&j).await {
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
            ConversationEventStore::open(&j.owner)?.read_normalized_history_all()?;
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
        let (broker, handle) = match self
            .0
            .tools
            .open(owner, &self.0.config.native_executable)
            .await
        {
            Ok(x) => x,
            Err(e) => return self.pre_native_failure(j, e),
        };
        let current = json!({"provider":j.model.provider(),"model_id":j.model.model_id(),"messages":[{"role":"user","content":j.text}]});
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
                return Err(e);
            }
        };
        let control = lease.cancel_handle();
        let pid = lease.runtime().child_pid();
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
            if event["source"]=="sessions_v2" && event["type"]=="user_message_request_accepted"{
                let turn=uint64_value(&event["data"]["turn_id"]).ok_or_else(poisoned)?;
                publish(&p,json!({"kind":"input_included","conversationId":conv.as_str(),"sendId":send.as_str(),"inputId":event["data"]["input_id"],"turnId":turn.to_string()}))?;
            }
            Ok(())
        })?;
        pipe.ingest_runtime(json!({"kind":"event","sequence":1,"timestamp_ms":start,"source":"host_desktop","level":2,"type":"user_message","references":[],"data":{"input_id":j.send.as_str(),"role":"user","content":j.text,"model_id":j.model.model_id(),"provider":j.model.provider(),"send_started_at_ms":start}}))?;
        if !lease.reused() {
            pipe.ingest(lease.runtime().ready_event())?;
        }
        let pub_tool = j.publisher.clone();
        let actor = tokio::spawn(broker.run(pid, move |frame| publish(&pub_tool, frame.clone())));
        let mut failure;
        {
            let mut lifecycle =
                RequestLifecycle::new(lease.runtime(), &mut pipe, Duration::from_secs(3600));
            let outcome = async {
                lifecycle.register(config).await?;
                {
                    let mut state = self.0.state.lock().map_err(|_| poisoned())?;
                    state
                        .runs
                        .get_mut(&j.conversation)
                        .ok_or_else(poisoned)?
                        .control = Some(control.clone());
                }
                drive(&mut lifecycle, &j.cancelled).await
            }
            .await;
            failure = outcome.err();
            if failure.is_some() && lifecycle.phase() != RequestPhase::Closed {
                if let Err(e) = lifecycle.settle_failure().await {
                    let _ = handle.stop().await;
                    let _ = actor.await;
                    let _ = self.0.tools.retire(&handle);
                    return Err(e);
                }
            }
            if lifecycle.phase() != RequestPhase::Closed {
                return Err(fault("send", "state_error", "Native closure not confirmed"));
            }
        }
        let stop = handle.stop().await;
        let joined = actor
            .await
            .map_err(|_| fault("tool_bridge", "system_error", "Tool bridge task failed"))?;
        self.0.tools.retire(&handle)?;
        lease.release()?;
        self.transition(|c| {
            c.native_runtime_closed(&j.conversation, &j.send, u64::from(pid))?;
            c.confirm_native_session_closed(&j.conversation, &j.send)?;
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
        let finalized = (|| {
            if responded {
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
            } else {
                pipe.mark_failed_user_message(j.send.as_str())?;
            }
            pipe.checkpoint()?;
            self.transition(|c| c.checkpoint_succeeded(&j.conversation, &j.send))?;
            pipe.flush()?;
            self.transition(|c| c.flush_succeeded(&j.conversation, &j.send))?;
            if responded {
                self.transition(|c| c.seal_flushed_send(&j.conversation, &j.send, &pipe, now()))?;
            }
            if let Some(e) = pipe.live_failure() {
                return Err(e.clone());
            }
            Ok(())
        })();
        if let Err(e) = finalized {
            failure.get_or_insert(e);
        }
        self.finish(j, |c| match failure {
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
        let handle = {
            let s = self.0.state.lock().map_err(|_| poisoned())?;
            let r = s
                .runs
                .get(&conversation)
                .filter(|r| r.send == send)
                .ok_or_else(|| fault("control", "not_found", "Send is not active"))?;
            if action == "cancel" {
                r.cancelled.store(true, Ordering::Release);
                if r.control.is_none() {
                    return Ok(json!(true));
                }
            }
            r.control
                .clone()
                .ok_or_else(|| fault("control", "conflict", "Native controls not available"))?
        };
        match action {
            "cancel" => {
                handle.submit().await?;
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
fn external(call: &Value) -> bool {
    let name = call["function"]["name"].as_str().unwrap_or("");
    let trusted = |s: &str| {
        matches!(
            s,
            "ExtensionDeploy"
                | "ExtensionList"
                | "ExtensionOpen"
                | "SendMessage"
                | "ListConversations"
                | "RequestWorkspaceAccess"
        )
    };
    if trusted(name) {
        return true;
    }
    if name == "Execute" || name == "TerminalRun" {
        let args = &call["function"]["arguments"];
        let v = if let Some(s) = args.as_str() {
            serde_json::from_str::<Value>(s).unwrap_or(Value::Null)
        } else {
            args.clone()
        };
        if name == "TerminalRun" {
            return v["sandbox"] == false;
        }
        return v["calls"].as_array().is_some_and(|a| {
            a.iter().any(|c| {
                c["tool"].as_str().is_some_and(trusted)
                    || c["tool"] == "TerminalRun" && c["data"]["sandbox"] == false
            })
        });
    }
    false
}
async fn drive(l: &mut RequestLifecycle<'_>, cancel: &AtomicBool) -> Result<(), HHError> {
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(fault("send", "cancelled", "Send cancelled"));
        }
        l.declare().await?;
        l.start().await?;
        let mut retries = 0u8;
        loop {
            if cancel.load(Ordering::Acquire) {
                return Err(fault("send", "cancelled", "Send cancelled"));
            }
            if matches!(l.pause_state(), PauseState::Paused | PauseState::Resuming) {
                pump(l).await?;
                continue;
            }
            let status = match l.status().await {
                Ok(s) => s,
                Err(_e) if matches!(l.phase(), RequestPhase::RetryAvailable(_)) && retries < 3 => {
                    retries += 1;
                    let deadline =
                        tokio::time::Instant::now() + Duration::from_secs(5 * u64::from(retries));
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
                    l.retry(3).await?;
                    continue;
                }
                Err(e) => return Err(e),
            };
            if status.can_complete() {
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
                    l.approve_tools(&batch).await?;
                    continue;
                }
            }
            let next = &status.raw["next_tool"];
            if (status.model_finished || status.raw.get("ready_tools").is_none())
                && next["ready"] == true
            {
                if external(&next["tool_call"]) {
                    return Err(fault(
                        "send",
                        "unavailable",
                        "Trusted Host extension gate is not installed in Rust",
                    ));
                }
                let index = uint64_value(&next["tool_index"]).ok_or_else(poisoned)?;
                l.approve_tool(index, &next["tool_call"]).await?;
                continue;
            }
            pump(l).await?;
        }
        if l.phase() == RequestPhase::Finished {
            l.close().await?;
            return Ok(());
        }
    }
}
impl RootOperations for RootCoordinator {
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
                Route::ToolProgress | Route::ToolResult => {
                    self.0
                        .tools
                        .execute(route, input.ok_or_else(poisoned)?.value)
                        .await
                }
                _ => self.0.catalog_ops.execute(route, input).await,
            }
        })
    }
    fn fence(&self) {
        self.0.closing.store(true, Ordering::Release);
        self.0.catalog_ops.fence();
        if let Ok(mut s) = self.0.state.lock() {
            s.core.begin_shutdown();
            for run in s.runs.values() {
                run.cancelled.store(true, Ordering::Release);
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
                .filter_map(|r| r.control.clone())
                .collect::<Vec<_>>();
            for control in controls {
                tokio::spawn(async move {
                    let _ = control.submit().await;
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
