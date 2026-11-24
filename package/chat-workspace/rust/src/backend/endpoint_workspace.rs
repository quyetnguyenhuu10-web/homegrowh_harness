//! The executable's Chat-owned composition boundary. Root is only an HTTP
//! client; the local runtime, repository metadata and view state are ours.
use super::{
    conversation_views::{ConversationViewPorts, ConversationViews, ViewResult},
    fonts::FontResponse,
    local_config::ChatLocalConfig,
    root_endpoint_client::{ImageResponse, RootEndpointClient, UploadBody},
    workspace_events::WorkspaceEvents,
    workspace_service::WorkspaceService,
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue as W},
};
use futures_util::{StreamExt, future::BoxFuture};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Weak},
};
use tokio::{
    io::AsyncWriteExt,
    sync::{OnceCell, RwLock},
};
use tokio_util::sync::CancellationToken;

type R<T = W> = Result<T, WireHhError>;
fn obj<const N: usize>(fields: [(&str, W); N]) -> W {
    W::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn st(s: &str) -> W {
    W::String(s.into())
}
fn fault(op: &str, msg: &str) -> WireHhError {
    HhError::new("chat_workspace", op, "protocol_error", msg).into()
}
fn io_error(op: &str, path: &Path, e: &std::io::Error) -> WireHhError {
    let mut e = HhError::from_std_error("chat_workspace", op, e);
    e.data.push(serde_json::json!({"path":path}));
    e.into()
}
fn valid_conversation(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 160
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
fn as_str(t: &WireText) -> R<&str> {
    t.as_str()
        .filter(|id| valid_conversation(id))
        .ok_or_else(|| fault("conversation", "Invalid conversation identity"))
}
fn request_id(request: &W) -> R<&str> {
    request
        .get("conversationId")
        .and_then(W::as_str)
        .filter(|id| valid_conversation(id))
        .ok_or_else(|| fault("conversation", "Invalid conversation identity"))
}
type Notify = Arc<dyn Fn(W) + Send + Sync>;
pub struct EndpointWorkspace {
    pub extension_host: Arc<super::extension_host::ExtensionHost>,
    local: ChatLocalConfig,
    root: Arc<RootEndpointClient>,
    service: OnceCell<Arc<WorkspaceService>>,
    views: ConversationViews<Ports>,
    notify: Notify,
    // Close excludes accepted HTTP calls, including initialization.
    gate: RwLock<bool>,
    cancel: CancellationToken,
}
struct Ports(Weak<EndpointWorkspace>);
impl Ports {
    fn owner(&self) -> R<Arc<EndpointWorkspace>> {
        self.0
            .upgrade()
            .ok_or_else(|| fault("workspace", "Chat workspace closed"))
    }
}
struct Events(Weak<EndpointWorkspace>);
impl WorkspaceEvents for Events {
    fn emit(&self, name: &str, payload: W) -> R<()> {
        let owner = self
            .0
            .upgrade()
            .ok_or_else(|| fault("workspace", "Chat workspace closed"))?;
        if name == "workspace_error" {
            eprintln!("{}", payload.to_json());
        }
        owner.views.on_event(name, payload);
        Ok(())
    }
}
impl EndpointWorkspace {
    pub fn new(local: ChatLocalConfig, root: Arc<RootEndpointClient>, notify: Notify) -> Arc<Self> {
        Self::new_with_extension_host(local, root, notify, super::extension_host::ExtensionHost::new(None,None).expect("disabled Host"))
    }
    pub fn new_with_extension_host(local: ChatLocalConfig, root: Arc<RootEndpointClient>, notify: Notify, extension_host: Arc<super::extension_host::ExtensionHost>) -> Arc<Self> {
        Arc::new_cyclic(|weak| Self {
            extension_host,
            local,
            root,
            service: OnceCell::new(),
            views: ConversationViews::new(Ports(weak.clone())),
            notify,
            gate: RwLock::new(false),
            cancel: CancellationToken::new(),
        })
    }
    pub fn assets(&self) -> PathBuf {
        self.local
            .app_root
            .join("plugins/chat-workspace/dist/desktop")
    }
    async fn local(self: &Arc<Self>) -> R<&Arc<WorkspaceService>> {
        self.service
            .get_or_try_init(|| async {
                let service = WorkspaceService::open_local_with_owned_transport(
                    self.local.clone(),
                    self.root.clone(),
                    Arc::new(Events(Arc::downgrade(self))),
                )
                .await?;
                service.bind_extension_host(self.extension_host.clone())?;
                Ok(service)
            })
            .await
    }
    pub async fn request(self: &Arc<Self>, request: W) -> R {
        let gate = self.gate.read().await;
        if *gate {
            return Err(fault("chat_request", "Chat workspace closed"));
        }
        self.local().await?;
        if request.get("method").and_then(W::as_str) == Some("get_conversation_database_path") {
            return self.export_snapshot(request_id(&request)?).await;
        }
        self.views.request(request).await
    }
    pub async fn host_models(self: &Arc<Self>, request: W) -> R {
        let gate = self.gate.read().await;
        if *gate {
            return Err(fault("host_models", "Chat workspace closed"));
        }
        self.local().await?.handle_host_models(&request).await
    }
    pub async fn font_request(
        self: &Arc<Self>,
        method: &str,
        endpoint: &str,
        url: &url::Url,
        bytes: &[u8],
    ) -> R<FontResponse> {
        let gate = self.gate.read().await;
        if *gate {
            return Err(fault("fonts_http", "Chat workspace closed"));
        }
        self.local()
            .await?
            .font_request(method, endpoint, url, bytes)
            .await
    }
    pub async fn font_http(self: &Arc<Self>, args: &W) -> R {
        let gate = self.gate.read().await;
        if *gate {
            return Err(fault("fonts_http", "Chat workspace closed"));
        }
        self.local().await?.handle("fonts.http", args).await
    }
    async fn authorize_media(self: &Arc<Self>, conversation: &str) -> R<()> {
        if !valid_conversation(conversation) {
            return Err(fault("image", "Invalid conversation identity"));
        }
        self.local()
            .await?
            .handle_desktop_request(&obj([
                ("method", st("panel_context")),
                ("conversationId", st(conversation)),
            ]))
            .await?;
        Ok(())
    }
    pub async fn upload_image(self: &Arc<Self>, conversation: &str, body: UploadBody) -> R {
        let gate = self.gate.read().await;
        if *gate {
            return Err(fault("image_upload", "Chat workspace closed"));
        }
        self.authorize_media(conversation).await?;
        Ok(self
            .root
            .upload_image(conversation, body, &self.cancel)
            .await?)
    }
    pub async fn read_image(self: &Arc<Self>, conversation: &str, image: &str) -> R<ImageResponse> {
        let gate = self.gate.read().await;
        if *gate {
            return Err(fault("image", "Chat workspace closed"));
        }
        self.authorize_media(conversation).await?;
        if image.len() != 64
            || !image
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        {
            return Err(fault("image", "Invalid image identity"));
        }
        Ok(self
            .root
            .read_image(conversation, image, &self.cancel)
            .await?)
    }
    async fn export_snapshot(self: &Arc<Self>, conversation: &str) -> R {
        self.authorize_media(conversation).await?;
        let directory = self.local.workspace_root.join("database-snapshots");
        tokio::fs::create_dir_all(&directory)
            .await
            .map_err(|e| io_error("database_snapshot", &directory, &e))?;
        let file = directory.join(format!("{conversation}-{}.sqlite", uuid::Uuid::new_v4()));
        let temporary = file.with_extension("sqlite.tmp");
        // Remove only a file actually created by this owner, even on caller
        // cancellation. File handle drops before the cleanup guard.
        let mut cleanup = Temporary {
            path: temporary.clone(),
            owned: false,
        };
        let mut stream = self
            .root
            .export_database(conversation, &self.cancel)
            .await?;
        let mut writer = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .await
            .map_err(|e| io_error("database_snapshot", &temporary, &e))?;
        cleanup.owned = true;
        while let Some(chunk) = stream.next().await {
            writer
                .write_all(&chunk?)
                .await
                .map_err(|e| io_error("database_snapshot", &temporary, &e))?;
        }
        writer
            .flush()
            .await
            .map_err(|e| io_error("database_snapshot", &temporary, &e))?;
        drop(writer);
        tokio::fs::rename(&temporary, &file)
            .await
            .map_err(|e| io_error("database_snapshot", &file, &e))?;
        cleanup.owned = false;
        Ok(obj([
            ("conversationId", st(conversation)),
            ("databasePath", st(&file.to_string_lossy())),
        ]))
    }
    pub async fn close(&self) -> R<()> {
        self.cancel.cancel();
        let mut gate = self.gate.write().await;
        *gate = true;
        if let Some(service) = self.service.get() {
            service.close().await?;
        }
        Ok(())
    }
}
struct Temporary {
    path: PathBuf,
    owned: bool,
}
impl Drop for Temporary {
    fn drop(&mut self) {
        if self.owned {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
impl ConversationViewPorts for Ports {
    fn read_history(&self, conversation: WireText, range: super::history_stream::Range) -> BoxFuture<'_, ViewResult> {
        Box::pin(async move {
            let owner = self.owner()?;
            owner
                .local()
                .await?
                .read_history(as_str(&conversation)?, range)
                .await
        })
    }
    fn read_send_states(
        &self,
        conversation: WireText,
        sends: Vec<WireText>,
    ) -> BoxFuture<'_, ViewResult> {
        Box::pin(async move {
            let owner = self.owner()?;
            owner
                .local()
                .await?
                .read_send_states(as_str(&conversation)?, &sends)
                .await
        })
    }
    fn service_handle(&self, method: &'static str, input: W) -> BoxFuture<'_, ViewResult> {
        Box::pin(async move {
            let owner = self.owner()?;
            owner.local().await?.handle(method, &input).await
        })
    }
    fn file_change_rows(&self, conversation: WireText, sends: Vec<String>) -> BoxFuture<'_, ViewResult<Vec<W>>> {
        Box::pin(async move {
            let owner = self.owner()?;
            owner.local().await?.read_file_change_rows(as_str(&conversation)?,sends).await
        })
    }
    fn desktop_bootstrap(&self, known: Option<W>, activities: Vec<W>) -> BoxFuture<'_, ViewResult> {
        Box::pin(async move {
            let owner = self.owner()?;
            owner
                .local()
                .await?
                .desktop_bootstrap(known.as_ref().and_then(W::as_str), &activities)
                .await
        })
    }
    fn desktop_request(&self, input: W) -> BoxFuture<'_, ViewResult> {
        Box::pin(async move {
            let owner = self.owner()?;
            owner.local().await?.handle_desktop_request(&input).await
        })
    }
    fn notify(&self, payload: W) {
        if let Some(owner) = self.0.upgrade() {
            (owner.notify)(payload);
        }
    }
}
