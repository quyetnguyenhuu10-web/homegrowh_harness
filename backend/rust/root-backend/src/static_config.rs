//! Root-owned startup locators. Model selection and credentials remain Chat-owned.
use crate::HHError;
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone)]
pub struct RootConfig {
    pub root: PathBuf,
    pub runtime_path: PathBuf,
    pub backend_config_path: PathBuf,
    pub database_root: PathBuf,
    pub catalog_db_path: PathBuf,
    pub protocol_path: PathBuf,
    pub native_executable: PathBuf,
}

#[derive(Default)]
pub struct ConfigOverrides {
    pub runtime_path: Option<PathBuf>,
    pub backend_config_path: Option<PathBuf>,
    pub database_root: Option<PathBuf>,
    pub catalog_db_path: Option<PathBuf>,
}

fn invalid(message: &str) -> HHError {
    HHError::root("configuration", "validation_error", message)
}

fn read_toml(path: &Path) -> Result<toml::Value, HHError> {
    let content = fs::read_to_string(path).map_err(|e| {
        HHError::root(
            "configuration",
            "system_error",
            &format!("Cannot read configuration {}: {e}", path.display()),
        )
    })?;
    // Parser diagnostics can include the original document, so do not attach them.
    toml::from_str::<toml::Value>(&content).map_err(|_| invalid("Invalid TOML configuration"))
}

fn resolve(base: &Path, path: &Path) -> PathBuf {
    let joined = base.join(path);
    let mut result = PathBuf::new();
    for part in joined.components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if matches!(
                    result.components().next_back(),
                    Some(std::path::Component::Normal(_))
                ) {
                    result.pop();
                }
            }
            other => result.push(other.as_os_str()),
        }
    }
    result
}

fn field<'a>(table: &'a toml::Value, name: &str) -> Result<&'a str, HHError> {
    table
        .get(name)
        .and_then(toml::Value::as_str)
        .filter(|s| !s.trim().is_empty() && !s.contains('\0'))
        .ok_or_else(|| invalid(&format!("Missing or invalid configuration field {name}")))
}

impl RootConfig {
    pub fn load(root: &Path, overrides: ConfigOverrides) -> Result<Self, HHError> {
        let cwd =
            std::env::current_dir().map_err(|_| invalid("Cannot resolve current directory"))?;
        let root = resolve(&cwd, root);
        let runtime_path = overrides
            .runtime_path
            .as_deref()
            .map(|p| resolve(&cwd, p))
            .unwrap_or_else(|| root.join("configs/runtimev2.toml"));
        let backend_config_path = overrides
            .backend_config_path
            .as_deref()
            .map(|p| resolve(&cwd, p))
            .unwrap_or_else(|| root.join("configs/backend.toml"));
        let mut catalog = overrides.catalog_db_path.map(|p| resolve(&cwd, &p));
        let database_root = match overrides.database_root {
            Some(p) => resolve(&cwd, &p),
            None => {
                let doc = read_toml(&backend_config_path)?;
                let storage = doc
                    .get("storage")
                    .ok_or_else(|| invalid("Missing backend storage configuration"))?;
                let base = backend_config_path
                    .parent()
                    .ok_or_else(|| invalid("Invalid backend config path"))?;
                let db = resolve(base, Path::new(field(storage, "conversation_root")?));
                let index = resolve(base, Path::new(field(storage, "catalog_db")?));
                if catalog.is_none() {
                    catalog = Some(index);
                }
                db
            }
        };
        let catalog_db_path = catalog.unwrap_or_else(|| database_root.join("catalog.sqlite"));
        let runtime = read_toml(&runtime_path)?;
        let locator = runtime
            .get("runtime")
            .and_then(|r| r.get("session_runtime_executable"))
            .ok_or_else(|| invalid("Missing native runtime locator"))?;
        let native_executable = resolve(
            runtime_path
                .parent()
                .ok_or_else(|| invalid("Invalid runtime path"))?,
            Path::new(field(locator, "path")?),
        );
        let protocol_path = root.join("configs/model_protocol.json");
        if !native_executable.is_absolute() || !native_executable.is_file() {
            return Err(invalid(
                "Native runtime executable must be an existing absolute file",
            ));
        }
        Ok(Self {
            root,
            runtime_path,
            backend_config_path,
            database_root,
            catalog_db_path,
            protocol_path,
            native_executable,
        })
    }
}
