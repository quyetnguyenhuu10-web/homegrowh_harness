//! Host-owned active/parked panel instances and switch revision fencing.
use crate::{
    catalog::{Catalog, Spec},
    error::{HhError, HostResult, combined, fault},
    execution::PluginWorker,
    residents::Residents,
    workspace::Workspace,
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    path::{Component, Path, PathBuf},
    pin::Pin,
    sync::{Arc, Mutex},
};
use tokio::sync::{Mutex as AsyncMutex, watch};
use uuid::Uuid;

const MAX_REVISION: u64 = 9_007_199_254_740_991;
type PortFuture<'a, T> = Pin<Box<dyn Future<Output = HostResult<T>> + Send + 'a>>;

trait PanelHandle: Send + Sync {
    fn invoke<'a>(&'a self, api: &'a str, input: Value) -> PortFuture<'a, Value>;
}
impl PanelHandle for PluginWorker {
    fn invoke<'a>(&'a self, api: &'a str, input: Value) -> PortFuture<'a, Value> {
        Box::pin(PluginWorker::invoke(self, api, input))
    }
}
trait PanelPort: Send + Sync {
    fn installed<'a>(&'a self, id: &'a str) -> PortFuture<'a, Spec>;
    fn resolve<'a>(&'a self, spec: &'a Spec) -> PortFuture<'a, Arc<dyn PanelHandle>>;
    fn request(&self, input: Value) -> PortFuture<'_, Value>;
    fn renderer_origin(&self) -> String;
}
struct RuntimePort {
    catalog: Arc<Catalog>,
    residents: Arc<Residents>,
    workspace: Workspace,
}
impl PanelPort for RuntimePort {
    fn installed<'a>(&'a self, id: &'a str) -> PortFuture<'a, Spec> {
        let catalog = self.catalog.clone();
        let id = id.to_owned();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || catalog.require_installed(&id))
                .await
                .map_err(|e| task_error("extensions_catalog", e))?
        })
    }
    fn resolve<'a>(&'a self, spec: &'a Spec) -> PortFuture<'a, Arc<dyn PanelHandle>> {
        Box::pin(async move {
            let worker = self.residents.resolve(spec).await?;
            Ok(Arc::new(worker) as Arc<dyn PanelHandle>)
        })
    }
    fn request(&self, input: Value) -> PortFuture<'_, Value> {
        Box::pin(self.workspace.request(input))
    }
    fn renderer_origin(&self) -> String {
        self.workspace.renderer_origin()
    }
}

#[derive(Clone)]
struct Panel {
    id: String,
    extension_id: String,
    repository_path: String,
    handle: Arc<dyn PanelHandle>,
    asset_url: String,
    script: String,
    style: String,
    switch_lifecycle: String,
}
impl Panel {
    fn mount(&self, reused: bool) -> Value {
        json!({
            "instanceId":self.id,"extensionId":self.extension_id,"reused":reused,
            "assetUrl":self.asset_url,"script":self.script,"style":self.style
        })
    }
    async fn close(self) -> HostResult<()> {
        self.handle
            .invoke("close", json!({"instanceId":self.id}))
            .await?;
        Ok(())
    }
}

