//! Send admission/receipt coordinator. A lost HTTP receipt is not rejection;
//! native EOF is not the durable terminal marker. All accepted jobs own their
//! completion until the actual executor release settles.
use super::{
    local_config::ChatLocalConfig,
    model_catalog::ModelCatalog,
    presentation::{PresentationOwner, SendIdentity},
    repository_store::RepositoryStore,
    root_endpoint_client::RootEndpointClient,
    send_model::{self, PreparedSend},
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue as W},
};
use futures_util::future::BoxFuture;
use indexmap::IndexSet;
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex as SyncMutex, Weak, atomic::{AtomicU8, Ordering}},
};
use tokio::sync::{Mutex, watch};
use tokio_util::sync::CancellationToken;
pub type SendResult<T> = Result<T, WireHhError>;
type R<T> = SendResult<T>;
fn err(op: &str, kind: &str, msg: &str) -> WireHhError {
    HhError::new("chat_workspace", op, kind, msg).into()
}
fn fault(msg: &str) -> WireHhError {
    err("executor.send", "validation_error", msg)
}
fn st(s: &str) -> W {
    W::String(s.into())
}
fn tx(s: &WireText) -> W {
    W::String(s.clone())
}
fn obj<const N: usize>(p: [(&str, W); N]) -> W {
    W::Object(p.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn put(v: &mut W, k: &str, x: W) {
    if let W::Object(m) = v {
        m.insert(k.into(), x);
    }
}
fn identity_wire(id: &SendIdentity) -> W {
    obj([
        ("conversationId", tx(&id.conversation_id)),
        ("sendId", tx(&id.send_id)),
    ])
}
fn rejected_wire(id: &SendIdentity) -> W {
    let mut value=identity_wire(id);
    put(&mut value,"accepted",W::Bool(false));
    value
}
fn error_wire(e: &WireHhError) -> W {
    obj([
        ("source", tx(&e.source)),
        ("operation", tx(&e.operation)),
        ("type", tx(&e.kind)),
        ("message", tx(&e.message)),
        ("data", W::Array(e.data.clone())),
        (
            "causes",
            W::Array(e.causes.iter().map(error_wire).collect()),
        ),
    ])
}
fn cleanup_error(id: &SendIdentity, original: WireHhError, release: WireHhError) -> WireHhError {
    let mut e = err(
        "executor.send",
        "cleanup_error",
        "Executor admission and release both failed",
    );
    e.data.push(identity_wire(id));
    e.causes = vec![original, release];
    e
}
fn definitive(e: &WireHhError) -> bool {
    e.source == "root"
        && matches!(
            e.kind.as_str(),
            Some("validation_error" | "not_found" | "unavailable" | "conflict" | "capacity")
        )
}
#[derive(Clone, Debug, PartialEq)]
pub struct TerminalReceipt {
    pub identity: SendIdentity,
    pub status: WireText,
    pub error: Option<WireHhError>,
    pub through_position: Option<WireText>,
    pub retract_user_message: bool,
    pub error_occurrence_id: Option<WireText>,
}
impl TerminalReceipt {
    pub fn from_wire(frame: &W) -> R<Self> {
        let m = frame
            .as_object()
            .ok_or_else(|| fault("Invalid durable Send receipt"))?;
        if m.keys().any(|k| {
            !matches!(
                k.as_str(),
                Some("kind" | "conversationId" | "sendId" | "status" | "error" | "throughPosition" | "retractUserMessage" | "errorOccurrenceId")
            )
        }) || frame.get("kind").and_then(W::as_str) != Some("send_finished")
        {
            return Err(fault("Invalid durable Send receipt"));
        }
        let field = |k| {
            frame
                .get(k)
                .and_then(W::as_text)
                .cloned()
                .ok_or_else(|| fault("Invalid durable Send receipt"))
        };
        let identity = SendIdentity::new(field("conversationId")?, field("sendId")?)?;
        let status = field("status")?;
        if !matches!(status.as_str(), Some("completed" | "failed")) {
            return Err(fault("Invalid durable Send receipt"));
        }
        let error = frame
            .get("error")
            .map(|v| {
                WireHhError::from_http_json(v.clone())
                    .map_err(|_| fault("Invalid durable Send receipt error"))
            })
            .transpose()?;
        let through_position = frame
            .get("throughPosition")
            .map(|v| {
                v.as_text()
                    .filter(|t| {
                        t.as_str().is_some_and(|s| {
                            !s.is_empty()
                                && !s.starts_with('0')
                                && s.bytes().all(|b| b.is_ascii_digit())
                        })
                    })
                    .cloned()
                    .ok_or_else(|| fault("Invalid durable Send receipt position"))
            })
            .transpose()?;
        let retract_user_message = match frame.get("retractUserMessage") {
            None => false,
            Some(W::Bool(true)) if status == "failed" => true,
            _ => return Err(fault("Invalid Send retraction receipt")),
        };
        let error_occurrence_id = frame.get("errorOccurrenceId").map(|v| {
            v.as_text().filter(|v| v.as_str().is_some_and(|s| !s.is_empty())).cloned()
                .ok_or_else(|| fault("Invalid Send error occurrence identity"))
        }).transpose()?;
        Ok(Self {
            identity,
            status,
            error,
            through_position,
            retract_user_message,
            error_occurrence_id,
        })
    }
}
/// Actual executor capability. No default implementation: the runtime may not
/// hand a Send to Root until this owner confirms its Native lease/child.
pub trait SendExecutor: Send + Sync {
    fn prepare(&self, id: SendIdentity, terminal_directory: PathBuf) -> BoxFuture<'_, R<()>>;
    fn release(&self, id: SendIdentity) -> BoxFuture<'_, R<()>>;
}
/// Hooks are synchronous nonreentrant notifications; the completion hook is
/// explicitly asynchronous and owns title/draft handoff, not lease release.
pub trait SendEvents: Send + Sync {
    fn emit(&self, name: &str, payload: W) -> R<()>;
    fn begin_send(&self, id: &SendIdentity) -> R<()>;
    fn end_send(&self, id: &SendIdentity) -> R<()>;
    fn deny_approvals(&self, id: &SendIdentity) -> R<()>;
    fn bind_unsent(&self, id: &SendIdentity) -> R<()>;
    fn discard_finished_drafts(&self, id: &SendIdentity) -> R<()>;
    fn after_terminal(&self, receipt: TerminalReceipt, original_request: W)
    -> BoxFuture<'_, R<()>>;
}
pub trait SendRuntime: Send + Sync + 'static {
    fn retry_maximum(&self) -> u8 { 0 }
    fn validate_link(&self, id: &SendIdentity) -> R<()>;
    fn prepare_model(&self, request: W) -> BoxFuture<'_, R<PreparedSend>>;
    fn prepare_executor(&self, prepared: PreparedSend) -> BoxFuture<'_, R<()>>;
    fn save_selection(&self, prepared: PreparedSend) -> BoxFuture<'_, R<()>>;
    fn begin_presentation(&self, prepared: PreparedSend) -> BoxFuture<'_, R<()>>;
    fn admit_root(&self, payload: W) -> BoxFuture<'_, R<W>>;
    fn finish_presentation(&self, id: SendIdentity) -> BoxFuture<'_, R<()>>;
    fn file_changes_finish(&self, id: SendIdentity) -> BoxFuture<'_, R<Option<W>>>;
    fn release_executor(&self, id: SendIdentity) -> BoxFuture<'_, R<()>>;
    fn emit(&self, name: &str, payload: W) -> R<()>;
    fn deny_approvals(&self, id: &SendIdentity) -> R<()>;
    fn bind_unsent(&self, id: &SendIdentity) -> R<()>;
    fn discard_finished_drafts(&self, id: &SendIdentity) -> R<()>;
    fn submit_cancel(&self, id: SendIdentity, reason: &'static str, request_id: String) -> BoxFuture<'_, R<()>>;
    fn after_terminal(&self, receipt: TerminalReceipt, request: W) -> BoxFuture<'_, R<()>>;
}
/// Concrete composition of the already migrated owners. A future Native
/// executor must supply the required prepare/release capability; construction
/// does not silently substitute a no-op executor.
pub struct ComposedSendRuntime {
    retry_maximum: AtomicU8,
    config: ChatLocalConfig,
    repository: Arc<RepositoryStore>,
    models: Arc<Mutex<ModelCatalog>>,
    presentation: Arc<PresentationOwner>,
    root: Arc<RootEndpointClient>,
    executor: Arc<dyn SendExecutor>,
    events: Arc<dyn SendEvents>,
}
impl ComposedSendRuntime {
    pub fn new(
        config: ChatLocalConfig,
        repository: Arc<RepositoryStore>,
        models: Arc<Mutex<ModelCatalog>>,
        presentation: Arc<PresentationOwner>,
        root: Arc<RootEndpointClient>,
        executor: Arc<dyn SendExecutor>,
        events: Arc<dyn SendEvents>,
    ) -> Self {
        Self {
            retry_maximum: AtomicU8::new(0),
            config,
            repository,
            models,
            presentation,
            root,
            executor,
            events,
        }
    }
    pub fn set_retry_maximum(&self, maximum: u8) {
        assert!(maximum <= 5, "validated retry policy");
        self.retry_maximum.store(maximum, Ordering::Release);
    }
}
impl SendRuntime for ComposedSendRuntime {
    fn retry_maximum(&self) -> u8 {
        self.retry_maximum.load(Ordering::Acquire)
    }
    fn validate_link(&self, id: &SendIdentity) -> R<()> {
        self.repository
            .require_link(
                id.conversation_id
                    .as_str()
                    .ok_or_else(|| fault("Invalid conversationId"))?,
            )
            .map(|_| ())
    }
    fn prepare_model(&self, request: W) -> BoxFuture<'_, R<PreparedSend>> {
        Box::pin(async move {
            let id = send_model::request_identity(&request)?;
            let link = self.repository.require_link(
                id.conversation_id
                    .as_str()
                    .ok_or_else(|| fault("Invalid conversationId"))?,
            )?;
            let captured = {
                let models = self.models.lock().await;
                send_model::capture_model(&models, &link, &request)?
            };
            let config = self.config.clone();
            tokio::task::spawn_blocking(move || {
                send_model::prepare_model(&config, &link, &request, captured)
            })
            .await
            .map_err(|e| {
                WireHhError::from(HhError::from_std_error(
                    "chat_workspace",
                    "executor.send",
                    &e,
                ))
            })?
        })
    }
    fn prepare_executor(&self, p: PreparedSend) -> BoxFuture<'_, R<()>> {
        self.executor.prepare(p.identity, p.terminal_directory)
    }
    fn save_selection(&self, p: PreparedSend) -> BoxFuture<'_, R<()>> {
        Box::pin(async move {
            let link = self.repository.require_link(
                p.identity
                    .conversation_id
                    .as_str()
                    .ok_or_else(|| fault("Invalid conversationId"))?,
            )?;
            let vendor = link
                .chat_vendor_extension_id
                .as_ref()
                .map(|v| WireText::from(v.as_str()));
            let receipt = {
                let mut models = self.models.lock().await;
                models.save_model(p.identity.conversation_id, vendor.as_ref(), &p.selection)?
            };
            receipt.await
        })
    }
    fn begin_presentation(&self, p: PreparedSend) -> BoxFuture<'_, R<()>> {
        Box::pin(async move {
            self.presentation.ensure_started().await?;
            self.presentation.begin(&p.identity, &p.profile).await?;
            self.events.begin_send(&p.identity)
        })
    }
    fn admit_root(&self, payload: W) -> BoxFuture<'_, R<W>> {
        Box::pin(async move { self.root.send(payload, &CancellationToken::new()).await })
    }
    fn finish_presentation(&self, id: SendIdentity) -> BoxFuture<'_, R<()>> {
        Box::pin(async move { self.presentation.finish(&id, None).await.map(|_| ()) })
    }
    fn file_changes_finish(&self, id: SendIdentity) -> BoxFuture<'_, R<Option<W>>> {
        Box::pin(async move { self.presentation.file_changes_finish(&id, None).await })
    }
    fn release_executor(&self, id: SendIdentity) -> BoxFuture<'_, R<()>> {
        Box::pin(async move {
            self.executor.release(id.clone()).await?;
            self.events.end_send(&id)
        })
    }
    fn emit(&self, name: &str, payload: W) -> R<()> {
        self.events.emit(name, payload)
    }
    fn deny_approvals(&self, id: &SendIdentity) -> R<()> {
        self.events.deny_approvals(id)
    }
    fn bind_unsent(&self, id: &SendIdentity) -> R<()> {
        self.events.bind_unsent(id)
    }
    fn discard_finished_drafts(&self, id: &SendIdentity) -> R<()> {
        self.events.discard_finished_drafts(id)
    }
    fn submit_cancel(&self, id: SendIdentity, reason: &'static str, request_id: String) -> BoxFuture<'_, R<()>> {
        Box::pin(async move {
            self.root.control(obj([
                ("action", st("cancel")),
                ("conversationId", tx(&id.conversation_id)),
                ("sendId", tx(&id.send_id)),
                ("reason", st(reason)),
                ("requestId", st(&request_id)),
            ]), &CancellationToken::new()).await?;
            Ok(())
        })
    }
    fn after_terminal(&self, receipt: TerminalReceipt, request: W) -> BoxFuture<'_, R<()>> {
        self.events.after_terminal(receipt, request)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SendPhase {
    Preparing,
    Handoff,
    Accepted,
    Uncertain,
    Rejected,
    Releasing,
    ReleaseFailed,
}
struct JobState {
    phase: SendPhase,
    native_acceptance: Option<W>,
    errors: HashMap<WireText, W>,
    model_selection: Option<W>,
    terminal: Option<TerminalReceipt>,
    terminal_ready: bool,
    cancel_requested: bool,
    terminal_finish_requests: HashSet<(WireText, WireText)>,
    terminal_controls: usize,
}
struct Job {
    external_cancel: CancellationToken,
    retry_maximum: u8,
    id: SendIdentity,
    request: W,
    fingerprint: String,
    state: SyncMutex<JobState>,
    admission: watch::Sender<Option<R<W>>>,
    native_receipt: watch::Sender<Option<R<W>>>,
    finished: watch::Sender<Option<R<()>>>,
}
impl Job {
    fn new(id: SendIdentity, request: W, retry_maximum: u8) -> Self {
        let fingerprint = request.to_json();
        let (admission, _) = watch::channel(None);
        let (native_receipt, _) = watch::channel(None);
        let (finished, _) = watch::channel(None);
        Self {
            external_cancel: CancellationToken::new(),
            retry_maximum,
            id,
            request,
            fingerprint,
            state: SyncMutex::new(JobState {
                phase: SendPhase::Preparing,
                native_acceptance: None,
                errors: HashMap::new(),
                model_selection: None,
                terminal: None,
                terminal_ready: false,
                cancel_requested: false,
                terminal_finish_requests: HashSet::new(),
                terminal_controls: 0,
            }),
            admission,
            native_receipt,
            finished,
        }
    }
}
async fn receipt<T: Clone>(mut receiver: watch::Receiver<Option<R<T>>>) -> R<T> {
    loop {
        if let Some(r) = receiver.borrow_and_update().clone() {
            return r;
        }
        receiver.changed().await.map_err(|_| {
            err(
                "executor.send",
                "state_error",
                "Owned operation lost its completion receipt",
            )
        })?;
    }
}
struct State {
    jobs: HashMap<SendIdentity, Arc<Job>>,
    agent_reservations: HashMap<WireText, uuid::Uuid>,
    attempted_conversations: HashSet<WireText>,
    recent: IndexSet<SendIdentity>,
    undo: HashSet<WireText>,
    permission_writes: usize,
    closed: bool,
    lanes: HashMap<WireText, Weak<Mutex<()>>>,
}
pub struct SendCoordinator {
    runtime: Arc<dyn SendRuntime>,
    state: SyncMutex<State>,
}
impl SendCoordinator {
    pub fn new(runtime: Arc<dyn SendRuntime>) -> Arc<Self> {
        Arc::new(Self {
            runtime,
            state: SyncMutex::new(State {
                jobs: HashMap::new(),
                agent_reservations: HashMap::new(),
                attempted_conversations: HashSet::new(),
                recent: IndexSet::new(),
                undo: HashSet::new(),
                permission_writes: 0,
                closed: false,
                lanes: HashMap::new(),
            }),
        })
    }
    fn lane(&self, conversation: &WireText) -> R<Arc<Mutex<()>>> {
        let mut s = self.state.lock().unwrap();
        if s.closed {
            return Err(fault("Chat Workspace service is closing"));
        }
        s.lanes.retain(|_, v| v.strong_count() > 0);
        if let Some(lane) = s.lanes.get(conversation).and_then(Weak::upgrade) {
            return Ok(lane);
        }
        let lane = Arc::new(Mutex::new(()));
        s.lanes.insert(conversation.clone(), Arc::downgrade(&lane));
        Ok(lane)
    }
    fn existing(&self, id: &SendIdentity, fingerprint: &str) -> R<Option<Arc<Job>>> {
        let s = self.state.lock().unwrap();
        if s.closed {
            return Err(fault("Chat Workspace service is closing"));
        }
        if s.recent.contains(id) {
            return Err(fault("Send was already completed by Root"));
        }
        if let Some(job) = s.jobs.get(id) {
            if job.fingerprint != fingerprint {
                return Err(fault("Send ID was reused with another payload"));
            }
            return Ok(Some(job.clone()));
        }
        Ok(None)
    }
    /// Once admitted, the job runs independently of a dropped HTTP caller.
    /// Duplicates join the exact original admission receipt.
    pub async fn send(self: &Arc<Self>, request: W) -> R<W> {
        self.send_inner(request, None, false).await
    }
    /// Renderer success is the actual native registration receipt, not HTTP ACK.
    pub async fn send_confirmed(self: &Arc<Self>, request: W) -> R<W> {
        self.send_inner(request, None, true).await
    }
    pub(crate) async fn send_agent_reserved(
        self: &Arc<Self>,
        request: W,
        reservation: &AgentReservation,
        source: &SendIdentity,
        cancel: &CancellationToken,
    ) -> R<W> {
        if cancel.is_cancelled() {
            return Err(fault("Sending Session no longer owns this tool call"));
        }
        self.agent_source(source, "SendMessage")?;
        self.send_inner(request, Some(reservation), false).await
    }
    async fn send_inner(
        self: &Arc<Self>,
        request: W,
        reservation: Option<&AgentReservation>,
        native: bool,
    ) -> R<W> {
        let id = send_model::request_identity(&request)?;
        self.runtime.validate_link(&id)?;
        let fingerprint = request.to_json();
        if let Some(job) = self.existing(&id, &fingerprint)? {
            return receipt(if native { job.native_receipt.subscribe() } else { job.admission.subscribe() }).await;
        }
        let lane = self.lane(&id.conversation_id)?;
        let guard = lane.lock().await;
        if let Some(job) = self.existing(&id, &fingerprint)? {
            drop(guard);
            return receipt(if native { job.native_receipt.subscribe() } else { job.admission.subscribe() }).await;
        }
        // Link lifetime may have changed while waiting for this lane.
        self.runtime.validate_link(&id)?;
        let job = Arc::new(Job::new(id.clone(), request, self.runtime.retry_maximum()));
        {
            let mut s = self.state.lock().unwrap();
            if s.closed {
                return Err(fault("Chat Workspace service is closing"));
            }
            if s.undo.contains(&id.conversation_id) {
                return Err(fault("Conversation has an active Undo"));
            }
            match (s.agent_reservations.get(&id.conversation_id), reservation) {
                (None, None) => {}
                (Some(token), Some(r))
                    if r.conversation == id.conversation_id && *token == r.token => {}
                _ => return Err(fault("Conversation has an active agent admission")),
            }
            if s.jobs
                .keys()
                .any(|existing| existing.conversation_id == id.conversation_id)
            {
                return Err(fault("Conversation already owns an active Send admission"));
            }
            s.attempted_conversations.insert(id.conversation_id.clone());
            s.agent_reservations.remove(&id.conversation_id);
            s.jobs.insert(id, job.clone());
        }
        let coordinator = self.clone();
        let owned = job.clone();
        tokio::spawn(async move {
            coordinator.run_admission(owned).await;
        });
        drop(guard);
        receipt(if native { job.native_receipt.subscribe() } else { job.admission.subscribe() }).await
    }
    /// FIFO permission-write admission; later Sends cannot insert while an
    /// earlier writer waits for the actual preceding Send release receipt.
    pub async fn permission_write<T, F, Fut>(&self, conversation: &WireText, work: F) -> R<T>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = R<T>>,
    {
        let lane = self.lane(conversation)?;
        let _guard = lane.lock().await;
        let pending: Vec<_> = {
            let mut s = self.state.lock().unwrap();
            if s.closed {
                return Err(fault("Chat Workspace service is closing"));
            }
            s.permission_writes += 1;
            s.jobs
                .values()
                .filter(|j| &j.id.conversation_id == conversation)
                .map(|j| j.finished.subscribe())
                .collect()
        };
        let _write = PermissionWriteGuard(self);
        for pending in pending {
            receipt(pending).await?;
        }
        if self.state.lock().unwrap().closed {
            return Err(fault("Chat Workspace service is closing"));
        }
        work().await
    }
    pub async fn begin_undo(self: &Arc<Self>, conversation: WireText) -> R<UndoGuard> {
        let lane = self.lane(&conversation)?;
        let _guard = lane.lock().await;
        let mut s = self.state.lock().unwrap();
        if s.closed
            || s.jobs.keys().any(|id| id.conversation_id == conversation)
            || s.agent_reservations.contains_key(&conversation)
            || !s.undo.insert(conversation.clone())
        {
            return Err(fault("Conversation has an active Send or Undo"));
        }
        Ok(UndoGuard {
            coordinator: self.clone(),
            conversation,
        })
    }
    pub fn owns_send(&self, id: &SendIdentity) -> bool {
        self.state.lock().unwrap().jobs.contains_key(id)
    }
    pub(crate) fn external_cancel(&self, id: &SendIdentity) -> R<CancellationToken> {
        self.agent_source(id, "external_tool")?;
        self.state.lock().unwrap().jobs.get(id).map(|j|j.external_cancel.clone())
            .ok_or_else(||fault("External tool Send ended"))
    }
    pub(crate) fn agent_source(&self, id: &SendIdentity, op: &str) -> R<W> {
        let s = self.state.lock().unwrap();
        if !s.closed && !s.undo.contains(&id.conversation_id) {
            if let Some(job) = s.jobs.get(id) {
                let state = job.state.lock().unwrap();
                if matches!(
                    state.phase,
                    SendPhase::Handoff | SendPhase::Accepted | SendPhase::Uncertain
                ) && state.terminal.is_none()
                    && !state.cancel_requested
                {
                    if let Some(items) = &state.model_selection {
                        return Ok(items.clone());
                    }
                }
            }
        }
        Err(err(
            op,
            "state_error",
            "Sending Session no longer owns this tool call",
        ))
    }
    pub(crate) fn agent_status(&self, conversation: &WireText) -> Option<bool> {
        let s = self.state.lock().unwrap();
        if s.closed || s.undo.contains(conversation) {
            return None;
        }
        Some(
            s.agent_reservations.contains_key(conversation)
                || s.jobs.values().any(|j| {
                    &j.id.conversation_id == conversation
                        && j.state.lock().unwrap().terminal.is_none()
                }),
        )
    }
    pub(crate) async fn wait_agent_target_admission(
        &self,
        source: &SendIdentity,
        conversation: &WireText,
        cancel: &CancellationToken,
    ) -> R<()> {
        let job = self
            .state
            .lock()
            .unwrap()
            .jobs
            .values()
            .find(|j| &j.id.conversation_id == conversation)
            .cloned();
        if let Some(job) = job {
            if job.id != *source
                && matches!(
                    job.state.lock().unwrap().phase,
                    SendPhase::Preparing | SendPhase::Handoff | SendPhase::Uncertain
                )
            {
                let admission = tokio::select! { biased; _=cancel.cancelled()=>return Err(fault("Sending Session no longer owns this tool call")), r=receipt(job.admission.subscribe())=>r? };
                if admission.get("accepted") != Some(&W::Bool(true)) {
                    return Err(fault("Target Send was not admitted"));
                }
            }
        }
        Ok(())
    }
    pub(crate) fn with_agent_target<T>(
        &self,
        source: &SendIdentity,
        conversation: &WireText,
        work: impl FnOnce(&SendIdentity, bool) -> R<T>,
    ) -> R<Option<T>> {
        let s = self.state.lock().unwrap();
        if s.closed || s.undo.contains(conversation) {
            return Err(fault("Target conversation is being deleted or undone"));
        }
        if s.agent_reservations.contains_key(conversation) {
            return Err(fault("Target conversation already owns a Send admission"));
        }
        let sender = s
            .jobs
            .get(source)
            .ok_or_else(|| fault("Sending Session no longer owns this tool call"))?;
        {
            let state = sender.state.lock().unwrap();
            if state.cancel_requested
                || state.terminal.is_some()
                || !matches!(
                    state.phase,
                    SendPhase::Handoff | SendPhase::Accepted | SendPhase::Uncertain
                )
            {
                return Err(fault("Sending Session no longer owns this tool call"));
            }
        }
        let Some(job) = s
            .jobs
            .values()
            .find(|j| &j.id.conversation_id == conversation)
        else {
            return Ok(None);
        };
        let state = job.state.lock().unwrap();
        if state.cancel_requested
            || state
                .terminal
                .as_ref()
                .is_some_and(|t| t.status != "completed")
            || matches!(
                state.phase,
                SendPhase::Rejected | SendPhase::ReleaseFailed | SendPhase::Preparing
            )
        {
            return Err(fault("Target Send is cancelled, failed or not admitted"));
        }
        if state.terminal.is_none() && state.phase != SendPhase::Accepted && job.id != *source {
            return Err(fault("Target Send was not admitted"));
        }
        work(&job.id, state.terminal.is_some()).map(Some)
    }
    pub(crate) async fn reserve_agent(
        self: &Arc<Self>,
        conversation: WireText,
    ) -> R<AgentReservation> {
        let lane = self.lane(&conversation)?;
        let _guard = lane.lock().await;
        let mut s = self.state.lock().unwrap();
        if s.closed
            || s.undo.contains(&conversation)
            || s.agent_reservations.contains_key(&conversation)
            || s.jobs.keys().any(|j| j.conversation_id == conversation)
        {
            return Err(fault("Target conversation already owns a Send admission"));
        }
        let token = uuid::Uuid::new_v4();
        s.agent_reservations.insert(conversation.clone(), token);
        Ok(AgentReservation {
            coordinator: self.clone(),
            conversation,
            token,
        })
    }
    /// Conservative lifetime marker used only with a conversation that this
    /// workspace itself created. It is not terminal drain evidence.
    pub fn attempted_send(&self, conversation: &WireText) -> bool {
        self.state
            .lock()
            .unwrap()
            .attempted_conversations
            .contains(conversation)
    }
    pub fn phase(&self, id: &SendIdentity) -> Option<SendPhase> {
        self.state
            .lock()
            .unwrap()
            .jobs
            .get(id)
            .map(|j| j.state.lock().unwrap().phase)
    }
    pub(crate) fn require_terminal_send(&self, id: &SendIdentity) -> R<()> {
        let state = self.state.lock().unwrap();
        if !state.closed
            && let Some(job) = state.jobs.get(id)
        {
            let s = job.state.lock().unwrap();
            if s.phase == SendPhase::Accepted && s.terminal.is_none() {
                return Ok(());
            }
        }
        let mut e = err(
            "terminal_finish_early",
            "validation_error",
            "Native Send is not currently owned by Chat",
        );
        e.data.push(identity_wire(id));
        Err(e)
    }
    /// Called while presentation owns the exact active terminal identity.
    /// The duplicate fence survives command failure or cancelled callers.
    /// Keep the Send lease alive until the admitted command owner settles.
    pub(crate) fn reserve_terminal_finish(
        self: &Arc<Self>,
        id: &SendIdentity,
        call: &WireText,
        terminal: &WireText,
    ) -> R<TerminalControlGuard> {
        let state = self.state.lock().unwrap();
        if !state.closed
            && let Some(job) = state.jobs.get(id)
        {
            let mut s = job.state.lock().unwrap();
            if s.phase == SendPhase::Accepted && s.terminal.is_none() {
                if !s
                    .terminal_finish_requests
                    .insert((call.clone(), terminal.clone()))
                {
                    return Err(err(
                        "terminal_finish_early",
                        "validation_error",
                        "Terminal finish-early was already requested",
                    ));
                }
                s.terminal_controls += 1;
                return Ok(TerminalControlGuard {
                    coordinator: self.clone(),
                    job: job.clone(),
                });
            }
        }
        let mut e = err(
            "terminal_finish_early",
            "validation_error",
            "Native Send is not currently owned by Chat",
        );
        e.data.push(identity_wire(id));
        Err(e)
    }
    pub fn active_count(&self) -> usize {
        self.state.lock().unwrap().jobs.len()
    }
    /// Admission fence for synchronous draft queue mutations. No Root HTTP
    /// request or asynchronous callback is made while these locks are held.
    pub fn with_draft_send<T>(
        &self,
        conversation: &WireText,
        method: &str,
        work: impl FnOnce(&SendIdentity) -> R<T>,
    ) -> R<T> {
        let state = self.state.lock().unwrap();
        if !state.closed {
            for job in state
                .jobs
                .values()
                .filter(|j| &j.id.conversation_id == conversation)
            {
                let status = job.state.lock().unwrap();
                if status.phase == SendPhase::Accepted
                    && status.terminal.is_none()
                    && !status.cancel_requested
                {
                    return work(&job.id);
                }
            }
        }
        Err(err(
            method,
            "state_error",
            "No active Send is accepting drafts",
        ))
    }
    /// A dropped HTTP receipt is not a reason to replay a reserved draft.
    pub fn has_admitted_or_finished(&self, id: &SendIdentity) -> bool {
        let s = self.state.lock().unwrap();
        s.recent.contains(id) || s.jobs.contains_key(id)
    }
    pub fn control_identity(
        &self,
        conversation: &WireText,
        send: Option<&WireText>,
        action: &str,
    ) -> R<SendIdentity> {
        let identity = {
            let s = self.state.lock().unwrap();
            let mut matching = s
                .jobs
                .values()
                .filter(|j| {
                    &j.id.conversation_id == conversation && send.is_none_or(|v| &j.id.send_id == v)
                })
                .filter(|j| {
                    let status = j.state.lock().unwrap();
                    status.terminal.is_none()
                        && !matches!(
                            status.phase,
                            SendPhase::Rejected | SendPhase::Releasing | SendPhase::ReleaseFailed
                        )
                });
            let job = matching.next().ok_or_else(|| {
                err(
                    action,
                    "state_error",
                    "No matching active Send owned by Chat",
                )
            })?;
            if matching.next().is_some() {
                return Err(err(action, "state_error", "Ambiguous active Send identity"));
            }
            let mut status = job.state.lock().unwrap();
            if status.terminal.is_some() {
                return Err(err(
                    action,
                    "state_error",
                    "No matching active Send owned by Chat",
                ));
            }
            if action == "cancel" {
                status.cancel_requested = true;
                job.external_cancel.cancel();
            }
            job.id.clone()
        };
        if action == "cancel" {
            self.runtime.deny_approvals(&identity)?;
        }
        Ok(identity)
    }
    pub fn mark_cancel_requested(&self, id: &SendIdentity) -> R<bool> {
        let job = self.state.lock().unwrap().jobs.get(id).cloned();
        if let Some(job) = job {
            job.state.lock().unwrap().cancel_requested = true;
            job.external_cancel.cancel();
            self.runtime.deny_approvals(id)?;
            Ok(true)
        } else {
            Ok(false)
        }
    }
    /// Stop is a local intent receipt. Latch it before waiting for Root's
    /// admission, then submit once against the exact admitted Send identity.
    pub fn request_cancel(self: &Arc<Self>, conversation: &WireText) -> R<SendIdentity> {
        self.request_cancel_matching(conversation, None, "user", format!("chat:{}", uuid::Uuid::new_v4()))
    }
    fn request_cancel_matching(self: &Arc<Self>, conversation: &WireText, expected: Option<&SendIdentity>, reason: &'static str, request_id: String) -> R<SendIdentity> {
        let (job, first) = {
            let state = self.state.lock().unwrap();
            let job = state.jobs.values().find(|j| &j.id.conversation_id == conversation
                && expected.is_none_or(|id| &j.id == id)
                && { let s = j.state.lock().unwrap(); s.terminal.is_none() &&
                    matches!(s.phase, SendPhase::Preparing | SendPhase::Handoff | SendPhase::Accepted | SendPhase::Uncertain) })
                .cloned().ok_or_else(|| err("cancel", "state_error", "No matching active Send owned by Chat"))?;
            let mut status = job.state.lock().unwrap();
            let first = !status.cancel_requested;
            status.cancel_requested = true;
            job.external_cancel.cancel();
            drop(status);
            (job, first)
        };
        let id = job.id.clone();
        if first {
            if let Err(e) = self.runtime.deny_approvals(&id) { self.report(e); }
            let owner = self.clone();
            tokio::spawn(async move {
                // Preflight cancellation releases locally. During handoff
                // never race a cancel HTTP request ahead of Root admission.
                let receipt = receipt(job.admission.subscribe()).await;
                let submit = {
                    let status = job.state.lock().unwrap();
                    status.terminal.is_none() && matches!(status.phase, SendPhase::Accepted | SendPhase::Uncertain)
                        && (receipt.as_ref().is_ok_and(|r| r.get("accepted").and_then(W::as_bool) == Some(true))
                            || status.phase == SendPhase::Uncertain)
                };
                if submit {
                    if let Err(e) = owner.runtime.submit_cancel(job.id.clone(), reason, request_id).await {
                        let ended = job.state.lock().unwrap().terminal.is_some();
                        if !ended { owner.report(e); }
                    }
                }
            });
        }
        Ok(id)
    }
    pub fn close(&self) -> R<()> {
        let mut s = self.state.lock().unwrap();
        if !s.jobs.is_empty()
            || !s.undo.is_empty()
            || !s.agent_reservations.is_empty()
            || s.permission_writes != 0
        {
            return Err(fault(
                "Cannot close Workspace with active Sends, Undo or permission writes",
            ));
        }
        s.closed = true;
        Ok(())
    }
    /// A durable seal is emitted before the Native executor is released. On
    /// shutdown, join releases already in progress instead of racing that seal.
    /// Active or uncertain Sends without a terminal receipt still fail closed.
    pub async fn close_and_drain(&self) -> R<()> {
        let releases = {
            let mut s = self.state.lock().unwrap();
            if !s.undo.is_empty()
                || !s.agent_reservations.is_empty()
                || s.permission_writes != 0
                || s.jobs.values().any(|job| {
                    let state = job.state.lock().unwrap();
                    state.phase != SendPhase::Releasing || state.terminal.is_none()
                })
            {
                return Err(fault(
                    "Cannot close Workspace with active Sends, Undo or permission writes",
                ));
            }
            s.closed = true;
            s.jobs
                .values()
                .map(|job| job.finished.subscribe())
                .collect::<Vec<_>>()
        };
        for release in releases {
            receipt(release).await?;
        }
        self.close()
    }
    fn report(&self, e: WireHhError) {
        let _ = self.runtime.emit("workspace_error", error_wire(&e));
    }
    fn render_error(&self, id: &SendIdentity, occurrence: &WireText, error: W) -> R<()> {
        let row = obj([
            ("type", st("error")),
            ("id", st(&format!("error:{}:{}:{}", id.conversation_id.as_str().unwrap_or(""), id.send_id.as_str().unwrap_or(""), occurrence.as_str().unwrap_or("")))),
            ("sendId", tx(&id.send_id)),
            ("error", error),
        ]);
        let mut payload = identity_wire(id);
        put(&mut payload, "row", row);
        put(&mut payload, "initial", W::Bool(true));
        self.runtime.emit("presentation.render", payload)
    }
    fn local_error(&self, job: &Job, error: &WireHhError) -> String {
        let occurrence = format!("chat:{}", uuid::Uuid::new_v4());
        let mut lifecycle = identity_wire(&job.id);
        put(&mut lifecycle, "kind", st("workspace_send_failed"));
        put(&mut lifecycle, "occurrenceId", st(&occurrence));
        put(&mut lifecycle, "error", error_wire(error));
        if let Err(e) = self.runtime.emit("send_lifecycle", lifecycle) {
            self.report(e);
        }
        if let Err(e) = self.render_error(&job.id, &WireText::from(occurrence.clone()), error_wire(error)) {
            self.report(e);
        }
        occurrence
    }
    pub fn stream_failed(self: &Arc<Self>, error: &WireHhError) {
        let jobs:Vec<_>=self.state.lock().unwrap().jobs.values().cloned().collect();
        for job in jobs {
            let state=job.state.lock().unwrap();
            if state.terminal.is_none()
                && matches!(state.phase,SendPhase::Preparing|SendPhase::Handoff|SendPhase::Accepted|SendPhase::Uncertain) {
                let pending = state.native_acceptance.is_none();
                drop(state);
                let occurrence = self.local_error(&job,error);
                if pending {
                    job.native_receipt.send_if_modified(|v| {
                        if v.is_none(){*v=Some(Err(error.clone()));true}else{false}
                    });
                }
                // Stop the exact affected job through the normal admission
                // fence. Never turn a transport error into a durable seal.
                if let Err(e) = self.request_cancel_matching(&job.id.conversation_id, Some(&job.id), "workspace_error", occurrence) {
                    if job.state.lock().unwrap().terminal.is_none() { self.report(e); }
                }
            }
        }
    }
    pub fn on_native_accepted(&self, frame: &W) -> R<bool> {
        let id = SendIdentity::from_frame(frame)?;
        let Some(job) = self.state.lock().unwrap().jobs.get(&id).cloned() else {
            return Ok(false);
        };
        let mut state = job.state.lock().unwrap();
        if let Some(previous) = &state.native_acceptance {
            return if previous == frame { Ok(false) } else { Err(fault("Native acceptance receipt changed")) };
        }
        if !matches!(state.phase, SendPhase::Handoff | SendPhase::Accepted | SendPhase::Uncertain) || state.terminal.is_some() {
            return Err(fault("Native acceptance outside its admitted Send"));
        }
        let mut activity = identity_wire(&id);
        put(&mut activity, "status", st("running"));
        self.runtime.emit("activity", activity)?;
        state.native_acceptance = Some(frame.clone());
        let mut accepted = identity_wire(&id);
        put(&mut accepted, "accepted", W::Bool(true));
        job.native_receipt.send_replace(Some(Ok(accepted)));
        Ok(true)
    }
    pub fn on_native_error(&self, frame: &W) -> R<bool> {
        let id = SendIdentity::from_frame(frame)?;
        let occurrence = frame.get("occurrenceId").and_then(W::as_text)
            .filter(|v| v.as_str().is_some_and(|s| !s.is_empty()))
            .ok_or_else(|| fault("Invalid Send error occurrence identity"))?;
        let error = frame.get("error").cloned().ok_or_else(|| fault("Missing Send error"))?;
        WireHhError::from_http_json(error.clone()).map_err(|_| fault("Invalid Send error"))?;
        let Some(job) = self.state.lock().unwrap().jobs.get(&id).cloned() else {
            return Ok(false);
        };
        let mut state = job.state.lock().unwrap();
        if let Some(previous) = state.errors.get(occurrence) {
            return if previous == frame { Ok(false) } else { Err(fault("Send error occurrence changed")) };
        }
        self.render_error(&id, occurrence, error)?;
        state.errors.insert(occurrence.clone(), frame.clone());
        Ok(true)
    }
    fn finish_local(&self, job: &Arc<Job>, remember: bool) {
        let mut s = self.state.lock().unwrap();
        if s.jobs.get(&job.id).is_some_and(|j| Arc::ptr_eq(j, job)) {
            s.jobs.remove(&job.id);
        }
        if remember {
            s.recent.insert(job.id.clone());
            if s.recent.len() > 2048 {
                s.recent.shift_remove_index(0);
            }
        }
        job.finished.send_replace(Some(Ok(())));
    }
    async fn release_local(&self, job: &Arc<Job>, remember: bool) -> R<()> {
        match self.runtime.release_executor(job.id.clone()).await {
            Ok(()) => {
                self.finish_local(job, remember);
                Ok(())
            }
            Err(e) => {
                // Do not remove ownership or signal success after failed release.
                job.state.lock().unwrap().phase = SendPhase::ReleaseFailed;
                job.finished.send_replace(Some(Err(e.clone())));
                Err(e)
            }
        }
    }
    async fn run_admission(self: Arc<Self>, job: Arc<Job>) {
        let mut prepared = false;
        let mut handed = false;
        let mut rejected = false;
        let mut root_accepted = false;
        let preflight = || {
            if job.external_cancel.is_cancelled() {
                Err(err("cancel", "cancelled", "Send cancelled before Root handoff"))
            } else { Ok(()) }
        };
        let result = async {
            preflight()?;
            let mut model = self.runtime.prepare_model(job.request.clone()).await?;
            if model.identity != job.id {
                return Err(fault("Prepared model changed Send identity"));
            }
            preflight()?;
            prepared = true;
            // Preparation can fail after acquiring a real Native lease. A
            // failed startup must not discard ownership before cleanup.
            self.runtime.prepare_executor(model.clone()).await?;
            preflight()?;
            self.runtime.save_selection(model.clone()).await?;
            preflight()?;
            self.runtime.begin_presentation(model.clone()).await?;
            {
                let mut state = job.state.lock().unwrap();
                if state.cancel_requested {
                    return Err(err("cancel", "cancelled", "Send cancelled before Root handoff"));
                }
                state.model_selection = Some(model.selection.clone());
                state.phase = SendPhase::Handoff;
            }
            handed = true;
            if let W::Object(fields) = &mut model.root_payload {
                if let Some(request) = fields.get_mut(&WireText::from("request")) {
                    put(request, "maxRequestRetries", serde_json::json!(job.retry_maximum).into());
                    put(request, "externalToolControl", W::Bool(true));
                }
            }
            let admission = self.runtime.admit_root(model.root_payload).await?;
            let accepted = admission
                .get("accepted")
                .and_then(W::as_bool)
                .filter(|_| admission.get("sendId").and_then(W::as_text) == Some(&job.id.send_id))
                .ok_or_else(|| fault("Root did not confirm the original Send admission"))?;
            if !accepted {
                rejected = true;
                job.state.lock().unwrap().phase = SendPhase::Rejected;
                self.release_local(&job, true).await?;
                job.native_receipt.send_replace(Some(Ok(admission.clone())));
                return Ok(admission);
            }
            root_accepted = true;
            self.runtime.bind_unsent(&job.id)?;
            {
                let mut state = job.state.lock().unwrap();
                state.phase = SendPhase::Accepted;
            }
            self.try_release_terminal(job.clone());
            Ok(admission)
        }
        .await;
        let result = match result {
            Ok(v) => Ok(v),
            Err(e) if !handed && e.operation == "cancel" && e.kind == "cancelled" => {
                let cleanup = if prepared {
                    self.release_local(&job, false).await
                } else {
                    self.finish_local(&job, false);
                    Ok(())
                };
                match cleanup {
                    Ok(()) => {
                        let rejected = rejected_wire(&job.id);
                        job.native_receipt.send_replace(Some(Ok(rejected.clone())));
                        Ok(rejected)
                    }
                    Err(close) => {
                        let error = cleanup_error(&job.id, e, close);
                        job.native_receipt.send_replace(Some(Err(error.clone())));
                        Err(error)
                    }
                }
            }
            Err(e) if rejected => {
                self.local_error(&job, &e);
                job.native_receipt.send_replace(Some(Err(e.clone())));
                Err(e)
            },
            Err(e) if handed && (root_accepted || !definitive(&e)) => {
                let occurrence = self.local_error(&job, &e);
                {
                    let mut state=job.state.lock().unwrap();
                    state.phase=SendPhase::Uncertain;
                    if state.native_acceptance.is_none() && state.terminal.is_none() {
                        job.native_receipt.send_if_modified(|v| {
                            if v.is_none(){*v=Some(Err(e.clone()));true}else{false}
                        });
                    }
                }
                self.try_release_terminal(job.clone());
                // The UI has failed while Root may already own the Send.
                // Request cancellation after the admission fence, retaining
                // ownership until Root supplies its terminal receipt.
                if job.state.lock().unwrap().terminal.is_none() {
                    if let Err(cancel) = self.request_cancel_matching(&job.id.conversation_id, Some(&job.id), "workspace_error", occurrence) { self.report(cancel); }
                }
                Err(e)
            }
            Err(e) => {
                self.local_error(&job, &e);
                if prepared {
                    let remember = job.state.lock().unwrap().terminal.is_some();
                    match self.release_local(&job, remember).await {
                        Ok(()) => {
                            job.native_receipt.send_replace(Some(Ok(rejected_wire(&job.id))));
                            Err(e)
                        },
                        Err(close) => {
                            let error=cleanup_error(&job.id,e,close);
                            job.native_receipt.send_replace(Some(Err(error.clone())));
                            Err(error)
                        },
                    }
                } else {
                    self.finish_local(&job, false);
                    job.native_receipt.send_replace(Some(Ok(rejected_wire(&job.id))));
                    Err(e)
                }
            }
        };
        job.admission.send_replace(Some(result));
    }
    /// Only a validated, ordered send_finished control frame reaches here.
    /// Native EOF, stream loss and cancel acceptance are intentionally absent.
    pub fn on_terminal(self: &Arc<Self>, frame: &W) -> R<bool> {
        let terminal = TerminalReceipt::from_wire(frame)?;
        let job = self
            .state
            .lock()
            .unwrap()
            .jobs
            .get(&terminal.identity)
            .cloned();
        let Some(job) = job else { return Ok(false) };
        {
            let mut state = job.state.lock().unwrap();
            if let Some(previous) = &state.terminal {
                if previous != &terminal {
                    return Err(fault("Durable Send receipt changed"));
                }
                return Ok(false);
            }
            state.terminal = Some(terminal);
            job.external_cancel.cancel();
            if state.native_acceptance.is_none() {
                let terminal = state.terminal.as_ref().expect("terminal inserted");
                if terminal.status == "failed" && terminal.retract_user_message {
                    let mut rejected = identity_wire(&job.id);
                    put(&mut rejected, "accepted", W::Bool(false));
                    job.native_receipt.send_replace(Some(Ok(rejected)));
                } else {
                    job.native_receipt.send_replace(Some(Err(fault("Send ended without a Native acceptance receipt"))));
                }
            }
        }
        let approvals = self.runtime.deny_approvals(&job.id);
        job.state.lock().unwrap().terminal_ready = true;
        self.try_release_terminal(job);
        approvals.map(|_| true)
    }
    fn try_release_terminal(self: &Arc<Self>, job: Arc<Job>) {
        let terminal = {
            let mut s = job.state.lock().unwrap();
            if !s.terminal_ready
                || s.terminal_controls != 0
                || !matches!(s.phase, SendPhase::Accepted | SendPhase::Uncertain)
            {
                return;
            }
            let Some(terminal) = s.terminal.clone() else {
                return;
            };
            s.phase = SendPhase::Releasing;
            terminal
        };
        let self_ = self.clone();
        tokio::spawn(async move {
            self_.run_terminal(job, terminal).await;
        });
    }
    async fn run_terminal(self: Arc<Self>, job: Arc<Job>, terminal: TerminalReceipt) {
        let id = &job.id;
        let mut activity = identity_wire(id);
        put(&mut activity, "status", tx(&terminal.status));
        if terminal.retract_user_message {
            put(&mut activity, "retractUserMessage", W::Bool(true));
        }
        if let Err(e) = self.runtime.emit("activity", activity) {
            self.report(e);
        }
        if let Some(e) = terminal.error.clone() {
            if terminal.error_occurrence_id.is_none() {
                self.report(e);
            }
        }
        if let Err(e) = self.runtime.finish_presentation(id.clone()).await {
            self.report(e);
        }
        // Confirmed edits survive cancellation and independent transcript errors.
        let display = async {
            if let Some(row) = self.runtime.file_changes_finish(id.clone()).await? {
                let mut payload = identity_wire(id);
                put(&mut payload, "row", row);
                put(&mut payload, "initial", W::Bool(true));
                self.runtime.emit("presentation.render", payload)?;
            }
            Ok(())
        }
        .await;
        if let Err(e) = display {
            self.report(e);
        }
        if let Some(position) = &terminal.through_position {
            let mut seal = identity_wire(id);
            put(&mut seal, "throughPosition", tx(position));
            if let Err(e) = self.runtime.emit("send_persisted", seal) {
                self.report(e);
            }
        }
        let cancelled = job.state.lock().unwrap().cancel_requested;
        if cancelled {
            if let Err(e) = self.runtime.discard_finished_drafts(id) { self.report(e); }
        }
        if let Err(e) = self.release_local(&job, true).await {
            self.report(e);
            return;
        }
        let closing = self.state.lock().unwrap().closed;
        if !cancelled
            && !closing
            && let Err(e) = self
                .runtime
                .after_terminal(terminal, job.request.clone())
                .await
        {
            self.report(e);
        }
    }
    pub async fn wait_finished(&self, id: &SendIdentity) -> R<()> {
        let job = {
            let s = self.state.lock().unwrap();
            if s.recent.contains(id) {
                return Ok(());
            }
            s.jobs.get(id).cloned()
        };
        let job = job.ok_or_else(|| fault("Unknown Send completion identity"))?;
        receipt(job.finished.subscribe()).await
    }
}
struct PermissionWriteGuard<'a>(&'a SendCoordinator);
pub(crate) struct AgentReservation {
    coordinator: Arc<SendCoordinator>,
    conversation: WireText,
    token: uuid::Uuid,
}
impl Drop for AgentReservation {
    fn drop(&mut self) {
        let mut s = self.coordinator.state.lock().unwrap();
        if s.agent_reservations.get(&self.conversation) == Some(&self.token) {
            s.agent_reservations.remove(&self.conversation);
        }
    }
}
impl Drop for PermissionWriteGuard<'_> {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().permission_writes -= 1;
    }
}
pub(crate) struct TerminalControlGuard {
    coordinator: Arc<SendCoordinator>,
    job: Arc<Job>,
}
impl Drop for TerminalControlGuard {
    fn drop(&mut self) {
        {
            let mut s = self.job.state.lock().unwrap();
            s.terminal_controls -= 1;
        }
        self.coordinator.try_release_terminal(self.job.clone());
    }
}

