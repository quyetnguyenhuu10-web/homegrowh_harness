//! Host composition: orchestration only. Catalog, workers, panels and the
//! Workspace transport each have their own independent lifetime.
use crate::{
    catalog::{Catalog, Spec},
    control::{AgentControlPort, ControlFuture, HostControlPort},
    desktop_request::valid_request,
    error::{HhError, HostResult, combined, fault, system},
    execution::{ExecutionConfig, PluginWorker},
    models, packages,
    panels::Panels,
    residents::{Residents, package_directory, package_file, provides},
    workspace::Workspace,
};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};
use tokio::sync::Mutex;

pub struct Runtime {
    config: ExecutionConfig,
    catalog: Arc<Catalog>,
    residents: Arc<Residents>,
    workspace: Workspace,
    panels: Panels,
    workspace_worker: Mutex<Option<PluginWorker>>,
    entry: OnceLock<Value>,
    mutation: Mutex<()>,
    agent_queue: Mutex<()>,
}

fn fail(op: &str, msg: &str) -> HhError {
    fault(op, msg, vec![])
}
fn spec(value: Value) -> HostResult<Spec> {
    serde_json::from_value(value).map_err(|e| fault("extensions_catalog", e.to_string(), vec![]))
}
fn extension_id(input: &Value) -> HostResult<&str> {
    input
        .get("extensionId")
        .and_then(Value::as_str)
        .filter(|s| {
            !s.is_empty()
                && s.as_bytes()[0].is_ascii_lowercase()
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
        .ok_or_else(|| fail("extension_command", "Invalid extension identity"))
}
fn revision(input: &Value, op: &str) -> HostResult<u64> {
    input
        .get("revision")
        .and_then(Value::as_f64)
        .filter(|v| v.fract() == 0.0 && *v >= 1.0 && *v <= 9_007_199_254_740_991.0)
        .map(|v| v as u64)
        .ok_or_else(|| fail(op, "Invalid panel switch revision"))
}
fn absolute(s: &str) -> bool {
    Path::new(s).is_absolute()
}
fn context(input: &Value) -> Option<(&str, Option<&str>)> {
    let conversation = input.get("conversationId")?.as_str()?;
    if conversation.is_empty() {
        Some((
            conversation,
            Some(
                input
                    .get("draftRepositoryPath")?
                    .as_str()
                    .filter(|s| absolute(s))?,
            ),
        ))
    } else if input.get("draftRepositoryPath").is_none() {
        Some((conversation, None))
    } else {
        None
    }
}
fn asset_name(value: &Value, suffix: &str) -> bool {
    value.as_str().is_some_and(|s| {
        s.strip_suffix(suffix).is_some_and(|stem| {
            !stem.is_empty()
                && stem
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
    })
}

impl Runtime {
    pub async fn new(
        config: ExecutionConfig,
        profile: PathBuf,
        workspace: Workspace,
    ) -> HostResult<Self> {
        tokio::fs::create_dir_all(&profile)
            .await
            .map_err(|e| system("host_runtime", e, json!({"profile":profile})))?;
        let path = config.root.join("configs/extension.toml");
        let catalog = Arc::new(
            tokio::task::spawn_blocking(move || Catalog::open(path, profile))
                .await
                .map_err(|e| fault("extensions_catalog", e.to_string(), vec![]))??,
        );
        let residents = Arc::new(Residents::new(config.clone()));
        let panels = Panels::new(catalog.clone(), residents.clone(), workspace.clone());
        Ok(Self {
            config,
            catalog,
            residents,
            workspace,
            panels,
            workspace_worker: Mutex::new(None),
            entry: OnceLock::new(),
            mutation: Mutex::new(()),
            agent_queue: Mutex::new(()),
        })
    }
    async fn catalog_call<T: Send + 'static>(
        &self,
        call: impl FnOnce(&Catalog) -> HostResult<T> + Send + 'static,
    ) -> HostResult<T> {
        let catalog = self.catalog.clone();
        tokio::task::spawn_blocking(move || call(&catalog))
            .await
            .map_err(|e| fault("extensions_catalog", e.to_string(), vec![]))?
    }
    async fn list(&self) -> HostResult<Vec<Value>> {
        self.catalog_call(Catalog::list).await
    }
    async fn installed(&self, id: &str) -> HostResult<Spec> {
        let id = id.to_owned();
        self.catalog_call(move |catalog| catalog.require_installed(&id))
            .await
    }
    async fn install(&self, id: &str) -> HostResult<()> {
        let id = id.to_owned();
        self.catalog_call(move |catalog| catalog.install(&id)).await
    }
    async fn uninstall(&self, id: &str) -> HostResult<()> {
        let id = id.to_owned();
        self.catalog_call(move |catalog| catalog.uninstall(&id))
            .await
    }
    async fn publish(&self, id: &str, toml: &str) -> HostResult<()> {
        let id = id.to_owned();
        let toml = toml.to_owned();
        self.catalog_call(move |catalog| catalog.publish(&id, &toml))
            .await
    }
    /// Descriptor plugin is executed through the same validated execution port;
    /// it supplies metadata, never starts a Node Workspace backend.
    pub async fn launch_workspace(&self) -> HostResult<()> {
        let directory =
            package_directory(&self.config.root, "chat-workspace", "workspace_resolve").await?;
        let manifest =
            package_file(&directory, Path::new("plugin.json"), "workspace_resolve").await?;
        if manifest != directory.join("plugin.json") {
            return Err(fail(
                "workspace_resolve",
                "Chat Workspace manifest is not a package-owned file",
            ));
        }
        let worker = PluginWorker::start(&self.config, &manifest, "parallel", false).await?;
        let mut slot = self.workspace_worker.lock().await;
        *slot = Some(worker.clone());
        if !provides(&worker.manifest, "chat-workspace", "workspace.chat") {
            return Err(fail(
                "workspace_resolve",
                "Chat Workspace manifest identity mismatch",
            ));
        }
        let descriptor = worker.invoke("describe", json!({})).await?;
        if descriptor["pluginId"] != "chat-workspace"
            || descriptor["runtimeEntry"] != "dist/backend/workspace_service.mjs"
            || descriptor["rendererEntry"] != "dist/desktop/index.html"
            || !asset_name(&descriptor["embeddedScript"], ".js")
            || !asset_name(&descriptor["embeddedStyle"], ".css")
        {
            return Err(fail(
                "workspace_resolve",
                "Chat Workspace plugin descriptor is invalid",
            ));
        }
        let url = self.workspace.renderer_url();
        self.entry.set(json!({"url":url,"entry":{"pluginId":"chat-workspace","url":url,"embeddedScript":descriptor["embeddedScript"],"embeddedStyle":descriptor["embeddedStyle"]}}))
            .map_err(|_|fail("workspace_resolve","Workspace has already been initialized"))?;
        Ok(())
    }
    pub async fn register_host(&self, url: Option<&str>, grant: &str) -> HostResult<()> {
        self.workspace.register_host(url, grant).await
    }
    pub async fn restore_models(&self) -> HostResult<()> {
        models::restore(&self.catalog, &self.residents, &self.workspace).await
    }
    pub async fn shutdown(&self) -> HostResult<()> {
        let mut failures = Vec::new();
        if let Err(e) = self.panels.close_all().await {
            failures.push(e);
        }
        if let Err(e) = self.residents.shutdown().await {
            failures.push(e);
        }
        if let Some(worker) = self.workspace_worker.lock().await.take() {
            if let Err(e) = worker.close().await {
                failures.push(e);
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(combined(
                "shutdown",
                "Host Runtime shutdown encountered errors",
                failures,
            ))
        }
    }
    async fn chat_request(&self, input: Value) -> HostResult<Value> {
        if !valid_request(&input) || input["method"] == "shutdown" {
            return Err(fail(
                "chat_request",
                "Invalid or forbidden Chat Workspace request",
            ));
        }
        self.workspace.request(input).await
    }
    async fn vendor_conversation(&self, id: &str, request: &Value) -> HostResult<Value> {
        let spec = self.installed(id).await?;
        if spec.view != "right.panel"
            || !spec
                .requested_apis
                .iter()
                .any(|s| s == "chat_workspace.conversations")
        {
            return Err(fail(
                "vendor_conversation",
                "Extension has not requested the conversation capability",
            ));
        }
        let action = request.get("action").and_then(Value::as_str).unwrap_or("");
        let mut output =
            json!({"method":"vendor_conversation","action":action,"extensionId":spec.id});
        match action {
            "repositories" => {}
            "query" => {
                if let Some(path) = request.get("repositoryPath") {
                    if !path.as_str().is_some_and(absolute) {
                        return Err(fail("vendor_conversation", "Invalid query repository path"));
                    }
                    output["repositoryPath"] = path.clone();
                }
            }
            "create" | "list" => {
                let path = request
                    .get("repositoryPath")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty() && absolute(s))
                    .ok_or_else(|| fail("vendor_conversation", "Repository path is required"))?;
                output["repositoryPath"] = json!(path);
            }
            "authorize" => {
                let id = request
                    .get("conversationId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| fail("vendor_conversation", "Invalid conversation operation"))?;
                output["conversationId"] = json!(id);
            }
            _ => {
                return Err(fail(
                    "vendor_conversation",
                    "Invalid conversation operation",
                ));
            }
        }
        self.workspace.request(output).await
    }
    async fn extension_command(&self, request: Value) -> HostResult<Value> {
        let method = request
            .get("method")
            .and_then(Value::as_str)
            .ok_or_else(|| fail("extension_command", "Invalid extension request"))?;
        if method == "list" {
            return Ok(json!(self.list().await?));
        }
        let id = extension_id(&request)?;
        match method {
            "vendor_conversation" => self.vendor_conversation(id, &request).await,
            "install" => {
                let _mutation = self.mutation.lock().await;
                let entry = self
                    .list()
                    .await?
                    .into_iter()
                    .find(|v| v["id"] == id)
                    .ok_or_else(|| {
                        fault(
                            "extension_install",
                            "Extension is not declared",
                            vec![json!({"extensionId":id})],
                        )
                    })?;
                let installed = entry["installed"] == true;
                let spec = spec(entry)?;
                let result = async {
                    packages::validate_extension_install(
                        &self.config.root,
                        &self.residents,
                        &spec,
                        None,
                    )
                    .await?;
                    if spec.capability == "models.register" {
                        models::register(&spec, None, &self.residents, &self.workspace).await?;
                    }
                    self.install(id).await
                }
                .await;
                if let Err(e) = result {
                    if !installed {
                        if let Err(cleanup) = self.residents.release(id).await {
                            return Err(combined(
                                "extension_install",
                                "Extension install and cleanup failed",
                                vec![e, cleanup],
                            ));
                        }
                    }
                    return Err(e);
                }
                Ok(
                    json!({"entries":self.list().await?,"message":format!("Đã cài đặt {}",spec.name)}),
                )
            }
            "uninstall" => {
                let _mutation = self.mutation.lock().await;
                let spec = self.installed(id).await?;
                self.panels.close(id).await?;
                let receipt = self
                    .residents
                    .resolve(&spec)
                    .await?
                    .invoke("uninstall", json!({}))
                    .await?;
                if receipt.get("uninstalled") != Some(&Value::Bool(true))
                    || receipt.get("message").is_some_and(|v| !v.is_string())
                {
                    return Err(fault(
                        "extension_uninstall",
                        "Extension did not confirm uninstall",
                        vec![json!({"extensionId":id})],
                    ));
                }
                models::unregister(&spec, &self.workspace).await?;
                self.residents.release(id).await?;
                self.uninstall(id).await?;
                let message = receipt
                    .get("message")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("Đã gỡ {}", spec.name));
                Ok(json!({"entries":self.list().await?,"message":message}))
            }
            "refresh_models" => {
                let _mutation = self.mutation.lock().await;
                let spec = self.installed(id).await?;
                if spec.capability != "models.register"
                    || !spec
                        .requested_apis
                        .iter()
                        .any(|s| s == "chat_workspace.models.refresh")
                {
                    return Err(fail(
                        "extension_models",
                        "Extension cannot request model refresh",
                    ));
                }
                models::register(&spec, None, &self.residents, &self.workspace).await?;
                self.workspace
                    .request(json!({"method":"models_refresh"}))
                    .await
            }
            "reuse" => {
                let _mutation = self.mutation.lock().await;
                let (conversation, draft) = context(&request)
                    .ok_or_else(|| fail("extension_command", "Unsupported extension command"))?;
                Ok(json!(self.panels.reuse(id, conversation, draft).await?))
            }
            "activate_retained" => {
                let _mutation = self.mutation.lock().await;
                self.panels
                    .activate_retained(id, revision(&request, "extension_retain")?)
                    .await
            }
            "close" => {
                self.panels.close(id).await?;
                Ok(json!(true))
            }
            "clear" => Ok(json!(
                self.panels
                    .clear(revision(&request, "extension_clear")?)
                    .await?
            )),
            "open" => {
                let _mutation = self.mutation.lock().await;
                let (conversation, draft) = context(&request)
                    .ok_or_else(|| fail("extension_command", "Unsupported extension command"))?;
                let rev = revision(&request, "extension_command")
                    .map_err(|_| fail("extension_command", "Unsupported extension command"))?;
                self.panels.open(id, conversation, rev, draft).await
            }
            _ => Err(fail("extension_command", "Unsupported extension command")),
        }
    }
    async fn deploy(&self, id: &str, install: bool) -> HostResult<Value> {
        let value = {
            let _mutation = self.mutation.lock().await;
            let previous = self.list().await?.into_iter().find(|v| v["id"] == id);
            let was_installed = previous.as_ref().is_some_and(|v| v["installed"] == true);
            let name = id.to_owned();
            let shipped = self.catalog_call(move |c| c.is_shipped(&name)).await?;
            let generated = !shipped
                && tokio::fs::metadata(
                    self.config
                        .root
                        .join("plugins")
                        .join(id)
                        .join("extension.toml"),
                )
                .await
                .is_ok_and(|m| m.is_file());
            if previous.is_none() && !generated {
                return Err(fault(
                    "extension_deploy",
                    "Extension package declaration is missing",
                    vec![json!({"extensionId":id})],
                ));
            }
            let draft = if generated {
                Some(
                    packages::read_generated_extension(&self.config.root, &self.catalog, id, false)
                        .await?,
                )
            } else {
                None
            };
            let original = match draft.as_ref() {
                Some(d) => d.spec.clone(),
                None => spec(previous.clone().expect("checked declaration"))?,
            };
            packages::build_extension_package(
                &self.config,
                id,
                original.directory.as_deref().unwrap_or(id),
            )
            .await?;
            let published = if generated {
                Some(
                    packages::read_generated_extension(&self.config.root, &self.catalog, id, true)
                        .await?,
                )
            } else {
                None
            };
            if let (Some(prior), Some(published)) = (&previous, &published) {
                if prior.get("directory").is_some()
                    && prior.get("directory").and_then(Value::as_str)
                        != published.spec.directory.as_deref()
                {
                    return Err(fail(
                        "extension_deploy",
                        "Published extension changed its installed package directory",
                    ));
                }
            }
            let next = published
                .as_ref()
                .map(|p| p.spec.clone())
                .unwrap_or(original);
            if !install {
                if let Some(p) = published {
                    self.publish(id, &p.toml).await?;
                }
                json!({"extensionId":id,"published":true,"installed":was_installed,"entries":self.list().await?})
            } else {
                let candidate = self.residents.stage(&next).await?;
                let result = async {
                    packages::validate_extension_install(
                        &self.config.root,
                        &self.residents,
                        &next,
                        Some(&candidate),
                    )
                    .await?;
                    if next.capability == "models.register" {
                        models::register(&next, Some(&candidate), &self.residents, &self.workspace)
                            .await?;
                    }
                    if let Some(p) = published {
                        self.publish(id, &p.toml).await?;
                    }
                    self.panels.close(id).await?;
                    self.residents.promote(id).await?;
                    self.install(id).await
                }
                .await;
                let discard = self.residents.discard(id).await;
                match (result, discard) {
                    (Ok(()), Ok(())) => {}
                    (Err(e), Ok(())) | (Ok(()), Err(e)) => return Err(e),
                    (Err(a), Err(b)) => {
                        return Err(combined(
                            "extension_deploy",
                            "Deployment and staging cleanup failed",
                            vec![a, b],
                        ));
                    }
                }
                json!({"extensionId":id,"published":true,"installed":true,"entries":self.list().await?})
            }
        };
        // Publication is a durable capability receipt, not a UI instruction.
        Ok(value)
    }
}
impl HostControlPort for Runtime {
    fn request(&self, input: Value) -> ControlFuture<'_> {
        Box::pin(async move {
            match input.get("method").and_then(Value::as_str) {
                Some("entry") => self
                    .entry
                    .get()
                    .cloned()
                    .ok_or_else(|| fail("host_control", "Workspace is not configured")),
                Some("chat_request") => self.chat_request(input["request"].clone()).await,
                Some("extension_command") => self.extension_command(input["request"].clone()).await,
                Some("set_lifecycle") => {
                    let id = input["extensionId"].as_str().ok_or_else(|| {
                        fail("extension_lifecycle", "Unowned lifecycle registration")
                    })?;
                    let lifecycle = input["switchLifecycle"].as_str().ok_or_else(|| {
                        fail("extension_lifecycle", "Unowned lifecycle registration")
                    })?;
                    self.panels.set_lifecycle(id, lifecycle)?;
                    Ok(json!(true))
                }
                _ => Err(fail("host_control", "Unknown Host operation")),
            }
        })
    }
    fn reset_panels(&self) -> ControlFuture<'_> {
        Box::pin(async move {
            self.panels.reset().await?;
            Ok(json!(true))
        })
    }
}
impl AgentControlPort for Runtime {
    fn invoke(&self, command: Value) -> ControlFuture<'_> {
        Box::pin(async move {
            if command["method"] == "list" {
                return Ok(json!(self.list().await?));
            }
            let _queue = self.agent_queue.lock().await;
            let id = extension_id(&command)?;
            match command["method"].as_str() {
                Some("deploy") => {
                    self.deploy(
                        id,
                        command["install"].as_bool().ok_or_else(|| {
                            fail("extension_agent_control", "Invalid deploy arguments")
                        })?,
                    )
                    .await
                }
                Some("open") => Err(fail(
                    "extension_open",
                    "Panel activation is owned by the frontend",
                )),
                _ => Err(fail(
                    "extension_agent_control",
                    "Unsupported extension agent method",
                )),
            }
        })
    }
}