#[derive(Default)]
struct State {
    active: Option<Panel>,
    // Keep TS Map insertion order for diagnostics and deterministic teardown.
    retained: Vec<Panel>,
    generation: u64,
    revision: u64,
    // Explicit close invalidates only opens for that extension; navigation
    // invalidates the whole generation even if the revision restarts at one.
    extension_epochs: HashMap<String, u64>,
    pending_closes: VecDeque<CloseBatch>,
    close_sequence: u64,
    close_barrier: Option<(u64, CloseReceipt)>,
}
type CloseReceipt = watch::Receiver<Option<HostResult<()>>>;
struct CloseBatch {
    sequence: u64,
    panels: Vec<Panel>,
    receipt: watch::Sender<Option<HostResult<()>>>,
}
#[derive(Clone, Copy)]
struct Fence {
    generation: u64,
    revision: u64,
    extension_epoch: u64,
}
impl State {
    fn enqueue_close(&mut self, panels: Vec<Panel>) -> CloseReceipt {
        self.close_sequence = self.close_sequence.wrapping_add(1);
        let sequence = self.close_sequence;
        let (receipt, receiver) = watch::channel(None);
        self.pending_closes.push_back(CloseBatch {
            sequence,
            panels,
            receipt,
        });
        self.close_barrier = Some((sequence, receiver.clone()));
        receiver
    }
    fn barrier(&self) -> Option<CloseReceipt> {
        self.close_barrier
            .as_ref()
            .map(|(_, receipt)| receipt.clone())
    }
    fn fence(&self, id: &str) -> Fence {
        Fence {
            generation: self.generation,
            revision: self.revision,
            extension_epoch: self.extension_epochs.get(id).copied().unwrap_or(0),
        }
    }
    fn current(&self, id: &str, proof: Fence) -> bool {
        let now = self.fence(id);
        now.generation == proof.generation
            && now.revision == proof.revision
            && now.extension_epoch == proof.extension_epoch
    }
    fn invalidate_id(&mut self, id: &str) {
        let e = self.extension_epochs.entry(id.to_owned()).or_default();
        *e = e.wrapping_add(1);
    }
    fn invalidate_all(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.extension_epochs.clear();
    }
    fn take_retained(&mut self, id: &str) -> Option<Panel> {
        self.retained
            .iter()
            .position(|p| p.extension_id == id)
            .map(|i| self.retained.remove(i))
    }
    fn park_active(&mut self) {
        if let Some(panel) = self.active.take() {
            // The owner never permits two instances for the same extension.
            debug_assert!(
                !self
                    .retained
                    .iter()
                    .any(|p| p.extension_id == panel.extension_id)
            );
            self.retained.push(panel);
        }
    }
    fn reuse_without_context(&mut self, id: &str) -> Option<Value> {
        if self.active.is_none() {
            if let Some(parked) = self.take_retained(id) {
                let mount = parked.mount(true);
                self.active = Some(parked);
                return Some(mount);
            }
        }
        self.active
            .as_ref()
            .filter(|p| p.extension_id == id)
            .map(|p| p.mount(true))
    }
}

struct Inner {
    port: Arc<dyn PanelPort>,
    state: Mutex<State>,
    // No state lock crosses an await. Async gate serializes physical mount
    // and teardown, while revision changes remain immediate.
    operations: AsyncMutex<()>,
}
#[derive(Clone)]
pub struct Panels {
    inner: Arc<Inner>,
}

fn problem(operation: &str, message: &str) -> HhError {
    fault(operation, message, vec![])
}
fn task_error(operation: &str, e: tokio::task::JoinError) -> HhError {
    fault(operation, e.to_string(), vec![])
}
fn validate_revision(operation: &str, revision: u64) -> HostResult<()> {
    if !(1..=MAX_REVISION).contains(&revision) {
        Err(problem(operation, "Invalid panel switch revision"))
    } else {
        Ok(())
    }
}
fn superseded() -> HhError {
    problem("extension_open", "Extension switch was superseded")
}
async fn wait_close(mut receipt: CloseReceipt) -> HostResult<()> {
    loop {
        if let Some(result) = receipt.borrow_and_update().clone() {
            return result;
        }
        receipt.changed().await.map_err(|_| {
            problem(
                "extension_close",
                "Extension panel cleanup receipt was lost",
            )
        })?;
    }
}
fn safe_descriptor(value: &Value, id: &str) -> bool {
    value.get("pluginId").and_then(Value::as_str) == Some(id)
        && value
            .get("entry")
            .and_then(Value::as_str)
            .and_then(|s| s.strip_suffix(".html"))
            .is_some_and(|stem| {
                !stem.is_empty()
                    && stem
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            })
}
fn mount_url(value: &Value) -> HostResult<String> {
    let raw = value
        .get("url")
        .and_then(Value::as_str)
        .filter(|_| value.get("ready").and_then(Value::as_bool) == Some(true))
        .ok_or_else(|| problem("extension_open", "Extension did not return a mount URL"))?;
    let url = url::Url::parse(raw).map_err(|e| {
        fault(
            "extension_open",
            "Extension supplied an unsafe mount URL",
            vec![json!({"reason":e.to_string()})],
        )
    })?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(problem(
            "extension_open",
            "Extension supplied an unsafe mount URL",
        ));
    }
    Ok(raw.to_owned())
}
fn normalized_path(path: &str) -> Option<PathBuf> {
    let absolute = std::path::absolute(Path::new(path)).ok()?;
    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    Some(normalized)
}
fn same_repository(a: &str, b: &str) -> bool {
    match (normalized_path(a), normalized_path(b)) {
        (Some(a), Some(b)) => {
            #[cfg(windows)]
            {
                a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
            }
            #[cfg(not(windows))]
            {
                a == b
            }
        }
        _ => false,
    }
}
fn can_reuse(panel: &Panel, spec: &Spec, repository: Option<&str>) -> bool {
    panel.extension_id == spec.id
        && (spec.capability == "models.register"
            || repository.is_some_and(|path| same_repository(&panel.repository_path, path)))
}

