//! Resident and staged extension lifetimes are owned exclusively by Rust.
use crate::{
    catalog::Spec,
    error::{HhError, HostResult, combined, fault, system},
    execution::{ExecutionConfig, PluginWorker},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

struct Resident {
    worker: PluginWorker,
    staged_paths: Vec<PathBuf>,
}
#[derive(Default)]
struct Slot {
    live: Mutex<Option<Resident>>,
    staged: Mutex<Option<Resident>>,
}
pub struct Residents {
    config: ExecutionConfig,
    slots: Mutex<HashMap<String, Arc<Slot>>>,
    closed: RwLock<bool>,
}

fn problem(operation: &str, message: &str, id: &str) -> HhError {
    fault(operation, message, vec![json!({"extensionId":id})])
}
pub fn provides(manifest: &Value, id: &str, capability: &str) -> bool {
    manifest.get("id").and_then(Value::as_str) == Some(id)
        && manifest
            .pointer("/capabilities/provides")
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items
                    .iter()
                    .any(|item| item.get("capability").and_then(Value::as_str) == Some(capability))
            })
}
pub fn has_api(manifest: &Value, name: &str) -> bool {
    manifest
        .get("apis")
        .and_then(Value::as_array)
        .is_some_and(|items| {
            items
                .iter()
                .any(|api| api.get("name").and_then(Value::as_str) == Some(name))
        })
}
pub async fn package_directory(root: &Path, name: &str, operation: &str) -> HostResult<PathBuf> {
    if name.is_empty()
        || !name.bytes().next().is_some_and(|b| b.is_ascii_lowercase())
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    {
        return Err(problem(
            operation,
            "Invalid extension package directory",
            name,
        ));
    }
    let plugins = tokio::fs::canonicalize(root.join("plugins"))
        .await
        .map_err(|e| system(operation, e, Value::Null))?;
    let path = tokio::fs::canonicalize(plugins.join(name))
        .await
        .map_err(|e| system(operation, e, json!({"directory":name})))?;
    if path == plugins || !path.starts_with(&plugins) {
        return Err(problem(
            operation,
            "Extension package escapes plugins directory",
            name,
        ));
    }
    Ok(path)
}
pub async fn package_file(
    directory: &Path,
    relative: &Path,
    operation: &str,
) -> HostResult<PathBuf> {
    if relative.is_absolute()
        || relative.components().any(|part| {
            matches!(
                part,
                std::path::Component::ParentDir
                    | std::path::Component::Prefix(_)
                    | std::path::Component::RootDir
            )
        })
    {
        return Err(fault(
            operation,
            "Extension file escapes its package",
            vec![],
        ));
    }
    let file = tokio::fs::canonicalize(directory.join(relative))
        .await
        .map_err(|e| system(operation, e, json!({"path":relative})))?;
    if file == directory || !file.starts_with(directory) {
        return Err(fault(
            operation,
            "Extension file escapes its package",
            vec![],
        ));
    }
    Ok(file)
}
async fn read_manifest(path: &Path) -> HostResult<Value> {
    let bytes = tokio::fs::read(path)
        .await
        .map_err(|e| system("extension_resolve", e, json!({"path":path})))?;
    serde_json::from_slice(&bytes).map_err(|e| {
        fault(
            "extension_resolve",
            e.to_string(),
            vec![json!({"path":path})],
        )
    })
}
async fn remove_paths(paths: &[PathBuf]) -> HostResult<()> {
    let mut failures = Vec::new();
    for path in paths {
        if let Err(e) = tokio::fs::remove_file(path).await {
            if e.kind() != std::io::ErrorKind::NotFound {
                failures.push(system("extension_cleanup", e, json!({"path":path})));
            }
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(combined(
            "extension_cleanup",
            "Extension staging cleanup failed",
            failures,
        ))
    }
}
async fn dispose(resident: Resident) -> HostResult<()> {
    let close = resident.worker.close().await;
    let cleanup = remove_paths(&resident.staged_paths).await;
    match (close, cleanup) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(e), Ok(())) | (Ok(()), Err(e)) => Err(e),
        (Err(a), Err(b)) => Err(combined(
            "extension_cleanup",
            "Extension close and cleanup failed",
            vec![a, b],
        )),
    }
}
impl Residents {
    pub fn new(config: ExecutionConfig) -> Self {
        Self {
            config,
            slots: Mutex::new(HashMap::new()),
            closed: RwLock::new(false),
        }
    }
    async fn slot(&self, id: &str) -> Arc<Slot> {
        self.slots
            .lock()
            .await
            .entry(id.into())
            .or_default()
            .clone()
    }
    async fn load(&self, spec: &Spec) -> HostResult<Resident> {
        let directory = package_directory(
            &self.config.root,
            spec.directory.as_deref().unwrap_or(&spec.id),
            "extension_resolve",
        )
        .await?;
        let manifest_path =
            package_file(&directory, Path::new("plugin.json"), "extension_resolve").await?;
        if manifest_path != directory.join("plugin.json") {
            return Err(problem(
                "extension_resolve",
                "Extension manifest is not a package-owned file",
                &spec.id,
            ));
        }
        let mut manifest = read_manifest(&manifest_path).await?;
        if !provides(&manifest, &spec.id, &spec.capability) {
            return Err(fault(
                "extension_resolve",
                "Extension manifest does not provide declared capability",
                vec![json!({"extensionId":spec.id,"capability":spec.capability})],
            ));
        }
        let entry = manifest
            .pointer("/execution/entry")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                problem(
                    "extension_resolve",
                    "Invalid extension manifest entry",
                    &spec.id,
                )
            })?
            .to_owned();
        let actual = package_file(&directory, Path::new(&entry), "extension_resolve").await?;
        let electron = manifest
            .pointer("/execution/runtimes")
            .and_then(Value::as_array)
            .is_some_and(|r| r.iter().any(|v| v.as_str() == Some("electron")));
        let mut staged_paths = Vec::new();
        let (path, ordering) = match spec.logic_mode.as_str() {
            "process" => {
                if Some(entry.strip_prefix("./").unwrap_or(&entry)) != spec.process_entry.as_deref()
                {
                    return Err(fault(
                        "extension_resolve",
                        "Extension process entry disagrees with manifest",
                        vec![
                            json!({"extensionId":spec.id,"declared":spec.process_entry,"manifest":entry}),
                        ],
                    ));
                }
                (
                    manifest_path,
                    spec.process_order.as_deref().ok_or_else(|| {
                        problem(
                            "extension_resolve",
                            "Extension execution mode is invalid",
                            &spec.id,
                        )
                    })?,
                )
            }
            "embedded" => {
                // Even though Rust cannot evaluate JS in its own address
                // space, preserve staged entry identity and relative imports.
                let suffix = Uuid::new_v4().simple().to_string();
                let stem = actual.file_stem().and_then(|s| s.to_str()).ok_or_else(|| {
                    problem("extension_resolve", "Invalid embedded entry", &spec.id)
                })?;
                let ext = actual.extension().and_then(|s| s.to_str()).ok_or_else(|| {
                    problem("extension_resolve", "Invalid embedded entry", &spec.id)
                })?;
                let staged_entry = actual.with_file_name(format!("{stem}.hh-agent-{suffix}.{ext}"));
                let staged_manifest = directory.join(format!(".hh-agent-{suffix}.json"));
                let relative = staged_entry
                    .strip_prefix(&directory)
                    .map_err(|_| {
                        problem(
                            "extension_resolve",
                            "Embedded extension entry escapes its plugin directory",
                            &spec.id,
                        )
                    })?
                    .to_string_lossy()
                    .replace('\\', "/");
                manifest["execution"]["entry"] = json!(relative);
                let result = async {
                    tokio::fs::copy(&actual, &staged_entry)
                        .await
                        .map_err(|e| system("extension_resolve", e, json!({"path":actual})))?;
                    staged_paths.push(staged_entry.clone());
                    use tokio::io::AsyncWriteExt;
                    let mut out = tokio::fs::OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .open(&staged_manifest)
                        .await
                        .map_err(|e| {
                            system("extension_resolve", e, json!({"path":staged_manifest}))
                        })?;
                    staged_paths.push(staged_manifest.clone());
                    out.write_all(
                        &serde_json::to_vec(&manifest).expect("JSON value serialization"),
                    )
                    .await
                    .map_err(|e| system("extension_resolve", e, json!({"path":staged_manifest})))?;
                    Ok::<(), HhError>(())
                }
                .await;
                if let Err(e) = result {
                    let _ = remove_paths(&staged_paths).await;
                    return Err(e);
                }
                (staged_manifest, "parallel")
            }
            _ => {
                return Err(problem(
                    "extension_resolve",
                    "Extension execution mode is invalid",
                    &spec.id,
                ));
            }
        };
        let worker = match PluginWorker::start_with_policy(
            &self.config,
            &path,
            ordering,
            electron,
            spec.logic_mode == "process",
        )
        .await
        {
            Ok(worker) => worker,
            Err(e) => {
                let cleanup = remove_paths(&staged_paths).await;
                return match cleanup {
                    Ok(()) => Err(e),
                    Err(c) => Err(combined(
                        "extension_resolve",
                        "Extension startup and cleanup failed",
                        vec![e, c],
                    )),
                };
            }
        };
        let resident = Resident {
            worker,
            staged_paths,
        };
        if !provides(&resident.worker.manifest, &spec.id, &spec.capability) {
            let e = problem(
                "extension_resolve",
                "Extension provider ID mismatch",
                &spec.id,
            );
            let _ = dispose(resident).await;
            return Err(e);
        }
        Ok(resident)
    }
    pub async fn resolve(&self, spec: &Spec) -> HostResult<PluginWorker> {
        let closed = self.closed.read().await;
        if *closed {
            return Err(problem(
                "extension_resolve",
                "Extension runtime is closed",
                &spec.id,
            ));
        }
        let slot = self.slot(&spec.id).await;
        let mut live = slot.live.lock().await;
        if let Some(resident) = live.as_ref() {
            if !resident.worker.is_closed() {
                return Ok(resident.worker.clone());
            }
        }
        if let Some(dead) = live.take() {
            dispose(dead).await?;
        }
        let resident = self.load(spec).await?;
        let worker = resident.worker.clone();
        *live = Some(resident);
        Ok(worker)
    }
    pub async fn release(&self, id: &str) -> HostResult<()> {
        let slot = self.slot(id).await;
        let mut live = slot.live.lock().await;
        if let Some(resident) = live.take() {
            dispose(resident).await?;
        }
        Ok(())
    }
    pub async fn stage(&self, spec: &Spec) -> HostResult<PluginWorker> {
        let closed = self.closed.read().await;
        if *closed {
            return Err(problem(
                "extension_stage",
                "Extension runtime is closed",
                &spec.id,
            ));
        }
        let slot = self.slot(&spec.id).await;
        let mut staged = slot.staged.lock().await;
        if staged.is_some() {
            return Err(fault(
                "extension_stage",
                "Extension replacement is already staged",
                vec![json!({"id":spec.id})],
            ));
        }
        let resident = self.load(spec).await?;
        let worker = resident.worker.clone();
        *staged = Some(resident);
        Ok(worker)
    }
    pub async fn discard(&self, id: &str) -> HostResult<()> {
        let slot = self.slot(id).await;
        let mut staged = slot.staged.lock().await;
        if let Some(resident) = staged.take() {
            dispose(resident).await?;
        }
        Ok(())
    }
    pub async fn promote(&self, id: &str) -> HostResult<()> {
        let closed = self.closed.read().await;
        if *closed {
            return Err(problem(
                "extension_stage",
                "Extension runtime is closed",
                id,
            ));
        }
        let slot = self.slot(id).await;
        let mut staged = slot.staged.lock().await;
        if staged.is_none() {
            return Err(fault(
                "extension_stage",
                "No validated extension replacement exists",
                vec![json!({"id":id})],
            ));
        }
        let mut live = slot.live.lock().await;
        if let Some(resident) = live.take() {
            dispose(resident).await?;
        }
        *live = staged.take();
        Ok(())
    }
    pub async fn shutdown(&self) -> HostResult<()> {
        let mut closed = self.closed.write().await;
        *closed = true;
        let slots = self
            .slots
            .lock()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        let mut failures = Vec::new();
        for slot in slots {
            for state in [&slot.staged, &slot.live] {
                if let Some(resident) = state.lock().await.take() {
                    if let Err(e) = dispose(resident).await {
                        failures.push(e);
                    }
                }
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(combined(
                "extension_shutdown",
                "Extension cleanup failed",
                failures,
            ))
        }
    }
}
