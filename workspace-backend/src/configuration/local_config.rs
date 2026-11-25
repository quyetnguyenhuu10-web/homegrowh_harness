//! Chat-local installation configuration. Explicit one-shot filesystem operations only.
use crate::dependencies::{error_contract::HhError, json_wire::WireValue};
use serde_json::json;
use std::{
    collections::BTreeMap,
    fs,
    path::{Component, Path, PathBuf},
};

pub type Environment = BTreeMap<String, String>;
type ConfigResult<T> = Result<T, HhError>;
const SOURCE: &str = "chat_workspace";
const OP: &str = "chat_local_config";

#[derive(Debug, Clone, PartialEq)]
pub struct ChatLocalConfig {
    pub app_root: PathBuf,
    pub renderer_assets: PathBuf,
    pub workspace_config_path: PathBuf,
    pub workspace_root: PathBuf,
    pub runtime_path: PathBuf,
    pub native_executable: PathBuf,
    pub protocol_path: PathBuf,
    pub mcp_config_path: PathBuf,
    pub protocols: WireValue,
    pub initial_repository_path: Option<PathBuf>,
    pub initial_conversation_id: String,
}

fn fault(message: impl Into<String>) -> HhError {
    HhError::new(SOURCE, OP, "configuration_error", message)
}
fn path_fault(message: impl Into<String>, key: &str, path: &Path) -> HhError {
    let mut e = fault(message);
    e.data.push(json!({ (key): path }));
    e
}
fn io_failure(api: &str, path: &Path, cause: &std::io::Error) -> HhError {
    let mut e = HhError::from_std_error(SOURCE, OP, cause);
    e.data.push(json!({"api":api, "path":path}));
    e
}
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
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
fn local_path(value: &str, label: &str) -> ConfigResult<PathBuf> {
    let path = Path::new(value);
    if value.is_empty() || value.contains('\0') || !path.is_absolute() {
        return Err(fault(format!("Expected an absolute local {label}")));
    }
    Ok(normalize(path))
}
fn resolve_from(directory: &Path, value: &str, label: &str) -> ConfigResult<PathBuf> {
    if value.contains('\0') {
        return Err(fault(format!("Invalid local {label}")));
    }
    let joined = directory.join(value);
    if !joined.is_absolute() {
        return Err(fault(format!("Expected an absolute local {label}")));
    }
    Ok(normalize(&joined))
}
fn config_file(path: PathBuf, label: &str) -> ConfigResult<PathBuf> {
    let info =
        fs::symlink_metadata(&path).map_err(|e| io_failure("symlink_metadata", &path, &e))?;
    if !info.is_file() || info.file_type().is_symlink() {
        return Err(path_fault(
            format!("Chat {label} must be a regular local file"),
            "path",
            &path,
        ));
    }
    Ok(path)
}
fn read_text(path: &Path) -> ConfigResult<String> {
    // Node readFile(..., "utf8") replaces malformed byte sequences.
    fs::read(path)
        .map(|v| String::from_utf8_lossy(&v).into_owned())
        .map_err(|e| io_failure("read", path, &e))
}
fn read_toml(path: &Path) -> ConfigResult<toml::Value> {
    read_text(path)?.parse().map_err(|e: toml::de::Error| {
        let mut outer = path_fault("Invalid Chat-local TOML configuration", "path", path);
        outer
            .causes
            .push(HhError::from_std_error(SOURCE, "parse_toml", &e));
        outer
    })
}
fn override_path(
    env: &Environment,
    key: &str,
    default: PathBuf,
    label: &str,
) -> ConfigResult<PathBuf> {
    match env.get(key) {
        Some(value) => local_path(value, label),
        None => Ok(default),
    }
}
pub fn discover_chat_app_root(_entrypoint: &str, env: &Environment) -> ConfigResult<PathBuf> {
    if let Some(root) = env.get("HH_CHAT_APP_ROOT") {
        return local_path(root, "application root");
    }
    Err(fault(
        "Chat requires an explicit HH_CHAT_APP_ROOT installation path",
    ))
}
/// Synchronous owner operation; startup caller dispatches blocking I/O before listener admission.
pub fn resolve_chat_local_config(
    entrypoint: &str,
    env: &Environment,
) -> ConfigResult<ChatLocalConfig> {
    let app_root = discover_chat_app_root(entrypoint, env)?;
    // Optional UI delivery is a separate artifact, not a source dependency.
    let renderer_assets = override_path(
        env,
        "HH_CHAT_RENDERER_ASSETS",
        app_root.join("plugins").join("chat-workspace").join("dist").join("desktop"),
        "renderer asset directory",
    )?;
    let configs = app_root.join("configs");
    let workspace_config_path = config_file(
        configs.join("chat-workspace.toml"),
        "workspace configuration",
    )?;
    let config = read_toml(&workspace_config_path)?;
    let config_dir = workspace_config_path
        .parent()
        .expect("absolute config path");
    let storage = config
        .get("storage")
        .and_then(|s| s.get("workspace_db_directory"))
        .and_then(toml::Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| fault("Chat configuration lacks storage.workspace_db_directory"))?;
    let workspace_root = match env.get("HH_CHAT_WORKSPACE_ROOT") {
        Some(v) => local_path(v, "Workspace metadata root")?,
        None => resolve_from(config_dir, storage, "Workspace metadata root")?,
    };
    let runtime_path = config_file(
        override_path(
            env,
            "HH_CHAT_RUNTIME_PATH",
            configs.join("runtimev2.toml"),
            "runtime configuration",
        )?,
        "runtime configuration",
    )?;
    let runtime = read_toml(&runtime_path)?;
    let version_ok = runtime
        .get("version")
        .is_some_and(|v| v.as_integer() == Some(2) || v.as_float() == Some(2.0));
    let executable = runtime
        .get("runtime")
        .and_then(|v| v.get("tool_runtime_executable"))
        .and_then(toml::Value::as_table);
    let executable = executable.filter(|_| version_ok).ok_or_else(|| {
        fault("Chat runtimev2 configuration has no local tool runtime executable")
    })?;
    let native_path = executable
        .get("path")
        .and_then(toml::Value::as_str)
        .filter(|s| !s.trim().is_empty() && !s.contains('\0'))
        .ok_or_else(|| fault("Chat runtime has an invalid tool executable locator"))?;
    let native = match env.get("HH_CHAT_NATIVE_EXECUTABLE") {
        Some(v) => local_path(v, "native executable")?,
        None => resolve_from(
            runtime_path.parent().expect("absolute runtime path"),
            native_path,
            "native executable",
        )?,
    };
    let native_executable = config_file(native, "native executable")?;
    let protocol_path = config_file(
        override_path(
            env,
            "HH_CHAT_PROTOCOL_PATH",
            configs.join("model_protocol.json"),
            "model protocol configuration",
        )?,
        "model protocol configuration",
    )?;
    let mcp_config_path = override_path(
        env,
        "HH_CHAT_MCP_CONFIG_PATH",
        configs.join("mcp.toml"),
        "MCP configuration",
    )?;
    let protocols = (|| {
        let text = read_text(&protocol_path)?;
        WireValue::parse_js(&text).map_err(|e| HhError::from_std_error(SOURCE, "parse_json", &e))
    })()
    .map_err(|cause| {
        let mut error = path_fault(
            "Invalid Chat-local model protocol JSON",
            "protocolPath",
            &protocol_path,
        );
        error.causes.push(cause);
        error
    })?;
    if protocols
        .get("protocols")
        .and_then(WireValue::as_object)
        .is_none()
    {
        return Err(fault("Chat-local model protocol registry is invalid"));
    }
    let startup = config.get("startup").and_then(toml::Value::as_table);
    let selected = match env.get("HH_CHAT_INITIAL_REPOSITORY") {
        Some(s) => Some(s.as_str()),
        None => startup
            .and_then(|s| s.get("initial_repository_path"))
            .map(|v| {
                v.as_str()
                    .ok_or_else(|| fault("Invalid Chat-local initial repository selection"))
            })
            .transpose()?,
    };
    let initial_repository_path = selected
        .map(|s| {
            if s.trim().is_empty() || s.contains('\0') {
                return Err(fault("Invalid Chat-local initial repository selection"));
            }
            let path = resolve_from(config_dir, s, "initial repository")?;
            let info = fs::symlink_metadata(&path)
                .map_err(|e| io_failure("symlink_metadata", &path, &e))?;
            if !info.is_dir() || info.file_type().is_symlink() {
                return Err(path_fault(
                    "Initial Chat repository must be a real local directory",
                    "initialRepositoryPath",
                    &path,
                ));
            }
            Ok(path)
        })
        .transpose()?;
    let id = match env.get("HH_CHAT_INITIAL_CONVERSATION_ID") {
        Some(s) => s.as_str(),
        None => startup
            .and_then(|s| s.get("initial_conversation_id"))
            .map(|v| {
                v.as_str()
                    .ok_or_else(|| fault("Invalid Chat-local initial conversation identity"))
            })
            .transpose()?
            .unwrap_or("auto"),
    };
    if id.is_empty()
        || id.len() > 160
        || !id.as_bytes()[0].is_ascii_alphanumeric()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(fault("Invalid Chat-local initial conversation identity"));
    }
    fs::create_dir_all(&workspace_root)
        .map_err(|e| io_failure("create_dir_all", &workspace_root, &e))?;
    let info = fs::symlink_metadata(&workspace_root)
        .map_err(|e| io_failure("symlink_metadata", &workspace_root, &e))?;
    if !info.is_dir() || info.file_type().is_symlink() {
        return Err(path_fault(
            "Chat Workspace metadata root must be a real local directory",
            "workspaceRoot",
            &workspace_root,
        ));
    }
    Ok(ChatLocalConfig {
        app_root,
        renderer_assets,
        workspace_config_path,
        workspace_root,
        runtime_path,
        native_executable,
        protocol_path,
        mcp_config_path,
        protocols,
        initial_repository_path,
        initial_conversation_id: id.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "hh-chat-local-config-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(root.join("configs")).unwrap();
            fs::create_dir(root.join("repo")).unwrap();
            fs::write(root.join("configs/chat-workspace.toml"), "[storage]\nworkspace_db_directory = '../metadata'\n[startup]\ninitial_repository_path = '../repo'\n").unwrap();
            fs::write(
                root.join("configs/runtimev2.toml"),
                "version = 2\n[runtime.tool_runtime_executable]\npath = '../native.exe'\n",
            )
            .unwrap();
            fs::write(root.join("native.exe"), b"fixture").unwrap();
            fs::write(
                root.join("configs/model_protocol.json"),
                r#"{"protocols":{}}"#,
            )
            .unwrap();
            Self(root)
        }
        fn entry(&self) -> String {
            self.0.join("bin/service.exe").to_str().unwrap().to_owned()
        }
        fn env(&self) -> Environment {
            Environment::from([("HH_CHAT_APP_ROOT".into(), self.0.to_str().unwrap().into())])
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn provisions_only_explicit_local_storage() {
        let f = Fixture::new();
        let c = resolve_chat_local_config(&f.entry(), &f.env()).unwrap();
        assert_eq!(c.app_root, f.0);
        assert_eq!(c.renderer_assets, f.0.join("plugins/chat-workspace/dist/desktop"));
        assert_eq!(c.workspace_root, f.0.join("metadata"));
        assert!(c.workspace_root.is_dir());
        assert_eq!(c.native_executable, f.0.join("native.exe"));
        assert_eq!(c.initial_repository_path, Some(f.0.join("repo")));
        assert_eq!(c.initial_conversation_id, "auto");
        assert!(!c.mcp_config_path.exists());
    }
    #[test]
    fn does_not_discover_parent_installation_without_explicit_config() {
        let f = Fixture::new();
        let error = resolve_chat_local_config(&f.entry(), &Environment::new()).unwrap_err();
        assert_eq!(error.message, "Chat requires an explicit HH_CHAT_APP_ROOT installation path");
        assert!(!f.0.join("metadata").exists());
    }
    #[test]
    fn renderer_delivery_is_explicit_and_optional() {
        let f = Fixture::new();
        let mut env = f.env();
        let assets = f.0.join("separate-renderer-artifact");
        env.insert("HH_CHAT_RENDERER_ASSETS".into(), assets.to_str().unwrap().into());
        let c = resolve_chat_local_config(&f.entry(), &env).unwrap();
        assert_eq!(c.renderer_assets, assets);
        assert!(!assets.exists(), "headless backend does not require the UI");
        env.insert("HH_CHAT_RENDERER_ASSETS".into(), "relative-assets".into());
        assert!(resolve_chat_local_config(&f.entry(), &env).is_err());
    }
    #[cfg(windows)]
    #[test]
    fn windows_config_dto_paths_use_native_separators() {
        let f = Fixture::new();
        let c = resolve_chat_local_config(&f.entry(), &f.env()).unwrap();
        let assert_paths = |c: &ChatLocalConfig| {
            for path in [
                &c.app_root,
                &c.renderer_assets,
                &c.workspace_config_path,
                &c.workspace_root,
                &c.runtime_path,
                &c.native_executable,
                &c.protocol_path,
                &c.mcp_config_path,
                c.initial_repository_path.as_ref().unwrap(),
            ] {
                // Compare the actual serialized string, not Path equality,
                // which treats slash and backslash as equivalent on Windows.
                assert!(!json!(path).as_str().unwrap().contains('/'), "{path:?}");
            }
            let configs = c.app_root.join("configs");
            assert_eq!(
                json!(c.workspace_config_path),
                json!(configs.join("chat-workspace.toml"))
            );
            assert_eq!(json!(c.runtime_path), json!(configs.join("runtimev2.toml")));
            assert_eq!(
                json!(c.protocol_path),
                json!(configs.join("model_protocol.json"))
            );
            assert_eq!(json!(c.mcp_config_path), json!(configs.join("mcp.toml")));
        };
        assert_paths(&c);
        let env = [
            ("HH_CHAT_APP_ROOT", &c.app_root),
            ("HH_CHAT_RENDERER_ASSETS", &c.renderer_assets),
            ("HH_CHAT_WORKSPACE_ROOT", &c.workspace_root),
            ("HH_CHAT_RUNTIME_PATH", &c.runtime_path),
            ("HH_CHAT_NATIVE_EXECUTABLE", &c.native_executable),
            ("HH_CHAT_PROTOCOL_PATH", &c.protocol_path),
            ("HH_CHAT_MCP_CONFIG_PATH", &c.mcp_config_path),
            (
                "HH_CHAT_INITIAL_REPOSITORY",
                c.initial_repository_path.as_ref().unwrap(),
            ),
        ]
        .into_iter()
        .map(|(key, path)| (key.to_owned(), path.to_str().unwrap().replace('\\', "/")))
        .collect();
        let overridden = resolve_chat_local_config("", &env).unwrap();
        assert_paths(&overridden);
    }
    #[test]
    fn overrides_and_invalid_id_leave_storage_uncreated() {
        let f = Fixture::new();
        let mut env = f.env();
        env.insert("HH_CHAT_APP_ROOT".into(), f.0.to_str().unwrap().into());
        env.insert("HH_CHAT_INITIAL_CONVERSATION_ID".into(), "bad/id".into());
        assert_eq!(
            resolve_chat_local_config("", &env).unwrap_err().message,
            "Invalid Chat-local initial conversation identity"
        );
        assert!(!f.0.join("metadata").exists());
        env.insert("HH_CHAT_INITIAL_CONVERSATION_ID".into(), "new".into());
        env.insert("HH_CHAT_INITIAL_REPOSITORY".into(), "../repo".into());
        env.insert(
            "HH_CHAT_WORKSPACE_ROOT".into(),
            f.0.join("other").to_str().unwrap().into(),
        );
        let c = resolve_chat_local_config("", &env).unwrap();
        assert_eq!(c.workspace_root, f.0.join("other"));
        assert_eq!(c.initial_conversation_id, "new");
    }
    #[test]
    fn native_override_does_not_bypass_invalid_runtime_schema() {
        let f = Fixture::new();
        fs::write(f.0.join("configs/runtimev2.toml"), "version = 1").unwrap();
        let mut env = f.env();
        env.insert(
            "HH_CHAT_NATIVE_EXECUTABLE".into(),
            f.0.join("native.exe").to_str().unwrap().into(),
        );
        assert_eq!(
            resolve_chat_local_config(&f.entry(), &env)
                .unwrap_err()
                .message,
            "Chat runtimev2 configuration has no local tool runtime executable"
        );
        assert!(!f.0.join("metadata").exists());
    }
    #[test]
    fn malformed_protocol_and_os_failure_keep_original_causes() {
        let f = Fixture::new();
        fs::write(f.0.join("configs/model_protocol.json"), "{").unwrap();
        let error = resolve_chat_local_config(&f.entry(), &f.env()).unwrap_err();
        assert_eq!(error.message, "Invalid Chat-local model protocol JSON");
        assert_eq!(error.causes.len(), 1);
        assert!(!f.0.join("metadata").exists());
        fs::remove_file(f.0.join("native.exe")).unwrap();
        let error = resolve_chat_local_config(&f.entry(), &f.env()).unwrap_err();
        assert_eq!(error.kind, "system_error");
        assert!(error.data.iter().any(|v| v.get("code").is_some()));
    }
}