pub struct UndoGuard {
    coordinator: Arc<SendCoordinator>,
    conversation: WireText,
}
impl Drop for UndoGuard {
    fn drop(&mut self) {
        self.coordinator
            .state
            .lock()
            .unwrap()
            .undo
            .remove(&self.conversation);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::presentation::ProviderProfile;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::sync::{Notify, oneshot};
    fn w(s: &str) -> W {
        W::parse_js(s).unwrap()
    }
    struct Runtime {
        log: SyncMutex<Vec<String>>,
        retry: AtomicU8,
        captured: SyncMutex<Option<W>>,
        entered: Notify,
        admission: Mutex<Option<oneshot::Receiver<R<W>>>>,
        released: Notify,
        cancel_submitted: Notify,
        fail_release: AtomicBool,
        fail_finish: AtomicBool,
        fail_running: AtomicBool,
    }
    impl Runtime {
        fn record(&self, s: &str) {
            self.log.lock().unwrap().push(s.into());
        }
        fn new() -> (Arc<Self>, oneshot::Sender<R<W>>) {
            let (tx, rx) = oneshot::channel();
            (
                Arc::new(Self {
                    log: SyncMutex::new(vec![]),
                    retry: AtomicU8::new(0),
                    captured: SyncMutex::new(None),
                    entered: Notify::new(),
                    admission: Mutex::new(Some(rx)),
                    released: Notify::new(),
                    cancel_submitted: Notify::new(),
                    fail_release: AtomicBool::new(false),
                    fail_finish: AtomicBool::new(false),
                    fail_running: AtomicBool::new(false),
                }),
                tx,
            )
        }
    }
    impl SendRuntime for Runtime {
        fn retry_maximum(&self)->u8 {self.retry.load(Ordering::Acquire)}
        fn validate_link(&self, _: &SendIdentity) -> R<()> {
            Ok(())
        }
        fn prepare_model(&self, request: W) -> BoxFuture<'_, R<PreparedSend>> {
            Box::pin(async move {
                self.record("model");
                Ok(PreparedSend {
                    identity: send_model::request_identity(&request)?,
                    selection: W::Null,
                    profile: ProviderProfile {
                        vendor: "test".into(),
                        endpoint: "test".into(),
                    },
                    terminal_directory: PathBuf::new(),
                    root_payload: obj([("request",request)]),
                })
            })
        }
        fn prepare_executor(&self, _: PreparedSend) -> BoxFuture<'_, R<()>> {
            Box::pin(async move {
                self.record("prepare");
                Ok(())
            })
        }
        fn save_selection(&self, _: PreparedSend) -> BoxFuture<'_, R<()>> {
            Box::pin(async move {
                self.record("save");
                Ok(())
            })
        }
        fn begin_presentation(&self, _: PreparedSend) -> BoxFuture<'_, R<()>> {
            Box::pin(async move {
                self.record("begin");
                Ok(())
            })
        }
        fn admit_root(&self, payload: W) -> BoxFuture<'_, R<W>> {
            Box::pin(async move {
                *self.captured.lock().unwrap()=Some(payload);
                self.record("root");
                self.entered.notify_one();
                let rx = self.admission.lock().await.take().unwrap();
                rx.await.unwrap()
            })
        }
        fn finish_presentation(&self, _: SendIdentity) -> BoxFuture<'_, R<()>> {
            Box::pin(async move {
                self.record("finish");
                if self.fail_finish.load(Ordering::Acquire) {
                    Err(fault("actual transcript finalization failure"))
                } else {
                    Ok(())
                }
            })
        }
        fn file_changes_finish(&self, _: SendIdentity) -> BoxFuture<'_, R<Option<W>>> {
            Box::pin(async move {
                self.record("files");
                Ok(Some(w(r#"{"id":"files"}"#)))
            })
        }
        fn release_executor(&self, _: SendIdentity) -> BoxFuture<'_, R<()>> {
            Box::pin(async move {
                self.record("release");
                self.released.notify_one();
                if self.fail_release.load(Ordering::Acquire) {
                    Err(fault("actual release failure"))
                } else {
                    Ok(())
                }
            })
        }
        fn emit(&self, name: &str, p: W) -> R<()> {
            if name == "activity" {
                if p.get("status").and_then(W::as_str) == Some("running") && self.fail_running.swap(false, Ordering::AcqRel) {
                    return Err(fault("injected activity notification failure"));
                }
                self.record(p.get("status").and_then(W::as_str).unwrap());
            } else {
                self.record(name);
            }
            Ok(())
        }
        fn deny_approvals(&self, _: &SendIdentity) -> R<()> {
            self.record("deny");
            Ok(())
        }
        fn bind_unsent(&self, _: &SendIdentity) -> R<()> {
            self.record("bind");
            Ok(())
        }
        fn discard_finished_drafts(&self, _: &SendIdentity) -> R<()> {
            self.record("discard_drafts");
            Ok(())
        }
        fn submit_cancel(&self, _: SendIdentity, _: &'static str, _: String) -> BoxFuture<'_, R<()>> {
            Box::pin(async move { self.record("cancel"); self.cancel_submitted.notify_one(); Ok(()) })
        }
        fn after_terminal(&self, _: TerminalReceipt, _: W) -> BoxFuture<'_, R<()>> {
            Box::pin(async move {
                self.record("after");
                Ok(())
            })
        }
    }
    fn request() -> W {
        w(r#"{"method":"send","input":{"conversationId":"c","id":"s","text":"hello"}}"#)
    }
    fn terminal() -> W {
        w(
            r#"{"kind":"send_finished","conversationId":"c","sendId":"s","status":"completed","throughPosition":"18446744073709551615"}"#,
        )
    }
    #[tokio::test]
    async fn cancel_during_handoff_latches_until_admission_then_discards_waiting_drafts() {
        let (runtime, ack) = Runtime::new();
        let c = SendCoordinator::new(runtime.clone());
        let id = send_model::request_identity(&request()).unwrap();
        let task = tokio::spawn({ let c = c.clone(); async move { c.send(request()).await } });
        runtime.entered.notified().await;
        assert_eq!(c.request_cancel(&id.conversation_id).unwrap(), id);
        assert_eq!(c.request_cancel(&id.conversation_id).unwrap(), id);
        assert!(!runtime.log.lock().unwrap().contains(&"cancel".into()));
        ack.send(Ok(w(r#"{"accepted":true,"sendId":"s"}"#))).unwrap();
        task.await.unwrap().unwrap();
        // The owned submission may be scheduled after the HTTP Send receipt.
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            runtime.cancel_submitted.notified().await;
        }).await.unwrap();
        assert!(c.on_terminal(&terminal()).unwrap());
        c.wait_finished(&id).await.unwrap();
        let log = runtime.log.lock().unwrap().clone();
        assert_eq!(log.iter().filter(|v| *v == "cancel").count(), 1);
        assert!(log.contains(&"discard_drafts".into()));
        assert!(!log.contains(&"after".into()));
    }
    #[tokio::test]
    async fn retry_snapshot_and_native_acceptance_are_not_http_ack() {
        let (runtime,ack)=Runtime::new();
        runtime.retry.store(3,Ordering::Release);
        let c=SendCoordinator::new(runtime.clone());
        let task=tokio::spawn({let c=c.clone();async move{c.send_confirmed(request()).await}});
        runtime.entered.notified().await;
        runtime.retry.store(0,Ordering::Release);
        assert_eq!(runtime.captured.lock().unwrap().as_ref().unwrap().get("request").unwrap().get("maxRequestRetries"),Some(&serde_json::json!(3).into()));
        ack.send(Ok(w(r#"{"accepted":true,"sendId":"s"}"#))).unwrap();
        let id=send_model::request_identity(&request()).unwrap();
        let job=c.state.lock().unwrap().jobs.get(&id).unwrap().clone();
        receipt(job.admission.subscribe()).await.unwrap();
        assert!(!task.is_finished());
        assert!(!runtime.log.lock().unwrap().iter().any(|v|v=="running"));
        let frame=w(r#"{"kind":"send_accepted","conversationId":"c","sendId":"s","commandId":"1","receipt":{"state":"request","result":{"state":"request"}}}"#);
        runtime.fail_running.store(true,Ordering::Release);
        assert!(c.on_native_accepted(&frame).is_err());
        assert!(job.state.lock().unwrap().native_acceptance.is_none());
        assert!(!task.is_finished());
        assert!(c.on_native_accepted(&frame).unwrap());
        assert!(!c.on_native_accepted(&frame).unwrap());
        assert_eq!(runtime.log.lock().unwrap().iter().filter(|v| *v == "running").count(),1);
        assert_eq!(task.await.unwrap().unwrap().get("accepted"),Some(&W::Bool(true)));
        assert!(c.on_terminal(&terminal()).unwrap());
        c.wait_finished(&id).await.unwrap();
    }
    #[tokio::test]
    async fn marker_before_admission_waits_actual_release_and_preserves_seal_order() {
        let (runtime, ack) = Runtime::new();
        let c = SendCoordinator::new(runtime.clone());
        let id = send_model::request_identity(&request()).unwrap();
        let t = tokio::spawn({
            let c = c.clone();
            async move { c.send(request()).await }
        });
        runtime.entered.notified().await;
        assert!(c.on_terminal(&terminal()).unwrap());
        assert_eq!(c.phase(&id), Some(SendPhase::Handoff));
        assert!(c.close().is_err());
        ack.send(Ok(w(r#"{"accepted":true,"sendId":"s"}"#)))
            .unwrap();
        t.await.unwrap().unwrap();
        c.wait_finished(&id).await.unwrap();
        let log = runtime.log.lock().unwrap().clone();
        assert_eq!(
            &log[..12],
            [
                "model",
                "prepare",
                "save",
                "begin",
                "root",
                "deny",
                "bind",
                "completed",
                "finish",
                "files",
                "presentation.render",
                "send_persisted"
            ]
        );
        assert_eq!(log[12], "release");
        assert!(!log.contains(&"running".into()));
        assert!(c.send(request()).await.is_err());
    }
    #[tokio::test]
    async fn failed_send_and_transcript_still_publish_confirmed_file_changes() {
        let (runtime, ack) = Runtime::new();
        let c = SendCoordinator::new(runtime.clone());
        let id = send_model::request_identity(&request()).unwrap();
        let t = tokio::spawn({
            let c = c.clone();
            async move { c.send(request()).await }
        });
        runtime.entered.notified().await;
        ack.send(Ok(w(r#"{"accepted":true,"sendId":"s"}"#))).unwrap();
        t.await.unwrap().unwrap();
        runtime.fail_finish.store(true, Ordering::Release);
        assert!(c.on_terminal(&w(r#"{"kind":"send_finished","conversationId":"c","sendId":"s","status":"failed","throughPosition":"42"}"#)).unwrap());
        c.wait_finished(&id).await.unwrap();
        let log = runtime.log.lock().unwrap();
        let finish = log.iter().position(|v| v == "finish").unwrap();
        assert_eq!(&log[finish..finish+5], ["finish", "workspace_error", "files", "presentation.render", "send_persisted"]);
        assert!(log.iter().position(|v| v == "release").unwrap() > finish + 4);
        assert_eq!(log.iter().filter(|v| v.as_str() == "files").count(), 1);
    }
    #[tokio::test]
    async fn accepted_send_stream_failure_notifies_ui_and_cancels_without_releasing_lease() {
        let (runtime, ack) = Runtime::new();
        let c = SendCoordinator::new(runtime.clone());
        let id = send_model::request_identity(&request()).unwrap();
        let t = tokio::spawn({let c = c.clone(); async move { c.send(request()).await }});
        runtime.entered.notified().await;
        ack.send(Ok(w(r#"{"accepted":true,"sendId":"s"}"#))).unwrap();
        t.await.unwrap().unwrap();
        c.on_native_accepted(&w(r#"{"kind":"send_accepted","conversationId":"c","sendId":"s","commandId":"1","receipt":{"state":"request","result":{"state":"request"}}}"#)).unwrap();
        c.stream_failed(&fault("lost presentation stream"));
        tokio::time::timeout(std::time::Duration::from_secs(2), runtime.cancel_submitted.notified()).await.unwrap();
        assert!(c.owns_send(&id));
        assert!(runtime.log.lock().unwrap().contains(&"send_lifecycle".into()));
        assert!(!runtime.log.lock().unwrap().contains(&"release".into()));
        c.on_terminal(&terminal()).unwrap();
        c.wait_finished(&id).await.unwrap();
    }
    #[tokio::test]
    async fn ambiguous_http_error_keeps_lease_until_terminal_and_release_failure_is_not_success() {
        let (runtime, ack) = Runtime::new();
        let c = SendCoordinator::new(runtime.clone());
        let id = send_model::request_identity(&request()).unwrap();
        let t = tokio::spawn({
            let c = c.clone();
            async move { c.send(request()).await }
        });
        runtime.entered.notified().await;
        ack.send(Err(err("send", "system_error", "lost response")))
            .unwrap();
        assert!(t.await.unwrap().is_err());
        assert_eq!(c.phase(&id), Some(SendPhase::Uncertain));
        assert!(c.owns_send(&id));
        assert!(!runtime.log.lock().unwrap().contains(&"release".into()));
        runtime.fail_release.store(true, Ordering::Release);
        c.on_terminal(&terminal()).unwrap();
        assert!(c.wait_finished(&id).await.is_err());
        assert_eq!(c.phase(&id), Some(SendPhase::ReleaseFailed));
        assert!(c.close().is_err());
    }
    #[tokio::test]
    async fn definitive_rejection_releases_and_duplicate_joins() {
        let (runtime, ack) = Runtime::new();
        let c = SendCoordinator::new(runtime.clone());
        let id = send_model::request_identity(&request()).unwrap();
        let first = tokio::spawn({
            let c = c.clone();
            async move { c.send(request()).await }
        });
        runtime.entered.notified().await;
        let conflicting =
            w(r#"{"method":"send","input":{"conversationId":"c","id":"s","text":"other"}}"#);
        assert!(c.send(conflicting).await.is_err());
        let existing = c.existing(&id, &request().to_json()).unwrap().unwrap();
        ack.send(Ok(w(r#"{"accepted":false,"sendId":"s"}"#)))
            .unwrap();
        let (a, b) = (
            first.await.unwrap().unwrap(),
            receipt(existing.admission.subscribe()).await.unwrap(),
        );
        assert_eq!(a, b);
        assert_eq!(c.active_count(), 0);
        assert_eq!(
            runtime
                .log
                .lock()
                .unwrap()
                .iter()
                .filter(|s| s.as_str() == "root")
                .count(),
            1
        );
    }
    #[tokio::test]
    async fn terminal_control_fence_is_one_use_and_holds_release_until_settled() {
        let (runtime, ack) = Runtime::new();
        let c = SendCoordinator::new(runtime.clone());
        let id = send_model::request_identity(&request()).unwrap();
        let call = WireText::from("call");
        let terminal_id = WireText::from("term-1");
        let t = tokio::spawn({
            let c = c.clone();
            async move { c.send(request()).await }
        });
        runtime.entered.notified().await;
        assert!(c.reserve_terminal_finish(&id, &call, &terminal_id).is_err());
        ack.send(Ok(w(r#"{"accepted":true,"sendId":"s"}"#)))
            .unwrap();
        t.await.unwrap().unwrap();
        let first = c.reserve_terminal_finish(&id, &call, &terminal_id).unwrap();
        drop(first);
        assert!(c.reserve_terminal_finish(&id, &call, &terminal_id).is_err());
        let second = c
            .reserve_terminal_finish(&id, &call, &"term-2".into())
            .unwrap();
        c.on_terminal(&terminal()).unwrap();
        assert_eq!(c.phase(&id), Some(SendPhase::Accepted));
        assert!(!runtime.log.lock().unwrap().contains(&"release".into()));
        assert!(
            c.reserve_terminal_finish(&id, &call, &"term-3".into())
                .is_err()
        );
        drop(second);
        c.wait_finished(&id).await.unwrap();
        assert!(c.reserve_terminal_finish(&id, &call, &terminal_id).is_err());
    }
}
