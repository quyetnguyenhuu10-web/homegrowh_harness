//! Chat-local catalog owner: explicit refresh, scoped selection, ordered durable writes.
//! Repository and service admission are separate owners; no legacy disk fallback.
use super::{
    legacy_model::validate_active_model, model_cache::CachedModelHandle,
    model_registry::OwnedModelRegistry,
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireText, WireValue as W},
    session_model_catalog as session,
};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio::sync::oneshot;
use uuid::Uuid;

type R<T> = Result<T, WireHhError>;
pub type ModelWrite = Shared<BoxFuture<'static, R<()>>>;
pub trait ModelSelectionStore: Send + Sync + 'static {
    fn read(&self, id: WireText) -> BoxFuture<'_, R<Option<W>>>;
    fn write(&self, id: WireText, selection: W) -> BoxFuture<'_, R<()>>;
}
type Writes = Arc<Mutex<HashMap<WireText, (Uuid, ModelWrite)>>>;
fn fail(op: &str, msg: &str) -> WireHhError {
    HhError::new("desktop", op, "protocol_error", msg).into()
}
fn field<'a>(v: &'a W, k: &str) -> R<&'a str> {
    v.get(k)
        .and_then(W::as_str)
        .ok_or_else(|| fail("bootstrap", "Invalid active Session model"))
}
fn obj(values: impl IntoIterator<Item = (&'static str, W)>) -> W {
    W::Object(values.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn token_profile(protocols: &W, id: &str) -> R<String> {
    let registry = protocols
        .get("protocols")
        .and_then(W::as_object)
        .ok_or_else(|| fail("token_profile", "Invalid protocol registry"))?;
    let p = registry.get(&WireText::from(id));
    if let Some(p) = p
        && p.get("request")
            .and_then(|r| r.get("endpoint"))
            .and_then(W::as_text)
            .is_some()
        && let Some(v) = p.get("transport_provider").and_then(W::as_str)
    {
        return Ok(v.to_owned());
    }
    let mut e = fail("token_profile", "Unknown or invalid protocol ID");
    e.data.push(serde_json::json!({"protocolId":id}).into());
    Err(e)
}
fn project(v: &W, extension: Option<(&str, &str)>) -> W {
    let mut out = WireObject::new();
    if let Some((id, _)) = extension {
        out.insert("extension_id".into(), W::String(id.into()));
    }
    for k in [
        "model_id",
        "provider",
        "name",
        "context_limit",
        "reasoning_efforts",
        "reasoning_effort",
        "multimodal",
    ] {
        if k == "provider"
            && let Some((_, vendor)) = extension
        {
            out.insert(k.into(), W::String(vendor.into()));
        } else if let Some(v) = v.get(k) {
            out.insert(k.into(), v.clone());
        }
    }
    W::Object(out)
}
fn initial_selection(model: &W, null_fallback: bool) -> W {
    let mut result = WireObject::new();
    if let Some(id) = model.get("model_id") {
        result.insert("model_id".into(), id.clone());
    }
    let effort = model
        .get("reasoning_effort")
        .filter(|v| !null_fallback || !v.is_null())
        .or_else(|| {
            model
                .get("reasoning_efforts")
                .and_then(W::as_array)
                .and_then(|v| v.first())
        });
    if let Some(v) = effort {
        result.insert("reasoning_effort".into(), v.clone());
    }
    W::Object(result)
}
fn read_static(path: &Path, registry: &Path) -> R<Arc<[W]>> {
    Ok(session::list_models_with_registry(path, registry)
        .map_err(WireHhError::from)?
        .into_iter()
        .map(W::from)
        .collect::<Vec<_>>()
        .into())
}
fn invoke_local(name: &str, input: W, runtime: &Path, registry: &Path) -> R<W> {
    let err = |op, msg| WireHhError::from(session::error(op, "validation_error", msg));
    if input.as_object().is_none() {
        let mut e = err("invoke_session_model", "API input must be an object");
        e.data
            .push(obj([("name", W::String(name.into())), ("input", input)]));
        return Err(e);
    }
    if !matches!(
        name,
        "list_models" | "get_active_model" | "set_active_model"
    ) {
        let mut e = err(
            "invoke_session_model",
            "Unsupported Session Model operation",
        );
        e.data.push(obj([("name", W::String(name.into()))]));
        return Err(e);
    }
    let effort = if name == "set_active_model" {
        match input.get("reasoning_effort") {
            Some(W::Null) => None,
            Some(W::String(s)) if s.as_str().is_some() => s.as_str(),
            _ => {
                return Err(err(
                    name,
                    "reasoning_effort must be a non-empty string or null",
                ));
            }
        }
    } else {
        None
    };
    let path = input.get("runtime_config_path").and_then(W::as_str);
    let model = input.get("model_id").and_then(W::as_str);
    if name == "set_active_model" && (path.is_none() || model.is_none()) {
        return Err(err(
            name,
            "runtime_config_path and model_id must be strings",
        ));
    }
    let p = Path::new(path.ok_or_else(|| err(name, "runtime_config_path must be a string"))?);
    match name {
        "list_models" => (if p == runtime {
            session::list_models_with_registry(p, registry)
        } else {
            session::list_models(p)
        })
        .map(|v| W::Array(v.into_iter().map(W::from).collect()))
        .map_err(Into::into),
        "get_active_model" => (if p == runtime {
            session::get_active_model_with_registry(p, registry)
        } else {
            session::get_active_model(p)
        })
        .map(W::from)
        .map_err(Into::into),
        "set_active_model" => (if p == runtime {
            session::set_active_model_with_registry(p, registry, model.unwrap(), effort)
        } else {
            session::set_active_model(p, model.unwrap(), effort)
        })
        .map(|()| W::Bool(true))
        .map_err(Into::into),
        _ => unreachable!(),
    }
}
pub struct ModelCatalog {
    runtime: PathBuf,
    protocol_path: PathBuf,
    runtime_key: WireText,
    protocols: W,
    raw: Arc<[W]>,
    models: Vec<W>,
    fingerprint: String,
    revision: u64,
    token: String,
    active_id: W,
    default: W,
    registry: OwnedModelRegistry,
    store: Arc<dyn ModelSelectionStore>,
    writes: Writes,
    closing: bool,
}
impl ModelCatalog {
    /// Local filesystem work; service must call from its blocking owner.
    pub fn bootstrap(
        runtime_path: &str,
        protocols: W,
        store: Arc<dyn ModelSelectionStore>,
    ) -> R<Self> {
        let runtime =
            session::absolute("list_models", Path::new(runtime_path)).map_err(WireHhError::from)?;
        Self::bootstrap_with_registry(
            runtime_path,
            &session::registry_path(&runtime),
            protocols,
            store,
        )
    }
    pub fn bootstrap_with_registry(
        runtime_path: &str,
        protocol_path: &Path,
        protocols: W,
        store: Arc<dyn ModelSelectionStore>,
    ) -> R<Self> {
        let runtime = PathBuf::from(runtime_path);
        let raw = read_static(&runtime, protocol_path)?;
        let active = W::from(
            session::get_active_model_with_registry(&runtime, protocol_path)
                .map_err(WireHhError::from)?,
        );
        let models: Vec<_> = raw.iter().map(|v| project(v, None)).collect();
        let default = validate_active_model(&initial_selection(&active, false), &models)?;
        let active_id = active
            .get("model_id")
            .cloned()
            .ok_or_else(|| fail("bootstrap", "Invalid active Session model"))?;
        let fingerprint = W::Array(models.clone()).to_json();
        Ok(Self {
            runtime,
            protocol_path: protocol_path.to_owned(),
            runtime_key: runtime_path.into(),
            protocols,
            raw,
            models,
            fingerprint,
            revision: 0,
            token: Uuid::new_v4().to_string(),
            active_id,
            default,
            registry: OwnedModelRegistry::new(),
            store,
            writes: Default::default(),
            closing: false,
        })
    }
    pub fn bootstrap_catalog(&self, known: Option<&str>) -> W {
        let mut fields = WireObject::new();
        if known != Some(&self.token) {
            fields.insert("models".into(), W::Array(self.models.clone()));
        }
        fields.insert(
            "modelCatalogToken".into(),
            W::String(self.token.as_str().into()),
        );
        fields.insert(
            "modelCatalogRevision".into(),
            serde_json::json!(self.revision).into(),
        );
        fields.insert("activeModelId".into(), self.active_id.clone());
        W::Object(fields)
    }
    pub fn raw_static_models(&self) -> Arc<[W]> {
        self.raw.clone()
    }
    pub fn owned_models(&self) -> Vec<(String, W)> {
        self.registry.entries()
    }
    pub fn owns(&self, id: &str) -> bool {
        self.registry.owns(id)
    }
    pub fn owned_get(&self, id: &str) -> Option<W> {
        self.registry.get(id)
    }
    pub async fn cached_invoke(&self, name: String, input: W) -> R<W> {
        let handle = CachedModelHandle::new(
            |name: String, input: W| {
                let runtime = self.runtime.clone();
                let protocol_path = self.protocol_path.clone();
                async move {
                    tokio::task::spawn_blocking(move || {
                        invoke_local(&name, input, &runtime, &protocol_path)
                    })
                    .await
                    .map_err(|e| {
                        WireHhError::from(HhError::from_std_error(
                            "chat_workspace",
                            "invoke_session_model",
                            &e,
                        ))
                    })?
                }
            },
            || self.raw.clone(),
            self.runtime_key.clone(),
        );
        handle.invoke(name, input).await
    }
    fn admission(&self, op: &str) -> R<()> {
        if self.closing {
            Err(fail(op, "Model catalog is closing"))
        } else {
            Ok(())
        }
    }
    /// Exclusive owner serializes configuration mutations. The service owns event delivery;
    /// callback receives committed revisions and must not synchronously reenter this owner.
    pub fn reload(&mut self, refresh_static: bool, mut emit: impl FnMut(W)) -> R<W> {
        self.admission("model_catalog")?;
        if refresh_static {
            self.raw = read_static(&self.runtime, &self.protocol_path)?;
        }
        let mut next: Vec<_> = self
            .raw
            .iter()
            .filter(|v| {
                !v.get("model_id")
                    .and_then(W::as_str)
                    .is_some_and(|id| self.registry.owns(id))
            })
            .map(|v| project(v, None))
            .collect();
        for (id, v) in self.registry.entries() {
            let vendor = token_profile(&self.protocols, field(&v, "protocol_id")?)?;
            next.push(project(&v, Some((&id, &vendor))));
        }
        let fingerprint = W::Array(next.clone()).to_json();
        if self.fingerprint != fingerprint {
            self.revision = self
                .revision
                .checked_add(1)
                .ok_or_else(|| fail("model_catalog", "Model revision overflow"))?;
            self.models = next;
            self.fingerprint = fingerprint;
            self.token = Uuid::new_v4().to_string();
            emit(obj([
                ("type", W::String("model_catalog".into())),
                ("models", W::Array(self.models.clone())),
                ("revision", serde_json::json!(self.revision).into()),
                ("modelCatalogToken", W::String(self.token.as_str().into())),
            ]));
        }
        Ok(obj([
            ("models", W::Array(self.models.clone())),
            ("revision", serde_json::json!(self.revision).into()),
        ]))
    }
    pub fn reserve_namespaces(&mut self, ns: &W, emit: impl FnMut(W)) -> R<W> {
        self.admission("models_reserve")?;
        self.registry.reserve(ns)?;
        self.reload(false, emit)?;
        Ok(serde_json::json!({"reserved":ns.as_array().unwrap().len()}).into())
    }
    pub fn register_extension(
        &mut self,
        id: &str,
        definitions: &W,
        prefixes: Option<&W>,
        emit: impl FnMut(W),
    ) -> R<W> {
        self.admission("models_register")?;
        let protocols = &self.protocols;
        let result = self
            .registry
            .register(id, definitions, prefixes, |p| token_profile(protocols, p))?;
        self.reload(false, emit)?;
        Ok(result)
    }
    pub fn unregister_extension(
        &mut self,
        id: &str,
        has_active_sessions: impl FnOnce() -> bool,
        emit: impl FnMut(W),
    ) -> R<W> {
        self.admission("models_unregister")?;
        if has_active_sessions() {
            return Err(fail(
                "models_unregister",
                "Cannot unregister models while a Session is active",
            ));
        }
        let removed = self.registry.unregister(id);
        self.reload(false, emit)?;
        Ok(serde_json::json!({"removed":removed}).into())
    }
    pub fn models_for(&self, vendor: Option<&WireText>) -> Vec<W> {
        self.models
            .iter()
            .filter(|v| {
                vendor.is_none_or(|id| v.get("extension_id").and_then(W::as_text) == Some(id))
            })
            .cloned()
            .collect()
    }
    pub fn validate_model(&self, vendor: Option<&WireText>, selection: &W) -> R<W> {
        validate_active_model(selection, &self.models_for(vendor))
    }
    /// Synchronous admission captures the preceding write before any await.
    /// Dropping the caller's receipt does not cancel an accepted durable write.
    pub fn save_model(
        &mut self,
        id: WireText,
        vendor: Option<&WireText>,
        selection: &W,
    ) -> R<ModelWrite> {
        self.admission("model_save")?;
        let valid = self.validate_model(vendor, selection)?;
        let runtime = tokio::runtime::Handle::try_current().map_err(|e| {
            WireHhError::from(HhError::from_std_error("chat_workspace", "model_save", &e))
        })?;
        let nonce = Uuid::new_v4();
        let (tx, rx) = oneshot::channel::<R<()>>();
        let pending = async move {
            rx.await.map_err(|e| {
                WireHhError::from(HhError::from_std_error("chat_workspace", "model_save", &e))
            })?
        }
        .boxed()
        .shared();
        let previous = self
            .writes
            .lock()
            .unwrap()
            .insert(id.clone(), (nonce, pending.clone()))
            .map(|(_, f)| f);
        let store = self.store.clone();
        let writes = self.writes.clone();
        runtime.spawn(async move {
            if let Some(previous) = previous {
                let _ = previous.await;
            }
            let result = store.write(id.clone(), valid).await;
            let mut guard = writes.lock().unwrap();
            let _ = tx.send(result);
            if guard.get(&id).is_some_and(|(n, _)| *n == nonce) {
                guard.remove(&id);
            }
        });
        Ok(pending)
    }
    /// Capture current pending write at admission, then read authoritative repository.
    /// Caller can release the catalog lock during the returned future and project against
    /// the latest catalog via finish_open.
    pub fn begin_open(&self, id: WireText) -> R<BoxFuture<'static, R<Option<W>>>> {
        self.admission("model_open")?;
        let previous = self.writes.lock().unwrap().get(&id).map(|(_, p)| p.clone());
        let store = self.store.clone();
        Ok(async move {
            if let Some(previous) = previous {
                previous.await?;
            }
            store.read(id).await
        }
        .boxed())
    }
    pub fn finish_open(&self, vendor: Option<&WireText>, stored: Option<W>) -> R<W> {
        if vendor.is_some() {
            return Ok(stored.unwrap_or_else(|| {
                self.models_for(vendor)
                    .first()
                    .map(|m| initial_selection(m, true))
                    .unwrap_or_else(|| serde_json::json!({"model_id":""}).into())
            }));
        }
        match stored {
            Some(s)
                if self.models.iter().any(|v| {
                    v.get("model_id").and_then(W::as_text) == s.get("model_id").and_then(W::as_text)
                }) =>
            {
                self.validate_model(None, &s)
            }
            _ => Ok(self.default.clone()),
        }
    }
    pub async fn open_model(&self, id: WireText, vendor: Option<&WireText>) -> R<W> {
        self.finish_open(vendor, self.begin_open(id)?.await?)
    }
    /// Admission stops before draining accepted writes. No timer/status checks.
    pub async fn close_and_drain(&mut self) -> R<()> {
        self.closing = true;
        let pending: Vec<_> = self
            .writes
            .lock()
            .unwrap()
            .values()
            .map(|(_, f)| f.clone())
            .collect();
        let mut first = None;
        for f in pending {
            if let Err(e) = f.await {
                if first.is_none() {
                    first = Some(e);
                }
            }
        }
        match first {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::dependencies::session_model_catalog::tests::Fixture;
    #[derive(Default)]
    struct Store(Mutex<HashMap<WireText, W>>);
    impl ModelSelectionStore for Store {
        fn read(&self, id: WireText) -> BoxFuture<'_, R<Option<W>>> {
            async move { Ok(self.0.lock().unwrap().get(&id).cloned()) }.boxed()
        }
        fn write(&self, id: WireText, v: W) -> BoxFuture<'_, R<()>> {
            async move {
                self.0.lock().unwrap().insert(id, v);
                Ok(())
            }
            .boxed()
        }
    }
    fn catalog(f: &Fixture, store: Arc<dyn ModelSelectionStore>) -> ModelCatalog {
        ModelCatalog::bootstrap(f.runtime().to_str().unwrap(),serde_json::json!({"protocols":{"p":{"transport_provider":"vendor","request":{"endpoint":"/x"}}}}).into(),store).unwrap()
    }
    #[tokio::test]
    async fn bootstrap_cache_refresh_and_private_fields() {
        let f = Fixture::new();
        let mut c = catalog(&f, Arc::new(Store::default()));
        let initial = c.bootstrap_catalog(None);
        let token = initial.get("modelCatalogToken").unwrap().as_str().unwrap();
        assert!(c.bootstrap_catalog(Some(token)).get("models").is_none());
        assert!(!initial.to_json().contains("secret-reference"));
        let mut events = vec![];
        c.reload(false, |e| events.push(e)).unwrap();
        assert!(events.is_empty());
        let raw = c
            .cached_invoke(
                "list_models".into(),
                serde_json::json!({"runtime_config_path":f.runtime().to_str().unwrap()}).into(),
            )
            .await
            .unwrap();
        assert!(raw.to_json().contains("secret-reference"));
        let settings = f.0.join("settings.toml");
        let source = std::fs::read_to_string(&settings).unwrap();
        std::fs::write(settings, source.replace("name = 'Model'", "name = 'New'")).unwrap();
        c.reload(true, |e| events.push(e)).unwrap();
        assert_eq!(events.len(), 1);
        assert_ne!(
            c.bootstrap_catalog(None).get("modelCatalogToken"),
            initial.get("modelCatalogToken")
        );
    }
    #[tokio::test]
    async fn scoped_open_and_fifo_persist_only_selection() {
        let f = Fixture::new();
        let store = Arc::new(Store::default());
        let mut c = catalog(&f, store.clone());
        let id = WireText::from("conv");
        assert_eq!(
            c.open_model(id.clone(), None)
                .await
                .unwrap()
                .get("reasoning_effort")
                .unwrap()
                .as_str(),
            Some("low")
        );
        let a=c.save_model(id.clone(),None,&serde_json::json!({"model_id":"m","reasoning_effort":"low","credential_signature":"discard"}).into()).unwrap();
        let b = c
            .save_model(
                id.clone(),
                None,
                &serde_json::json!({"model_id":"m","reasoning_effort":"high"}).into(),
            )
            .unwrap();
        let opened = c.begin_open(id.clone()).unwrap();
        a.await.unwrap();
        b.await.unwrap();
        let v = c.finish_open(None, opened.await.unwrap()).unwrap();
        assert_eq!(v.get("reasoning_effort").unwrap().as_str(), Some("high"));
        assert!(!v.to_json().contains("credential_signature"));
        let vendor = WireText::from("absent");
        assert_eq!(c.open_model(id.clone(), Some(&vendor)).await.unwrap(), v);
        assert_eq!(
            c.open_model("new".into(), Some(&vendor))
                .await
                .unwrap()
                .get("model_id")
                .unwrap()
                .as_str(),
            Some("")
        );
        c.close_and_drain().await.unwrap();
        assert!(c.begin_open(id).is_err());
    }
    #[tokio::test]
    async fn extension_projection_revision_and_active_fence() {
        let f = Fixture::new();
        let mut c = catalog(&f, Arc::new(Store::default()));
        let mut events = vec![];
        let m:W=serde_json::json!([{"model_id":"ext/m","name":"Extension","credential_id":"ext/key","provider_id":"ext","active_endpoint":"https://example.invalid/api","protocol_id":"p","transport_id":"http_sse","context_limit":100,"compact_threshold":80,"include_thinking_in_history":true,"reasoning_efforts":[],"multimodal":["image"]}]).into();
        let prefixes: W = serde_json::json!(["ext/"]).into();
        c.register_extension("ext", &m, Some(&prefixes), |e| events.push(e))
            .unwrap();
        assert_eq!(events.len(), 1);
        assert!(!events[0].to_json().contains("ext/key"));
        c.register_extension("ext", &m, None, |e| events.push(e))
            .unwrap();
        assert_eq!(events.len(), 1);
        assert!(
            c.unregister_extension("ext", || true, |e| events.push(e))
                .is_err()
        );
        let vendor = WireText::from("ext");
        assert_eq!(c.models_for(Some(&vendor)).len(), 1);
        c.unregister_extension("ext", || false, |e| events.push(e))
            .unwrap();
        assert_eq!(events.len(), 2);
        assert!(c.owns("ext/m"));
        assert!(c.owned_get("ext/m").is_none());
    }
}
