//! Workspace and provider business operations, separate from extension HTTP routing.
use crate::{
    control::{ControlFuture, HostControlPort},
    desktop_request::valid_request,
    error::{HhError, HostResult, fault},
    extension_client::ExtensionClient,
    workspace::Workspace,
};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::OnceLock,
};

pub struct Runtime {
    extensions: ExtensionClient,
    workspace: Workspace,
    entry: OnceLock<Value>,
}
fn fail(op: &str, msg: &str) -> HhError {
    fault(op, msg, vec![])
}
fn string<'a>(value: &'a Value, key: &str) -> HostResult<&'a str> {
    value[key]
        .as_str()
        .ok_or_else(|| fail("host_control", "Missing string field"))
}
fn prefixes(id: &str) -> HostResult<&'static str> {
    match id {
        "codex-gateway" => Ok("codex/"),
        "antigravity" => Ok("antigravity/"),
        _ => Err(fail("extension_models", "Unknown model provider")),
    }
}
impl Runtime {
    pub fn new(extensions: ExtensionClient, workspace: Workspace) -> Self {
        Self {
            extensions,
            workspace,
            entry: OnceLock::new(),
        }
    }
    pub async fn launch_workspace(&self) -> HostResult<()> {
        let url = self.workspace.renderer_url();
        self.entry
            .set(json!({"url":url,"entry":{"pluginId":"chat-workspace","url":url},"extensionUrl":self.extensions.endpoint()}))
            .map_err(|_| fail("workspace_resolve", "Workspace already initialized"))
    }
    pub async fn register_host(&self, url: Option<&str>, grant: &str) -> HostResult<()> {
        self.workspace.register_host(url, grant).await
    }
    async fn register_models(&self, id: &str) -> HostResult<()> {
        let prefix = prefixes(id)?;
        let list=self.extensions.call("/extensions",None).await?;
        if !list.as_array().is_some_and(|items|items.iter().any(|item|item["id"]==id)) {
            self.workspace.request(json!({"method":"models_unregister","extensionId":id})).await?;
            return Ok(());
        }
        let value = self.extensions.call("/extensions/request",Some(json!({"id":id,"endpoint":"models","input":null}))).await?;
        let models = value
            .as_array()
            .filter(|a| !a.is_empty() && a.len() <= 32)
            .ok_or_else(|| fail("extension_models", "Invalid provider model list"))?;
        if models.iter().any(|m| {
            !m["model_id"]
                .as_str()
                .is_some_and(|id| id.starts_with(prefix) && id.len() > prefix.len())
        }) {
            return Err(fail(
                "extension_models",
                "Provider model outside owned namespace",
            ));
        }
        self.workspace.request(json!({"method":"models_register","extensionId":id,"prefixes":[prefix],"models":models})).await?;
        Ok(())
    }
    pub async fn restore_models(&self) -> HostResult<()> {
        self.workspace.request(json!({"method":"models_reserve","namespaces":[{"extensionId":"codex-gateway","prefixes":["codex/"]},{"extensionId":"antigravity","prefixes":["antigravity/"]}]})).await?;
        for id in ["codex-gateway", "antigravity"] {
            self.register_models(id).await?;
        }
        Ok(())
    }
    async fn vendor_conversation(&self, id: &str, request: &Value) -> HostResult<Value> {
        prefixes(id)?;
        let action = string(request, "action")?;
        let mut output = json!({"method":"vendor_conversation","action":action,"extensionId":id});
        match action {
            "repositories" => {}
            "query" => {
                if let Some(path) = request.get("repositoryPath") {
                    if !path.as_str().is_some_and(|p| Path::new(p).is_absolute()) {
                        return Err(fail("vendor_conversation", "Invalid repository path"));
                    }
                    output["repositoryPath"] = path.clone();
                }
            }
            "create" | "list" => {
                let p = string(request, "repositoryPath")?;
                if !Path::new(p).is_absolute() {
                    return Err(fail("vendor_conversation", "Invalid repository path"));
                }
                output["repositoryPath"] = json!(p);
            }
            "authorize" => {
                let c = string(request, "conversationId")?;
                if c.is_empty() {
                    return Err(fail("vendor_conversation", "Missing conversation ID"));
                }
                output["conversationId"] = json!(c);
            }
            _ => return Err(fail("vendor_conversation", "Unknown vendor operation")),
        }
        self.workspace.request(output).await
    }
}
impl HostControlPort for Runtime {
    fn request(&self, input: Value) -> ControlFuture<'_> {
        Box::pin(async move {
            match input["method"].as_str() {
                Some("entry") => self
                    .entry
                    .get()
                    .cloned()
                    .ok_or_else(|| fail("host_control", "Workspace not initialized")),
                Some("chat_request") => {
                    let request = input["request"].clone();
                    if !valid_request(&request) || request["method"] == "shutdown" {
                        return Err(fail(
                            "chat_request",
                            "Invalid or forbidden Chat Workspace request",
                        ));
                    }
                    self.workspace.request(request).await
                }
                Some("vendor_conversation") => {
                    self.vendor_conversation(string(&input, "extensionId")?, &input)
                        .await
                }
                Some("refresh_models") => {
                    let id = string(&input, "extensionId")?;
                    self.register_models(id).await?;
                    self.workspace
                        .request(json!({"method":"models_refresh"}))
                        .await
                }
                _ => Err(fail("host_control", "Unknown Host operation")),
            }
        })
    }
    fn extensions(&self) -> ControlFuture<'_> {
        Box::pin(self.extensions.call("/extensions",None))
    }
    fn open_extension(&self, input: Value) -> ControlFuture<'_> {
        Box::pin(self.extensions.call("/extensions/open",Some(input)))
    }
    fn close_extension(&self, input: Value) -> ControlFuture<'_> {
        Box::pin(self.extensions.call("/extensions/close",Some(input)))
    }
    fn extension_operation(&self, input: Value) -> ControlFuture<'_> {
        Box::pin(self.extensions.call("/extensions/request",Some(input)))
    }
    fn extension_catalog(&self) -> ControlFuture<'_> { Box::pin(self.extensions.call("/extensions/catalog",None)) }
    fn extension_installation(&self,input: Value,install: bool) -> ControlFuture<'_> {
        Box::pin(self.extensions.call(if install{"/extensions/install"}else{"/extensions/uninstall"},Some(input)))
    }
}
