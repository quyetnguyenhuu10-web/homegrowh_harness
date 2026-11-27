//! Chat workspace composition. The explicit Native Send candidate binds real
//! local owners; the default core remains fail-closed until transport owners
//! and the physical endpoint can supply actual runtime registration.
use super::{
    fonts::{FontOwner, FontResponse},
    local_config::{ChatLocalConfig, Environment, resolve_chat_local_config},
    model_catalog::ModelCatalog,
    navigation_catalog::compose_chat_navigation_catalog,
    navigation_state::{NavigationState, select_chat_initial_conversation, retry_count},
    permission_catalog::read_workspace_permission_options,
    presentation::{PresentationHooks, PresentationOwner, SendIdentity},
    readonly_watcher::ReadonlyWatcher,
    repository_permission_owner::{
        AccessChoice, AccessLease, RepositoryPermissionOwner, SendPermissionSelection,
    },
    repository_store::{RepositoryLink, RepositoryStore},
    root_endpoint_client::RootEndpointClient,
    send_runtime_bridge::NativeSendComposition,
    storage_ready::require_workspace_storage_ready,
    terminal_command::{DirectTerminalConnector, TerminalCommandInput, run_chat_terminal_command},
    terminal_log_directory::resolve_chat_terminal_directory,
    tool_approval_owner::{
        ApprovalKind, RepositoryWorkspaceApprovalPolicy, WorkspaceApprovalPolicy,
    },
    tool_dispatch_policy::{LocalToolRoute, ToolDispatchPolicyOwner, ToolPolicyOptions},
    vendor_conversation_query::query_vendor_conversations,
    workspace_send_application::{SendNavigation, WorkspaceSendApplication},
    workspace_transport::WorkspaceTransport,
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue as W},
};
use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex as SyncMutex, Weak},
};
use tokio::sync::{Mutex, Notify, RwLock, RwLockReadGuard};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub type WorkspaceResult<T = W> = Result<T, WireHhError>;
type R<T> = WorkspaceResult<T>;
fn fault(op: &str, msg: &str) -> WireHhError {
    HhError::new("chat_workspace", op, "validation_error", msg).into()
}
fn unavailable(op: &str) -> WireHhError {
    HhError::new(
        "chat_workspace",
        op,
        "unavailable",
        "Required Chat runtime capability is not wired",
    )
    .into()
}
fn st(s: &str) -> W {
    W::String(s.into())
}
fn tx(s: &WireText) -> W {
    W::String(s.clone())
}
fn boolean(b: bool) -> W {
    W::Bool(b)
}
fn obj<const N: usize>(a: [(&str, W); N]) -> W {
    W::Object(a.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn put(v: &mut W, k: &str, x: W) {
    if let W::Object(o) = v {
        o.insert(k.into(), x);
    }
}
fn arr<T: IntoIterator<Item = W>>(a: T) -> W {
    W::Array(a.into_iter().collect())
}
fn string<'a>(v: &'a W, k: &str) -> Option<&'a str> {
    v.get(k)?.as_str()
}
fn text<'a>(v: &'a W, k: &str, op: &str) -> R<&'a str> {
    string(v, k)
        .filter(|s| !s.is_empty() && !s.contains('\0'))
        .ok_or_else(|| fault(op, &format!("Invalid {k}")))
}
fn member<'a>(v: &'a W, k: &str, op: &str) -> R<&'a W> {
    v.get(k).ok_or_else(|| fault(op, &format!("Missing {k}")))
}
fn optional_text<'a>(v: &'a W, k: &str, op: &str) -> R<Option<&'a str>> {
    if v.get(k).is_some() {
        Ok(Some(text(v, k, op)?))
    } else {
        Ok(None)
    }
}
fn bool_field(v: &W, k: &str, op: &str) -> R<bool> {
    v.get(k)
        .and_then(W::as_bool)
        .ok_or_else(|| fault(op, &format!("Invalid {k}")))
}
fn valid_id(s: &str) -> bool {
    let mut b = s.bytes();
    s.len() <= 160
        && b.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && b.all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn id<'a>(v: &'a W, k: &str, op: &str) -> R<&'a str> {
    let field = if k == "conversationId" && v.get(k).is_none() {
        "id"
    } else {
        k
    };
    let s = text(v, field, op)?;
    if !valid_id(s) {
        return Err(fault(op, &format!("Invalid {k}")));
    }
    Ok(s)
}
fn valid_extension(s: &str) -> bool {
    let mut b = s.bytes();
    s.len() <= 80
        && b.next().is_some_and(|b| b.is_ascii_lowercase())
        && b.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}
fn required_path(v: &W, k: &str, op: &str) -> R<PathBuf> {
    let p = Path::new(text(v, k, op)?);
    if !p.is_absolute() {
        return Err(fault(op, &format!("{k} must be absolute")));
    }
    Ok(normalize(p))
}
fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}
fn keys(v: &W, allowed: &[&str]) -> bool {
    v.as_object().is_some_and(|o| {
        o.keys()
            .all(|k| k.as_str().is_some_and(|k| allowed.contains(&k)))
    })
}
fn paths(v: &W, op: &str) -> R<Vec<String>> {
    v.as_array()
        .and_then(|a| a.iter().map(|v| v.as_str().map(str::to_owned)).collect())
        .ok_or_else(|| fault(op, "Expected directory paths"))
}
fn paths_wire(v: Vec<String>) -> W {
    arr(v.iter().map(|s| st(s)))
}
fn link_wire(v: Vec<RepositoryLink>) -> W {
    arr(v.iter().map(RepositoryLink::to_wire))
}
fn error_wire(e: &WireHhError) -> W {
    obj([
        ("source", tx(&e.source)),
        ("operation", tx(&e.operation)),
        ("type", tx(&e.kind)),
        ("message", tx(&e.message)),
        ("data", arr(e.data.clone())),
        ("causes", arr(e.causes.iter().map(error_wire))),
    ])
}
fn cleanup_error(op: &str, failures: Vec<WireHhError>) -> WireHhError {
    let mut e: WireHhError = HhError::new(
        "chat_workspace",
        op,
        "dependency_error",
        "Workspace child cleanup failed",
    )
    .into();
    e.causes = failures;
    e
}
fn exact_delete(receipt: &W, expected: &str, op: &str) -> R<()> {
    if string(receipt, "deletedId") != Some(expected) {
        let mut e = fault(op, "Root did not confirm flat conversation deletion");
        e.data.push(obj([
            ("conversationId", st(expected)),
            ("receipt", receipt.clone()),
        ]));
        return Err(e);
    }
    Ok(())
}
fn flat_id(flat: &W, op: &str) -> R<String> {
    let id = string(flat, "id")
        .filter(|s| !s.is_empty())
        .ok_or_else(|| fault(op, "Root returned invalid flat conversation identity"))?;
    if string(flat, "title").is_none() {
        return Err(fault(
            op,
            "Root returned invalid flat conversation identity",
        ));
    }
    Ok(id.to_owned())
}
fn model_snapshot(models: &ModelCatalog) -> W {
    // The Rust catalog's typed cache returns its value directly, rather
    // than requiring the old JS Result wrapper. Use its sole raw snapshot.
    let mut current = models.bootstrap_catalog(None);
    put(
        &mut current,
        "staticModels",
        arr(models.raw_static_models().iter().cloned()),
    );
    put(
        &mut current,
        "extensionModels",
        arr(models
            .owned_models()
            .into_iter()
            .map(|(id, model)| obj([("extensionId", st(&id)), ("model", model)]))),
    );
    current
}
fn read_doc(raw: &str) -> R<W> {
    W::parse_js(raw)
        .map_err(|e| HhError::from_std_error("chat_workspace", "workspace_bootstrap", &e).into())
}

