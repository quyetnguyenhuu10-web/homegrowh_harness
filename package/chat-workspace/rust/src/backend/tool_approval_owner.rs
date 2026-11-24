//! Chat-owned, event-driven approval lifecycle. Consent is scoped to the
//! original Native request and the live Send; Native remains grant authority.
use super::{
    presentation::SendIdentity, repository_store::RepositoryStore,
    session_tool_executor::ToolRoute, tool_dispatch_policy::ToolDispatchPolicyOwner,
    workspace_directory_validator::external_workspace_directory, workspace_events::WorkspaceEvents,
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue as W},
};
use futures_util::future::BoxFuture;
use indexmap::IndexMap;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

type R<T> = Result<T, WireHhError>;
fn fault(op: &str, msg: &str) -> WireHhError {
    HhError::new("chat_workspace", op, "validation_error", msg).into()
}
fn st(s: &str) -> W {
    W::String(s.into())
}
fn obj<const N: usize>(fields: [(&str, W); N]) -> W {
    W::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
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
fn valid(s: &str) -> bool {
    !s.is_empty() && !s.contains('\0')
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ApprovalKind {
    WorkspaceAccess,
    TerminalUnsandboxed,
    ExtensionDeploy,
}
impl ApprovalKind {
    fn name(self) -> &'static str {
        match self {
            Self::WorkspaceAccess => "workspace_access",
            Self::TerminalUnsandboxed => "terminal_unsandboxed",
            Self::ExtensionDeploy => "extension_deploy",
        }
    }
    fn decision(self) -> &'static str {
        match self {
            Self::WorkspaceAccess => "workspace_access_decision",
            Self::TerminalUnsandboxed => "terminal_unsandboxed_decision",
            Self::ExtensionDeploy => "extension_deploy_decision",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::Poll;

    #[derive(Default)]
    struct Events(Mutex<Vec<(String, W)>>);
    impl WorkspaceEvents for Events {
        fn emit(&self, name: &str, payload: W) -> R<()> {
            self.0.lock().unwrap().push((name.to_owned(), payload));
            Ok(())
        }
    }
    struct Policy(&'static str);
    impl WorkspaceApprovalPolicy for Policy {
        fn workspace_decision(&self, _: SendIdentity, _: String) -> BoxFuture<'_, R<W>> {
            Box::pin(async { Ok(obj([("action", st(self.0)), ("path", st("canonical"))])) })
        }
    }
    fn owner(action: &'static str) -> (ToolApprovalOwner, Arc<Events>) {
        let events = Arc::new(Events::default());
        (
            ToolApprovalOwner::new(events.clone(), Arc::new(Policy(action))),
            events,
        )
    }
    fn identity(conversation: &str) -> SendIdentity {
        SendIdentity::new(conversation, "send").unwrap()
    }
    fn route() -> ToolRoute {
        ToolRoute {
            request_id: "tool.reply.1.2".into(),
            turn_id: "1".into(),
            tool_index: "2".into(),
            tool_call_id: "call".into(),
        }
    }
    #[tokio::test]
    async fn prompt_exact_identity_one_use_and_events() {
        let (owner, events) = owner("prompt");
        let id = identity("conv");
        owner.begin_send(&id).unwrap();
        let mut answer = owner.approve_workspace(
            id.clone(),
            route(),
            "requested".into(),
            Some("reason".into()),
            CancellationToken::new(),
        );
        assert!(matches!(futures_util::poll!(&mut answer), Poll::Pending));
        let view = owner.pending(ApprovalKind::WorkspaceAccess);
        let view = &view.as_array().unwrap()[0];
        assert_eq!(view.get("path"), Some(&st("canonical")));
        assert_eq!(view.get("toolCallId"), Some(&st("call")));
        assert!(
            owner
                .decide(
                    ApprovalKind::TerminalUnsandboxed,
                    "conv",
                    "tool.reply.1.2",
                    true
                )
                .is_err()
        );
        assert!(
            owner
                .decide(
                    ApprovalKind::WorkspaceAccess,
                    "wrong",
                    "tool.reply.1.2",
                    true
                )
                .is_err()
        );
        assert!(
            owner
                .decide(
                    ApprovalKind::WorkspaceAccess,
                    "conv",
                    "tool.reply.1.2",
                    true
                )
                .unwrap()
        );
        assert_eq!(answer.await.unwrap(), Some("canonical".into()));
        assert!(
            owner
                .decide(
                    ApprovalKind::WorkspaceAccess,
                    "conv",
                    "tool.reply.1.2",
                    true
                )
                .is_err()
        );
        assert_eq!(
            owner
                .approve_workspace(
                    id,
                    route(),
                    "requested".into(),
                    None,
                    CancellationToken::new()
                )
                .await
                .unwrap(),
            None
        );
        let events = events.0.lock().unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(
            events[0],
            (
                "workspace_access_requested".into(),
                obj([("approval", view.clone())])
            )
        );
        assert_eq!(
            events[1],
            (
                "workspace_access_resolved".into(),
                obj([
                    ("conversationId", st("conv")),
                    ("requestId", st("tool.reply.1.2"))
                ])
            )
        );
    }
    #[tokio::test]
    async fn auto_policy_and_missing_send_never_display() {
        for (action, expected) in [("deny", None), ("grant", Some("canonical".to_owned()))] {
            let (owner, events) = owner(action);
            let id = identity("conv");
            assert_eq!(
                owner
                    .approve_workspace(
                        id.clone(),
                        route(),
                        "requested".into(),
                        None,
                        CancellationToken::new()
                    )
                    .await
                    .unwrap(),
                None
            );
            owner.begin_send(&id).unwrap();
            assert_eq!(
                owner
                    .approve_workspace(
                        id,
                        route(),
                        "requested".into(),
                        None,
                        CancellationToken::new()
                    )
                    .await
                    .unwrap(),
                expected
            );
            assert!(events.0.lock().unwrap().is_empty());
        }
    }
    #[tokio::test]
    async fn cancel_drop_and_send_fence_do_not_resolve_twice() {
        let (owner, events) = owner("prompt");
        let id = identity("conv");
        owner.begin_send(&id).unwrap();
        let cancel = CancellationToken::new();
        let mut answer =
            owner.approve_terminal(id.clone(), route(), vec![st("cmd")], cancel.clone());
        assert!(matches!(futures_util::poll!(&mut answer), Poll::Pending));
        cancel.cancel();
        assert!(!answer.await.unwrap());
        assert!(
            owner
                .pending(ApprovalKind::TerminalUnsandboxed)
                .as_array()
                .unwrap()
                .is_empty()
        );
        let mut route2 = route();
        route2.request_id = "second".into();
        let mut answer = owner.approve_terminal(
            id.clone(),
            route2,
            vec![st("cmd")],
            CancellationToken::new(),
        );
        assert!(matches!(futures_util::poll!(&mut answer), Poll::Pending));
        drop(answer);
        owner.deny_approvals(&id).unwrap();
        owner.end_send(&id).unwrap();
        assert_eq!(events.0.lock().unwrap().len(), 4);
        owner.deny_approvals(&id).unwrap();
        owner.begin_send(&id).unwrap();
        assert!(
            !owner
                .approve_terminal(id, route(), vec![st("cmd")], CancellationToken::new())
                .await
                .unwrap()
        );
    }
    #[tokio::test]
    async fn identical_native_packet_ids_in_other_sends_are_independent() {
        let (owner, events) = owner("prompt");
        let a = identity("a");
        let b = identity("b");
        owner.begin_send(&a).unwrap();
        owner.begin_send(&b).unwrap();
        let mut first = owner.approve_terminal(
            a.clone(),
            route(),
            vec![st("first")],
            CancellationToken::new(),
        );
        let mut second = owner.approve_terminal(
            b.clone(),
            route(),
            vec![st("second")],
            CancellationToken::new(),
        );
        assert!(matches!(futures_util::poll!(&mut first), Poll::Pending));
        assert!(matches!(futures_util::poll!(&mut second), Poll::Pending));
        owner.deny_approvals(&a).unwrap();
        assert!(!first.await.unwrap());
        assert!(
            owner
                .decide(
                    ApprovalKind::TerminalUnsandboxed,
                    "b",
                    "tool.reply.1.2",
                    true
                )
                .unwrap()
        );
        assert!(second.await.unwrap());
        assert_eq!(events.0.lock().unwrap().len(), 4);
    }
    #[tokio::test]
    async fn stale_legacy_decision_cannot_authorize_new_send() {
        let (owner, _) = owner("prompt");
        let a = identity("conv");
        let b = SendIdentity::new("conv", "new-send").unwrap();
        owner.begin_send(&a).unwrap();
        let mut first = owner.approve_terminal(
            a.clone(),
            route(),
            vec![st("first")],
            CancellationToken::new(),
        );
        assert!(matches!(futures_util::poll!(&mut first), Poll::Pending));
        owner.end_send(&a).unwrap();
        assert!(!first.await.unwrap());
        owner.begin_send(&b).unwrap();
        let mut second = owner.approve_terminal(
            b.clone(),
            route(),
            vec![st("second")],
            CancellationToken::new(),
        );
        assert!(matches!(futures_util::poll!(&mut second), Poll::Pending));
        let kind = ApprovalKind::TerminalUnsandboxed;
        assert!(owner.decide(kind, "conv", "tool.reply.1.2", true).is_err());
        assert!(
            owner
                .decide_exact(kind, "conv", "tool.reply.1.2", Some("send"), true)
                .is_err()
        );
        assert!(
            owner
                .decide_exact(kind, "conv", "tool.reply.1.2", Some("new-send"), true)
                .unwrap()
        );
        assert!(second.await.unwrap());
    }
}

pub trait WorkspaceApprovalPolicy: Send + Sync {
    fn workspace_decision(&self, id: SendIdentity, path: String) -> BoxFuture<'_, R<W>>;
}
/// The only production inputs to the workspace policy decision are the
/// Chat-owned link, local canonical directory and exact active Native lease.
pub struct RepositoryWorkspaceApprovalPolicy {
    repository: Arc<RepositoryStore>,
    policy: Arc<ToolDispatchPolicyOwner>,
}
impl RepositoryWorkspaceApprovalPolicy {
    pub fn new(repository: Arc<RepositoryStore>, policy: Arc<ToolDispatchPolicyOwner>) -> Self {
        Self { repository, policy }
    }
}
impl WorkspaceApprovalPolicy for RepositoryWorkspaceApprovalPolicy {
    fn workspace_decision(&self, id: SendIdentity, path: String) -> BoxFuture<'_, R<W>> {
        Box::pin(async move {
            let op = "permission.workspace_decision";
            let conv = id
                .conversation_id
                .as_str()
                .ok_or_else(|| fault(op, "Invalid conversationId"))?;
            let send = id
                .send_id
                .as_str()
                .ok_or_else(|| fault(op, "Invalid sendId"))?;
            let link = self
                .repository
                .get(conv)?
                .ok_or_else(|| fault(op, "Unknown Chat-owned repository link"))?;
            let current = link
                .repository_path
                .to_str()
                .ok_or_else(|| fault(op, "Invalid repository path"))?;
            let Some(path) = external_workspace_directory(&st(&path), current)? else {
                return Ok(obj([("action", st("deny"))]));
            };
            let held = self
                .policy
                .read_send_repository(conv, send, "readFilesystemMode")
                .await?;
            if held.get("active") != Some(&W::Bool(true)) {
                return Err(fault(op, "The active Chat lease has no filesystem mode"));
            }
            match held.get("value").and_then(W::as_str) {
                Some("workspace_rw_deny") => Ok(obj([("action", st("deny"))])),
                Some("workspace_rw_auto") => {
                    Ok(obj([("action", st("grant")), ("path", W::String(path))]))
                }
                Some("workspace_rw_ask" | "workspace_ro_ask") => {
                    Ok(obj([("action", st("prompt")), ("path", W::String(path))]))
                }
                None => Err(fault(op, "The active Chat lease has no filesystem mode")),
                _ => Err(fault(op, "Chat repository has an invalid filesystem mode")),
            }
        })
    }
}
enum Payload {
    Workspace {
        path: String,
        reason: Option<String>,
    },
    Terminal {
        commands: Vec<W>,
    },
    Extension { extension_id: String, install: bool },
}
impl Payload {
    fn kind(&self) -> ApprovalKind {
        match self {
            Self::Workspace { .. } => ApprovalKind::WorkspaceAccess,
            Self::Terminal { .. } => ApprovalKind::TerminalUnsandboxed,
            Self::Extension { .. } => ApprovalKind::ExtensionDeploy,
        }
    }
}
struct Pending {
    id: SendIdentity,
    route: ToolRoute,
    payload: Payload,
    cancel: CancellationToken,
    generation: Arc<()>,
    displayed: bool,
    answer: oneshot::Sender<R<W>>,
}
impl Pending {
    fn view(&self) -> W {
        let mut view = match obj([
            ("requestId", st(&self.route.request_id)),
            ("conversationId", W::String(self.id.conversation_id.clone())),
            ("sendId", W::String(self.id.send_id.clone())),
            ("toolCallId", st(&self.route.tool_call_id)),
        ]) {
            W::Object(v) => v,
            _ => unreachable!(),
        };
        match &self.payload {
            Payload::Workspace { path, reason } => {
                view.insert("path".into(), st(path));
                if let Some(reason) = reason.as_ref().filter(|r| !r.is_empty()) {
                    view.insert("reason".into(), st(reason));
                }
            }
            Payload::Terminal { commands } => {
                view.insert("commands".into(), W::Array(commands.clone()));
            }
            Payload::Extension { extension_id, install } => {
                view.insert("extensionId".into(), st(extension_id));
                view.insert("install".into(), W::Bool(*install));
            }
        }
        W::Object(view)
    }
}
#[derive(Default)]
struct SendState {
    denied: bool,
    seen: HashSet<String>,
}
#[derive(Default)]
struct State {
    closed: bool,
    sends: HashMap<SendIdentity, SendState>,
    pending: IndexMap<(SendIdentity, String), Pending>,
    // The legacy decision envelope has no Send identity. Retain displayed
    // keys for the owner's lifetime to detect ambiguity across Sends.
    displayed_history: HashMap<(WireText, String, ApprovalKind), WireText>,
}
/// Events must be synchronous, nonreentrant delivery through the physical
/// Chat endpoint. Serialize emission with state changes so requested cannot
/// arrive after resolved, even during cancellation.
pub struct ToolApprovalOwner {
    events: Arc<dyn WorkspaceEvents>,
    policy: Arc<dyn WorkspaceApprovalPolicy>,
    state: Mutex<State>,
}
struct WaitGuard<'a> {
    owner: &'a ToolApprovalOwner,
    request: (SendIdentity, String),
    generation: Arc<()>,
}
impl Drop for WaitGuard<'_> {
    fn drop(&mut self) {
        // The outer executor may drop our future when its stop token fires.
        // Clean up even when that select! wins before this future is polled.
        let mut state = self.owner.state.lock().unwrap();
        if ToolApprovalOwner::current(&state, &self.request, &self.generation) {
            let _ = self.owner.finish(&mut state, &self.request, false);
        }
    }
}
impl ToolApprovalOwner {
    pub fn new(events: Arc<dyn WorkspaceEvents>, policy: Arc<dyn WorkspaceApprovalPolicy>) -> Self {
        Self {
            events,
            policy,
            state: Mutex::new(State::default()),
        }
    }
    pub fn begin_send(&self, id: &SendIdentity) -> R<()> {
        let mut s = self.state.lock().unwrap();
        if s.closed {
            return Err(fault("tool_approval", "Workspace is closing"));
        }
        s.sends.entry(id.clone()).or_default();
        Ok(())
    }
    fn current(s: &State, request: &(SendIdentity, String), generation: &Arc<()>) -> bool {
        s.pending
            .get(request)
            .is_some_and(|p| Arc::ptr_eq(&p.generation, generation))
    }
    fn finish(&self, s: &mut State, request: &(SendIdentity, String), allow: bool) -> R<bool> {
        let Some(item) = s.pending.shift_remove(request) else {
            return Ok(false);
        };
        let allow = allow
            && !item.cancel.is_cancelled()
            && !s.closed
            && s.sends.get(&item.id).is_some_and(|send| !send.denied);
        let answer = if allow {
            match &item.payload {
                Payload::Workspace { path, .. } => st(path),
                Payload::Terminal { .. } | Payload::Extension { .. } => W::Bool(true),
            }
        } else {
            W::Bool(false)
        };
        let event = if item.displayed {
            self.events.emit(
                &format!("{}_resolved", item.payload.kind().name()),
                obj([
                    ("conversationId", W::String(item.id.conversation_id.clone())),
                    ("requestId", st(&request.1)),
                ]),
            )
        } else {
            Ok(())
        };
        // A failed notification is not a grant receipt. Preserve its full error.
        let _ = item.answer.send(event.clone().map(|_| answer));
        event.map(|_| true)
    }
    fn finish_matching(&self, s: &mut State, matches: impl Fn(&Pending) -> bool) -> R<()> {
        let requests: Vec<_> = s
            .pending
            .iter()
            .filter(|(_, p)| matches(p))
            .map(|(id, _)| id.clone())
            .collect();
        let mut errors = Vec::new();
        for request in requests {
            if let Err(e) = self.finish(s, &request, false) {
                errors.push(e);
            }
        }
        match errors.len() {
            0 => Ok(()),
            1 => Err(errors.pop().unwrap()),
            _ => {
                let mut e: WireHhError = HhError::new(
                    "chat_workspace",
                    "tool_approval",
                    "cleanup_error",
                    "Approval resolution events failed",
                )
                .into();
                e.causes = errors;
                Err(e)
            }
        }
    }
    pub fn deny_approvals(&self, id: &SendIdentity) -> R<()> {
        let mut s = self.state.lock().unwrap();
        if !s.closed {
            s.sends.entry(id.clone()).or_default().denied = true;
        }
        self.finish_matching(&mut s, |p| &p.id == id)
    }
    pub fn end_send(&self, id: &SendIdentity) -> R<()> {
        let mut s = self.state.lock().unwrap();
        s.sends.remove(id);
        self.finish_matching(&mut s, |p| &p.id == id)
    }
    pub fn close(&self) -> R<()> {
        let mut s = self.state.lock().unwrap();
        s.closed = true;
        s.sends.clear();
        self.finish_matching(&mut s, |_| true)
    }
    pub fn pending(&self, kind: ApprovalKind) -> W {
        let s = self.state.lock().unwrap();
        W::Array(
            s.pending
                .values()
                .filter(|p| p.displayed && !p.cancel.is_cancelled() && p.payload.kind() == kind)
                .map(Pending::view)
                .collect(),
        )
    }
    pub fn decide(
        &self,
        kind: ApprovalKind,
        conversation_id: &str,
        request_id: &str,
        allow: bool,
    ) -> R<bool> {
        self.decide_exact(kind, conversation_id, request_id, None, allow)
    }
    pub fn decide_exact(
        &self,
        kind: ApprovalKind,
        conversation_id: &str,
        request_id: &str,
        send_id: Option<&str>,
        allow: bool,
    ) -> R<bool> {
        let mut s = self.state.lock().unwrap();
        let unavailable = || fault(kind.decision(), "Tool decision is no longer available");
        let mut matching = s.pending.iter().filter(|(key, p)| {
            key.1 == request_id
                && p.id.conversation_id.as_str() == Some(conversation_id)
                && p.displayed
                && p.payload.kind() == kind
                && !p.cancel.is_cancelled()
                && send_id.is_none_or(|id| p.id.send_id.as_str() == Some(id))
        });
        let key = matching
            .next()
            .map(|(key, _)| key.clone())
            .ok_or_else(unavailable)?;
        if matching.next().is_some() {
            return Err(unavailable());
        }
        if send_id.is_none()
            && s.displayed_history
                .get(&(key.0.conversation_id.clone(), key.1.clone(), kind))
                != Some(&key.0.send_id)
        {
            return Err(unavailable());
        }
        self.finish(&mut s, &key, allow)
    }
    pub fn handle(&self, method: &str, request: &W) -> R<W> {
        let kind = match method {
            "workspace_access_pending" => return Ok(self.pending(ApprovalKind::WorkspaceAccess)),
            "terminal_unsandboxed_pending" => {
                return Ok(self.pending(ApprovalKind::TerminalUnsandboxed));
            }
            "extension_deploy_pending" => return Ok(self.pending(ApprovalKind::ExtensionDeploy)),
            "extension_deploy_decision" => ApprovalKind::ExtensionDeploy,
            "workspace_access_decision" => ApprovalKind::WorkspaceAccess,
            "terminal_unsandboxed_decision" => ApprovalKind::TerminalUnsandboxed,
            _ => return Err(fault(method, "Unknown tool approval operation")),
        };
        let unavailable = || fault(method, "Tool decision is no longer available");
        let conv = request
            .get("conversationId")
            .and_then(W::as_str)
            .ok_or_else(unavailable)?;
        let req = request
            .get("requestId")
            .and_then(W::as_str)
            .ok_or_else(unavailable)?;
        let allow = request
            .get("allow")
            .and_then(W::as_bool)
            .ok_or_else(|| fault(method, "Invalid allow"))?;
        let send = request
            .get("sendId")
            .map(|v| v.as_str().filter(|s| valid(s)).ok_or_else(unavailable))
            .transpose()?;
        self.decide_exact(kind, conv, req, send, allow).map(W::Bool)
    }
    pub fn approve_workspace(
        &self,
        id: SendIdentity,
        route: ToolRoute,
        path: String,
        reason: Option<String>,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<Option<String>>> {
        Box::pin(async move {
            match self
                .approve(id, route, Payload::Workspace { path, reason }, cancel)
                .await?
            {
                W::String(path) => Ok(path.as_str().map(str::to_owned)),
                _ => Ok(None),
            }
        })
    }
    pub fn approve_terminal(
        &self,
        id: SendIdentity,
        route: ToolRoute,
        commands: Vec<W>,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<bool>> {
        Box::pin(async move {
            if commands.is_empty()
                || commands.len() > 32
                || !commands.iter().all(|c| c.as_str().is_some_and(valid))
            {
                return Ok(false);
            }
            Ok(self
                .approve(id, route, Payload::Terminal { commands }, cancel)
                .await?
                == W::Bool(true))
        })
    }
    pub async fn approve_extension(&self, id: SendIdentity, route: ToolRoute, extension_id: String, install: bool, cancel: CancellationToken) -> R<bool> {
        Ok(self.approve(id, route, Payload::Extension { extension_id, install }, cancel).await? == W::Bool(true))
    }
    async fn approve(
        &self,
        id: SendIdentity,
        route: ToolRoute,
        payload: Payload,
        cancel: CancellationToken,
    ) -> R<W> {
        if !valid(&route.request_id)
            || !valid(&route.tool_call_id)
            || !valid(&route.turn_id)
            || !valid(&route.tool_index)
        {
            return Err(fault("tool_approval", "Invalid tool request identity"));
        }
        let request = (id.clone(), route.request_id.clone());
        let path = match &payload {
            Payload::Workspace { path, .. } => Some(path.clone()),
            _ => None,
        };
        let generation = Arc::new(());
        let (answer, mut receiver) = oneshot::channel();
        {
            let mut s = self.state.lock().unwrap();
            if s.closed || cancel.is_cancelled() || s.pending.contains_key(&request) {
                return Ok(W::Bool(false));
            }
            let Some(send) = s.sends.get_mut(&id) else {
                return Ok(W::Bool(false));
            };
            // Upstream rejects/replays duplicate Native packets; fail closed if
            // a duplicate ever reaches this approval owner.
            if send.denied || !send.seen.insert(request.1.clone()) {
                return Ok(W::Bool(false));
            }
            s.pending.insert(
                request.clone(),
                Pending {
                    id: id.clone(),
                    route,
                    payload,
                    cancel: cancel.clone(),
                    generation: generation.clone(),
                    displayed: false,
                    answer,
                },
            );
        }
        let _guard = WaitGuard {
            owner: self,
            request: request.clone(),
            generation: generation.clone(),
        };
        let policy = if let Some(path) = path {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return Ok(W::Bool(false)),
                answer = &mut receiver => return answer.map_err(|_| fault("tool_approval","Approval owner lost its waiter"))?,
                decision = self.policy.workspace_decision(id,path) => Some(decision),
            }
        } else {
            None
        };
        {
            let mut s = self.state.lock().unwrap();
            if Self::current(&s, &request, &generation) {
                if cancel.is_cancelled() {
                    self.finish(&mut s, &request, false)?;
                } else {
                    let mut display = true;
                    if let Some(policy) = policy {
                        let result = policy.and_then(|decision| {
                            match decision.get("action").and_then(W::as_str) {
                                Some("deny") => Ok(Some(false)),
                                Some(action @ ("grant" | "prompt")) => {
                                    let path = decision
                                        .get("path")
                                        .and_then(W::as_str)
                                        .filter(|s| valid(s))
                                        .ok_or_else(|| {
                                            fault(
                                                "tool_approval",
                                                "Invalid workspace decision path",
                                            )
                                        })?;
                                    if let Payload::Workspace { path: target, .. } =
                                        &mut s.pending.get_mut(&request).unwrap().payload
                                    {
                                        *target = path.to_owned();
                                    }
                                    Ok(if action == "grant" { Some(true) } else { None })
                                }
                                _ => {
                                    Err(fault("tool_approval", "Invalid workspace decision action"))
                                }
                            }
                        });
                        match result {
                            Ok(Some(allow)) => {
                                self.finish(&mut s, &request, allow)?;
                                display = false;
                            }
                            Ok(None) => (),
                            Err(e) => {
                                self.finish(&mut s, &request, false)?;
                                self.events
                                    .emit("workspace_error", error_wire(&e))
                                    .map_err(|emit| {
                                        let mut error: WireHhError = HhError::new(
                                            "chat_workspace",
                                            "tool_approval",
                                            "delivery_error",
                                            "Workspace approval error event failed",
                                        )
                                        .into();
                                        error.causes = vec![e, emit];
                                        error
                                    })?;
                                display = false;
                            }
                        }
                    }
                    if display {
                        let item = s.pending.get_mut(&request).unwrap();
                        let event = self.events.emit(
                            &format!("{}_requested", item.payload.kind().name()),
                            obj([("approval", item.view())]),
                        );
                        if let Err(e) = event {
                            self.finish(&mut s, &request, false)?;
                            return Err(e);
                        }
                        item.displayed = true;
                        let history_key = (
                            item.id.conversation_id.clone(),
                            request.1.clone(),
                            item.payload.kind(),
                        );
                        let send_id = item.id.send_id.clone();
                        s.displayed_history.entry(history_key).or_insert(send_id);
                    }
                }
            }
        }
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Ok(W::Bool(false)),
            answer = receiver => answer.map_err(|_| fault("tool_approval","Approval owner lost its waiter"))?,
        }
    }
}