impl Panels {
    pub fn new(catalog: Arc<Catalog>, residents: Arc<Residents>, workspace: Workspace) -> Self {
        Self::with_port(Arc::new(RuntimePort {
            catalog,
            residents,
            workspace,
        }))
    }
    fn with_port(port: Arc<dyn PanelPort>) -> Self {
        Self {
            inner: Arc::new(Inner {
                port,
                state: Mutex::new(State::default()),
                operations: AsyncMutex::new(()),
            }),
        }
    }
    pub fn active_id(&self) -> Option<String> {
        self.inner
            .state
            .lock()
            .unwrap()
            .active
            .as_ref()
            .map(|p| p.extension_id.clone())
    }
    pub fn get_active_id(&self) -> Option<String> {
        self.active_id()
    }
    pub fn retained_ids(&self) -> Vec<String> {
        self.inner
            .state
            .lock()
            .unwrap()
            .retained
            .iter()
            .map(|p| p.extension_id.clone())
            .collect()
    }
    pub fn set_lifecycle(&self, id: &str, lifecycle: &str) -> HostResult<()> {
        let mut state = self.inner.state.lock().unwrap();
        if !matches!(lifecycle, "retain" | "dispose")
            || state.active.as_ref().is_none_or(|p| p.extension_id != id)
        {
            return Err(problem(
                "extension_lifecycle",
                "Unowned lifecycle registration",
            ));
        }
        state.active.as_mut().unwrap().switch_lifecycle = lifecycle.to_owned();
        Ok(())
    }
    fn assert_current(&self, id: &str, proof: Fence) -> HostResult<()> {
        if self.inner.state.lock().unwrap().current(id, proof) {
            Ok(())
        } else {
            Err(superseded())
        }
    }

