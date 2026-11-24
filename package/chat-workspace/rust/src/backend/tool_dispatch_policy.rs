//! Resident Chat-local policy. The shared permission owner holds the actual
//! Native repository lease until the Send owner explicitly releases it.
use super::{
    repository_permission_owner::{AccessChoice, AccessLease, RepositoryPermissionOwner},
    repository_store::{RepositoryStore, read_workspace_repository_config},
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireText, WireValue as W},
};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex as SyncMutex},
};
use tokio::sync::Mutex;

type R<T> = Result<T, WireHhError>;
fn fault(op: &str, message: impl Into<String>) -> WireHhError {
    HhError::new("chat_workspace", op, "configuration_error", message).into()
}
fn invalid(message: impl Into<String>) -> WireHhError {
    fault("tool_policy", message)
}
fn io_error(path: &Path, e: &std::io::Error) -> WireHhError {
    let mut error: WireHhError = HhError::from_std_error("chat_workspace", "tool_policy", e).into();
    error
        .data
        .push(serde_json::json!({"api":"filesystem","path":path}).into());
    error
}
fn parse_error(path: &Path, api: &str, e: &(dyn std::error::Error + 'static)) -> WireHhError {
    let mut error: WireHhError = HhError::from_std_error("chat_workspace", "tool_policy", e).into();
    error
        .data
        .push(serde_json::json!({"api":api,"path":path}).into());
    error
}
fn absolute(path: &Path) -> R<PathBuf> {
    let path = std::path::absolute(path).map_err(|e| io_error(path, &e))?;
    let mut out = PathBuf::new();
    for c in path.components() {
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
    Ok(out)
}
fn same_root(a: &Path, b: &Path) -> R<bool> {
    let (a, b) = (absolute(a)?, absolute(b)?);
    #[cfg(windows)]
    {
        Ok(a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase())
    }
    #[cfg(not(windows))]
    {
        Ok(a == b)
    }
}
fn read_text(path: &Path) -> R<String> {
    fs::read(path)
        .map(|v| String::from_utf8_lossy(&v).into_owned())
        .map_err(|e| io_error(path, &e))
}
fn st(s: impl Into<WireText>) -> W {
    W::String(s.into())
}
fn object<const N: usize>(fields: [(&str, W); N]) -> W {
    W::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn trim_js(s: &str) -> &str {
    s.trim_matches(|c| matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'))
}
#[derive(Clone, Debug)]
pub struct LocalToolRoute {
    pub endpoint: String,
    pub address: String,
}
#[derive(Clone, Debug)]
pub struct ToolPolicyOptions {
    pub workspace_config_path: PathBuf,
    pub runtime_config_path: PathBuf,
    pub native_executable: PathBuf,
    pub mcp: Option<LocalToolRoute>,
    pub terminal_delta: Option<LocalToolRoute>,
}
struct Catalog {
    choices: Vec<AccessChoice>,
    definitions: W,
    groups: W,
    timeout: W,
}
fn definitions(runtime: &Path, entry: Option<&toml::Value>, label: &str) -> R<Vec<W>> {
    let catalog = entry
        .and_then(toml::Value::as_table)
        .ok_or_else(|| invalid("Missing tool catalog object"))?;
    let path = catalog
        .get("path")
        .and_then(toml::Value::as_str)
        .filter(|p| !trim_js(p).is_empty())
        .ok_or_else(|| invalid(format!("Missing native tool catalog path at {label}")))?;
    let path = absolute(&runtime.parent().expect("absolute runtime path").join(path))?;
    let raw = read_text(&path)?;
    let value = W::parse_js(&raw).map_err(|e| parse_error(&path, "JSON.parse", &e))?;
    let entries = value
        .as_array()
        .filter(|entries| {
            entries.iter().all(|item| {
                item.get("type").and_then(W::as_str) == Some("function")
                    && item.get("function").is_some_and(|f| {
                        matches!(f.get("name"), Some(W::String(_)))
                            && f.get("parameters").and_then(W::as_object).is_some()
                    })
            })
        })
        .ok_or_else(|| invalid(format!("Native tool definitions are invalid at {label}")))?;
    Ok(entries.to_vec())
}
fn group_name(s: &str) -> bool {
    let mut bytes = s.bytes();
    bytes.next().is_some_and(|c| c.is_ascii_lowercase())
        && bytes.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
}
fn read_catalog(path: &Path) -> R<Catalog> {
    let doc: toml::Value = read_text(path)?
        .parse()
        .map_err(|e: toml::de::Error| parse_error(path, "parse_toml", &e))?;
    let version = doc
        .get("version")
        .is_some_and(|v| v.as_integer() == Some(2) || v.as_float() == Some(2.0));
    let (Some(runtime), Some(permissions)) = (
        doc.get("runtime").and_then(toml::Value::as_table),
        doc.get("permissions").and_then(toml::Value::as_table),
    ) else {
        return Err(invalid("Chat Workspace requires runtimev2.toml version 2"));
    };
    if !version {
        return Err(invalid("Chat Workspace requires runtimev2.toml version 2"));
    }
    let networks = permissions
        .get("network_access")
        .and_then(toml::Value::as_array)
        .filter(|a| {
            !a.is_empty()
                && a.iter()
                    .all(|v| matches!(v.as_str(), Some("none" | "internet_client")))
        })
        .ok_or_else(|| invalid("Trusted runtime network choices are invalid"))?;
    let choices = networks
        .iter()
        .map(|v| {
            let network = v.as_str().expect("validated network").to_owned();
            AccessChoice {
                id: network.clone(),
                network_access: network,
            }
        })
        .collect();
    let mut all = definitions(
        path,
        runtime.get("tool_definitions"),
        "runtime.tool_definitions",
    )?;
    let mut groups = WireObject::new();
    if let Some(configured) = runtime.get("tool_groups") {
        let configured = configured
            .as_table()
            .ok_or_else(|| invalid("Runtime tool groups must be a table"))?;
        for (name, entry) in configured {
            if !group_name(name) {
                return Err(invalid("Invalid trusted tool group name"));
            }
            let values = definitions(path, Some(entry), &format!("runtime.tool_groups.{name}"))?;
            all.extend(values.iter().cloned());
            groups.insert(name.as_str().into(), W::Array(values));
        }
    }
    let mut names = HashSet::new();
    for v in &all {
        let Some(W::String(name)) = v.get("function").and_then(|f| f.get("name")) else {
            unreachable!("validated definition")
        };
        if !names.insert(name.clone()) {
            return Err(invalid(
                "Duplicate tool names across trusted Workspace catalog",
            ));
        }
    }
    let timeout = runtime
        .get("tool_result_timeout_ms")
        .and_then(|v| v.as_integer().map(|i| i as f64).or_else(|| v.as_float()))
        .filter(|v| v.is_finite() && v.fract() == 0.0 && (*v == -1.0 || *v > 0.0))
        .ok_or_else(|| invalid("Invalid Tool Dispatcher timeout"))?;
    let timeout = if timeout == -1.0 {
        W::from(serde_json::json!(4294967295u64))
    } else {
        W::parse_js(&ryu_js::Buffer::new().format_finite(timeout)).expect("finite number")
    };
    Ok(Catalog {
        choices,
        definitions: W::Array(all),
        groups: W::Object(groups),
        timeout,
    })
}

struct Slot {
    send_id: String,
    // The mutex is the acquisition/release fence. A waiting read obtains
    // the exact slot once; it never opens or polls a second Native lease.
    lease: Arc<Mutex<Option<AccessLease>>>,
    release_result: SyncMutex<Option<R<()>>>,
}
struct State {
    slots: HashMap<String, Arc<Slot>>,
    closed: bool,
}
pub struct ToolDispatchPolicyOwner {
    store: Arc<RepositoryStore>,
    permissions: Arc<RepositoryPermissionOwner>,
    runtime_path: PathBuf,
    options: ToolPolicyOptions,
    catalog: Catalog,
    state: SyncMutex<State>,
    readiness: std::sync::OnceLock<Arc<dyn Fn() -> R<()> + Send + Sync>>,
}
/// A resolved policy and its exact Send reservation. Releasing a stale
/// reservation cannot affect a newer Send for the same conversation.
pub struct ResolvedToolPolicy {
    pub policy: W,
    owner: Arc<ToolDispatchPolicyOwner>,
    conversation_id: String,
    slot: Arc<Slot>,
}
impl ResolvedToolPolicy {
    pub fn send_id(&self) -> &str {
        &self.slot.send_id
    }
    pub async fn release(&self) -> R<()> {
        let mut lease = self.slot.lease.clone().lock_owned().await;
        if lease.is_none() {
            return self
                .slot
                .release_result
                .lock()
                .expect("policy release receipt")
                .clone()
                .unwrap_or(Ok(()));
        }
        let owner = self.owner.clone();
        let conversation_id = self.conversation_id.clone();
        let slot = self.slot.clone();
        // Once release is admitted, dropping its caller must not interrupt
        // Native close or expose a half-released handle to a subsequent read.
        tokio::spawn(async move {
            let result = lease.as_mut().expect("admitted lease").close().await;
            *slot.release_result.lock().expect("policy release receipt") = Some(result.clone());
            *lease = None;
            owner.remove_slot(&conversation_id, &slot);
            result
        })
        .await
        .map_err(|e| {
            WireHhError::from(HhError::from_std_error("chat_workspace", "tool_policy", &e))
        })?
    }
}
// Drop on failed or cancelled acquisition wakes waiters through the slot
// mutex and removes just that reservation. Native handle cleanup remains
// the permission owner's responsibility; no second lease is fabricated.
struct Acquisition<'a> {
    owner: &'a ToolDispatchPolicyOwner,
    id: &'a str,
    slot: Arc<Slot>,
    retained: bool,
}
impl Drop for Acquisition<'_> {
    fn drop(&mut self) {
        if !self.retained {
            self.owner.remove_slot(self.id, &self.slot);
        }
    }
}
impl ToolDispatchPolicyOwner {
    pub fn new(
        options: ToolPolicyOptions,
        store: Arc<RepositoryStore>,
        permissions: Arc<RepositoryPermissionOwner>,
    ) -> R<Arc<Self>> {
        if !options.native_executable.is_absolute() {
            return Err(invalid(
                "Chat Workspace needs its explicitly installed native executable",
            ));
        }
        let config = read_workspace_repository_config(&options.workspace_config_path)?;
        Self::new_with_workspace_root(options, &config.workspace_root, store, permissions)
    }
    /// The service may supply its already verified local-config workspace
    /// override; it must still be the same bootstrapped repository owner.
    pub fn new_with_workspace_root(
        options: ToolPolicyOptions,
        verified_workspace_root: &Path,
        store: Arc<RepositoryStore>,
        permissions: Arc<RepositoryPermissionOwner>,
    ) -> R<Arc<Self>> {
        if !options.native_executable.is_absolute() {
            return Err(invalid(
                "Chat Workspace needs its explicitly installed native executable",
            ));
        }
        if !same_root(verified_workspace_root, &store.workspace_root)? {
            return Err(invalid(
                "Workspace tool policy must use the bootstrapped repository owner",
            ));
        }
        let runtime_path = absolute(&options.runtime_config_path)?;
        let catalog = read_catalog(&runtime_path)?;
        Ok(Arc::new(Self {
            store,
            permissions,
            runtime_path,
            options,
            catalog,
            state: SyncMutex::new(State {
                slots: HashMap::new(),
                closed: false,
            }),
            readiness: std::sync::OnceLock::new(),
        }))
    }
    pub(super) fn bind_transport_readiness(
        &self,
        check: Arc<dyn Fn() -> R<()> + Send + Sync>,
    ) -> R<()> {
        self.readiness
            .set(check)
            .map_err(|_| invalid("Native transport readiness is already bound"))
    }
    fn check_transport(&self) -> R<()> {
        if self.options.mcp.is_some() || self.options.terminal_delta.is_some() {
            self.readiness
                .get()
                .ok_or_else(|| invalid("Native route registration is not verified"))?(
            )?;
        }
        Ok(())
    }
    fn remove_slot(&self, id: &str, slot: &Arc<Slot>) {
        let mut state = self.state.lock().expect("tool policy state");
        if state.slots.get(id).is_some_and(|s| Arc::ptr_eq(s, slot)) {
            state.slots.remove(id);
        }
    }
    pub async fn read_active_repository(&self, conversation_id: &str, operation: &str) -> R<W> {
        let slot = {
            self.state
                .lock()
                .expect("tool policy state")
                .slots
                .get(conversation_id)
                .cloned()
        };
        let Some(slot) = slot else {
            return Ok(object([("active", W::Bool(false))]));
        };
        self.read_slot(conversation_id, operation, slot).await
    }
    async fn read_slot(&self, conversation_id: &str, operation: &str, slot: Arc<Slot>) -> R<W> {
        let lease = slot.lease.lock().await;
        if lease.is_none() {
            return Ok(object([("active", W::Bool(false))]));
        }
        if !matches!(
            operation,
            "readAccess"
                | "readFilesystemMode"
                | "readHostLoopback"
                | "readReadOnlyFolders"
                | "inspectReadOnlyFolders"
        ) {
            return Err(fault(
                "tool_policy_read",
                "Unsupported live repository read",
            ));
        }
        let link = self.store.permission_link(conversation_id).await?;
        let (link, exe) = (&link.link, &link.executable);
        let value = match operation {
            "readAccess" => self
                .permissions
                .read_access(link, exe, &self.catalog.choices)
                .await?
                .to_wire(),
            "readFilesystemMode" => st(self.permissions.read_filesystem_mode(link, exe).await?),
            "readHostLoopback" => W::Bool(self.permissions.read_host_loopback(link, exe).await?),
            "readReadOnlyFolders" => W::Array(
                self.permissions
                    .read_read_only_folders(link, exe)
                    .await?
                    .into_iter()
                    .map(st)
                    .collect(),
            ),
            "inspectReadOnlyFolders" => self
                .permissions
                .inspect_read_only_folders(link, exe)
                .await?
                .to_wire(),
            _ => {
                return Err(fault(
                    "tool_policy_read",
                    "Unsupported live repository read",
                ));
            }
        };
        Ok(object([("active", W::Bool(true)), ("value", value)]))
    }
    /// Read the exact Send reservation, not just conversation ownership.
    pub async fn read_send_repository(
        &self,
        conversation_id: &str,
        send_id: &str,
        operation: &str,
    ) -> R<W> {
        let slot = self
            .state
            .lock()
            .expect("tool policy state")
            .slots
            .get(conversation_id)
            .filter(|slot| slot.send_id == send_id)
            .cloned();
        let Some(slot) = slot else {
            return Ok(object([("active", W::Bool(false))]));
        };
        self.read_slot(conversation_id, operation, slot).await
    }
    pub async fn resolve_policy(
        self: &Arc<Self>,
        conversation_id: &str,
        send_id: &str,
    ) -> R<ResolvedToolPolicy> {
        self.check_transport()?;
        let slot = Arc::new(Slot {
            send_id: send_id.to_owned(),
            lease: Arc::new(Mutex::new(None)),
            release_result: SyncMutex::new(None),
        });
        let mut lease = slot
            .lease
            .clone()
            .try_lock_owned()
            .expect("new slot is unlocked");
        {
            let mut state = self.state.lock().expect("tool policy state");
            if state.closed {
                return Err(invalid("Workspace tool policy is closed"));
            }
            if state.slots.contains_key(conversation_id) {
                return Err(invalid(
                    "The conversation already owns or is acquiring a native repository lease",
                ));
            }
            state.slots.insert(conversation_id.to_owned(), slot.clone());
        }
        let mut reservation = Acquisition {
            owner: self,
            id: conversation_id,
            slot: slot.clone(),
            retained: false,
        };
        if self.store.get(conversation_id)?.is_none() {
            return Err(invalid(
                "Chat Workspace has no repository for this conversation",
            ));
        }
        // One store admission covers all reads and actual Native acquisition;
        // no metadata unlink can race between these steps.
        let link = self.store.permission_link(conversation_id).await?;
        let (repo, exe) = (&link.link, &link.executable);
        let selected = self
            .permissions
            .read_access(repo, exe, &self.catalog.choices)
            .await?;
        let mode = self.permissions.read_filesystem_mode(repo, exe).await?;
        let loopback = self.permissions.read_host_loopback(repo, exe).await?;
        let folders = self.permissions.read_read_only_folders(repo, exe).await?;
        let mut actual = self
            .permissions
            .acquire_access(repo, exe, &selected, loopback)
            .await?;
        if let Err(mut error) = self.check_transport() {
            if let Err(cleanup) = actual.close().await {
                error.causes.push(cleanup);
            }
            return Err(error);
        }
        let route = |r: &Option<LocalToolRoute>, endpoint: bool| -> W {
            st(r.as_ref()
                .map(|r| {
                    if endpoint {
                        r.endpoint.as_str()
                    } else {
                        r.address.as_str()
                    }
                })
                .unwrap_or(""))
        };
        let policy = object([
            (
                "workspace_path",
                st(repo.repository_path.to_string_lossy().into_owned()),
            ),
            (
                "runtime_path",
                st(self.runtime_path.to_string_lossy().into_owned()),
            ),
            ("network_access", st(actual.network_access.clone())),
            ("host_loopback", W::Bool(actual.host_loopback)),
            ("workspace_read_only", W::Bool(mode == "workspace_ro_ask")),
            ("workspace_mode", st(mode)),
            ("write_paths", W::Array(vec![])),
            (
                "filesystem_permissions",
                W::Array(
                    folders
                        .into_iter()
                        .map(|p| object([("path", st(p)), ("access", st("read_only"))]))
                        .collect(),
                ),
            ),
            ("tool_definitions", self.catalog.definitions.clone()),
            ("tool_groups", self.catalog.groups.clone()),
            ("tool_result_timeout_ms", self.catalog.timeout.clone()),
            ("terminal_owner_id", st(conversation_id)),
            ("conversation_id", st(conversation_id)),
            (
                "terminal_delta_endpoint",
                route(&self.options.terminal_delta, true),
            ),
            (
                "terminal_delta_address",
                route(&self.options.terminal_delta, false),
            ),
            ("mcp_endpoint", route(&self.options.mcp, true)),
            ("mcp_address", route(&self.options.mcp, false)),
        ]);
        *lease = Some(actual);
        reservation.retained = true;
        drop(lease);
        Ok(ResolvedToolPolicy {
            policy,
            owner: self.clone(),
            conversation_id: conversation_id.to_owned(),
            slot,
        })
    }
    pub async fn close(&self) -> R<()> {
        let mut state = self.state.lock().expect("tool policy state");
        if !state.slots.is_empty() {
            return Err(invalid(
                "Cannot close Workspace repository with live dispatchers",
            ));
        }
        state.closed = true;
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!("hh-policy-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&p).unwrap();
            fs::write(
                p.join("base.json"),
                r#"[{"type":"function","function":{"name":"base","parameters":{}}}]"#,
            )
            .unwrap();
            fs::write(
                p.join("group.json"),
                r#"[{"type":"function","function":{"name":"group","parameters":{}}}]"#,
            )
            .unwrap();
            Self(p)
        }
        fn runtime(&self, extra: &str) -> PathBuf {
            let p = self.0.join("runtimev2.toml");
            fs::write(&p,format!("version=2\n[permissions]\nnetwork_access=['internet_client','none']\n[runtime]\ntool_result_timeout_ms=-1\ntool_definitions={{path='base.json'}}\n{extra}")).unwrap();
            p
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn catalog_snapshots_order_and_timeout() {
        let f = Fixture::new();
        let p = f.runtime("[runtime.tool_groups]\nzeta={path='group.json'}\n");
        let c = read_catalog(&p).unwrap();
        assert_eq!(c.choices[0].network_access, "internet_client");
        assert_eq!(c.definitions.as_array().unwrap().len(), 2);
        assert_eq!(c.timeout, W::from(serde_json::json!(4294967295u64)));
        fs::write(f.0.join("group.json"), "[]").unwrap();
        assert_eq!(c.groups.get("zeta").unwrap().as_array().unwrap().len(), 1);
    }
    #[test]
    fn catalog_rejects_duplicate_names_and_invalid_groups() {
        let f = Fixture::new();
        let p = f.runtime("[runtime.tool_groups]\nzeta={path='base.json'}\n");
        assert_eq!(
            read_catalog(&p).err().unwrap().message,
            "Duplicate tool names across trusted Workspace catalog"
        );
        let p = f.runtime("[runtime.tool_groups]\nZeta={path='group.json'}\n");
        assert_eq!(
            read_catalog(&p).err().unwrap().message,
            "Invalid trusted tool group name"
        );
    }
    #[tokio::test]
    async fn failed_acquisition_releases_fence_and_close_refuses_active_reservation() {
        let f = Fixture::new();
        let runtime = f.runtime("");
        let root = f.0.join("workspace");
        let exe = f.0.join("fixture.exe");
        let permissions = Arc::new(RepositoryPermissionOwner::new(true));
        let store = RepositoryStore::open(&root, &exe, permissions.clone()).unwrap();
        let owner = ToolDispatchPolicyOwner::new_with_workspace_root(
            ToolPolicyOptions {
                workspace_config_path: f.0.join("unused.toml"),
                runtime_config_path: runtime,
                native_executable: exe,
                mcp: None,
                terminal_delta: None,
            },
            &root,
            store.clone(),
            permissions,
        )
        .unwrap();
        let slot = Arc::new(Slot {
            send_id: "old".into(),
            lease: Arc::new(Mutex::new(None)),
            release_result: SyncMutex::new(None),
        });
        let gate = slot.lease.clone().try_lock_owned().unwrap();
        owner
            .state
            .lock()
            .unwrap()
            .slots
            .insert("chat".into(), slot.clone());
        assert!(owner.close().await.is_err());
        assert_eq!(
            owner
                .resolve_policy("chat", "new")
                .await
                .err()
                .unwrap()
                .message,
            "The conversation already owns or is acquiring a native repository lease"
        );
        let (started, started_rx) = tokio::sync::oneshot::channel();
        let read_owner = owner.clone();
        let waiting = tokio::spawn(async move {
            let _ = started.send(());
            read_owner
                .read_active_repository("chat", "readAccess")
                .await
        });
        started_rx.await.unwrap();
        assert!(!waiting.is_finished());
        owner.remove_slot("chat", &slot);
        drop(gate);
        assert_eq!(
            waiting.await.unwrap().unwrap(),
            object([("active", W::Bool(false))])
        );
        assert_eq!(
            owner
                .resolve_policy("chat", "new")
                .await
                .err()
                .unwrap()
                .message,
            "Chat Workspace has no repository for this conversation"
        );
        assert_eq!(
            owner
                .read_active_repository("chat", "readAccess")
                .await
                .unwrap(),
            object([("active", W::Bool(false))])
        );
        owner.close().await.unwrap();
        store.close().await.unwrap();
    }
}
