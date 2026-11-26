use crate::{
    catalog::{Catalog, Spec},
    error::{HostResult, fault},
    execution::PluginWorker,
    residents::Residents,
    workspace::Workspace,
};
use serde_json::{Value, json};

pub async fn register(
    spec: &Spec,
    staged: Option<&PluginWorker>,
    residents: &Residents,
    workspace: &Workspace,
) -> HostResult<()> {
    if spec.capability != "models.register"
        || !spec
            .requested_apis
            .iter()
            .any(|s| s == "chat_workspace.models.register")
    {
        return Err(fault(
            "extension_models",
            "Extension does not own the models.register API",
            vec![],
        ));
    }
    let worker = match staged {
        Some(worker) => worker.clone(),
        None => residents.resolve(spec).await?,
    };
    // Loader Result is distinct from the extension's provider Result.
    // Baseline rejects a malformed or failed nested provider envelope.
    let value = worker.invoke("extension_models", json!({})).await?;
    let models = value
        .get("value")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= 32);
    if value.get("error") != Some(&Value::Null) || models.is_none() {
        return Err(fault(
            "extension_models",
            "Provider returned an invalid model array",
            vec![],
        ));
    }
    workspace.request(json!({"method":"models_register","extensionId":spec.id,"prefixes":spec.model_prefixes,"models":models.unwrap()})).await?;
    Ok(())
}
pub async fn unregister(spec: &Spec, workspace: &Workspace) -> HostResult<()> {
    if spec.capability == "models.register" {
        workspace
            .request(json!({"method":"models_unregister","extensionId":spec.id}))
            .await?;
    }
    Ok(())
}
pub async fn restore(
    catalog: &Catalog,
    residents: &Residents,
    workspace: &Workspace,
) -> HostResult<()> {
    let entries = catalog.list()?;
    let namespaces=entries.iter().filter(|v|v["capability"]=="models.register").map(|v|json!({"extensionId":v["id"],"prefixes":v.get("modelPrefixes").cloned().unwrap_or_else(||json!([]))})).collect::<Vec<_>>();
    workspace
        .request(json!({"method":"models_reserve","namespaces":namespaces}))
        .await?;
    for entry in entries
        .into_iter()
        .filter(|v| v["capability"] == "models.register" && v["installed"] == true)
    {
        let spec: Spec = serde_json::from_value(entry)
            .map_err(|e| fault("extension_models", e.to_string(), vec![]))?;
        register(&spec, None, residents, workspace).await?;
    }
    Ok(())
}