pub use super::workspace_events::WorkspaceEvents;
struct CorePresentationHooks {
    events: Arc<dyn WorkspaceEvents>,
}
impl PresentationHooks for CorePresentationHooks {
    fn emit(&self, name: &str, payload: W) -> R<()> {
        self.events.emit(name, payload)
    }
    // Until a real coordinator is installed, no Send is owned. An unexpected
    // control is a visible failure, never an implicit terminal acknowledgment.
    fn owns_send(&self, _: &SendIdentity) -> bool {
        false
    }
    fn on_send_finished(&self, _: W) -> R<()> {
        Err(unavailable("presentation.send_finished"))
    }
    fn on_tool_request(&self, _: W) -> R<()> {
        Err(unavailable("presentation.tool_request"))
    }
    fn on_input_included(&self, _: W) -> R<()> {
        Err(unavailable("presentation.input_included"))
    }
    fn finish_file_changes(
        &self,
        _: SendIdentity,
    ) -> futures_util::future::BoxFuture<'_, R<Option<W>>> {
        Box::pin(async { Err(unavailable("file_changes.finish")) })
    }
}
struct Navigation {
    owner: NavigationState,
    selected: WireText,
    catalog: Vec<W>,
    revision: u64,
    composer: HashMap<String, W>,
}
impl Navigation {
    fn bump(&mut self) -> R<()> {
        self.revision = self
            .revision
            .checked_add(1)
            .ok_or_else(|| fault("navigation", "Workspace catalog revision overflow"))?;
        Ok(())
    }
    fn accept_list(&mut self, revision: u64, rows: Vec<W>) -> Vec<W> {
        if revision == self.revision {
            self.catalog = rows;
        }
        self.catalog.clone()
    }
    fn remember(&mut self, row: W) -> R<()> {
        let id = string(&row, "id")
            .ok_or_else(|| fault("navigation", "Missing projected conversation identity"))?;
        self.bump()?;
        if let Some(index) = self
            .catalog
            .iter()
            .position(|v| string(v, "id") == Some(id))
        {
            self.catalog[index] = row;
        } else {
            self.catalog.push(row);
        }
        Ok(())
    }
    fn event(&self) -> W {
        obj([
            ("conversations", arr(self.catalog.clone())),
            ("repositoryPaths", self.owner.repository_paths()),
            (
                "collapsedRepositories",
                self.owner
                    .snapshot()
                    .get("collapsedRepositories")
                    .cloned()
                    .unwrap_or_else(|| arr([])),
            ),
        ])
    }
}
struct RuntimeNavigation {
    navigation: Arc<Mutex<Navigation>>,
    repository: Arc<RepositoryStore>,
    events: Arc<dyn WorkspaceEvents>,
}
impl SendNavigation for RuntimeNavigation {
    fn confirmed_title(
        &self,
        id: &SendIdentity,
        flat: W,
    ) -> futures_util::future::BoxFuture<'_, R<()>> {
        let id = id.clone();
        Box::pin(async move {
            let conversation = id
                .conversation_id
                .as_str()
                .ok_or_else(|| fault("automatic_title", "Invalid conversation identity"))?;
            if flat_id(&flat, "automatic_title")? != conversation {
                return Err(fault(
                    "automatic_title",
                    "Root returned invalid confirmed conversation title",
                ));
            }
            let link = self.repository.require_link(conversation)?;
            let rows = compose_chat_navigation_catalog(&arr([flat]), &arr([link.to_wire()]))?;
            let row = rows
                .as_array()
                .and_then(|r| r.first())
                .cloned()
                .ok_or_else(|| fault("automatic_title", "Missing title projection"))?;
            let event = {
                let mut nav = self.navigation.lock().await;
                if nav.catalog.iter().any(|v| {
                    string(v, "id") == Some(conversation) && v.get("title") == row.get("title")
                }) {
                    return Ok(());
                }
                nav.remember(row)?;
                nav.event()
            };
            self.events.emit("workspace_catalog", event)
        })
    }
    fn composer_selection(
        &self,
        id: &SendIdentity,
    ) -> futures_util::future::BoxFuture<'_, R<Option<W>>> {
        let id = id.clone();
        Box::pin(async move {
            let conversation = id
                .conversation_id
                .as_str()
                .ok_or_else(|| fault("next_send", "Invalid conversation identity"))?;
            Ok(self
                .navigation
                .lock()
                .await
                .composer
                .get(conversation)
                .cloned())
        })
    }
}
/// Trusted Chat-local route configuration. The caller must own the actual
/// registered MCP and Terminal inbox tasks; these addresses alone are not
/// a registration receipt or proof of producer drain.
pub struct WorkspaceSendRoutes {
    pub mcp: LocalToolRoute,
    pub terminal_delta: LocalToolRoute,
}
struct LiveSend {
    policy: Arc<ToolDispatchPolicyOwner>,
    app: Arc<WorkspaceSendApplication>,
    composition: NativeSendComposition,
}
type ReadonlyChanges = HashMap<String, (Uuid, Vec<Option<PathBuf>>)>;
#[derive(Default)]
struct ReadonlySignals {
    pending: SyncMutex<ReadonlyChanges>,
    changed: Notify,
}
impl ReadonlySignals {
    fn enqueue(&self, id: String, generation: Uuid, dirs: Vec<Option<PathBuf>>) {
        let mut pending = self.pending.lock().unwrap();
        let entry = pending.entry(id).or_insert_with(|| (generation, vec![]));
        if entry.0 != generation {
            *entry = (generation, vec![]);
        }
        for dir in dirs {
            if !entry.1.contains(&dir) {
                entry.1.push(dir);
            }
            if entry.1.len() > 256 {
                entry.1 = vec![None];
                break;
            }
        }
        drop(pending);
        self.changed.notify_one();
    }
}
/// Core owner. Local mutations are admitted under a separate gate from
/// read-only Root listing; a revision check prevents a late list from
/// replacing a committed local mutation. No lock across callbacks into
/// another owner, except the explicit operation admission gate.
pub struct WorkspaceService {
    local: ChatLocalConfig,
    root: Arc<RootEndpointClient>,
    events: Arc<dyn WorkspaceEvents>,
    repository: Arc<RepositoryStore>,
    permissions: Arc<RepositoryPermissionOwner>,
    models: Arc<Mutex<ModelCatalog>>,
    navigation: Arc<Mutex<Navigation>>,
    presentation: Arc<PresentationOwner>,
    fonts: FontOwner,
    readonly_signals: Arc<ReadonlySignals>,
    readonly_watchers: Mutex<HashMap<String, (Uuid, ReadonlyWatcher)>>,
    readonly_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    readonly_stop: CancellationToken,
    fresh_conversations: SyncMutex<HashSet<String>>,
    live_send: Option<LiveSend>,
    transport: Option<Arc<WorkspaceTransport>>,
    choices: Vec<AccessChoice>,
    leases: Mutex<HashMap<String, (String, AccessLease)>>,
    mutation: Mutex<()>,
    admission: RwLock<bool>,
    cancel: CancellationToken,
    close_result: Mutex<Option<R<()>>>,
}
impl WorkspaceService {
    pub async fn initialize(
        entrypoint: &str,
        env: &Environment,
        root: Arc<RootEndpointClient>,
        events: Arc<dyn WorkspaceEvents>,
    ) -> R<Arc<Self>> {
        let local = resolve_chat_local_config(entrypoint, env).map_err(WireHhError::from)?;
        Self::open_local(local, root, events).await
    }
    /// Takes only trusted Chat-local config, never a Root RPC payload.
    pub async fn open_local(
        local: ChatLocalConfig,
        root: Arc<RootEndpointClient>,
        events: Arc<dyn WorkspaceEvents>,
    ) -> R<Arc<Self>> {
        Self::open_local_impl(local, root, events, None, None).await
    }
    /// Explicit integration candidate, not the default production entrypoint.
    /// Only local transport composition may call this, after real registration.
    pub async fn open_local_with_send_candidate(
        local: ChatLocalConfig,
        root: Arc<RootEndpointClient>,
        events: Arc<dyn WorkspaceEvents>,
        routes: WorkspaceSendRoutes,
    ) -> R<Arc<Self>> {
        for route in [&routes.mcp, &routes.terminal_delta] {
            if route.endpoint.is_empty()
                || route.address.is_empty()
                || route.endpoint.contains('\0')
                || route.address.contains('\0')
            {
                return Err(fault(
                    "workspace_bootstrap",
                    "Missing Chat-local Native route",
                ));
            }
        }
        Self::open_local_impl(local, root, events, Some(routes), None).await
    }
    /// Physical candidate: the supplied endpoint belongs to a trusted local
    /// Hub owner. Both inboxes must register and the Native MCP service must
    /// emit ready before the service can expose Send preparation.
    pub async fn open_local_with_transport(
        local: ChatLocalConfig,
        root: Arc<RootEndpointClient>,
        events: Arc<dyn WorkspaceEvents>,
        endpoint: String,
    ) -> R<Arc<Self>> {
        let transport = WorkspaceTransport::register(&local, endpoint, events.clone()).await?;
        Self::open_registered(local, root, events, transport).await
    }
    /// Explicit Rust candidate with Chat-owned Hub process and inboxes.
    /// The existing production constructor remains unchanged.
    pub async fn open_local_with_owned_transport(
        local: ChatLocalConfig,
        root: Arc<RootEndpointClient>,
        events: Arc<dyn WorkspaceEvents>,
    ) -> R<Arc<Self>> {
        let transport = WorkspaceTransport::register_owned(&local, events.clone()).await?;
        Self::open_registered(local, root, events, transport).await
    }
    async fn open_registered(
        local: ChatLocalConfig,
        root: Arc<RootEndpointClient>,
        events: Arc<dyn WorkspaceEvents>,
        transport: Arc<WorkspaceTransport>,
    ) -> R<Arc<Self>> {
        let routes = WorkspaceSendRoutes {
            mcp: transport.mcp.route(),
            terminal_delta: transport.terminal_route(),
        };
        let result = Self::open_local_impl(
            local,
            root,
            events.clone(),
            Some(routes),
            Some(transport.clone()),
        )
        .await;
        let service = match result {
            Ok(service) => service,
            Err(mut e) => {
                if let Err(c) = transport.close().await {
                    e.causes.push(c);
                }
                return Err(e);
            }
        };
        if let Err(mut e) = transport
            .start_pump(service.presentation.clone(), events.clone())
            .await
        {
            if let Err(c) = service.close().await {
                e.causes.push(c);
            }
            return Err(e);
        }
        // Restore the saved choices exactly once. Keep the operation owned
        // and joined rather than detaching a background restoration task.
        if let Err(e) = transport.mcp.restore().await {
            if let Err(mut observer) = events.emit("workspace_error", error_wire(&e.clone().into()))
            {
                if let Err(c) = service.close().await {
                    observer.causes.push(c);
                }
                return Err(observer);
            }
        }
        if let Err(mut e) = transport.check_ready() {
            if let Err(c) = service.close().await {
                e.causes.push(c);
            }
            return Err(e);
        }
        Ok(service)
    }
    async fn open_local_impl(
        local: ChatLocalConfig,
        root: Arc<RootEndpointClient>,
        events: Arc<dyn WorkspaceEvents>,
        routes: Option<WorkspaceSendRoutes>,
        transport: Option<Arc<WorkspaceTransport>>,
    ) -> R<Arc<Self>> {
        require_workspace_storage_ready(&local.workspace_root.join("workspace.sqlite"), true)?;
        let mut nav = NavigationState::open(&local.workspace_root)?;
        let permissions = Arc::new(RepositoryPermissionOwner::new(true));
        let repository = RepositoryStore::open(
            &local.workspace_root,
            &local.native_executable,
            permissions.clone(),
        )?;
        let setup = (|| -> R<_> {
            let existing_links = repository.list()?;
            for link in &existing_links {
                nav.remember_repository(&link.repository_path)?;
            }
            if let Some(path) = &local.initial_repository_path {
                nav.remember_repository(path)?;
            }
            let links = link_wire(existing_links);
            let snapshot = nav.snapshot();
            let initial = WireText::from(local.initial_conversation_id.clone());
            if !valid_id(&local.initial_conversation_id) {
                return Err(fault(
                    "workspace_bootstrap",
                    "Invalid initial conversation identity",
                ));
            }
            let repo = local
                .initial_repository_path
                .as_ref()
                .map(|p| WireText::from(p.to_string_lossy().into_owned()));
            let selected = if snapshot.get("newChatRepositoryPath").is_some() { "".into() } else { select_chat_initial_conversation(
                links.as_array().expect("links"),
                &initial,
                repo.as_ref(),
                snapshot.get("recentConversationId").and_then(W::as_text),
            )
            .unwrap_or_else(|| "".into()) };
            if selected.as_str() == Some("") && snapshot.get("newChatRepositoryPath").is_none() {
                let path = local.initial_repository_path.as_ref().cloned().or_else(|| {
                    nav.repository_paths().as_array()?.first()?.as_str().map(PathBuf::from)
                });
                if let Some(path) = path { nav.select_new_chat(&path)?; }
            }
            let choices = read_workspace_permission_options(&local.runtime_path)?;
            let choices = choices
                .as_array()
                .ok_or_else(|| fault("workspace_bootstrap", "Invalid access options"))?
                .iter()
                .map(AccessChoice::from_wire)
                .collect::<R<Vec<_>>>()?;
            let runtime = local.runtime_path.to_str().ok_or_else(|| {
                fault("workspace_bootstrap", "Invalid runtime configuration path")
            })?;
            let models = ModelCatalog::bootstrap_with_registry(
                runtime,
                &local.protocol_path,
                local.protocols.clone(),
                repository.clone(),
            )?;
            let tools = read_doc(include_str!("../assets/tool_status.json"))?;
            let tokens = read_doc(include_str!("../assets/token.json"))?;
            let models = Arc::new(Mutex::new(models));
            let navigation = Arc::new(Mutex::new(Navigation {
                owner: nav,
                selected,
                catalog: vec![],
                revision: 0,
                composer: HashMap::new(),
            }));
            let (presentation, live_send) = match routes {
                Some(routes) => {
                    let policy = ToolDispatchPolicyOwner::new_with_workspace_root(
                        ToolPolicyOptions {
                            workspace_config_path: local.workspace_config_path.clone(),
                            runtime_config_path: local.runtime_path.clone(),
                            native_executable: local.native_executable.clone(),
                            mcp: Some(routes.mcp),
                            terminal_delta: Some(routes.terminal_delta),
                        },
                        &local.workspace_root,
                        repository.clone(),
                        permissions.clone(),
                    )?;
                    if let Some(transport) = &transport {
                        let owner = transport.clone();
                        policy.bind_transport_readiness(Arc::new(move || owner.check_ready()))?;
                    }
                    let app = WorkspaceSendApplication::new(
                        root.clone(),
                        repository.clone(),
                        policy.clone(),
                        events.clone(),
                        Arc::new(RuntimeNavigation {
                            navigation: navigation.clone(),
                            repository: repository.clone(),
                            events: events.clone(),
                        }),
                        local.native_executable.clone(),
                    );
                    let composition = NativeSendComposition::new(
                        local.clone(),
                        repository.clone(),
                        models.clone(),
                        root.clone(),
                        policy.clone(),
                        app.clone(),
                        &tools,
                        &tokens,
                    )?;
                    composition.runtime.set_retry_maximum(
                        navigation.try_lock().expect("startup navigation not shared")
                            .owner.preferences()?.get("maxRequestRetries")
                            .and_then(retry_count).unwrap_or(0) as u8,
                    );
                    app.bind_coordinator(&composition.coordinator)?;
                    (
                        composition.presentation.clone(),
                        Some(LiveSend {
                            policy,
                            app,
                            composition,
                        }),
                    )
                }
                None => (
                    PresentationOwner::new(
                        root.clone(),
                        Arc::new(CorePresentationHooks {
                            events: events.clone(),
                        }),
                        &tools,
                        &tokens,
                    )?,
                    None,
                ),
            };
            Ok((choices, models, navigation, presentation, live_send))
        })();
        let (choices, models, navigation, presentation, live_send) = match setup {
            Ok(v) => v,
            Err(mut e) => {
                if let Err(c) = permissions.close_all().await {
                    e.causes.push(c);
                }
                if let Err(c) = repository.close().await {
                    e.causes.push(c);
                }
                return Err(e);
            }
        };
        let fonts = FontOwner::new(&local.workspace_root);
        let readonly_signals = Arc::new(ReadonlySignals::default());
        let readonly_stop = CancellationToken::new();
        let service = Arc::new(Self {
            local,
            root,
            events,
            repository,
            permissions,
            models,
            navigation,
            presentation,
            fonts,
            readonly_signals: readonly_signals.clone(),
            readonly_watchers: Mutex::new(HashMap::new()),
            readonly_task: Mutex::new(None),
            readonly_stop: readonly_stop.clone(),
            fresh_conversations: SyncMutex::new(HashSet::new()),
            live_send,
            transport,
            choices,
            leases: Mutex::new(HashMap::new()),
            mutation: Mutex::new(()),
            admission: RwLock::new(false),
            cancel: CancellationToken::new(),
            close_result: Mutex::new(None),
        });
        let weak = Arc::downgrade(&service);
        if let Some(live) = &service.live_send {
            live.app.bind_workspace(&service)?;
        }
        *service.readonly_task.lock().await = Some(tokio::spawn(Self::run_readonly(
            weak,
            readonly_signals,
            readonly_stop,
        )));
        Ok(service)
    }
    pub fn repository(&self) -> &Arc<RepositoryStore> {
        &self.repository
    }
    pub fn bind_extension_host(&self, host: Arc<super::extension_host::ExtensionHost>) -> R<()> {
        self.send_runtime("extension_host")?.app.bind_extension_host(host)
    }
    pub fn permissions(&self) -> &Arc<RepositoryPermissionOwner> {
        &self.permissions
    }
    pub fn presentation(&self) -> &Arc<PresentationOwner> {
        &self.presentation
    }
    pub fn root(&self) -> &Arc<RootEndpointClient> {
        &self.root
    }
    pub fn local_config(&self) -> &ChatLocalConfig {
        &self.local
    }
    pub fn models(&self) -> &Mutex<ModelCatalog> {
        &self.models
    }
    pub fn access_choices(&self) -> &[AccessChoice] {
        &self.choices
    }
    async fn read_font_preferences(&self) -> R<W> {
        self.navigation.lock().await.owner.preferences()
    }
    async fn write_font_preferences(&self, value: W) -> R<()> {
        let value = self
            .navigation
            .lock()
            .await
            .owner
            .set_preferences(Some(&value))?;
        self.events.emit(
            "ui_preferences_changed",
            obj([(
                "webKeywordColor",
                value
                    .get("webKeywordColor")
                    .cloned()
                    .unwrap_or_else(|| st("")),
            )]),
        )
    }
    pub async fn font_request(
        &self,
        method: &str,
        endpoint: &str,
        url: &url::Url,
        body: &[u8],
    ) -> R<FontResponse> {
        let _admit = self.ready("fonts_http").await?;
        Ok(self
            .fonts
            .handle(
                method,
                endpoint,
                url,
                body,
                || self.read_font_preferences(),
                |v| self.write_font_preferences(v),
            )
            .await)
    }
    async fn font_http(&self, args: &W) -> R<W> {
        self.fonts
            .http(
                args,
                || self.read_font_preferences(),
                |v| self.write_font_preferences(v),
            )
            .await
    }
    async fn track_readonly(&self, conversation: &str, value: &W) -> R<()> {
        let _mutation = self.mutation.lock().await;
        let Some(link) = self.repository.get(conversation)? else {
            return Ok(());
        };
        let paths = paths(value, "readonly_folder_watch")?
            .into_iter()
            .map(PathBuf::from)
            .collect::<Vec<_>>();
        let mut watchers = self.readonly_watchers.lock().await;
        if watchers
            .get(conversation)
            .is_some_and(|(_, w)| w.matches(&link.repository_path, &paths))
        {
            return Ok(());
        }
        if let Some((_, mut previous)) = watchers.remove(conversation) {
            previous.close()?;
        }
        let generation = Uuid::new_v4();
        let signals = self.readonly_signals.clone();
        let watcher = ReadonlyWatcher::start(
            conversation.to_owned(),
            link.repository_path,
            paths,
            move |id, dirs| signals.enqueue(id, generation, dirs),
        )?;
        watchers.insert(conversation.to_owned(), (generation, watcher));
        Ok(())
    }
    async fn reconcile_readonly(&self, conversation: &str) -> R<W> {
        let args = obj([("conversationId", st(conversation))]);
        let inspected = self.repo("inspectReadOnlyFolders", &args).await?;
        let result = if inspected.get("changed").and_then(W::as_bool) == Some(true) {
            let pruned = self.repo("pruneReadOnlyFolders", &args).await?;
            let paths = member(&pruned, "paths", "readonly_folder_watch")?.clone();
            self.track_readonly(conversation, &paths).await?;
            if pruned.get("changed").and_then(W::as_bool) == Some(true) {
                self.events.emit(
                    "readonly_folder_selection",
                    obj([
                        ("type", st("readonly_folder_selection")),
                        ("conversationId", st(conversation)),
                        ("paths", paths.clone()),
                    ]),
                )?;
            }
            paths
        } else {
            let paths = member(&inspected, "paths", "readonly_folder_watch")?.clone();
            self.track_readonly(conversation, &paths).await?;
            paths
        };
        Ok(result)
    }
    async fn run_readonly(
        owner: Weak<Self>,
        signals: Arc<ReadonlySignals>,
        stop: CancellationToken,
    ) {
        loop {
            tokio::select! {biased;_=stop.cancelled()=>return,_=signals.changed.notified()=>{}}
            let pending = std::mem::take(&mut *signals.pending.lock().unwrap());
            for (id, (generation, dirs)) in pending {
                let Some(service) = owner.upgrade() else {
                    return;
                };
                let admit = tokio::select! {biased;_=stop.cancelled()=>return,r=service.ready("readonly_folder_watch")=>r};
                let Ok(_admit) = admit else { return };
                if !service
                    .readonly_watchers
                    .lock()
                    .await
                    .get(&id)
                    .is_some_and(|(g, _)| *g == generation)
                {
                    continue;
                }
                match service.repository.get(&id) {
                    Ok(Some(_)) => {}
                    Ok(None) => continue,
                    Err(e) => {
                        let _ = service.events.emit("workspace_error", error_wire(&e));
                        continue;
                    }
                }
                let result = async {
                    service.events.emit(
                        "readonly_folder_changed",
                        obj([
                            ("type", st("readonly_folder_changed")),
                            ("conversationId", st(&id)),
                            (
                                "directories",
                                arr(dirs
                                    .into_iter()
                                    .map(|p| p.map_or(W::Null, |p| st(&p.to_string_lossy())))),
                            ),
                        ]),
                    )?;
                    service.reconcile_readonly(&id).await.map(|_| ())
                }
                .await;
                if let Err(e) = result {
                    let _ = service.events.emit("workspace_error", error_wire(&e));
                }
            }
        }
    }
    fn send_runtime(&self, op: &str) -> R<&LiveSend> {
        self.live_send.as_ref().ok_or_else(|| unavailable(op))
    }
    /// K009 restored conversation tools. Only the canonical Native call
    /// reaches this entrypoint; the model cannot choose a sender/repository.
    pub(crate) async fn agent_tool(
        &self,
        source: &SendIdentity,
        request: super::conversation_agent::AgentRequest,
        cancel: &CancellationToken,
    ) -> R<W> {
        use super::conversation_agent::AgentRequest;
        let op = match request {
            AgentRequest::List => "ListConversations",
            _ => "SendMessage",
        };
        let live = self.send_runtime(op)?;
        let coordinator = &live.composition.coordinator;
        let source_id = source
            .conversation_id
            .as_str()
            .ok_or_else(|| fault(op, "Invalid calling conversation"))?;
        let check = || -> R<(RepositoryLink, W)> {
            if cancel.is_cancelled() || self.cancel.is_cancelled() {
                return Err(fault(op, "Sending Session no longer owns this tool call"));
            }
            let link = self.repository.require_link(source_id)?;
            let selection = coordinator.agent_source(source, op)?;
            Ok((link, selection))
        };
        let (sender, source_selection) = check()?;
        match request {
            AgentRequest::List => {
                let rows = self.navigation_catalog_inner().await?;
                let (current, _) = check()?;
                if !rows.iter().any(|r| string(r, "id") == Some(source_id)) {
                    return Err(fault(op, "Root catalog omitted the calling conversation"));
                }
                let mut conversations = Vec::new();
                for row in rows {
                    let Some(id) = string(&row, "id") else {
                        continue;
                    };
                    let Some(link) = self.repository.get(id)? else {
                        continue;
                    };
                    if !same_path(&current.repository_path, &link.repository_path) {
                        continue;
                    }
                    let Some(active) = coordinator.agent_status(&WireText::from(id)) else {
                        continue;
                    };
                    conversations.push(obj([
                        ("id", st(id)),
                        ("title", member(&row, "title", op)?.clone()),
                        ("status", st(if active { "active" } else { "idle" })),
                    ]));
                }
                Ok(obj([
                    ("currentConversationId", st(source_id)),
                    ("conversations", arr(conversations)),
                ]))
            }
            AgentRequest::Send {
                id: input_id,
                target,
                text: body,
            } => {
                if !input_id.starts_with("tool-send-")
                    || input_id.len() != 74
                    || !input_id[10..]
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                {
                    return Err(fault(op, "Invalid trusted agent input identity"));
                }
                if target.len() > 100
                    || !valid_id(&target)
                    || !target
                        .as_bytes()
                        .first()
                        .is_some_and(u8::is_ascii_alphanumeric)
                {
                    return Err(fault(
                        op,
                        "Target ID must contain 1..100 letters, digits, underscores or hyphens and start with a letter or digit",
                    ));
                }
                let body = format!("id hội thoại: {source_id}\nrole: agent\n\n{body}");
                if body.len() > 65536 || body.contains('\0') {
                    return Err(fault(
                        op,
                        "Message including its automatic agent source must fit 65536 UTF-8 bytes",
                    ));
                }
                let receipt = |id: &str, delivery: &str| {
                    obj([
                        ("accepted", boolean(true)),
                        ("inputId", st(&input_id)),
                        ("conversationId", st(id)),
                        ("delivery", st(delivery)),
                    ])
                };
                if target != "new" {
                    if let Some(link) = self.repository.get(&target)? {
                        if !same_path(&sender.repository_path, &link.repository_path) {
                            return Err(fault(
                                op,
                                "Target conversation must belong to the same repository",
                            ));
                        }
                        let target_wire = WireText::from(target.as_str());
                        coordinator
                            .wait_agent_target_admission(source, &target_wire, cancel)
                            .await?;
                        check()?;
                        let link = self.repository.require_link(&target)?;
                        if !same_path(&sender.repository_path, &link.repository_path) {
                            return Err(fault(
                                op,
                                "Target conversation must belong to the same repository",
                            ));
                        }
                        if let Some(delivery) = live
                            .app
                            .drafts
                            .agent_delivery(coordinator, source, &target_wire, &input_id, &body)
                            .await?
                        {
                            return Ok(receipt(&target, delivery));
                        }
                    }
                }
                // Reserve explicit target before any creation; generated IDs
                // are reserved as soon as Root returns the actual linked ID.
                let mut reservation = if target != "new" {
                    Some(
                        coordinator
                            .reserve_agent(WireText::from(target.as_str()))
                            .await?,
                    )
                } else {
                    None
                };
                let (id, items) = {
                    let _mutation = self.mutation.lock().await;
                    check()?;
                    let link = if target == "new" {
                        None
                    } else {
                        self.repository.get(&target)?
                    };
                    if let Some(link) = link {
                        if !same_path(&sender.repository_path, &link.repository_path) {
                            return Err(fault(
                                op,
                                "Target conversation must belong to the same repository",
                            ));
                        }
                        let items=self.navigation.lock().await.composer.get(&target).cloned().ok_or_else(||fault(op,"Existing target conversation has no Composer selection snapshot; open it first"))?;
                        (target, items)
                    } else {
                        let (_, link) = self
                            .create_linked(&sender.repository_path, &target, None)
                            .await?;
                        let actual = link.conversation_id.clone();
                        if target != "new" && actual != target {
                            return Err(fault(
                                op,
                                "Root returned a different target conversation identity",
                            ));
                        }
                        if reservation.is_none() {
                            reservation = Some(
                                coordinator
                                    .reserve_agent(WireText::from(actual.as_str()))
                                    .await?,
                            );
                        }
                        check()?;
                        let pending = self.models.lock().await.save_model(
                            WireText::from(actual.as_str()),
                            None,
                            &source_selection,
                        )?;
                        pending.await?;
                        let mut nav = self.navigation.lock().await;
                        nav.composer
                            .insert(actual.clone(), source_selection.clone());
                        self.publish(nav.event())?;
                        (actual, source_selection)
                    }
                };
                check()?;
                let reservation = reservation
                    .as_ref()
                    .ok_or_else(|| fault(op, "Missing agent target reservation"))?;
                let request = obj([
                    ("method", st("send")),
                    (
                        "input",
                        obj([
                            ("type", st("send")),
                            ("id", st(&input_id)),
                            ("conversationId", st(&id)),
                            ("text", st(&body)),
                            ("items", items),
                        ]),
                    ),
                ]);
                let admitted = coordinator
                    .send_agent_reserved(request, reservation, source, cancel)
                    .await?;
                if admitted.get("accepted") != Some(&W::Bool(true)) {
                    return Err(fault(op, "Normal user Send was not admitted"));
                }
                Ok(receipt(&id, "send"))
            }
        }
    }
    async fn ready(&self, op: &str) -> R<RwLockReadGuard<'_, bool>> {
        let guard = self.admission.read().await;
        if *guard {
            Err(fault(op, "Workspace Backend is not ready"))
        } else {
            Ok(guard)
        }
    }
    fn choices_wire(&self) -> W {
        arr(self.choices.iter().map(AccessChoice::to_wire))
    }
    fn publish(&self, payload: W) -> R<()> {
        self.events.emit("workspace_catalog", payload)
    }
    /// Root listing performs no local mutation until the observed revision
    /// still matches. In-flight stale lists cannot undo create/title/delete.
    async fn navigation_catalog_inner(&self) -> R<Vec<W>> {
        let revision = self.navigation.lock().await.revision;
        let flats = self.root.list_conversations(&self.cancel).await?;
        let mut nav = self.navigation.lock().await;
        if revision != nav.revision {
            return Ok(nav.catalog.clone());
        }
        let rows = compose_chat_navigation_catalog(&flats, &link_wire(self.repository.list()?))?;
        Ok(nav.accept_list(revision, rows.as_array().expect("catalog").to_vec()))
    }
    pub async fn navigation_catalog(&self) -> R<W> {
        let _admit = self.ready("navigation.snapshot").await?;
        Ok(arr(self.navigation_catalog_inner().await?))
    }
    async fn create_linked(
        &self,
        path: &Path,
        requested: &str,
        vendor: Option<&str>,
    ) -> R<(W, RepositoryLink)> {
        if !path.is_absolute() {
            return Err(fault(
                "conversation_create",
                "Repository path must be absolute",
            ));
        }
        if !valid_id(requested) || vendor.is_some_and(|s| !valid_extension(s)) {
            return Err(fault(
                "conversation_create",
                "Invalid conversation or vendor identity",
            ));
        }
        self.navigation.lock().await.owner.remember_repository(path)?;
        let flat = self
            .root
            .create_conversation(
                if requested == "new" {
                    obj([])
                } else {
                    obj([("id", st(requested))])
                },
                &self.cancel,
            )
            .await?;
        let flat_id = flat_id(&flat, "conversation_create")?;
        // Validate projection before durable local insertion; if this is an
        // invalid new flat identity, compensate through the real Root peer.
        let work = async {
            if !valid_id(&flat_id) || string(&flat, "title").is_none_or(|s| s.trim().is_empty()) {
                return Err(fault(
                    "conversation_create",
                    "Root returned invalid flat conversation identity",
                ));
            }
            self.repository.link(&flat_id, path, vendor).await
        }
        .await;
        let link = match work {
            Ok(link) => link,
            Err(e) => {
                let cleanup = self
                    .root
                    .delete_conversation(obj([("conversationId", st(&flat_id))]), &self.cancel)
                    .await
                    .and_then(|receipt| exact_delete(&receipt, &flat_id, "conversation_create"));
                return match cleanup {
                    Ok(()) => Err(e),
                    Err(c) => {
                        let mut out = fault(
                            "conversation_create",
                            "Cannot roll back the newly created conversation",
                        );
                        out.causes = vec![e, c];
                        Err(out)
                    }
                };
            }
        };
        let row = compose_chat_navigation_catalog(&arr([flat.clone()]), &arr([link.to_wire()]))?;
        let row = row
            .as_array()
            .and_then(|a| a.first())
            .ok_or_else(|| {
                fault(
                    "conversation_create",
                    "Missing linked conversation projection",
                )
            })?
            .clone();
        self.navigation.lock().await.remember(row)?;
        self.fresh_conversations.lock().unwrap().insert(flat_id);
        Ok((flat, link))
    }
    async fn select_inner(&self, id: &str) -> R<RepositoryLink> {
        let link = self.repository.require_link(id)?;
        let mut nav = self.navigation.lock().await;
        nav.owner.set_recent(&st(id))?;
        nav.selected = id.into();
        Ok(link)
    }
    async fn delete_inner(&self, id: &str) -> R<W> {
        let _delete_guard = if let Some(live) = &self.live_send {
            let identity = WireText::from(id);
            let guard = live
                .composition
                .coordinator
                .begin_undo(identity.clone())
                .await?;
            // A fresh conversation created by this owner, with no attempted
            // native Send, has no producer to drain. Historical/used ones
            // still require the actual external producer frontier.
            if !self.fresh_conversations.lock().unwrap().contains(id)
                || live.composition.coordinator.attempted_send(&identity)
            {
                return Err(super::terminal_delta_pump::missing_producer_proof(id).into());
            }
            Some(guard)
        } else {
            None
        };
        let _mutation = self.mutation.lock().await;
        let deleted_link = self.repository.require_link(id)?;
        // An explicit access lease is a real native owner. Do not ask Root
        // to delete while a known local lease for this conversation is outstanding.
        if self
            .leases
            .lock()
            .await
            .values()
            .any(|(owner, _)| owner == id)
        {
            return Err(fault(
                "conversation.delete",
                "Close active native repository leases before deletion",
            ));
        }
        let receipt = self
            .root
            .delete_conversation(obj([("conversationId", st(id))]), &self.cancel)
            .await?;
        exact_delete(&receipt, id, "conversation.delete")?;
        if let Err(mut e) = self.repository.unlink(id).await {
            e.data.push(obj([("rootDeletionReceipt", receipt)]));
            return Err(e);
        }
        self.fresh_conversations.lock().unwrap().remove(id);
        if let Some(live) = &self.live_send {
            live.app.clear_conversation(&id.into())?;
        }
        if let Some((_, mut watcher)) = self.readonly_watchers.lock().await.remove(id) {
            watcher.close()?;
        }
        let remaining = self.repository.list()?;
        let (result, event) = {
            let mut nav = self.navigation.lock().await;
            let recent = nav
                .owner
                .snapshot()
                .get("recentConversationId")
                .cloned()
                .unwrap_or(W::Null);
            let selected = if nav.selected.as_str() != Some(id) {
                if nav.selected.as_str() == Some("") { W::Null } else { tx(&nav.selected) }
            } else {
                remaining
                    .iter().find(|link| same_path(&link.repository_path, &deleted_link.repository_path))
                    .map(|l| st(&l.conversation_id))
                    .unwrap_or(W::Null)
            };
            // Update the catalog fence even if saving selection fails after
            // Root/local deletion. The actual deletion cannot be undone.
            nav.catalog.retain(|r| string(r, "id") != Some(id));
            nav.composer.remove(id);
            nav.bump()?;
            if nav.selected.as_str() == Some(id) {
                nav.selected = selected.as_text().cloned().unwrap_or_else(|| "".into());
                if selected.is_null() {
                    nav.owner.select_new_chat(&deleted_link.repository_path)?;
                } else {
                    nav.owner.set_recent(&selected)?;
                }
            }
            if recent.as_str() == Some(id) && !selected.is_null() {
                nav.owner.set_recent(&selected)?;
            }
            (
                obj([
                    ("deletedId", st(id)),
                    ("selectedId", selected),
                    ("conversations", arr(nav.catalog.clone())),
                    ("repositoryPaths", nav.owner.repository_paths()),
                    ("newChatRepositoryPath", nav.owner.snapshot().get("newChatRepositoryPath").cloned().unwrap_or(W::Null)),
                ]),
                nav.event(),
            )
        };
        self.publish(event)?;
        Ok(result)
    }
    pub async fn desktop_bootstrap(&self, known: Option<&str>, activities: &[W]) -> R<W> {
        let _admit = self.ready("bootstrap").await?;
        self.navigation_catalog_inner().await?;
        // Bootstrap is read-only with respect to Root conversation creation.
        let _mutation = self.mutation.lock().await;
        let mut result = {
            let mut nav = self.navigation.lock().await;
            if nav.owner.snapshot().get("newChatRepositoryPath").is_none() && !nav
                .catalog
                .iter()
                .any(|v| v.get("id").and_then(W::as_text) == Some(&nav.selected))
            {
                nav.selected = nav
                    .catalog
                    .first()
                    .and_then(|v| v.get("id"))
                    .and_then(W::as_text)
                    .cloned()
                    .unwrap_or_else(|| "".into());
            }
            obj([
                ("conversations", arr(nav.catalog.clone())),
                ("repositoryPaths", nav.owner.repository_paths()),
                ("newChatRepositoryPath", nav.owner.snapshot().get("newChatRepositoryPath").cloned().unwrap_or(W::Null)),
                ("selectedId", tx(&nav.selected)),
                ("accessOptions", self.choices_wire()),
                (
                    "collapsedRepositories",
                    nav.owner
                        .snapshot()
                        .get("collapsedRepositories")
                        .cloned()
                        .unwrap_or_else(|| arr([])),
                ),
                ("uiPreferences", nav.owner.preferences()?),
                (
                    "activeSends",
                    arr(activities
                        .iter()
                        .filter(|a| string(a, "status") == Some("running"))
                        .cloned()),
                ),
                // This core does not own approvals or Sends. Empty pending
                // collections here describe the empty core-owned state only.
                (
                    "pendingWorkspaceAccess",
                    self.live_send
                        .as_ref()
                        .map(|v| v.app.approvals.pending(ApprovalKind::WorkspaceAccess))
                        .unwrap_or_else(|| arr([])),
                ),
                ("pendingExtensionDeploy", self.live_send.as_ref()
                    .map(|v| v.app.approvals.pending(ApprovalKind::ExtensionDeploy)).unwrap_or_else(|| arr([]))),
                (
                    "pendingTerminalUnsandboxed",
                    self.live_send
                        .as_ref()
                        .map(|v| v.app.approvals.pending(ApprovalKind::TerminalUnsandboxed))
                        .unwrap_or_else(|| arr([])),
                ),
                ("persistenceIssues", arr([])),
            ])
        };
        let catalog = self.models.lock().await.bootstrap_catalog(known);
        if let (W::Object(out), W::Object(catalog)) = (&mut result, catalog) {
            out.extend(catalog);
        }
        Ok(result)
    }
    pub async fn internal_snapshot(&self) -> R<W> {
        let _admit = self.ready("workspace_bootstrap").await?;
        let nav = self.navigation.lock().await;
        let models = self.models.lock().await;
        Ok(obj([
            ("dbPath", st(&self.repository.db_path.to_string_lossy())),
            ("links", link_wire(self.repository.list()?)),
            ("selectedId", tx(&nav.selected)),
            ("conversations", arr(nav.catalog.clone())),
            (
                "collapsedRepositories",
                nav.owner
                    .snapshot()
                    .get("collapsedRepositories")
                    .cloned()
                    .unwrap_or_else(|| arr([])),
            ),
            ("accessOptions", self.choices_wire()),
            ("model", model_snapshot(&models)),
        ]))
    }
    fn model_owner(&self, args: &W, op: &str) -> R<RepositoryLink> {
        let owner = member(args, "owner", op)?;
        if !keys(owner, &["id"]) {
            return Err(fault(
                op,
                "Model owner must be a Chat-linked conversation ID, not a Root path",
            ));
        }
        self.repository.require_link(id(owner, "id", op)?)
    }
    async fn model(&self, name: &str, args: &W) -> R<W> {
        let op = format!("model.{name}");
        let op = op.as_str();
        match name {
            "snapshot" => Ok(model_snapshot(&*self.models.lock().await)),
            "bootstrap" => Ok(self.models.lock().await.bootstrap_catalog(optional_text(
                args,
                "knownToken",
                op,
            )?)),
            "reload" => {
                let (result, snapshot, changed) = {
                    let mut models = self.models.lock().await;
                    let mut changed = false;
                    let result = models.reload(
                        args.get("refreshStatic").and_then(W::as_bool) == Some(true),
                        |_| changed = true,
                    )?;
                    (result, model_snapshot(&models), changed)
                };
                if changed {
                    self.events.emit("model_catalog", snapshot.clone())?;
                }
                Ok(obj([("result", result), ("snapshot", snapshot)]))
            }
            "owns" => Ok(boolean(
                self.models.lock().await.owns(text(args, "modelId", op)?),
            )),
            "ownedGet" => Ok(self
                .models
                .lock()
                .await
                .owned_get(text(args, "modelId", op)?)
                .unwrap_or(W::Null)),
            "cachedInvoke" => {
                let input = member(args, "input", op)?;
                let runtime = self
                    .local
                    .runtime_path
                    .to_str()
                    .ok_or_else(|| fault(op, "Invalid runtime configuration path"))?;
                if string(input, "runtime_config_path") != Some(runtime) {
                    return Err(fault(op, "Root cannot provide Chat-local runtime paths"));
                }
                let result = self
                    .models
                    .lock()
                    .await
                    .cached_invoke(text(args, "name", op)?.to_owned(), input.clone())
                    .await;
                Ok(match result {
                    Ok(value) => obj([("value", value), ("error", W::Null)]),
                    Err(e) => obj([("value", W::Null), ("error", error_wire(&e))]),
                })
            }
            "open" | "save" | "validate" => {
                // Serialize link lifetime against deletion. Catalog's pending
                // write receipt remains the actual persistence authority.
                let _mutation = self.mutation.lock().await;
                let link = self.model_owner(args, op)?;
                let vendor = link
                    .chat_vendor_extension_id
                    .as_ref()
                    .map(|s| WireText::from(s.clone()));
                match name {
                    "validate" => self
                        .models
                        .lock()
                        .await
                        .validate_model(vendor.as_ref(), member(args, "selection", op)?),
                    "save" => {
                        let pending = self.models.lock().await.save_model(
                            link.conversation_id.into(),
                            vendor.as_ref(),
                            member(args, "selection", op)?,
                        )?;
                        pending.await?;
                        Ok(W::Null)
                    }
                    _ => {
                        let pending = self
                            .models
                            .lock()
                            .await
                            .begin_open(link.conversation_id.into())?;
                        let stored = pending.await?;
                        self.models
                            .lock()
                            .await
                            .finish_open(vendor.as_ref(), stored)
                    }
                }
            }
            _ => Err(fault(op, "Unsupported Workspace model operation")),
        }
    }
    pub async fn handle_host_models(&self, request: &W) -> R<W> {
        let _admit = self.ready("host_models").await?;
        let method = text(request, "method", "host_models")?;
        let (result, snapshot, changed) = {
            let mut models = self.models.lock().await;
            let mut changed = false;
            let result = match method {
                "models_reserve" => models
                    .reserve_namespaces(member(request, "namespaces", method)?, |_| {
                        changed = true
                    })?,
                "models_register" => models.register_extension(
                    text(request, "extensionId", method)?,
                    member(request, "models", method)?,
                    request.get("prefixes"),
                    |_| changed = true,
                )?,
                // No core-owned Send is admitted. The full runtime must
                // replace this fence with its coordinator's actual active set.
                "models_unregister" => models.unregister_extension(
                    text(request, "extensionId", method)?,
                    || {
                        self.live_send
                            .as_ref()
                            .is_some_and(|v| v.composition.coordinator.active_count() != 0)
                    },
                    |_| changed = true,
                )?,
                "models_refresh" => models.reload(true, |_| changed = true)?,
                _ => return Err(fault("host_models", "Unsupported Host model command")),
            };
            (result, model_snapshot(&models), changed)
        };
        if changed {
            self.events.emit("model_catalog", snapshot)?;
        }
        Ok(result)
    }
    fn supplied_choices(&self, args: &W, op: &str) -> R<Vec<AccessChoice>> {
        if let Some(a) = args.get("choices") {
            return a
                .as_array()
                .ok_or_else(|| fault(op, "Invalid access choices"))?
                .iter()
                .map(AccessChoice::from_wire)
                .collect();
        }
        Ok(self.choices.clone())
    }
    fn permission_selection(&self, v: &W, op: &str) -> R<SendPermissionSelection> {
        Ok(SendPermissionSelection {
            access: AccessChoice::from_wire(member(v, "access", op)?)?,
            filesystem_mode: optional_text(v, "filesystemMode", op)?.map(str::to_owned),
            host_loopback: if v.get("hostLoopback").is_some() {
                Some(bool_field(v, "hostLoopback", op)?)
            } else {
                None
            },
            read_only_folders: v.get("readOnlyFolders").map(|v| paths(v, op)).transpose()?,
        })
    }
    async fn repo(&self, name: &str, args: &W) -> R<W> {
        if let Some(live) = &self.live_send {
            if matches!(
                name,
                "saveAccess"
                    | "saveFilesystemMode"
                    | "saveHostLoopback"
                    | "saveReadOnlyFolders"
                    | "pruneReadOnlyFolders"
                    | "saveSendPermissions"
                    | "setPermission"
                    | "acquireAccess"
            ) {
                let conversation: WireText = id(args, "conversationId", "repository")?.into();
                return live
                    .composition
                    .coordinator
                    .permission_write(&conversation, || self.repo_inner(name, args))
                    .await;
            }
        }
        self.repo_inner(name, args).await
    }
    async fn repo_inner(&self, name: &str, args: &W) -> R<W> {
        let op = format!("repository.{name}");
        let op = op.as_str();
        match name {
            "snapshot" | "list" => return Ok(link_wire(self.repository.list()?)),
            "releaseAccess" => {
                let lease_id = text(args, "leaseId", op)?;
                let mut leases = self.leases.lock().await;
                let (_, lease) = leases
                    .get_mut(lease_id)
                    .ok_or_else(|| fault(op, "Unknown native repository access lease"))?;
                lease.close().await?;
                leases.remove(lease_id);
                return Ok(boolean(true));
            }
            _ => {}
        }
        let id = id(args, "conversationId", op)?;
        // All mutations and acquisitions are fenced against Root deletion.
        let _mutation = self.mutation.lock().await;
        match name {
            "get" => {
                return Ok(self
                    .repository
                    .get(id)?
                    .map(|l| l.to_wire())
                    .unwrap_or(W::Null));
            }
            "metadata" => return self.repository.metadata(id).await,
            "readActiveModel" => {
                return Ok(self
                    .repository
                    .read_active_model(id)
                    .await?
                    .unwrap_or(W::Null));
            }
            "writeActiveModel" => {
                self.repository
                    .write_active_model(id, member(args, "selection", op)?)
                    .await?;
                return Ok(W::Null);
            }
            _ => {}
        }
        let permit = self.repository.permission_link(id).await?;
        let link = &permit.link;
        let exe = &permit.executable;
        let owner = &self.permissions;
        match name {
            "readAccess" => Ok(owner
                .read_access(link, exe, &self.supplied_choices(args, op)?)
                .await?
                .to_wire()),
            "saveAccess" => {
                owner
                    .save_access(
                        link,
                        exe,
                        &AccessChoice::from_wire(member(args, "choice", op)?)?,
                    )
                    .await?;
                Ok(W::Null)
            }
            "readFilesystemMode" => Ok(st(&owner.read_filesystem_mode(link, exe).await?)),
            "saveFilesystemMode" => {
                owner
                    .save_filesystem_mode(link, exe, text(args, "mode", op)?)
                    .await?;
                Ok(W::Null)
            }
            "readHostLoopback" => Ok(boolean(owner.read_host_loopback(link, exe).await?)),
            "saveHostLoopback" => {
                owner
                    .save_host_loopback(link, exe, bool_field(args, "enabled", op)?)
                    .await?;
                Ok(W::Null)
            }
            "readReadOnlyFolders" => Ok(paths_wire(owner.read_read_only_folders(link, exe).await?)),
            "saveReadOnlyFolders" => Ok(paths_wire(
                owner
                    .save_read_only_folders(link, exe, &paths(member(args, "folders", op)?, op)?)
                    .await?,
            )),
            "inspectReadOnlyFolders" => {
                Ok(owner.inspect_read_only_folders(link, exe).await?.to_wire())
            }
            "pruneReadOnlyFolders" => Ok(owner.prune_read_only_folders(link, exe).await?.to_wire()),
            "saveSendPermissions" => Ok(owner
                .save_send_permissions(
                    link,
                    exe,
                    &self.permission_selection(member(args, "selection", op)?, op)?,
                )
                .await?
                .to_wire()),
            "setPermission" => {
                owner
                    .set_permission(
                        link,
                        exe,
                        text(args, "field", op)?,
                        member(args, "value", op)?,
                        &self.supplied_choices(args, op)?,
                    )
                    .await?;
                Ok(W::Null)
            }
            "acquireAccess" => {
                let choice = AccessChoice::from_wire(member(args, "choice", op)?)?;
                let expected = if args.get("expectedHostLoopback").is_some() {
                    bool_field(args, "expectedHostLoopback", op)?
                } else {
                    false
                };
                let lease = owner.acquire_access(link, exe, &choice, expected).await?;
                let lease_id = Uuid::new_v4().to_string();
                let result = obj([
                    ("leaseId", st(&lease_id)),
                    ("network_access", st(&lease.network_access)),
                    ("host_loopback", boolean(lease.host_loopback)),
                ]);
                self.leases
                    .lock()
                    .await
                    .insert(lease_id, (id.to_owned(), lease));
                Ok(result)
            }
            _ => Err(fault(op, "Unsupported Workspace repository operation")),
        }
    }
    async fn permission_request(&self, request: &W) -> R<W> {
        let op = "permission.request";
        let conversation = id(request, "conversationId", op)?;
        let method = text(request, "method", op)?;
        let args = obj([("conversationId", st(conversation))]);
        match method {
            "get_access" => {
                let v = self.repo("readAccess", &args).await?;
                Ok(member(&v, "id", op)?.clone())
            }
            "get_filesystem_mode" => self.repo("readFilesystemMode", &args).await,
            "get_host_loopback" => self.repo("readHostLoopback", &args).await,
            "get_read_only_folders" => self.reconcile_readonly(conversation).await,
            "set_read_only_folders" => {
                let paths = self
                    .repo(
                        "saveReadOnlyFolders",
                        &obj([
                            ("conversationId", st(conversation)),
                            ("folders", member(request, "paths", op)?.clone()),
                        ]),
                    )
                    .await?;
                self.track_readonly(conversation, &paths).await?;
                Ok(paths)
            }
            "set_access" | "set_permission" | "set_filesystem_mode" | "set_host_loopback" => {
                let (field, value) = match method {
                    "set_access" => ("access", member(request, "access", op)?),
                    "set_filesystem_mode" => ("filesystem_mode", member(request, "mode", op)?),
                    "set_host_loopback" => ("host_loopback", member(request, "enabled", op)?),
                    _ => (text(request, "field", op)?, member(request, "value", op)?),
                };
                self.repo(
                    "setPermission",
                    &obj([
                        ("conversationId", st(conversation)),
                        ("field", st(field)),
                        ("value", value.clone()),
                    ]),
                )
                .await?;
                Ok(boolean(true))
            }
            _ => Err(fault(op, "Unsupported permission method")),
        }
    }
    async fn vendor_request(&self, request: &W) -> R<W> {
        let op = "vendor_conversation";
        let extension = text(request, "extensionId", op)?;
        if !valid_extension(extension) {
            return Err(fault(op, "Invalid Host-bound extension identity"));
        }
        let rows = self.navigation_catalog_inner().await?;
        match text(request, "action", op)? {
            "repositories" => {
                let mut seen = HashSet::new();
                let mut result = Vec::new();
                // Include registered repositories with no conversations yet.
                // The original vendor canvas offers creation in those repos.
                let registered = self.navigation.lock().await.owner.repository_paths();
                for row in registered.as_array().into_iter().flatten() {
                    if let Some(path) = row.as_str() {
                        if seen.insert(path.to_owned()) {
                            let name = path
                                .rsplit(['\\', '/'])
                                .find(|s| !s.is_empty())
                                .unwrap_or(path);
                            result.push(obj([("path", st(path)), ("name", st(name))]));
                        }
                    }
                }
                Ok(arr(result))
            }
            "list" | "query" => {
                let mut query = obj([("extensionId", st(extension))]);
                if request.get("repositoryPath").is_some() {
                    let path = required_path(request, "repositoryPath", op)?;
                    put(&mut query, "repositoryPath", st(&path.to_string_lossy()));
                }
                query_vendor_conversations(&rows, &query)
            }
            "create" => {
                let path = required_path(request, "repositoryPath", op)?;
                let _mutation = self.mutation.lock().await;
                // Recheck the current linked catalog, not stale pre-lock rows.
                let registered = self.navigation.lock().await.owner.repository_paths()
                    .as_array().is_some_and(|paths| paths.iter().any(|r|
                        r.as_str().is_some_and(|s| same_path(Path::new(s), &path))));
                if !registered {
                    return Err(fault(op, "Repository is not registered in Chat Workspace"));
                }
                let (_, link) = self.create_linked(&path, "new", Some(extension)).await?;
                Ok(obj([("conversationId", st(&link.conversation_id))]))
            }
            action @ ("title" | "authorize") => {
                let conversation = id(request, "conversationId", op)?;
                let link = self.repository.require_link(conversation)?;
                let row = rows.iter().find(|r| {
                    string(r, "id") == Some(conversation)
                        && r.get("chat_vendor").and_then(|v| string(v, "extension_id"))
                            == Some(extension)
                });
                if link.chat_vendor_extension_id.as_deref() != Some(extension) || row.is_none() {
                    return Err(fault(op, "Extension cannot control this conversation"));
                }
                let row = row.unwrap();
                Ok(if action == "title" {
                    member(row, "title", op)?.clone()
                } else {
                    row.clone()
                })
            }
            _ => Err(fault(op, "Unsupported vendor conversation operation")),
        }
    }
    async fn rename_inner(&self, request: &W) -> R<W> {
        let op = "rename_conversation";
        let _mutation = self.mutation.lock().await;
        let conversation = id(request, "conversationId", op)?;
        let link = self.repository.require_link(conversation)?;
        let title = text(request, "title", op)?.trim();
        if title.is_empty() || title.encode_utf16().count() > 100 {
            return Err(fault(op, "Invalid conversation title"));
        }
        let flat = self
            .root
            .rename_conversation(
                obj([("conversationId", st(conversation)), ("title", st(title))]),
                &self.cancel,
            )
            .await?;
        if flat_id(&flat, op)? != conversation {
            return Err(fault(op, "Root returned a different conversation identity"));
        }
        let projected =
            compose_chat_navigation_catalog(&arr([flat.clone()]), &arr([link.to_wire()]))?;
        let row = projected
            .as_array()
            .and_then(|a| a.first())
            .ok_or_else(|| fault(op, "Root returned invalid title receipt"))?
            .clone();
        let event = {
            let mut nav = self.navigation.lock().await;
            nav.remember(row)?;
            nav.event()
        };
        self.publish(event)?;
        Ok(flat)
    }
    /// Core Desktop request subset with per-operation input validation.
    /// Full isRequest union validation remains at the physical endpoint.
    pub async fn handle_desktop_request(&self, request: &W) -> R<W> {
        let _admit = self.ready("chat_request").await?;
        let method = text(request, "method", "chat_request")?;
        match method {
            "panel_context" => {
                let link = self
                    .repository
                    .require_link(id(request, "conversationId", method)?)?;
                Ok(obj([(
                    "repositoryPath",
                    st(&link.repository_path.to_string_lossy()),
                )]))
            }
            "vendor_conversation" => self.vendor_request(request).await,
            "remember_repository" => {
                let _mutation = self.mutation.lock().await;
                let path = required_path(request, "repositoryPath", method)?;
                let event = {
                    let mut nav = self.navigation.lock().await;
                    if request.get("selectNewChat").and_then(W::as_bool) == Some(true) {
                        nav.owner.select_new_chat(&path)?;
                        nav.selected = "".into();
                    } else {
                        nav.owner.remember_repository(&path)?;
                    }
                    nav.event()
                };
                self.publish(event.clone())?;
                Ok(obj([
                    ("repositoryPath", st(&path.to_string_lossy())),
                    ("repositoryPaths", event.get("repositoryPaths").cloned().unwrap_or_else(|| arr([]))),
                    ("newChatRepositoryPath", self.navigation.lock().await.owner.snapshot().get("newChatRepositoryPath").cloned().unwrap_or(W::Null)),
                ]))
            }
            "create" => {
                let _mutation = self.mutation.lock().await;
                let path = required_path(request, "repositoryPath", method)?;
                let intent = optional_text(request, "intentId", method)?;
                let previous = if let Some(intent) = intent {
                    self.navigation.lock().await.owner.reserve_creation(intent, &path)?
                } else { None };
                let link = match previous {
                    Some(id) => {
                        let link = self.repository.require_link(&id)?;
                        if !same_path(&link.repository_path, &path) {
                            return Err(fault(method, "First-send creation link changed"));
                        }
                        link
                    }
                    None => {
                        let (_, link) = self.create_linked(&path, "new", None).await?;
                        if let Some(intent) = intent {
                            self.navigation.lock().await.owner.confirm_creation(intent, &link.conversation_id)?;
                        }
                        link
                    }
                };
                if request.get("select").and_then(W::as_bool) != Some(false) {
                    self.select_inner(&link.conversation_id).await?;
                }
                self.publish(self.navigation.lock().await.event())?;
                Ok(obj([
                    ("id", st(&link.conversation_id)),
                    (
                        "repositoryPath",
                        st(&link.repository_path.to_string_lossy()),
                    ),
                ]))
            }
            "rename_conversation" => self.rename_inner(request).await,
            "delete_conversation" => {
                self.delete_inner(id(request, "conversationId", method)?)
                    .await
            }
            "set_ui_preferences" => {
                let mut navigation = self.navigation.lock().await;
                let value = navigation.owner.set_preferences(request.get("preferences"))?;
                if let Some(live) = &self.live_send {
                    live.composition.runtime.set_retry_maximum(
                        value.get("maxRequestRetries").and_then(retry_count).unwrap_or(0) as u8,
                    );
                }
                drop(navigation);
                self.events.emit(
                    "ui_preferences_changed",
                    obj([
                        (
                            "webKeywordColor",
                            value
                                .get("webKeywordColor")
                                .cloned()
                                .unwrap_or_else(|| st("")),
                        ),
                        // Isolated WebContentsViews must receive the same saved
                        // snapshot as the Personalization renderer.
                        ("preferences", value.clone()),
                    ]),
                )?;
                Ok(value)
            }
            "get_ui_preferences" => self.navigation.lock().await.owner.preferences(),
            "set_collapsed_repositories" => {
                self.set_collapsed(member(request, "paths", method)?).await
            }
            "composer_snapshot" => {
                let _mutation = self.mutation.lock().await;
                let conversation = id(request, "conversationId", method)?;
                let link = self.repository.require_link(conversation)?;
                let vendor = link.chat_vendor_extension_id.map(WireText::from);
                let selection = self
                    .models
                    .lock()
                    .await
                    .validate_model(vendor.as_ref(), member(request, "items", method)?)?;
                self.navigation
                    .lock()
                    .await
                    .composer
                    .insert(conversation.to_owned(), selection);
                Ok(boolean(true))
            }
            "copy_session_raw" | "rate_session" => {
                let conversation = id(request, "conversationId", method)?;
                self.repository.require_link(conversation)?;
                let send = text(request, "sendId", method)?;
                if method == "copy_session_raw" {
                    let mut input =
                        obj([("conversationId", st(conversation)), ("sendId", st(send))]);
                    if let Some(cursor) = request.get("cursor") {
                        put(&mut input, "cursor", cursor.clone());
                    }
                    self.root.transcript(input, &self.cancel).await
                } else {
                    self.root
                        .feedback(
                            obj([
                                ("conversationId", st(conversation)),
                                ("sendId", st(send)),
                                ("rating", member(request, "rating", method)?.clone()),
                            ]),
                            &self.cancel,
                        )
                        .await
                }
            }
            "list_directory" => self.list_directory(&obj([
                ("conversationId", st(id(request, "conversationId", method)?)),
                ("path", member(request, "path", method)?.clone()),
            ])),
            "get_access"
            | "set_access"
            | "set_permission"
            | "get_filesystem_mode"
            | "set_filesystem_mode"
            | "get_host_loopback"
            | "set_host_loopback"
            | "get_read_only_folders"
            | "set_read_only_folders" => self.permission_request(request).await,
            "send" => {
                self.send_runtime(method)?
                    .composition
                    .coordinator
                    .send_confirmed(request.clone())
                    .await
            }
            "cancel" | "pause" | "resume" => self.control_send(method, request).await,
            "undo_files" => {
                self.send_runtime(method)?
                    .app
                    .undo(SendIdentity::new(
                        id(request, "conversationId", method)?,
                        text(request, "sendId", method)?,
                    )?)
                    .await
            }
            "workspace_access_pending"
            | "terminal_unsandboxed_pending"
            | "extension_deploy_pending"
            | "workspace_access_decision"
            | "extension_deploy_decision"
            | "terminal_unsandboxed_decision" => self
                .send_runtime(method)?
                .app
                .approvals
                .handle(method, request),
            "draft_queue_list" | "queue_draft" | "remove_draft" | "edit_draft"
            | "confirm_draft" => {
                let live = self.send_runtime(method)?;
                live.app
                    .drafts
                    .handle(&live.composition.coordinator, request)
                    .await
            }
            "mcp_list" => self.mcp_request("mcp.list", &obj([])).await,
            "mcp_create" => {
                self.mcp_request(
                    "mcp.create",
                    &obj([("server", member(request, "server", method)?.clone())]),
                )
                .await
            }
            "mcp_connect" => {
                self.mcp_request(
                    "mcp.connect",
                    &obj([
                        ("mcpId", member(request, "mcpId", method)?.clone()),
                        ("connected", member(request, "connected", method)?.clone()),
                    ]),
                )
                .await
            }
            "terminal_finish_early" => self.terminal_finish_early(request).await,
            _ => Err(fault(
                "chat_request",
                "Request is not owned by Chat Backend",
            )),
        }
    }
    async fn terminal_finish_early(&self, request: &W) -> R<W> {
        let op = "terminal_finish_early";
        let live = self.send_runtime(op)?;
        let transport = self.transport.as_ref().ok_or_else(|| unavailable(op))?;
        let conversation = text(request, "conversationId", op)?;
        let send = text(request, "sendId", op)?;
        let identity = SendIdentity::new(conversation, send)?;
        let call = WireText::from(text(request, "toolCallId", op)?);
        let terminal = text(request, "terminalId", op)?;
        let message = request
            .get("message")
            .map(|v| {
                v.as_str()
                    .filter(|s| s.len() <= 16_384)
                    .ok_or_else(|| fault(op, "Invalid terminal control message"))
            })
            .transpose()?;
        if !terminal.strip_prefix("term-").is_some_and(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        }) {
            return Err(fault(op, "Invalid trusted terminal control plan"));
        }
        let coordinator = &live.composition.coordinator;
        coordinator.require_terminal_send(&identity)?;
        let terminal_identity = WireText::from(terminal);
        let _control = self
            .presentation
            .with_active_terminal_run(&identity, &call, &terminal_identity, || {
                coordinator.reserve_terminal_finish(&identity, &call, &terminal_identity)
            })
            .await?
            .ok_or_else(|| {
                let mut e = fault(op, "TerminalRun is no longer the active native tool");
                e.data.push(obj([
                    ("conversationId", st(conversation)),
                    ("sendId", st(send)),
                    ("toolCallId", tx(&call)),
                    ("terminalId", st(terminal)),
                ]));
                e
            })?;
        transport.check_ready()?;
        let link = self.repository.require_link(conversation)?;
        let directory =
            resolve_chat_terminal_directory(&self.local.workspace_root, conversation, &link)?;
        let access = live
            .policy
            .read_send_repository(conversation, send, "readAccess")
            .await?;
        let loopback = live
            .policy
            .read_send_repository(conversation, send, "readHostLoopback")
            .await?;
        if access.get("active").and_then(W::as_bool) != Some(true)
            || loopback.get("active").and_then(W::as_bool) != Some(true)
        {
            return Err(fault(
                op,
                "Terminal control Send no longer owns its native repository lease",
            ));
        }
        let network = access
            .get("value")
            .and_then(|v| v.get("network_access"))
            .and_then(W::as_str)
            .filter(|s| matches!(*s, "none" | "internet_client"))
            .ok_or_else(|| fault(op, "Chat has no valid selected terminal network policy"))?;
        let host_loopback = loopback
            .get("value")
            .and_then(W::as_bool)
            .ok_or_else(|| fault(op, "Chat has no valid selected terminal network policy"))?;
        let path = |p: &Path| {
            p.to_str()
                .map(str::to_owned)
                .ok_or_else(|| fault(op, "Invalid Chat-local terminal resource path"))
        };
        let delta = transport.terminal_route();
        let mut plan = serde_json::json!({"operation":"terminal_command","action":"finish_early","terminalId":terminal});
        if let Some(message) = message {
            plan["message"] = serde_json::Value::String(message.to_owned());
        }
        let input = TerminalCommandInput {
            conversation_id: conversation.to_owned(),
            repository_path: path(&link.repository_path)?,
            conversation_directory: path(&directory)?,
            executable: path(&self.local.native_executable)?,
            runtime_path: path(&self.local.runtime_path)?,
            network: network.to_owned(),
            host_loopback,
            delta_endpoint: delta.endpoint,
            delta_address: delta.address,
            plan,
            timeout: std::time::Duration::from_secs(30),
        };
        // Root completion can overtake policy reads; never dispatch stale
        // control to a newly admitted Send. Native still validates terminal ID.
        coordinator.require_terminal_send(&identity)?;
        if !self
            .presentation
            .owns_active_terminal_run(&identity, &call, &terminal_identity)
            .await?
        {
            return Err(fault(op, "TerminalRun is no longer the active native tool"));
        }
        let result = run_chat_terminal_command(&input, &DirectTerminalConnector).await?;
        match result.value {
            Some(v) => Ok(v.into_json()?.into()),
            None => Err(fault(op, "Native terminal reply has no value")),
        }
    }
    async fn mcp_request(&self, op: &str, args: &W) -> R<W> {
        let mcp = &self.transport.as_ref().ok_or_else(|| unavailable(op))?.mcp;
        let result = match op {
            "mcp.list" if keys(args, &[]) => mcp.list().await,
            "mcp.create"
                if keys(args, &["server"])
                    && args.get("server").is_some_and(|v| v.as_object().is_some()) =>
            {
                let server = serde_json::from_str::<serde_json::Value>(
                    &member(args, "server", op)?.to_json(),
                )
                .map_err(|e| HhError::from_std_error("desktop_mcp", "create", &e))?;
                mcp.create(&server).await
            }
            "mcp.connect" if keys(args, &["mcpId", "connected"]) => {
                let id = string(args, "mcpId")
                    .ok_or_else(|| fault(op, "Invalid local MCP connection identity"))?;
                mcp.connect(id, bool_field(args, "connected", op)?).await
            }
            "mcp.list" => return Err(fault(op, "MCP list takes no arguments")),
            "mcp.create" => {
                return Err(fault(
                    op,
                    "MCP create requires the original server configuration",
                ));
            }
            "mcp.connect" => return Err(fault(op, "Invalid local MCP connection identity")),
            _ => return Err(fault(op, "Unsupported Chat MCP operation")),
        }?;
        Ok(result.into())
    }
    async fn control_send(&self, action: &str, request: &W) -> R<W> {
        let live = self.send_runtime(action)?;
        let conversation: WireText = id(request, "conversationId", action)?.into();
        if action == "cancel" {
            let identity = live.composition.coordinator.request_cancel(&conversation)?;
            return Ok(obj([
                ("accepted", W::Bool(true)),
                ("sendId", tx(&identity.send_id)),
            ]));
        }
        let send = WireText::from(text(request, "sendId", action)?);
        let identity =
            live.composition
                .coordinator
                .control_identity(&conversation, Some(&send), action)?;
        self.root
            .control(
                obj([
                    ("action", st(action)),
                    ("conversationId", tx(&identity.conversation_id)),
                    ("sendId", tx(&identity.send_id)),
                ]),
                &self.cancel,
            )
            .await?;
        Ok(obj([
            ("accepted", W::Bool(true)),
            ("sendId", tx(&identity.send_id)),
        ]))
    }
    async fn set_collapsed(&self, value: &W) -> R<W> {
        let event = {
            let mut nav = self.navigation.lock().await;
            nav.owner.set_collapsed(value)?;
            nav.event()
        };
        self.publish(event)?;
        Ok(boolean(true))
    }
    fn list_directory(&self, args: &W) -> R<W> {
        let op = "repository.list_directory";
        if !keys(args, &["conversationId", "path"]) {
            return Err(fault(op, "Unexpected Chat-local File Explorer arguments"));
        }
        let conversation = id(args, "conversationId", op)?;
        let link = self.repository.require_link(conversation)?;
        let path = required_path(args, "path", op)?;
        if path.to_string_lossy().encode_utf16().count() > 32767 {
            return Err(fault(op, "Unexpected Chat-local File Explorer arguments"));
        }
        let root = std::fs::canonicalize(&link.repository_path)
            .map_err(|e| fs_error(op, "realpath", &link.repository_path, &e))?;
        let directory =
            std::fs::canonicalize(&path).map_err(|e| fs_error(op, "realpath", &path, &e))?;
        if !within(&root, &directory) {
            return Err(fault(
                op,
                "Explorer directory escapes the Chat-owned repository",
            ));
        }
        if !std::fs::metadata(&directory)
            .map_err(|e| fs_error(op, "stat", &directory, &e))?
            .is_dir()
        {
            return Err(fault(op, "Explorer target is not a directory"));
        }
        let mut entries = Vec::new();
        for entry in
            std::fs::read_dir(&directory).map_err(|e| fs_error(op, "readdir", &directory, &e))?
        {
            let entry = entry.map_err(|e| fs_error(op, "readdir", &directory, &e))?;
            let ty = entry
                .file_type()
                .map_err(|e| fs_error(op, "file_type", &entry.path(), &e))?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| fault(op, "Explorer name is not representable in the wire"))?;
            let kind = if ty.is_symlink() {
                "symlink"
            } else if ty.is_dir() {
                "directory"
            } else if ty.is_file() {
                "file"
            } else {
                "other"
            };
            entries.push((ty.is_dir(), name, kind));
        }
        entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| natural(&a.1, &b.1)));
        let display_dir = canonical_display(&directory);
        Ok(arr(entries.into_iter().map(|(_, name, kind)| {
            obj([
                ("name", st(&name)),
                ("path", st(&display_dir.join(&name).to_string_lossy())),
                ("type", st(kind)),
            ])
        })))
    }
    /// Internal typed operation routing, not arbitrary Root RPC. Unsupported
    /// runtime capability is a structured failure rather than an empty ACK.
    pub async fn handle(&self, op: &str, args: &W) -> R<W> {
        if op == "workspace.close" {
            self.close().await?;
            return Ok(boolean(true));
        }
        let _admit = self.ready(op).await?;
        if args.as_object().is_none() {
            return Err(fault(op, "Expected operation arguments"));
        }
        match op {
            "host.authorize" => Err(fault(
                "host_authorize",
                "Legacy token authorization is not a Chat operation",
            )),
            "navigation.snapshot" => {
                if !keys(args, &[]) {
                    return Err(fault(op, "Navigation snapshot takes no Root-owned paths"));
                }
                Ok(arr(self.navigation_catalog_inner().await?))
            }
            "navigation.set_collapsed" => {
                if !keys(args, &["paths"]) {
                    return Err(fault(op, "Invalid Chat navigation mutation"));
                }
                self.set_collapsed(member(args, "paths", op)?).await
            }
            "conversation.create" => {
                let _mutation = self.mutation.lock().await;
                let requested = if args.get("conversationId").is_none() {
                    "new"
                } else {
                    id(args, "conversationId", op)?
                };
                let (flat, link) = self
                    .create_linked(
                        &required_path(args, "repositoryPath", op)?,
                        requested,
                        optional_text(args, "extensionId", op)?,
                    )
                    .await?;
                let mut out = obj([
                    ("id", st(&link.conversation_id)),
                    ("title", member(&flat, "title", op)?.clone()),
                    ("link", link.to_wire()),
                ]);
                for k in ["directory", "databaseFile"] {
                    if let Some(v) = flat.get(k) {
                        put(&mut out, k, v.clone());
                    }
                }
                Ok(out)
            }
            "conversation.select" => {
                let _mutation = self.mutation.lock().await;
                Ok(self
                    .select_inner(id(args, "conversationId", op)?)
                    .await?
                    .to_wire())
            }
            "conversation.delete" => self.delete_inner(id(args, "conversationId", op)?).await,
            "permission.request" => self.permission_request(member(args, "request", op)?).await,
            "repository.list_directory" => self.list_directory(args),
            "presentation.payloadTypes" => {
                Ok(arr(self.presentation.payload_types()?.iter().map(tx)))
            }
            "presentation.displayDelta" => self.presentation.display_delta(args).await,
            "fonts.http" => self.font_http(args).await,
            "executor.send" => {
                self.send_runtime(op)?
                    .composition
                    .coordinator
                    .send(member(args, "request", op)?.clone())
                    .await
            }
            "file_changes.rows" => Ok(arr(self
                .send_runtime(op)?
                .app
                .rows(id(args, "conversationId", op)?)
                .await?)),
            "file_changes.undo" => {
                self.send_runtime(op)?
                    .app
                    .undo(SendIdentity::new(
                        id(args, "conversationId", op)?,
                        text(args, "sendId", op)?,
                    )?)
                    .await
            }
            "permission.workspace_decision" => {
                let live = self.send_runtime(op)?;
                if !keys(args, &["conversationId", "sendId", "path"]) {
                    return Err(fault(op, "Unexpected workspace decision field"));
                }
                let identity =
                    SendIdentity::new(id(args, "conversationId", op)?, text(args, "sendId", op)?)?;
                if !live.composition.coordinator.owns_send(&identity) {
                    return Err(fault(
                        op,
                        "There is no Chat-owned active Send for this access decision",
                    ));
                }
                RepositoryWorkspaceApprovalPolicy::new(self.repository.clone(), live.policy.clone())
                    .workspace_decision(identity, text(args, "path", op)?.to_owned())
                    .await
            }
            // Live operations require coordinator-owned admission. No
            // arbitrary internal caller can establish a fake active Send.
            "presentation.start"
            | "presentation.begin"
            | "presentation.finish"
            | "presentation.checkpoint"
            | "presentation.terminal"
            | "presentation.restore"
            | "presentation.nativeCommands"
            | "presentation.ownsActiveTerminalRun"
            | "presentation.markFailedUserMessage"
            | "presentation.close"
            | "file_changes.finish" => Err(unavailable(op)),
            _ => {
                if let Some(name) = op.strip_prefix("repository.") {
                    self.repo(name, args).await
                } else if let Some(name) = op.strip_prefix("model.") {
                    self.model(name, args).await
                } else if op.starts_with("mcp.") {
                    self.mcp_request(op, args).await
                } else if op.starts_with("executor.") {
                    Err(unavailable(op))
                } else {
                    Err(fault(op, "Unsupported Workspace operation"))
                }
            }
        }
    }
    pub async fn read_history(&self, conversation: &str, range: super::history_stream::Range) -> R<W> {
        let _admit = self.ready("history").await?;
        self.repository.require_link(conversation)?;
        let mut reader = super::history_stream::HistoryReader::new(&self.root,conversation,self.cancel.child_token(),range);
        let mut rows=Vec::new();
        while let Some(record)=reader.next_record().await? {rows.push(record);}
        Ok(obj([("rows",W::Array(rows)),("bounds",reader.bounds()?.value())]))
    }
    pub async fn read_send_states(&self, conversation: &str, sends: &[WireText]) -> R<W> {
        let _admit = self.ready("read_send_states").await?;
        self.repository.require_link(conversation)?;
        self.root
            .read_send_states(
                obj([
                    ("conversationId", st(conversation)),
                    ("sendIds", arr(sends.iter().map(tx))),
                ]),
                &self.cancel,
            )
            .await
    }
    pub async fn read_file_change_rows(&self, conversation: &str, sends: Vec<String>) -> R<Vec<W>> {
        let _admit = self.ready("file_changes.rows").await?;
        self.send_runtime("file_changes.rows")?.app.rows_for_sends(conversation,sends).await
    }
    pub async fn close(&self) -> R<()> {
        // Exclusive admission drains admitted core work. The future Send
        // coordinator must enforce its real active-send fence before here.
        let mut closing = self.admission.write().await;
        if *closing {
            return self.close_result.lock().await.clone().unwrap_or_else(|| {
                Err(fault(
                    "workspace_close",
                    "Workspace cleanup did not complete",
                ))
            });
        }
        if let Some(live) = &self.live_send {
            live.composition.coordinator.close_and_drain().await?;
        }
        *closing = true;
        self.cancel.cancel();
        let mut failures = Vec::new();
        self.readonly_stop.cancel();
        for (_, (_, mut watcher)) in self.readonly_watchers.lock().await.drain() {
            if let Err(e) = watcher.close() {
                failures.push(e.into());
            }
        }
        if let Some(task) = self.readonly_task.lock().await.as_mut() {
            if let Err(e) = task.await {
                failures.push(
                    HhError::from_std_error("chat_workspace", "readonly_folder_watch", &e).into(),
                );
            }
        }
        if let Err(e) = self.fonts.close().await {
            failures.push(e);
        }
        if let Some(live) = &self.live_send {
            if let Err(e) = live.app.close() {
                failures.push(e);
            }
            if let Err(e) = live.composition.executor.close().await {
                failures.push(e);
            }
            if let Err(e) = live.policy.close().await {
                failures.push(e);
            }
        }
        if let Some(transport) = &self.transport {
            if let Err(e) = transport.close().await {
                failures.push(e);
            }
        }
        self.navigation.lock().await.owner.drain();
        if let Err(e) = self.models.lock().await.close_and_drain().await {
            failures.push(e);
        }
        if let Err(e) = self.presentation.close().await {
            failures.push(e);
        }
        let mut leases = self.leases.lock().await;
        for (_, (_, mut lease)) in leases.drain() {
            if let Err(e) = lease.close().await {
                failures.push(e);
            }
        }
        drop(leases);
        if let Err(e) = self.permissions.close_all().await {
            failures.push(e);
        }
        if let Err(e) = self.repository.close().await {
            failures.push(e);
        }
        let result = if failures.is_empty() {
            Ok(())
        } else {
            Err(cleanup_error("workspace_close", failures))
        };
        *self.close_result.lock().await = Some(result.clone());
        result
    }
}
impl Drop for WorkspaceService {
    fn drop(&mut self) {
        self.readonly_stop.cancel();
        self.cancel.cancel();
    }
}
fn fs_error(op: &str, api: &str, path: &Path, e: &std::io::Error) -> WireHhError {
    let mut error = HhError::from_std_error("chat_workspace", op, e);
    error
        .data
        .push(serde_json::json!({"api":api,"path":path.to_string_lossy(),"code":e.raw_os_error()}));
    error.into()
}
fn same_path(a: &Path, b: &Path) -> bool {
    let a = normalize(a);
    let b = normalize(b);
    if cfg!(windows) {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    } else {
        a == b
    }
}
fn within(root: &Path, dir: &Path) -> bool {
    if cfg!(windows) {
        let mut r = root.components();
        let mut d = dir.components();
        r.all(|c| {
            d.next().is_some_and(|c2| {
                c.as_os_str().to_string_lossy().to_lowercase()
                    == c2.as_os_str().to_string_lossy().to_lowercase()
            })
        })
    } else {
        dir.starts_with(root)
    }
}
fn canonical_display(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(s) = path.to_str() {
            if let Some(s) = s.strip_prefix(r"\\?\UNC\") {
                return PathBuf::from(format!(r"\\{s}"));
            }
            if let Some(s) = s
                .strip_prefix(r"\\?\")
                .filter(|s| s.as_bytes().get(1) == Some(&b':'))
            {
                return PathBuf::from(s);
            }
        }
    }
    path.to_path_buf()
}
/// Natural numeric ASCII ordering; locale-specific collation remains a
/// differential gap, not a claim of ICU equivalence.
fn natural(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let al = a.to_lowercase();
    let bl = b.to_lowercase();
    let mut a_bytes = al.as_bytes();
    let mut b_bytes = bl.as_bytes();
    while !a_bytes.is_empty() && !b_bytes.is_empty() {
        if a_bytes[0].is_ascii_digit() && b_bytes[0].is_ascii_digit() {
            let ai = a_bytes.iter().take_while(|b| b.is_ascii_digit()).count();
            let bi = b_bytes.iter().take_while(|b| b.is_ascii_digit()).count();
            let an = &a_bytes[..ai];
            let bn = &b_bytes[..bi];
            let an = &an[an.iter().position(|b| *b != b'0').unwrap_or(an.len())..];
            let bn = &bn[bn.iter().position(|b| *b != b'0').unwrap_or(bn.len())..];
            let order = an.len().cmp(&bn.len()).then_with(|| an.cmp(bn));
            if order != Ordering::Equal {
                return order;
            }
            a_bytes = &a_bytes[ai..];
            b_bytes = &b_bytes[bi..];
        } else {
            let order = a_bytes[0].cmp(&b_bytes[0]);
            if order != Ordering::Equal {
                return order;
            }
            a_bytes = &a_bytes[1..];
            b_bytes = &b_bytes[1..];
        }
    }
    a_bytes.len().cmp(&b_bytes.len()).then_with(|| a.cmp(b))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_delete_receipt_and_path_component_boundary() {
        assert!(exact_delete(&obj([("deletedId", st("a"))]), "a", "delete").is_ok());
        assert!(exact_delete(&obj([("deletedId", st("b"))]), "a", "delete").is_err());
        assert!(exact_delete(&boolean(true), "a", "delete").is_err());
        let root = Path::new("repo");
        assert!(within(root, &root.join("child")));
        assert!(!within(root, Path::new("repository")));
        assert!(natural("file2", "file10").is_lt());
    }
    #[test]
    fn catalog_revision_rejects_late_root_list() {
        let root = std::env::temp_dir().join(format!("hh-workspace-revision-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let owner = NavigationState::open(&root).unwrap();
        let mut nav = Navigation {
            owner,
            selected: "".into(),
            catalog: vec![],
            revision: 0,
            composer: HashMap::new(),
        };
        let prior = nav.revision;
        let new = obj([
            ("id", st("new")),
            ("title", st("New")),
            ("repositoryPath", st("repo")),
        ]);
        nav.remember(new.clone()).unwrap();
        assert_eq!(nav.accept_list(prior, vec![]), vec![new.clone()]);
        let current = nav.revision;
        assert_eq!(nav.accept_list(current, vec![new.clone()]), vec![new]);
        std::fs::remove_dir_all(root).unwrap();
    }
}