    async fn repository_context(
        &self,
        conversation_id: &str,
        draft: Option<&str>,
    ) -> HostResult<String> {
        if !conversation_id.is_empty() {
            let value = self
                .inner
                .port
                .request(json!({"method":"panel_context","conversationId":conversation_id}))
                .await?;
            return value
                .get("repositoryPath")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| {
                    problem(
                        "extension_context",
                        "Chat Workspace returned invalid extension repository",
                    )
                });
        }
        let draft = draft
            .filter(|s| !s.is_empty())
            .ok_or_else(|| problem("extension_context", "Missing repository selection"))?;
        let value = self
            .inner
            .port
            .request(json!({"method":"bootstrap"}))
            .await?;
        let paths = value
            .get("repositoryPaths")
            .and_then(Value::as_array)
            .ok_or_else(|| problem("extension_context", "Invalid Workspace repository catalog"))?;
        if paths.iter().any(|p| p.as_str() == Some(draft)) {
            Ok(draft.to_owned())
        } else {
            Err(problem(
                "extension_context",
                "Draft repository is not registered",
            ))
        }
    }

    /// An open is owned until its plugin reply and compensation settle,
    /// including if the control request itself disconnects.
    pub async fn open(
        &self,
        id: &str,
        conversation_id: &str,
        revision: u64,
        draft: Option<&str>,
    ) -> HostResult<Value> {
        validate_revision("extension_open", revision)?;
        let proof = {
            let state = self.inner.state.lock().unwrap();
            if state.revision != revision {
                return Err(superseded());
            }
            state.fence(id)
        };
        let this = self.clone();
        let id = id.to_owned();
        let conversation_id = conversation_id.to_owned();
        let draft = draft.map(str::to_owned);
        tokio::spawn(async move {
            this.open_owned(&id, &conversation_id, proof, draft.as_deref())
                .await
        })
        .await
        .map_err(|e| task_error("extension_open", e))?
    }
    async fn open_owned(
        &self,
        id: &str,
        conversation_id: &str,
        proof: Fence,
        draft: Option<&str>,
    ) -> HostResult<Value> {
        let _operation = self.inner.operations.lock().await;
        self.drain_closes().await;
        self.assert_current(id, proof)?;
        let spec = self.inner.port.installed(id).await?;
        self.assert_current(id, proof)?;
        if spec.view != "right.panel" {
            return Err(fault(
                "extension_open",
                "Host has no declared outlet for extension view",
                vec![json!({"extensionId":id,"view":spec.view})],
            ));
        }
        {
            let mut state = self.inner.state.lock().unwrap();
            if !state.current(id, proof) {
                return Err(superseded());
            }
            if let Some(mount) = state.reuse_without_context(id) {
                return Ok(mount);
            }
        }
        let repository = self.repository_context(conversation_id, draft).await?;
        {
            let mut state = self.inner.state.lock().unwrap();
            if !state.current(id, proof) {
                return Err(superseded());
            }
            if let Some(mount) = state.reuse_without_context(id) {
                return Ok(mount);
            }
            if let Some(panel) = state.active.as_ref() {
                if can_reuse(panel, &spec, Some(&repository)) {
                    return Ok(panel.mount(true));
                }
                return Err(problem(
                    "extension_open",
                    "Clear the previous Host panel before opening another",
                ));
            }
        }
        let script = spec.script.clone().filter(|s| !s.is_empty());
        let style = spec.style.clone().filter(|s| !s.is_empty());
        let (Some(script), Some(style)) = (script, style) else {
            return Err(problem("extension_open", "Panel extension lacks UI assets"));
        };
        let handle = self.inner.port.resolve(&spec).await?;
        self.assert_current(id, proof)?;
        let descriptor = handle.invoke("describe", json!({})).await?;
        self.assert_current(id, proof)?;
        if !safe_descriptor(&descriptor, id) {
            return Err(problem(
                "extension_open",
                "Extension supplied incompatible descriptor",
            ));
        }
        let instance = Uuid::new_v4().to_string();
        let opened=handle.invoke("open",json!({
            "instanceId":instance,"repositoryPath":repository,"rendererOrigin":self.inner.port.renderer_origin()
        })).await;
        // An ambiguous open failure may have created a remote instance. Always
        // compensate with the exact generated instance ID, never release its resident.
        let committed = opened.and_then(|opened| {
            self.assert_current(id, proof)?;
            let asset_url = mount_url(&opened)?;
            let panel = Panel {
                id: instance.clone(),
                extension_id: id.to_owned(),
                repository_path: repository,
                handle: handle.clone(),
                asset_url,
                script,
                style,
                switch_lifecycle: if spec.startup.as_deref() == Some("retain") {
                    "retain"
                } else {
                    "dispose"
                }
                .into(),
            };
            let mut state = self.inner.state.lock().unwrap();
            if !state.current(id, proof) {
                return Err(superseded());
            }
            if state.active.is_some() || state.retained.iter().any(|p| p.extension_id == id) {
                return Err(problem(
                    "extension_open",
                    "Clear the previous Host panel before opening another",
                ));
            }
            let result = panel.mount(false);
            state.active = Some(panel);
            Ok(result)
        });
        match committed {
            Ok(value) => Ok(value),
            Err(cause) => match handle.invoke("close", json!({"instanceId":instance})).await {
                Ok(_) => Err(cause),
                Err(cleanup) => Err(combined(
                    "extension_open",
                    "Extension mount and cleanup failed",
                    vec![cause, cleanup],
                )),
            },
        }
    }

    pub async fn reuse(
        &self,
        id: &str,
        conversation_id: &str,
        draft: Option<&str>,
    ) -> HostResult<bool> {
        let spec = self.inner.port.installed(id).await?;
        let (panel, proof) = {
            let state = self.inner.state.lock().unwrap();
            let Some(panel) = state.active.as_ref().filter(|p| p.extension_id == id) else {
                return Ok(false);
            };
            if spec.view != "right.panel" {
                return Ok(false);
            }
            if can_reuse(panel, &spec, None) {
                return Ok(true);
            }
            (panel.clone(), state.fence(id))
        };
        let repository = self.repository_context(conversation_id, draft).await?;
        let state = self.inner.state.lock().unwrap();
        Ok(state.current(id, proof)
            && state
                .active
                .as_ref()
                .is_some_and(|p| p.id == panel.id && can_reuse(p, &spec, Some(&repository))))
    }

    pub async fn clear(&self, revision: u64) -> HostResult<bool> {
        validate_revision("extension_clear", revision)?;
        let receipt = {
            let mut state = self.inner.state.lock().unwrap();
            if revision < state.revision {
                return Ok(true);
            }
            state.revision = revision;
            // Exact baseline: switch retains even the "dispose" lifecycle.
            state.park_active();
            state.barrier()
        };
        if let Some(receipt) = receipt {
            wait_close(receipt).await?;
        }
        Ok(true)
    }
    pub async fn activate_retained(&self, id: &str, revision: u64) -> HostResult<Value> {
        validate_revision("extension_retain", revision)?;
        let (proof, instance, receipt) = {
            let mut state = self.inner.state.lock().unwrap();
            if revision < state.revision {
                return Ok(Value::Bool(false));
            }
            let Some(instance) = state
                .retained
                .iter()
                .find(|p| p.extension_id == id)
                .map(|p| p.id.clone())
            else {
                return Ok(Value::Bool(false));
            };
            state.revision = revision;
            state.park_active();
            (state.fence(id), instance, state.barrier())
        };
        if let Some(receipt) = receipt {
            wait_close(receipt).await?;
        }
        let mut state = self.inner.state.lock().unwrap();
        if !state.current(id, proof)
            || state.active.is_some()
            || !state
                .retained
                .iter()
                .any(|p| p.extension_id == id && p.id == instance)
        {
            return Ok(Value::Bool(false));
        }
        let panel = state
            .take_retained(id)
            .expect("retained identity under lock");
        let result = json!({"reused":true,"assetUrl":panel.asset_url});
        state.active = Some(panel);
        Ok(result)
    }
    // Called only while holding operations. Close records are queued at the
    // same instant they leave panel state, so an open cannot overtake teardown.
    async fn drain_closes(&self) {
        loop {
            let batch = self.inner.state.lock().unwrap().pending_closes.pop_front();
            let Some(batch) = batch else { break };
            let mut errors = Vec::new();
            for panel in batch.panels {
                if let Err(e) = panel.close().await {
                    errors.push(e);
                }
            }
            let result = match errors.len() {
                0 => Ok(()),
                1 => Err(errors.remove(0)),
                _ => Err(combined(
                    "extension_close",
                    "Extension panel cleanup failed",
                    errors,
                )),
            };
            batch.receipt.send_replace(Some(result));
            let mut state = self.inner.state.lock().unwrap();
            if state
                .close_barrier
                .as_ref()
                .is_some_and(|(sequence, _)| *sequence == batch.sequence)
            {
                state.close_barrier = None;
            }
        }
    }
    async fn settle_close(&self, receipt: CloseReceipt) -> HostResult<()> {
        let this = self.clone();
        // Spawn so request cancellation cannot cancel the only cleanup owner.
        tokio::spawn(async move {
            let _operation = this.inner.operations.lock().await;
            this.drain_closes().await;
        });
        wait_close(receipt).await
    }
    pub async fn close(&self, id: &str) -> HostResult<()> {
        let receipt = {
            let mut state = self.inner.state.lock().unwrap();
            state.invalidate_id(id);
            let mut panels = Vec::new();
            if state.active.as_ref().is_some_and(|p| p.extension_id == id) {
                panels.extend(state.active.take());
            }
            panels.extend(state.take_retained(id));
            state.enqueue_close(panels)
        };
        self.settle_close(receipt).await
    }
    pub async fn close_extension(&self, retain: bool) -> HostResult<()> {
        let receipt = {
            let mut state = self.inner.state.lock().unwrap();
            if retain {
                state.park_active();
                return Ok(());
            }
            if let Some(id) = state.active.as_ref().map(|p| p.extension_id.clone()) {
                state.invalidate_id(&id);
            }
            let panels = state.active.take().into_iter().collect();
            state.enqueue_close(panels)
        };
        self.settle_close(receipt).await
    }
    pub async fn close_retained_extension(&self, id: &str) -> HostResult<()> {
        let receipt = {
            let mut state = self.inner.state.lock().unwrap();
            state.invalidate_id(id);
            let panels = state.take_retained(id).into_iter().collect();
            state.enqueue_close(panels)
        };
        self.settle_close(receipt).await
    }
    async fn close_everything(&self, reset_revision: bool) -> HostResult<()> {
        let receipt = {
            let mut state = self.inner.state.lock().unwrap();
            state.invalidate_all();
            if reset_revision {
                state.revision = 0;
            }
            let mut panels: Vec<_> = state.active.take().into_iter().collect();
            panels.append(&mut state.retained);
            state.enqueue_close(panels)
        };
        self.settle_close(receipt).await
    }
    pub async fn close_all(&self) -> HostResult<()> {
        self.close_everything(false).await
    }
    pub async fn reset(&self) -> HostResult<()> {
        self.close_everything(true).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::sync::Notify;

    #[derive(Default)]
    struct Fake {
        calls: Mutex<Vec<(String, String, Value)>>,
        block_open: AtomicBool,
        opened: Notify,
        release_open: Notify,
        bad_url: AtomicBool,
        fail_close: AtomicBool,
    }
    struct FakePort(Arc<Fake>);
    struct FakeHandle {
        fake: Arc<Fake>,
        id: String,
    }
    impl PanelHandle for FakeHandle {
        fn invoke<'a>(&'a self, api: &'a str, input: Value) -> PortFuture<'a, Value> {
            Box::pin(async move {
                self.fake
                    .calls
                    .lock()
                    .unwrap()
                    .push((self.id.clone(), api.into(), input));
                match api {
                    "describe" => Ok(json!({"pluginId":self.id,"entry":"embedded.html"})),
                    "open" => {
                        if self.fake.block_open.swap(false, Ordering::SeqCst) {
                            self.fake.opened.notify_one();
                            self.fake.release_open.notified().await;
                        }
                        let url = if self.fake.bad_url.load(Ordering::SeqCst) {
                            "http://example.invalid:44333/embedded.html"
                        } else {
                            "http://127.0.0.1:44333/embedded.html"
                        };
                        Ok(json!({"ready":true,"url":url}))
                    }
                    "close" if self.fake.fail_close.load(Ordering::SeqCst) => {
                        Err(problem("fake_close", "close failure"))
                    }
                    _ => Ok(json!({"ok":true})),
                }
            })
        }
    }
    impl PanelPort for FakePort {
        fn installed<'a>(&'a self, id: &'a str) -> PortFuture<'a, Spec> {
            Box::pin(async move {
                Ok(serde_json::from_value(json!({
                    "id":id,"name":id,"version":"1","description":id,"icon":"package",
                    "location":"Right Panel","capability":if id=="model"{"models.register"}else{"panel.right"},
                    "view":"right.panel","logicMode":"embedded","script":"embedded.js","style":"embedded.css"
                })).unwrap())
            })
        }
        fn resolve<'a>(&'a self, spec: &'a Spec) -> PortFuture<'a, Arc<dyn PanelHandle>> {
            Box::pin(async move {
                Ok(Arc::new(FakeHandle {
                    fake: self.0.clone(),
                    id: spec.id.clone(),
                }) as Arc<dyn PanelHandle>)
            })
        }
        fn request(&self, input: Value) -> PortFuture<'_, Value> {
            Box::pin(async move {
                if input["method"] == "bootstrap" {
                    Ok(json!({"repositoryPaths":["D:\\draft-only"]}))
                } else {
                    let path = if input["conversationId"] == "chat-b" {
                        "D:\\repo-b"
                    } else {
                        "D:\\repo-a"
                    };
                    Ok(json!({"repositoryPath":path}))
                }
            })
        }
        fn renderer_origin(&self) -> String {
            "http://127.0.0.1:3000".into()
        }
    }
    fn fixture() -> (Panels, Arc<Fake>) {
        let fake = Arc::new(Fake::default());
        (Panels::with_port(Arc::new(FakePort(fake.clone()))), fake)
    }
    fn calls(fake: &Fake, api: &str) -> Vec<Value> {
        fake.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, name, _)| name == api)
            .map(|(_, _, value)| value.clone())
            .collect()
    }

    #[tokio::test]
    async fn retains_dispose_and_retain_panels_until_explicit_close() {
        let (p, f) = fixture();
        p.clear(1).await.unwrap();
        let a = p.open("alpha", "chat-a", 1, None).await.unwrap();
        assert_eq!(a["reused"], false);
        p.set_lifecycle("alpha", "dispose").unwrap();
        assert!(p.set_lifecycle("beta", "retain").is_err());
        p.clear(2).await.unwrap();
        let b = p.open("beta", "chat-a", 2, None).await.unwrap();
        p.set_lifecycle("beta", "retain").unwrap();
        p.clear(3).await.unwrap();
        assert_eq!(p.retained_ids(), vec!["alpha", "beta"]);
        assert_eq!(p.activate_retained("alpha", 2).await.unwrap(), false);
        assert_eq!(
            p.activate_retained("alpha", 3).await.unwrap(),
            json!({"reused":true,"assetUrl":a["assetUrl"]})
        );
        assert_eq!(p.active_id().as_deref(), Some("alpha"));
        assert_eq!(
            p.open("alpha", "chat-b", 3, None).await.unwrap()["instanceId"],
            a["instanceId"]
        );
        p.clear(4).await.unwrap();
        assert_eq!(
            p.activate_retained("beta", 4).await.unwrap(),
            json!({"reused":true,"assetUrl":b["assetUrl"]})
        );
        assert_eq!(calls(&f, "open").len(), 2);
        assert!(calls(&f, "close").is_empty());
        p.close("beta").await.unwrap();
        assert_eq!(calls(&f, "close")[0]["instanceId"], b["instanceId"]);
        p.close_all().await.unwrap();
        assert_eq!(calls(&f, "close")[1]["instanceId"], a["instanceId"]);
        assert!(p.active_id().is_none());
        assert!(p.retained_ids().is_empty());
    }

    #[tokio::test]
    async fn draft_membership_and_model_vs_repository_reuse() {
        let (p, f) = fixture();
        p.clear(1).await.unwrap();
        assert_eq!(
            p.open("alpha", "", 1, Some("D:\\invalid"))
                .await
                .unwrap_err()
                .message,
            "Draft repository is not registered"
        );
        assert!(calls(&f, "open").is_empty());
        p.open("alpha", "", 1, Some("D:\\draft-only"))
            .await
            .unwrap();
        assert_eq!(calls(&f, "open")[0]["repositoryPath"], "D:\\draft-only");
        assert_eq!(
            calls(&f, "open")[0]["rendererOrigin"],
            "http://127.0.0.1:3000"
        );
        assert!(p.reuse("alpha", "", Some("D:\\draft-only")).await.unwrap());
        assert!(!p.reuse("alpha", "chat-b", None).await.unwrap());
        p.clear(2).await.unwrap();
        p.open("model", "chat-a", 2, None).await.unwrap();
        assert!(p.reuse("model", "chat-b", None).await.unwrap());
        p.close_all().await.unwrap();
    }

    #[tokio::test]
    async fn late_open_is_compensated_after_revision_switch() {
        let (p, f) = fixture();
        p.clear(1).await.unwrap();
        f.block_open.store(true, Ordering::SeqCst);
        let pending = tokio::spawn({
            let p = p.clone();
            async move { p.open("alpha", "chat-a", 1, None).await }
        });
        f.opened.notified().await;
        p.clear(2).await.unwrap();
        f.release_open.notify_one();
        assert_eq!(
            pending.await.unwrap().unwrap_err().message,
            "Extension switch was superseded"
        );
        let open = calls(&f, "open");
        let close = calls(&f, "close");
        assert_eq!(open[0]["instanceId"], close[0]["instanceId"]);
        assert!(p.active_id().is_none());
        assert!(p.retained_ids().is_empty());
        p.open("beta", "chat-b", 2, None).await.unwrap();
        assert_eq!(p.active_id().as_deref(), Some("beta"));
        p.close_all().await.unwrap();
    }

    #[tokio::test]
    async fn navigation_reset_rejects_reused_revision_and_cleans_cancelled_request() {
        let (p, f) = fixture();
        p.clear(1).await.unwrap();
        f.block_open.store(true, Ordering::SeqCst);
        let pending = tokio::spawn({
            let p = p.clone();
            async move { p.open("alpha", "chat-a", 1, None).await }
        });
        f.opened.notified().await;
        pending.abort();
        // Manually poll reset to its receipt wait; the fence is established
        // immediately without waiting for the remote open to reply.
        let reset = p.reset();
        tokio::pin!(reset);
        assert!(futures_util::poll!(&mut reset).is_pending());
        // Reset's revision restarts at 1, but the generation is different.
        f.release_open.notify_one();
        reset.await.unwrap();
        assert_eq!(calls(&f, "close").len(), 1);
        assert!(p.active_id().is_none());
        assert_eq!(p.activate_retained("alpha", 1).await.unwrap(), false);
        p.clear(1).await.unwrap();
        p.open("alpha", "chat-b", 1, None).await.unwrap();
        assert_eq!(calls(&f, "open").len(), 2);
        p.close_all().await.unwrap();
    }

    #[tokio::test]
    async fn unsafe_mount_compensates_and_preserves_cleanup_error() {
        let (p, f) = fixture();
        p.clear(1).await.unwrap();
        f.bad_url.store(true, Ordering::SeqCst);
        f.fail_close.store(true, Ordering::SeqCst);
        let err = p.open("alpha", "chat-a", 1, None).await.unwrap_err();
        assert_eq!(err.message, "Extension mount and cleanup failed");
        assert_eq!(err.causes.len(), 2);
        assert_eq!(
            err.causes[0].message,
            "Extension supplied an unsafe mount URL"
        );
        assert_eq!(err.causes[1].message, "close failure");
        assert_eq!(
            calls(&f, "open")[0]["instanceId"],
            calls(&f, "close")[0]["instanceId"]
        );
        assert!(p.active_id().is_none());
    }

    #[test]
    fn validates_revision_descriptor_and_mount_url() {
        for revision in [0, MAX_REVISION + 1] {
            assert!(validate_revision("extension_clear", revision).is_err());
        }
        assert!(safe_descriptor(
            &json!({"pluginId":"alpha","entry":"embedded.html"}),
            "alpha"
        ));
        assert!(!safe_descriptor(
            &json!({"pluginId":"alpha","entry":"../embedded.html"}),
            "alpha"
        ));
        for url in [
            "https://127.0.0.1:1234/a",
            "http://localhost:1234/a",
            "http://127.0.0.1/a",
            "http://user@127.0.0.1:1234/a",
            "http://127.0.0.1:80/a",
        ] {
            assert!(
                mount_url(&json!({"ready":true,"url":url})).is_err(),
                "{url}"
            );
        }
    }
}
