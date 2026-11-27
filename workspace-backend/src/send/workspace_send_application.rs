//! Concrete Chat application side of the native Send bridge. Root is only
//! contacted through public HTTP; local events, consent, drafts and file
//! changes stay with their actual Chat owners.
use super::{
    draft_send_owner::DraftSendOwner,
    file_changes_owner::{FileChangesIdentity, FileChangesLink, FileChangesOwner},
    presentation::SendIdentity,
    repository_store::RepositoryStore,
    root_endpoint_client::RootEndpointClient,
    send_coordinator::{SendCoordinator, SendEvents, TerminalReceipt},
    send_runtime_bridge::SendApplication,
    session_tool_executor::ToolRoute,
    tool_approval_owner::{RepositoryWorkspaceApprovalPolicy, ToolApprovalOwner},
    tool_dispatch_policy::ToolDispatchPolicyOwner,
    workspace_events::WorkspaceEvents,
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue as W},
};
use futures_util::future::BoxFuture;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock, Weak},
};
use tokio_util::sync::CancellationToken;
type R<T> = Result<T, WireHhError>;
fn fault(op: &str, msg: &str) -> WireHhError {
    HhError::new("chat_workspace", op, "state_error", msg).into()
}
fn obj<const N: usize>(fields: [(&str, W); N]) -> W {
    W::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn tx(t: &WireText) -> W {
    W::String(t.clone())
}
fn st(t: &str) -> W {
    W::String(t.into())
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
fn file_id(id: &SendIdentity) -> R<FileChangesIdentity> {
    Ok(FileChangesIdentity {
        conversation_id: id
            .conversation_id
            .as_str()
            .ok_or_else(|| fault("file_changes", "Invalid conversation identity"))?
            .to_owned(),
        send_id: id
            .send_id
            .as_str()
            .ok_or_else(|| {
                fault(
                    "file_changes",
                    "Send identity is not representable in local storage",
                )
            })?
            .to_owned(),
    })
}
fn serde_event(v: &W) -> R<serde_json::Value> {
    // serde_json arbitrary_precision retains the native numeric token. Reject
    // unpaired UTF-16 instead of replacing it or silently dropping evidence.
    serde_json::from_str(&v.to_json())
        .map_err(|e| HhError::from_std_error("chat_workspace", "file_changes_decode", &e).into())
}
fn js_space(c: u16) -> bool {
    matches!(c, 9..=13 | 32 | 0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}
fn title_candidate(request: &W) -> Option<WireText> {
    let text = request.get("input")?.get("text")?.as_text()?.utf16();
    let start = text.iter().position(|c| !js_space(*c))?;
    let end = text.iter().rposition(|c| !js_space(*c))? + 1;
    Some(WireText::from_utf16(
        text[start..end.min(start + 100)].to_vec(),
    ))
}
/// The existing navigation owner supplies confirmed catalog mutation and the
/// current Composer selection. No local title is guessed from an HTTP error.
pub trait SendNavigation: Send + Sync {
    fn confirmed_title(&self, id: &SendIdentity, flat: W) -> BoxFuture<'_, R<()>>;
    fn composer_selection(&self, id: &SendIdentity) -> BoxFuture<'_, R<Option<W>>>;
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum RecordPhase {
    Active,
    Poisoned,
    Sealed,
}
#[derive(Default)]
struct Files {
    owner: FileChangesOwner,
    sends: HashMap<String, RecordPhase>,
}
pub struct WorkspaceSendApplication {
    root: Arc<RootEndpointClient>,
    repository: Arc<RepositoryStore>,
    events: Arc<dyn WorkspaceEvents>,
    navigation: Arc<dyn SendNavigation>,
    native: PathBuf,
    coordinator: OnceLock<Weak<SendCoordinator>>,
    workspace: OnceLock<Weak<super::workspace_service::WorkspaceService>>,
    extension_host: OnceLock<Arc<super::extension_host::ExtensionHost>>,
    pub approvals: ToolApprovalOwner,
    pub drafts: Arc<DraftSendOwner>,
    // Undo/file persistence is serialized only within the linked conversation;
    // an unrelated Send need not wait for a Native undo process.
    files: Mutex<HashMap<String, Arc<Mutex<Files>>>>,
}
impl WorkspaceSendApplication {
    pub fn new(
        root: Arc<RootEndpointClient>,
        repository: Arc<RepositoryStore>,
        policy: Arc<ToolDispatchPolicyOwner>,
        events: Arc<dyn WorkspaceEvents>,
        navigation: Arc<dyn SendNavigation>,
        native: PathBuf,
    ) -> Arc<Self> {
        let approvals = ToolApprovalOwner::new(
            events.clone(),
            Arc::new(RepositoryWorkspaceApprovalPolicy::new(
                repository.clone(),
                policy,
            )),
        );
        let drafts = DraftSendOwner::new(root.clone(), events.clone());
        Arc::new(Self {
            root,
            repository,
            events,
            navigation,
            native,
            coordinator: OnceLock::new(),
            workspace: OnceLock::new(),
            extension_host: OnceLock::new(),
            approvals,
            drafts,
            files: Mutex::new(HashMap::new()),
        })
    }
    pub fn bind_coordinator(&self, owner: &Arc<SendCoordinator>) -> R<()> {
        self.coordinator
            .set(Arc::downgrade(owner))
            .map_err(|_| fault("workspace_send", "Send coordinator already bound"))
    }
    pub fn bind_extension_host(&self, host: Arc<super::extension_host::ExtensionHost>) -> R<()> {
        self.extension_host.set(host).map_err(|_|fault("extension_host","Extension Host already bound"))
    }
    pub(crate) fn bind_workspace(
        &self,
        owner: &Arc<super::workspace_service::WorkspaceService>,
    ) -> R<()> {
        self.workspace
            .set(Arc::downgrade(owner))
            .map_err(|_| fault("workspace_send", "Workspace already bound"))
    }
    fn coordinator(&self) -> R<Arc<SendCoordinator>> {
        self.coordinator
            .get()
            .and_then(Weak::upgrade)
            .ok_or_else(|| fault("workspace_send", "Send coordinator unavailable"))
    }
    fn files(&self, conversation: &str) -> Arc<Mutex<Files>> {
        self.files
            .lock()
            .unwrap()
            .entry(conversation.to_owned())
            .or_default()
            .clone()
    }
    fn link(&self, conversation: &str) -> R<FileChangesLink> {
        let link = self.repository.require_link(conversation)?;
        Ok(FileChangesLink {
            repository_path: link.repository_path,
            model_directory: link.model_directory,
        })
    }
    pub async fn rows(&self, conversation: &str) -> R<Vec<W>> {
        let link = self.link(conversation)?;
        let files = self.files(conversation);
        tokio::task::spawn_blocking(move || {
            files
                .lock()
                .unwrap()
                .owner
                .rows(&link)
                .map(|rows| rows.into_iter().map(W::from).collect())
                .map_err(WireHhError::from)
        })
        .await
        .map_err(|e| {
            WireHhError::from(HhError::from_std_error(
                "chat_workspace",
                "file_changes_rows",
                &e,
            ))
        })?
    }
    pub async fn rows_for_sends(&self, conversation: &str, sends: Vec<String>) -> R<Vec<W>> {
        let link = self.link(conversation)?;
        let files = self.files(conversation);
        tokio::task::spawn_blocking(move || {
            files.lock().unwrap().owner.rows_for_sends(&link,&sends)
                .map(|rows| rows.into_iter().map(W::from).collect())
                .map_err(WireHhError::from)
        }).await.map_err(|e| WireHhError::from(HhError::from_std_error("chat_workspace","file_changes_rows",&e)))?
    }
    pub async fn undo(&self, id: SendIdentity) -> R<W> {
        let guard = self
            .coordinator()?
            .begin_undo(id.conversation_id.clone())
            .await?;
        let file = file_id(&id)?;
        let link = self.link(&file.conversation_id)?;
        let files = self.files(&file.conversation_id);
        let native = self.native.clone();
        let events = self.events.clone();
        tokio::task::spawn_blocking(move || {
            // Dropping the HTTP caller must not unlock an active Native undo.
            let _guard = guard;
            let mut emission_failure = None;
            let result = files
                .lock()
                .unwrap()
                .owner
                .undo(&file, &link, &native, |payload| {
                    events
                        .emit("file_undo_update", W::from(payload))
                        .map_err(|e| {
                            emission_failure = Some(e);
                            HhError::new(
                                "chat_workspace",
                                "file_undo_update",
                                "delivery_error",
                                "Undo event delivery failed",
                            )
                        })
                })
                .map(W::from)
                .map_err(WireHhError::from);
            match (result, emission_failure) {
                (Err(mut e), Some(c)) => {
                    e.causes.push(c);
                    Err(e)
                }
                (Ok(_), Some(e)) => Err(e),
                (result, None) => result,
            }
        })
        .await
        .map_err(|e| {
            WireHhError::from(HhError::from_std_error("chat_workspace", "file_undo", &e))
        })?
    }
    pub fn close(&self) -> R<()> {
        self.approvals.close()
    }
    pub fn clear_conversation(&self, conversation: &WireText) -> R<()> {
        self.drafts.clear(conversation)?;
        if let Some(id) = conversation.as_str() {
            self.files.lock().unwrap().remove(id);
        }
        Ok(())
    }
    async fn automatic_title(&self, receipt: &TerminalReceipt, request: &W) -> R<()> {
        if receipt.through_position.is_none() {
            return Ok(());
        }
        let Some(title) = title_candidate(request) else {
            return Ok(());
        };
        let updated = self
            .root
            .rename_conversation(
                obj([
                    ("conversationId", tx(&receipt.identity.conversation_id)),
                    ("title", W::String(title)),
                    ("ifTitle", st("Cuộc trò chuyện mới")),
                ]),
                &CancellationToken::new(),
            )
            .await?;
        if updated.get("id").and_then(W::as_text) != Some(&receipt.identity.conversation_id)
            || !updated
                .get("title")
                .and_then(W::as_text)
                .is_some_and(|t| !t.utf16().is_empty())
        {
            return Err(fault(
                "automatic_title",
                "Root returned invalid confirmed conversation title",
            ));
        }
        self.navigation
            .confirmed_title(&receipt.identity, updated)
            .await
    }
}
impl SendEvents for WorkspaceSendApplication {
    fn emit(&self, name: &str, payload: W) -> R<()> {
        self.events.emit(name, payload)
    }
    fn begin_send(&self, id: &SendIdentity) -> R<()> {
        let file = file_id(id)?;
        self.approvals.begin_send(id)?;
        let files = self.files(&file.conversation_id);
        files
            .lock()
            .unwrap()
            .sends
            .insert(file.send_id, RecordPhase::Active);
        Ok(())
    }
    fn end_send(&self, id: &SendIdentity) -> R<()> {
        let result = self.approvals.end_send(id);
        if let Ok(file) = file_id(id) {
            let files = self.files(&file.conversation_id);
            let mut files = files.lock().unwrap();
            files.sends.remove(&file.send_id);
            files.owner.discard(&file);
        }
        result
    }
    fn deny_approvals(&self, id: &SendIdentity) -> R<()> {
        self.approvals.deny_approvals(id)
    }
    fn bind_unsent(&self, id: &SendIdentity) -> R<()> {
        self.drafts.bind_unsent(id)
    }
    fn discard_finished_drafts(&self, id: &SendIdentity) -> R<()> {
        self.drafts.discard_finished_send(id)
    }
    fn after_terminal(
        &self,
        receipt: TerminalReceipt,
        original_request: W,
    ) -> BoxFuture<'_, R<()>> {
        Box::pin(async move {
            if receipt.status == "completed" {
                if let Err(e) = self.automatic_title(&receipt, &original_request).await {
                    self.events.emit("workspace_error", error_wire(&e))?;
                }
            }
            let items = self
                .navigation
                .composer_selection(&receipt.identity)
                .await?
                .or_else(|| {
                    original_request
                        .get("input")
                        .and_then(|v| v.get("items"))
                        .cloned()
                })
                .ok_or_else(|| fault("next_send", "Missing original Composer selection"))?;
            self.drafts
                .next_send(&self.coordinator()?, &receipt.identity, items)
                .await
        })
    }
}
impl SendApplication for WorkspaceSendApplication {
    fn external_tool(&self, id: SendIdentity, frame: W) -> BoxFuture<'_, R<W>> {
        Box::pin(async move {
            let coordinator=self.coordinator()?;
            let cancel=coordinator.external_cancel(&id)?;
            let invalid=||fault("external_tool","Invalid Extension tool request");
            let args=frame.get("arguments").and_then(W::as_object).ok_or_else(invalid)?;
            let field=|k:&str|frame.get(k).and_then(W::as_str).filter(|v|!v.is_empty()&&!v.contains('\0')).map(str::to_owned).ok_or_else(invalid);
            let name=field("toolName")?;
            let ext=frame.get("arguments").and_then(|a|a.get("extensionId")).and_then(W::as_str);
            let valid_extension=|s:&str|s.len()<=80 && s.bytes().next().is_some_and(|b|b.is_ascii_lowercase()) && s.bytes().all(|b|b.is_ascii_lowercase()||b.is_ascii_digit()||b==b'-');
            let command=match name.as_str() {
                "ExtensionList" if args.is_empty()=>obj([("method",st("list"))]),
                "ExtensionDeploy" if args.len()==2 && ext.is_some_and(valid_extension)=>{
                    let install=frame.get("arguments").and_then(|a|a.get("install")).and_then(W::as_bool).ok_or_else(invalid)?;
                    let route=ToolRoute{request_id:field("requestId")?,turn_id:field("turnId")?,tool_index:field("toolIndex")?,tool_call_id:field("toolCallId")?};
                    if !self.approvals.approve_extension(id.clone(),route,ext.unwrap().to_owned(),install,cancel.clone()).await? {
                        return Err(HhError::new("chat_workspace","extension_deploy","permission_denied","Extension deployment was not approved").into());
                    }
                    obj([("method",st("deploy")),("extensionId",st(ext.unwrap())),("install",W::Bool(install))])
                }
                _=>return Err(invalid())
            };
            coordinator.agent_source(&id,"external_tool")?;
            if cancel.is_cancelled(){return Err(fault("external_tool","Send cancelled before Host operation"));}
            let result=self.extension_host.get().ok_or_else(||fault("extension_host","Extension Host is not bound"))?.call(command,&cancel).await?;
            // A deployment receipt may carry the provider's model list. Apply
            // it here, in the consumer that owns the catalog, rather than
            // calling Workspace back from the independent extension process.
            if name=="ExtensionDeploy" {
                if let Some(models)=result.get("providerModels") {
                    let extension=ext.ok_or_else(invalid)?;
                    let prefix=match extension {
                        "codex-gateway"=>"codex/",
                        "antigravity"=>"antigravity/",
                        _=>return Err(fault("extension_deploy","Unexpected provider models in deployment receipt")),
                    };
                    let owner=self.workspace.get().and_then(Weak::upgrade).ok_or_else(||fault("extension_deploy","Workspace unavailable"))?;
                    owner.handle_host_models(&obj([
                        ("method",st("models_register")),
                        ("extensionId",st(extension)),
                        ("prefixes",W::Array(vec![st(prefix)])),
                        ("models",models.clone()),
                    ])).await?;
                }
            }
            Ok(result)
        })
    }
    fn conversation_tool(
        &self,
        id: SendIdentity,
        _route: ToolRoute,
        request: super::conversation_agent::AgentRequest,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<W>> {
        Box::pin(async move {
            let owner = self
                .workspace
                .get()
                .and_then(Weak::upgrade)
                .ok_or_else(|| fault("conversation_tool", "Workspace unavailable"))?;
            owner.agent_tool(&id, request, &cancel).await
        })
    }
    fn approve_workspace(
        &self,
        id: SendIdentity,
        route: ToolRoute,
        path: String,
        reason: Option<String>,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<Option<String>>> {
        self.approvals
            .approve_workspace(id, route, path, reason, cancel)
    }
    fn approve_terminal(
        &self,
        id: SendIdentity,
        route: ToolRoute,
        commands: Vec<W>,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<bool>> {
        self.approvals.approve_terminal(id, route, commands, cancel)
    }
    fn input_included(&self, frame: W) -> R<()> {
        self.drafts
            .input_included(self.coordinator()?.as_ref(), &frame)
    }
    fn observe_file_changes(&self, id: &SendIdentity, event: &W) -> R<()> {
        // Match the original recorder's event gate before converting the wire
        // value. Unrelated provider/text events must not poison the file ledger.
        if event.get("source").and_then(W::as_str) != Some("sessions_v2")
            || !matches!(event.get("type").and_then(W::as_str), Some(
                "tool_snapshot" | "tool_batch_snapshot" | "tool_call" | "tool_result" | "tool_batch_result"
            ))
        {
            return Ok(());
        }
        let id = file_id(id)?;
        let files = self.files(&id.conversation_id);
        let mut files = files.lock().unwrap();
        if files.sends.get(&id.send_id) != Some(&RecordPhase::Active) {
            return Ok(());
        }
        let result = serde_event(event).and_then(|event| {
            let link = self.link(&id.conversation_id)?;
            files
                .owner
                .observe(&id, &link, &event)
                .map_err(WireHhError::from)
        });
        if let Err(e) = result {
            files
                .sends
                .insert(id.send_id.clone(), RecordPhase::Poisoned);
            files.owner.discard(&id);
            drop(files);
            self.events.emit("workspace_error", error_wire(&e))?;
        }
        Ok(())
    }
    fn finish_file_changes(&self, id: SendIdentity) -> BoxFuture<'_, R<Option<W>>> {
        Box::pin(async move {
            let id = file_id(&id)?;
            let link = self.link(&id.conversation_id)?;
            let files = self.files(&id.conversation_id);
            tokio::task::spawn_blocking(move || {
                let mut files = files.lock().unwrap();
                if files.sends.get(&id.send_id) != Some(&RecordPhase::Active) {
                    return Ok(None);
                }
                files.sends.insert(id.send_id.clone(), RecordPhase::Sealed);
                files
                    .owner
                    .finish(&id, &link)
                    .map(|row| row.map(W::from))
                    .map_err(WireHhError::from)
            })
            .await
            .map_err(|e| {
                WireHhError::from(HhError::from_std_error(
                    "chat_workspace",
                    "file_changes_finish",
                    &e,
                ))
            })?
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn title_uses_js_trim_and_exact_utf16_slice() {
        let req = W::parse_js(&format!(
            r#"{{"input":{{"text":"\ufeff{}😀\u00a0"}}}}"#,
            "x".repeat(99)
        ))
        .unwrap();
        let title = title_candidate(&req).unwrap();
        assert_eq!(title.utf16().len(), 100);
        assert_eq!(title.utf16()[99], 0xd83d);
        assert!(title.as_str().is_none());
    }
    #[test]
    fn file_adapter_rejects_unpaired_utf16_and_keeps_native_integer() {
        let native = W::from(serde_json::json!({"n":u64::MAX}));
        assert_eq!(serde_event(&native).unwrap()["n"].as_u64(), Some(u64::MAX));
        assert!(serde_event(&W::parse_js(r#""\ud800""#).unwrap()).is_err());
    }
}
