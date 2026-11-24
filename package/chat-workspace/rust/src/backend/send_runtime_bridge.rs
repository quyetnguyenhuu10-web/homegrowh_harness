//! Chat-owned SSE -> Native executor -> Root HTTP result bridge.
//! An ambiguous submission is retained and retried only on an actual replay.
use super::{
    local_config::ChatLocalConfig,
    model_catalog::ModelCatalog,
    presentation::{PresentationHooks, PresentationOwner, SendIdentity},
    repository_store::RepositoryStore,
    root_endpoint_client::RootEndpointClient,
    send_coordinator::{ComposedSendRuntime, SendCoordinator, SendEvents},
    session_tool_executor::{ExecutorHooks, SessionToolExecutorOwner, ToolRoute},
    tool_dispatch_policy::ToolDispatchPolicyOwner,
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::WireValue as W,
};
use futures_util::future::BoxFuture;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock, Weak},
};
use tokio_util::sync::CancellationToken;
type R<T> = Result<T, WireHhError>;
fn fault(op: &str, msg: &str) -> WireHhError {
    HhError::new("chat_workspace", op, "protocol_error", msg).into()
}
fn st(s: &str) -> W {
    W::String(s.into())
}
fn obj<const N: usize>(a: [(&str, W); N]) -> W {
    W::Object(a.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn put(v: &mut W, k: &str, x: W) {
    if let W::Object(m) = v {
        m.insert(k.into(), x);
    }
}
fn error_wire(e: &WireHhError) -> W {
    obj([
        ("source", W::String(e.source.clone())),
        ("operation", W::String(e.operation.clone())),
        ("type", W::String(e.kind.clone())),
        ("message", W::String(e.message.clone())),
        ("data", W::Array(e.data.clone())),
        (
            "causes",
            W::Array(e.causes.iter().map(error_wire).collect()),
        ),
    ])
}
fn field<'a>(v: &'a W, k: &str) -> R<&'a str> {
    v.get(k)
        .and_then(W::as_str)
        .filter(|s| !s.is_empty() && !s.contains('\0'))
        .ok_or_else(|| fault("tool_request", "Invalid tool request identity"))
}
fn identity(v: &W) -> R<SendIdentity> {
    SendIdentity::new(field(v, "conversationId")?, field(v, "sendId")?)
}
/// Required application capabilities: no default approval, draft or file-change receipt.
pub trait SendApplication: SendEvents + Send + Sync + 'static {
    fn external_tool(&self, _id: SendIdentity, _frame: W) -> BoxFuture<'_, R<W>> {
        Box::pin(async { Err(fault("external_tool","Extension Host unavailable")) })
    }
    fn conversation_tool(
        &self,
        id: SendIdentity,
        route: ToolRoute,
        request: super::conversation_agent::AgentRequest,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<W>>;
    fn approve_workspace(
        &self,
        id: SendIdentity,
        route: ToolRoute,
        path: String,
        reason: Option<String>,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<Option<String>>>;
    fn approve_terminal(
        &self,
        id: SendIdentity,
        route: ToolRoute,
        commands: Vec<W>,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<bool>>;
    fn input_included(&self, frame: W) -> R<()>;
    fn observe_file_changes(&self, id: &SendIdentity, event: &W) -> R<()>;
    fn finish_file_changes(&self, id: SendIdentity) -> BoxFuture<'_, R<Option<W>>>;
}
#[derive(Clone)]
struct Request {
    id: SendIdentity,
    request: String,
    operation: String,
    packet: W,
    route: Option<ToolRoute>,
    fingerprint: String,
}
impl Request {
    fn parse(frame: &W) -> R<Self> {
        let id = identity(frame)?;
        let request = field(frame, "requestId")?.to_owned();
        let operation = field(frame, "operation")?.to_owned();
        let args = frame
            .get("args")
            .ok_or_else(|| fault("tool_request", "Missing args"))?;
        let packet = args
            .get("packet")
            .filter(|v| v.as_object().is_some())
            .ok_or_else(|| fault("tool_request", "Invalid original native tool packet"))?
            .clone();
        // Root's envelope requestId correlates the result POST. Progress and
        // local approval use the original Native packet ID, not the SSE UUID.
        let native_request = field(&packet, "id")?.to_owned();
        let route = match operation.as_str() {
            "executor.tool_finish" => None,
            "executor.tool_dispatch" => Some(ToolRoute {
                request_id: native_request,
                turn_id: field(args, "turnId")?.to_owned(),
                tool_index: field(args, "toolIndex")?.to_owned(),
                tool_call_id: field(args, "toolCallId")?.to_owned(),
            }),
            _ => return Err(fault("tool_request", "Unknown tool request operation")),
        };
        Ok(Self {
            id,
            request,
            operation,
            packet,
            route,
            fingerprint: frame.to_json(),
        })
    }
    fn submission(&self, packet: W) -> W {
        let mut v = obj([
            ("requestId", st(&self.request)),
            ("conversationId", W::String(self.id.conversation_id.clone())),
            ("sendId", W::String(self.id.send_id.clone())),
            ("operation", st(&self.operation)),
            ("packet", packet),
        ]);
        if let Some(r) = &self.route {
            put(&mut v, "turnId", st(&r.turn_id));
            put(&mut v, "toolIndex", st(&r.tool_index));
            put(&mut v, "toolCallId", st(&r.tool_call_id));
        }
        v
    }
    fn failed(&self, e: &WireHhError) -> W {
        obj([
            ("version", serde_json::json!(1).into()),
            ("id", self.packet.get("id").unwrap().clone()),
            ("operation", st("failed")),
            ("events", W::Array(vec![])),
            ("value", W::Null),
            ("error", error_wire(e)),
        ])
    }
}
enum Phase {
    Executing,
    Submitting,
    Unconfirmed(W),
    Acked,
}
struct Entry {
    id: SendIdentity,
    fingerprint: String,
    phase: Phase,
}
struct Links {
    coordinator: Weak<SendCoordinator>,
    executor: Weak<SessionToolExecutorOwner>,
}
struct Inner<A> {
    root: Arc<RootEndpointClient>,
    app: Arc<A>,
    links: OnceLock<Links>,
    requests: Mutex<HashMap<String, Entry>>,
}
struct Bridge<A>(Arc<Inner<A>>);
impl<A> Clone for Bridge<A> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}
impl<A: SendApplication> Bridge<A> {
    fn external_request(&self, frame: W) -> R<()> {
        let id = identity(&frame)?;
        let request = field(&frame,"requestId")?.to_owned();
        let coordinator = self.coordinator()?;
        if !coordinator.owns_send(&id) { return Ok(()); }
        let replay = {
            let mut map = self.0.requests.lock().unwrap();
            map.retain(|_,v|coordinator.owns_send(&v.id));
            let fingerprint = frame.to_json();
            if let Some(e) = map.get_mut(&request) {
                if e.fingerprint != fingerprint { return Err(fault("external_tool","External request replay changed")); }
                if let Phase::Unconfirmed(v) = &e.phase {
                    let v = v.clone();
                    e.phase = Phase::Submitting;
                    Some(v)
                } else { return Ok(()); }
            } else {
                if map.len()>=2048 { return Err(fault("external_tool","Too many pending tool requests")); }
                map.insert(request.clone(),Entry{id:id.clone(),fingerprint,phase:Phase::Executing});
                None
            }
        };
        let this=self.clone();
        tokio::spawn(async move {
            let submission = if let Some(v)=replay { v } else {
                let result = this.0.app.external_tool(id.clone(),frame.clone()).await;
                let result = match result {
                    Ok(v)=>obj([("value",v),("error",W::Null)]),
                    Err(e)=>obj([("value",W::Null),("error",error_wire(&e))]),
                };
                let mut fields = frame.as_object().expect("validated").clone();
                for k in ["kind","toolName","arguments"] { fields.shift_remove(&crate::dependencies::json_wire::WireText::from(k)); }
                fields.insert("result".into(),result);
                let v=W::Object(fields);
                if let Some(e)=this.0.requests.lock().unwrap().get_mut(&request) {e.phase=Phase::Submitting;}
                v
            };
            if coordinator.agent_source(&id,"external_tool").is_err() { return; }
            let ack=this.0.root.external_tool_result(submission.clone(), &CancellationToken::new()).await.and_then(|v| {
                if v.get("accepted").and_then(W::as_bool)==Some(true) {Ok(())}
                else {Err(fault("external_tool","Root did not acknowledge external result"))}
            });
            if let Some(e)=this.0.requests.lock().unwrap().get_mut(&request) {
                e.phase=if ack.is_ok(){Phase::Acked}else{Phase::Unconfirmed(submission)};
            }
            if let Err(e)=ack {this.report_error(e);}
        });
        Ok(())
    }
    fn coordinator(&self) -> R<Arc<SendCoordinator>> {
        self.0
            .links
            .get()
            .and_then(|l| l.coordinator.upgrade())
            .ok_or_else(|| fault("tool_request", "Send coordinator unavailable"))
    }
    fn report_error(&self, e: WireHhError) {
        let _ = self.0.app.emit("workspace_error", error_wire(&e));
    }
    fn request(&self, frame: W) -> R<()> {
        let req = Request::parse(&frame)?;
        let coordinator = self.coordinator()?;
        if !coordinator.owns_send(&req.id) {
            return Ok(());
        }
        let executor = self
            .0
            .links
            .get()
            .and_then(|l| l.executor.upgrade())
            .ok_or_else(|| fault("tool_request", "Executor unavailable"))?;
        let replay = {
            let mut map = self.0.requests.lock().unwrap();
            map.retain(|_, v| coordinator.owns_send(&v.id));
            if let Some(e) = map.get_mut(&req.request) {
                if e.fingerprint != req.fingerprint {
                    return Err(fault(
                        "tool_request",
                        "Replayed tool request changed its payload",
                    ));
                }
                if let Phase::Unconfirmed(v) = &e.phase {
                    let v = v.clone();
                    e.phase = Phase::Submitting;
                    Some(v)
                } else {
                    return Ok(());
                }
            } else {
                if map.len() >= 2048 {
                    return Err(fault(
                        "tool_request",
                        "Too many unresolved native tool requests",
                    ));
                }
                map.insert(
                    req.request.clone(),
                    Entry {
                        id: req.id.clone(),
                        fingerprint: req.fingerprint.clone(),
                        phase: Phase::Executing,
                    },
                );
                None
            }
        };
        let this = self.clone();
        tokio::spawn(async move {
            let submission = if let Some(v) = replay {
                v
            } else {
                let result = if let Some(r) = req.route.clone() {
                    executor
                        .dispatch(req.id.clone(), r, req.packet.clone())
                        .await
                } else {
                    executor.finish(req.id.clone(), req.packet.clone()).await
                };
                let packet = result.unwrap_or_else(|e| req.failed(&e));
                let v = req.submission(packet);
                if let Some(e) = this.0.requests.lock().unwrap().get_mut(&req.request) {
                    e.phase = Phase::Submitting;
                }
                v
            };
            if !coordinator.owns_send(&req.id) {
                return;
            }
            let ack = this
                .0
                .root
                .tool_result(submission.clone(), &CancellationToken::new())
                .await
                .and_then(|v| {
                    if v == W::Bool(true) {
                        Ok(())
                    } else {
                        Err(fault(
                            "tool_result",
                            "Root did not acknowledge the native result",
                        ))
                    }
                });
            if let Some(e) = this.0.requests.lock().unwrap().get_mut(&req.request) {
                e.phase = if ack.is_ok() {
                    Phase::Acked
                } else {
                    Phase::Unconfirmed(submission)
                };
            }
            if let Err(e) = ack {
                this.report_error(e);
            }
        });
        Ok(())
    }
}
impl<A: SendApplication> PresentationHooks for Bridge<A> {
    fn emit(&self, event: &str, payload: W) -> R<()> {
        self.0.app.emit(event, payload)
    }
    fn owns_send(&self, id: &SendIdentity) -> bool {
        self.coordinator().is_ok_and(|c| c.owns_send(id))
    }
    fn on_tool_request(&self, frame: W) -> R<()> {
        self.request(frame)
    }
    fn on_external_tool_request(&self, frame: W) -> R<()> { self.external_request(frame) }
    fn on_send_finished(&self, frame: W) -> R<()> {
        self.coordinator()?.on_terminal(&frame).map(|_| ())
    }
    fn on_send_accepted(&self, frame: W) -> R<()> {
        self.coordinator()?.on_native_accepted(&frame).map(|_| ())
    }
    fn on_send_error(&self, frame: W) -> R<()> {
        self.coordinator()?.on_native_error(&frame).map(|_| ())
    }
    fn on_stream_failure(&self, error: &WireHhError) -> R<()> {
        self.coordinator()?.stream_failed(error);
        Ok(())
    }
    fn on_input_included(&self, frame: W) -> R<()> {
        self.0.app.input_included(frame)
    }
    fn observe_file_changes(&self, id: &SendIdentity, event: &W) -> R<()> {
        self.0.app.observe_file_changes(id, event)
    }
    fn finish_file_changes(&self, id: SendIdentity) -> BoxFuture<'_, R<Option<W>>> {
        self.0.app.finish_file_changes(id)
    }
}
impl<A: SendApplication> ExecutorHooks for Bridge<A> {
    fn conversation_tool(
        &self,
        id: SendIdentity,
        route: ToolRoute,
        request: super::conversation_agent::AgentRequest,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<W>> {
        self.0.app.conversation_tool(id, route, request, cancel)
    }
    fn report(&self, e: WireHhError) {
        self.report_error(e)
    }
    fn report_progress(
        &self,
        id: SendIdentity,
        r: ToolRoute,
        offset: usize,
        events: Vec<W>,
    ) -> BoxFuture<'_, R<()>> {
        Box::pin(async move {
            let v = obj([
                ("conversationId", W::String(id.conversation_id)),
                ("sendId", W::String(id.send_id)),
                ("turnId", st(&r.turn_id)),
                ("toolIndex", st(&r.tool_index)),
                ("toolCallId", st(&r.tool_call_id)),
                ("requestId", st(&r.request_id)),
                ("offset", serde_json::json!(offset).into()),
                ("events", W::Array(events)),
            ]);
            if self
                .0
                .root
                .tool_progress(v, &CancellationToken::new())
                .await?
                == W::Bool(true)
            {
                Ok(())
            } else {
                Err(fault(
                    "tool_progress",
                    "Root did not acknowledge native progress",
                ))
            }
        })
    }
    fn approve_workspace(
        &self,
        id: SendIdentity,
        r: ToolRoute,
        path: String,
        reason: Option<String>,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<Option<String>>> {
        self.0.app.approve_workspace(id, r, path, reason, cancel)
    }
    fn approve_terminal(
        &self,
        id: SendIdentity,
        r: ToolRoute,
        commands: Vec<W>,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<bool>> {
        self.0.app.approve_terminal(id, r, commands, cancel)
    }
}
/// Candidate composition: an actual application must supply the remaining owners.
/// This does not activate the existing WorkspaceService's live routes.
pub struct NativeSendComposition {
    pub coordinator: Arc<SendCoordinator>,
    pub presentation: Arc<PresentationOwner>,
    pub executor: Arc<SessionToolExecutorOwner>,
    pub runtime: Arc<ComposedSendRuntime>,
}
impl NativeSendComposition {
    #[allow(clippy::too_many_arguments)]
    pub fn new<A: SendApplication>(
        config: ChatLocalConfig,
        repository: Arc<RepositoryStore>,
        models: Arc<tokio::sync::Mutex<ModelCatalog>>,
        root: Arc<RootEndpointClient>,
        policy: Arc<ToolDispatchPolicyOwner>,
        app: Arc<A>,
        tools: &W,
        tokens: &W,
    ) -> R<Self> {
        let bridge = Arc::new(Bridge(Arc::new(Inner {
            root: root.clone(),
            app: app.clone(),
            links: OnceLock::new(),
            requests: Mutex::new(HashMap::new()),
        })));
        let presentation = PresentationOwner::new(root.clone(), bridge.clone(), tools, tokens)?;
        let executor = Arc::new(SessionToolExecutorOwner::new(
            policy,
            config.native_executable.clone(),
            false,
            bridge.clone(),
        )?);
        let runtime = Arc::new(ComposedSendRuntime::new(
            config,
            repository,
            models,
            presentation.clone(),
            root,
            executor.clone(),
            app,
        ));
        let coordinator = SendCoordinator::new(runtime.clone());
        bridge
            .0
            .links
            .set(Links {
                coordinator: Arc::downgrade(&coordinator),
                executor: Arc::downgrade(&executor),
            })
            .map_err(|_| fault("tool_request", "Bridge already connected"))?;
        Ok(Self {
            coordinator,
            presentation,
            executor,
            runtime,
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn original_packet_and_failure_preserve_request() {
        let v=W::parse_js(r#"{"requestId":"r","conversationId":"c","sendId":"s","operation":"executor.tool_dispatch","args":{"turnId":"1","toolIndex":"0","toolCallId":"call","packet":{"id":"tool.reply.1.0"}}}"#).unwrap();
        let r = Request::parse(&v).unwrap();
        assert_eq!(r.route.as_ref().unwrap().request_id, "tool.reply.1.0");
        let packet = r.failed(&fault("tool_request", "test"));
        let result = r.submission(packet);
        assert_eq!(result.get("requestId").and_then(W::as_str), Some("r"));
        assert_eq!(result.get("toolCallId").and_then(W::as_str), Some("call"));
        assert_eq!(result.get("packet").unwrap().get("value"), Some(&W::Null));
    }
}
