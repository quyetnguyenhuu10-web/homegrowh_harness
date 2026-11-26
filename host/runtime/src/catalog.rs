use crate::error::{HhError, HostResult, fault};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use uuid::Uuid;

const OP: &str = "extensions_catalog";
const REGISTER: &str = "chat_workspace.models.register";
const REFRESH: &str = "chat_workspace.models.refresh";
const CONVERSATIONS: &str = "chat_workspace.conversations";

/// The Host owns declarations and installation records. No plugin code is loaded here.
/// One instance per profile; the lock serializes all profile mutations and reads.
pub struct Catalog {
    config_path: PathBuf,
    profile: PathBuf,
    plugins_root: PathBuf,
    installed: Mutex<BTreeSet<String>>,
}

fn false_value(value: &bool) -> bool {
    !*value
}

/// The validated descriptor. Unlike a list entry, this has no installed or
/// iconUrl property. Optional frontend fields are omitted exactly as in TS.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spec {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub icon: String,
    pub location: String,
    pub capability: String,
    pub view: String,
    pub logic_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process_entry: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process_order: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub model_prefixes: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub requested_apis: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overview: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup: Option<String>,
    #[serde(default, skip_serializing_if = "false_value")]
    pub built_in: bool,
    #[serde(default, skip_serializing_if = "false_value")]
    pub search_fallback: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub switch_lifecycle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_mode: Option<String>,
}

fn typed_spec(value: Value) -> HostResult<Spec> {
    serde_json::from_value(value).map_err(|cause| {
        err(
            &cause.to_string(),
            vec![json!({"api":"deserialize validated Spec"})],
        )
    })
}

fn err(message: &str, data: Vec<Value>) -> HhError {
    fault(OP, message, data)
}

fn io_error(api: &str, path: &Path, cause: io::Error) -> HhError {
    let mut error = err(
        &cause.to_string(),
        vec![json!({
            "api": api, "path": path, "code": cause.raw_os_error(),
            "category": format!("{:?}", cause.kind())
        })],
    );
    error.kind = "system_error".into();
    error
}

fn parse_error(path: &Path, cause: serde_json::Error) -> HhError {
    err(
        &cause.to_string(),
        vec![json!({
            "api": "JSON.parse", "path": path, "line": cause.line(), "column": cause.column(),
            "category": format!("{:?}", cause.classify())
        })],
    )
}

fn valid_id(s: &str) -> bool {
    s.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}
fn nonblank(s: &str) -> bool {
    // ECMAScript trim includes BOM, excludes NEL.
    s.chars()
        .any(|c| !(c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')))
}
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}
fn asset_stem(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn asset_segment(s: &str) -> bool {
    s.as_bytes()
        .first()
        .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}
fn valid_process_entry(s: &str) -> bool {
    s.len() <= 240
        && [".js", ".mjs", ".cjs"].iter().any(|ext| s.ends_with(*ext))
        && s.split('/').all(|segment| {
            let stem = segment.split('.').next().unwrap_or("").to_ascii_lowercase();
            let reserved = matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
                || (stem.len() == 4
                    && (stem.starts_with("com") || stem.starts_with("lpt"))
                    && matches!(stem.as_bytes()[3], b'1'..=b'9'));
            segment.len() <= 128 && !segment.ends_with('.') && asset_segment(segment) && !reserved
        })
}
fn valid_placement(s: &str) -> bool {
    s.len() >= 2
        && s.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-'))
}
fn required<'a>(entry: &'a Value, key: &str) -> HostResult<&'a str> {
    entry
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| nonblank(s))
        .ok_or_else(|| err("Invalid extension field", vec![json!({"key":key})]))
}
fn has_version_one(v: &Value) -> bool {
    v.get("version").and_then(Value::as_f64) == Some(1.0)
}
fn data_optional(id: &str, key: &str, entry: &Value) -> Vec<Value> {
    let mut data = json!({"id": id});
    if let Some(v) = entry.get(key) {
        data[key] = v.clone();
    }
    vec![data]
}
fn unique_strings(values: &[Value]) -> bool {
    let mut set = BTreeSet::new();
    values
        .iter()
        .all(|v| v.as_str().is_some_and(|s| set.insert(s)))
}
fn valid_label(v: &Value) -> bool {
    v.as_str().is_some_and(|s| nonblank(s) && js_len(s) <= 100)
}
fn valid_overview(overview: &Value, id: &str, view: &str) -> bool {
    let Some(object) = overview.as_object() else {
        return false;
    };
    view == "right.panel"
        && overview.get("enabled").and_then(Value::as_bool) == Some(true)
        && overview.get("action").and_then(Value::as_str) == Some("open-extension")
        && overview.get("target").and_then(Value::as_str) == Some(id)
        && overview.get("summary").is_some_and(valid_summary)
        && overview.get("label").is_some_and(valid_label)
        && overview
            .get("icon")
            .and_then(Value::as_str)
            .is_some_and(valid_id)
        && overview.get("labels").is_none_or(|labels| {
            labels.as_object().is_some_and(|map| {
                map.iter().all(|(locale, label)| {
                    matches!(locale.as_str(), "vi" | "en") && valid_label(label)
                })
            })
        })
        && object.keys().all(|key| {
            matches!(
                key.as_str(),
                "enabled" | "label" | "labels" | "icon" | "summary" | "action" | "target"
            )
        })
}

// The baseline explicitly uses JavaScript String(summary), including singleton
// arrays. Keep that validation and the original raw overview value.
fn valid_summary(value: &Value) -> bool {
    match value {
        Value::String(s) => matches!(s.as_str(), "diff" | "text"),
        Value::Array(a) if a.len() == 1 => valid_summary(&a[0]),
        _ => false,
    }
}

/// Parses and validates the exact public extension.toml projection. Missing optional
/// properties remain absent on the wire; no lifecycle or process defaults are invented.
pub fn parse_specs(source: &str) -> HostResult<Vec<Value>> {
    let document: toml::Value = toml::from_str(source).map_err(|e| {
        err(
            &e.to_string(),
            vec![json!({"api":"TOML.parse","span":e.span().map(|r| [r.start,r.end])})],
        )
    })?;
    let document = serde_json::to_value(document)
        .map_err(|e| err(&e.to_string(), vec![json!({"api":"TOML JSON projection"})]))?;
    let entries = document
        .get("extension")
        .and_then(Value::as_array)
        .filter(|_| has_version_one(&document))
        .ok_or_else(|| {
            err(
                "extension.toml must define version 1 and [[extension]]",
                vec![],
            )
        })?;
    let mut seen = BTreeSet::new();
    let mut result = Vec::with_capacity(entries.len());
    for entry in entries {
        if !entry.is_object() {
            return Err(err("Invalid extension entry", vec![]));
        }
        let id = required(entry, "id")?;
        let id_data = || vec![json!({"id":id})];
        if !valid_id(id) || !seen.insert(id) {
            return Err(err("Duplicate or invalid extension ID", id_data()));
        }
        let logic = entry.get("logic").and_then(Value::as_str);
        if !matches!(logic, Some("embedded" | "process")) {
            return Err(err(
                "Extension must declare logic as embedded or process",
                data_optional(id, "logic", entry),
            ));
        }
        let process = logic == Some("process");
        if process
            && !entry
                .get("process_entry")
                .and_then(Value::as_str)
                .is_some_and(valid_process_entry)
        {
            return Err(err(
                "Process extension requires a safe relative process_entry",
                id_data(),
            ));
        }
        if process
            && !matches!(
                entry.get("process_order").and_then(Value::as_str),
                Some("serial" | "parallel")
            )
        {
            return Err(err(
                "Process extension requires process_order as serial or parallel",
                id_data(),
            ));
        }
        if !process
            && (entry.get("process_entry").is_some() || entry.get("process_order").is_some())
        {
            return Err(err(
                "Embedded extension cannot declare process_entry or process_order",
                id_data(),
            ));
        }
        for (key, message) in [
            ("built_in", "Invalid built_in declaration"),
            ("search_fallback", "Invalid search_fallback declaration"),
        ] {
            if entry.get(key).is_some_and(|v| v.as_bool() != Some(true)) {
                return Err(err(message, id_data()));
            }
        }
        let view = required(entry, "view")?;
        if !matches!(view, "right.panel" | "service.models") {
            return Err(err(
                "Unknown extension view",
                vec![json!({"id":id,"view":view})],
            ));
        }
        if entry
            .get("switch_lifecycle")
            .is_some_and(|v| !matches!(v.as_str(), Some("retain" | "dispose")))
        {
            return Err(err("Invalid switch_lifecycle declaration", id_data()));
        }
        if entry
            .get("tab_mode")
            .is_some_and(|v| v.as_str() != Some("independent") || view != "right.panel")
        {
            return Err(err("Invalid tab_mode declaration", id_data()));
        }
        if entry.get("search_fallback").is_some() && view != "right.panel" {
            return Err(err(
                "Search fallback requires a right panel view",
                id_data(),
            ));
        }
        if entry
            .get("startup")
            .is_some_and(|v| v.as_str() != Some("retain") || view != "right.panel")
        {
            return Err(err(
                "Invalid startup lifecycle declaration",
                data_optional(id, "startup", entry),
            ));
        }
        let capability = required(entry, "capability")?;
        let model_service = capability == "models.register";
        if model_service {
            let valid = entry
                .get("model_prefixes")
                .and_then(Value::as_array)
                .is_some_and(|a| {
                    !a.is_empty()
                        && a.len() <= 16
                        && unique_strings(a)
                        && a.iter().all(|p| {
                            p.as_str()
                                .and_then(|p| p.strip_suffix('/'))
                                .is_some_and(|p| {
                                    !p.is_empty()
                                        && p.bytes().all(|b| {
                                            b.is_ascii_lowercase()
                                                || b.is_ascii_digit()
                                                || b == b'-'
                                        })
                                })
                        })
                });
            if !valid {
                return Err(err(
                    "Model provider needs unique model namespace prefixes",
                    id_data(),
                ));
            }
        }
        if view == "service.models" && !model_service {
            return Err(err(
                "Model service requires models.register capability",
                id_data(),
            ));
        }
        if model_service {
            let valid = entry
                .get("requested_apis")
                .and_then(Value::as_array)
                .is_some_and(|a| {
                    a.len() >= 2
                        && unique_strings(a)
                        && a.iter()
                            .all(|v| matches!(v.as_str(), Some(REGISTER | REFRESH | CONVERSATIONS)))
                        && a.iter().any(|v| v.as_str() == Some(REGISTER))
                        && a.iter().any(|v| v.as_str() == Some(REFRESH))
                });
            if !valid {
                return Err(err(
                    "Model extension must request approved Chat Workspace APIs",
                    id_data(),
                ));
            }
        }
        if entry
            .get("overview")
            .is_some_and(|v| !valid_overview(v, id, view))
        {
            return Err(err(
                "Invalid Overview contribution",
                data_optional(id, "overview", entry),
            ));
        }
        let icon = required(entry, "icon")?;
        if let Some(name) = icon.strip_prefix("asset:") {
            if !name.ends_with(".svg") || !asset_segment(name) {
                return Err(err(
                    "Invalid extension icon asset",
                    vec![json!({"id":id,"icon":icon})],
                ));
            }
        }
        let mut spec = json!({
            "id":id,"name":required(entry,"name")?,"version":required(entry,"version")?,
            "description":required(entry,"description")?,"icon":icon,"location":required(entry,"location")?,
            "capability":capability,"view":view,"logicMode":logic.unwrap()
        });
        for (src, dst) in [
            ("built_in", "builtIn"),
            ("search_fallback", "searchFallback"),
            ("switch_lifecycle", "switchLifecycle"),
            ("tab_mode", "tabMode"),
            ("startup", "startup"),
            ("overview", "overview"),
        ] {
            if let Some(v) = entry.get(src) {
                spec[dst] = v.clone();
            }
        }
        if let Some(directory) = entry.get("directory").and_then(Value::as_str) {
            spec["directory"] = json!(directory);
        }
        if view == "right.panel" {
            for key in ["script", "style"] {
                spec[key] = json!(required(entry, key)?);
            }
        }
        if model_service {
            spec["modelPrefixes"] = entry["model_prefixes"].clone();
            spec["requestedApis"] = entry["requested_apis"].clone();
        }
        if process {
            spec["processEntry"] = entry["process_entry"].clone();
            spec["processOrder"] = entry["process_order"].clone();
        }
        for key in ["script", "style"] {
            if let Some(v) = spec.get(key).and_then(Value::as_str) {
                if !v
                    .rsplit_once('.')
                    .is_some_and(|(stem, ext)| asset_stem(stem) && matches!(ext, "js" | "css"))
                {
                    return Err(err(
                        "Invalid extension asset",
                        vec![json!({"id":id,"key":key,"value":v})],
                    ));
                }
            }
        }
        if let Some(dir) = spec.get("directory").and_then(Value::as_str) {
            if !dir.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                || !dir.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-')
                })
            {
                return Err(err(
                    "Extension directory must be a plugin package name",
                    id_data(),
                ));
            }
        }
        if !valid_placement(view) || !valid_placement(capability) {
            return Err(err("Invalid extension placement or capability", id_data()));
        }
        result.push(spec);
    }
    Ok(result)
}

fn read_text(path: &Path) -> HostResult<String> {
    // Node readFile UTF-8 uses replacement characters for malformed byte sequences.
    fs::read(path)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .map_err(|e| io_error("readFile", path, e))
}
fn read_optional_json(path: &Path) -> HostResult<Option<Value>> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_str(&String::from_utf8_lossy(&bytes))
            .map(Some)
            .map_err(|e| parse_error(path, e)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_error("readFile", path, e)),
    }
}
fn read_installed(path: &Path) -> HostResult<BTreeSet<String>> {
    let Some(value) = read_optional_json(path)? else {
        return Ok(BTreeSet::new());
    };
    let valid = value
        .get("installed")
        .and_then(Value::as_array)
        .filter(|a| {
            has_version_one(&value)
                && unique_strings(a)
                && a.iter().all(|v| v.as_str().is_some_and(valid_id))
        });
    let array = valid.ok_or_else(|| {
        err(
            "Invalid installed extension state",
            vec![json!({"stateFile":path})],
        )
    })?;
    Ok(array
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect())
}
fn read_published(path: &Path) -> HostResult<Vec<Value>> {
    let Some(value) = read_optional_json(path)? else {
        return Ok(vec![]);
    };
    let mut seen = BTreeSet::new();
    let valid = value
        .get("extensions")
        .and_then(Value::as_array)
        .filter(|a| {
            has_version_one(&value)
                && a.iter().all(|v| {
                    v.get("id")
                        .and_then(Value::as_str)
                        .is_some_and(|s| valid_id(s) && seen.insert(s.to_owned()))
                        && v.get("toml")
                            .and_then(Value::as_str)
                            .is_some_and(|s| js_len(s) <= 32768)
                })
        });
    valid
        .cloned()
        .ok_or_else(|| err("Invalid published extension store", vec![]))
}

// Windows rename with replace-existing + write-through: no unlink-before-rename window.
#[cfg(windows)]
fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }
    fn wide(path: &Path) -> io::Result<Vec<u16>> {
        let mut v: Vec<u16> = path.as_os_str().encode_wide().collect();
        if v.contains(&0) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "NUL in path"));
        }
        v.push(0);
        Ok(v)
    }
    // canonicalize the existing parent for a verbatim Windows path, preserving
    // the final component even when the destination does not exist.
    fn in_parent(path: &Path) -> io::Result<PathBuf> {
        let parent = path
            .parent()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing parent"))?;
        let name = path
            .file_name()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing file name"))?;
        Ok(fs::canonicalize(parent)?.join(name))
    }
    let from = wide(&in_parent(from)?)?;
    let to = wide(&in_parent(to)?)?;
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0x1 | 0x8) } == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
#[cfg(not(windows))]
fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    fs::rename(from, to)
}

// Return only after the temporary contents are flushed and replacement succeeds.
// A successful rename commits the new state; directory sync is attempted afterward.
fn atomic_json(
    profile: &Path,
    target: &Path,
    prefix: &str,
    value: &Value,
) -> HostResult<Option<HhError>> {
    let temporary = profile.join(format!(".{prefix}.{}.tmp", Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(value).map_err(|e| {
        err(
            &e.to_string(),
            vec![json!({"api":"JSON.stringify","path":target})],
        )
    })?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|e| io_error("createNew", &temporary, e))?;
    let written = file
        .write_all(&bytes)
        .and_then(|_| file.write_all(b"\n"))
        .and_then(|_| file.sync_all());
    drop(file);
    let result = written
        .map_err(|e| io_error("writeFile/sync", &temporary, e))
        .and_then(|_| replace_file(&temporary, target).map_err(|e| io_error("rename", target, e)));
    if let Err(mut error) = result {
        if let Err(e) = fs::remove_file(&temporary) {
            if e.kind() != io::ErrorKind::NotFound {
                error.causes.push(io_error("removeFile", &temporary, e));
            }
        }
        return Err(error);
    }
    // POSIX directory fsync is needed for crash durability. Windows replacement uses write-through.
    #[cfg(unix)]
    if let Err(e) = fs::File::open(profile).and_then(|f| f.sync_all()) {
        // The rename already committed: preserve the state in memory and expose
        // durability uncertainty separately to the caller.
        return Ok(Some(io_error("syncDirectory", profile, e)));
    }
    Ok(None)
}

impl Catalog {
    pub fn open(config_path: PathBuf, profile: PathBuf) -> HostResult<Self> {
        Self::new(config_path, profile)
    }
    pub fn new(config_path: impl AsRef<Path>, profile: impl AsRef<Path>) -> HostResult<Self> {
        let config_path = std::path::absolute(config_path.as_ref())
            .map_err(|e| io_error("resolve", config_path.as_ref(), e))?;
        let profile = std::path::absolute(profile.as_ref())
            .map_err(|e| io_error("resolve", profile.as_ref(), e))?;
        let parent = config_path.parent().unwrap_or(Path::new("/"));
        let plugins_root = parent.parent().unwrap_or(parent).join("plugins");
        let installed = Mutex::new(read_installed(&profile.join("extensions-installed.json"))?);
        Ok(Self {
            config_path,
            profile,
            plugins_root,
            installed,
        })
    }
    fn lock(&self) -> HostResult<MutexGuard<'_, BTreeSet<String>>> {
        self.installed
            .lock()
            .map_err(|_| err("Extension catalog lock poisoned", vec![]))
    }
    fn shipped(&self) -> HostResult<Vec<Value>> {
        parse_specs(&read_text(&self.config_path)?)
    }
    fn load(&self) -> HostResult<Vec<Value>> {
        let mut specs = self.shipped()?;
        let mut seen: BTreeSet<String> = specs
            .iter()
            .map(|v| v["id"].as_str().unwrap().to_owned())
            .collect();
        for item in read_published(&self.profile.join("extensions-published.json"))? {
            let id = item["id"].as_str().unwrap();
            let mut published = parse_specs(item["toml"].as_str().unwrap())?;
            if published.len() != 1
                || published[0]["id"].as_str() != Some(id)
                || !seen.insert(id.to_owned())
                || published[0].get("builtIn").is_some()
                || published[0]
                    .get("directory")
                    .is_some_and(|v| v.as_str() != Some(id))
            {
                return Err(err(
                    "Invalid published extension declaration",
                    vec![json!({"id":id})],
                ));
            }
            specs.push(published.remove(0));
        }
        Ok(specs)
    }
    fn require_spec(&self, id: &str) -> HostResult<Value> {
        self.load()?
            .into_iter()
            .find(|v| v["id"].as_str() == Some(id))
            .ok_or_else(|| err("Extension is not declared", vec![json!({"id":id})]))
    }
    pub fn preview_publication(&self, id: &str, source: &str) -> HostResult<Spec> {
        if !valid_id(id) || js_len(source) > 32768 {
            return Err(err("Invalid publication request", vec![json!({"id":id})]));
        }
        let mut specs = parse_specs(source)?;
        if specs.len() != 1
            || specs[0]["id"].as_str() != Some(id)
            || specs[0].get("builtIn").is_some()
            || specs[0]
                .get("directory")
                .is_some_and(|v| v.as_str() != Some(id))
        {
            return Err(err(
                "Package declaration identity mismatch",
                vec![json!({"id":id})],
            ));
        }
        typed_spec(specs.remove(0))
    }
    pub fn is_shipped(&self, id: &str) -> HostResult<bool> {
        Ok(self.shipped()?.iter().any(|v| v["id"].as_str() == Some(id)))
    }
    pub fn list(&self) -> HostResult<Vec<Value>> {
        let installed = self.lock()?;
        let mut specs = self.load()?;
        for spec in &mut specs {
            let id = spec["id"].as_str().unwrap();
            let active = spec.get("builtIn").and_then(Value::as_bool) == Some(true)
                || installed.contains(id);
            if let Some(name) = spec["icon"].as_str().unwrap().strip_prefix("asset:") {
                let root = fs::canonicalize(&self.plugins_root)
                    .map_err(|e| io_error("realpath", &self.plugins_root, e))?;
                let package =
                    root.join(spec.get("directory").and_then(Value::as_str).unwrap_or(id));
                let package =
                    fs::canonicalize(&package).map_err(|e| io_error("realpath", &package, e))?;
                if package == root || !package.starts_with(&root) {
                    return Err(err(
                        "Extension icon escapes plugins root",
                        vec![json!({"id":id})],
                    ));
                }
                let requested = package.join(name);
                let asset = fs::canonicalize(&requested)
                    .map_err(|e| io_error("realpath", &requested, e))?;
                if asset.strip_prefix(&package).ok() != Some(Path::new(name)) {
                    return Err(err(
                        "Extension icon escapes its package",
                        vec![json!({"id":id})],
                    ));
                }
                if fs::metadata(&asset)
                    .map_err(|e| io_error("stat", &asset, e))?
                    .len()
                    > 32768
                {
                    return Err(err("Extension icon exceeds 32 KiB", vec![json!({"id":id})]));
                }
                let svg = fs::read(&asset).map_err(|e| io_error("readFile", &asset, e))?;
                if svg.len() > 32768 {
                    return Err(err("Extension icon exceeds 32 KiB", vec![json!({"id":id})]));
                }
                if !String::from_utf8_lossy(&svg).contains("<svg") {
                    return Err(err("Extension icon is not SVG", vec![json!({"id":id})]));
                }
                spec["iconUrl"] = json!(format!(
                    "data:image/svg+xml;base64,{}",
                    STANDARD.encode(&svg)
                ));
            }
            spec["installed"] = json!(active);
        }
        Ok(specs)
    }
    pub fn require_installed(&self, id: &str) -> HostResult<Spec> {
        let installed = self.lock()?;
        let spec = self.require_spec(id)?;
        if spec.get("builtIn").is_none() && !installed.contains(id) {
            return Err(err("Extension is not installed", vec![json!({"id":id})]));
        }
        typed_spec(spec)
    }
    pub fn install(&self, id: &str) -> HostResult<()> {
        let mut installed = self.lock()?;
        let spec = self.require_spec(id)?;
        if spec.get("builtIn").is_some() {
            return Err(err(
                "Built-in extension cannot be installed",
                vec![json!({"id":id})],
            ));
        }
        if !installed.contains(id) {
            let mut next = installed.clone();
            next.insert(id.to_owned());
            self.save_installed(&mut installed, next)?;
        }
        Ok(())
    }
    pub fn uninstall(&self, id: &str) -> HostResult<()> {
        let mut installed = self.lock()?;
        let spec = self.require_spec(id)?;
        if spec.get("builtIn").is_some() {
            return Err(err(
                "Built-in extension cannot be uninstalled",
                vec![json!({"id":id})],
            ));
        }
        if installed.contains(id) {
            let mut next = installed.clone();
            next.remove(id);
            self.save_installed(&mut installed, next)?;
        }
        Ok(())
    }
    fn save_installed(
        &self,
        installed: &mut BTreeSet<String>,
        next: BTreeSet<String>,
    ) -> HostResult<()> {
        let durability = atomic_json(
            &self.profile,
            &self.profile.join("extensions-installed.json"),
            "extensions-installed",
            &json!({"version":1,"installed":next}),
        )?;
        *installed = next;
        match durability {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
    pub fn publish(&self, id: &str, source: &str) -> HostResult<()> {
        self.preview_publication(id, source)?;
        let _lock = self.lock()?;
        if self.is_shipped(id)? {
            return Err(err(
                "Cannot replace a shipped extension",
                vec![json!({"id":id})],
            ));
        }
        let target = self.profile.join("extensions-published.json");
        let mut next = read_published(&target)?;
        next.retain(|v| v["id"].as_str() != Some(id));
        next.push(json!({"id":id,"toml":source}));
        next.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
        match atomic_json(
            &self.profile,
            &target,
            "extensions-published",
            &json!({"version":1,"extensions":next}),
        )? {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        root: PathBuf,
        config: PathBuf,
        profile: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("hh-catalog-{}", Uuid::new_v4()));
            let config = root.join("configs").join("extension.toml");
            let profile = root.join("profile");
            fs::create_dir_all(config.parent().unwrap()).unwrap();
            fs::create_dir_all(&profile).unwrap();
            Self {
                root,
                config,
                profile,
            }
        }
        fn catalog(&self) -> Catalog {
            Catalog::new(&self.config, &self.profile).unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
    fn declaration(id: &str, extra: &str) -> String {
        format!(
            "[[extension]]\nid=\"{id}\"\nname=\"Sample\"\nversion=\"1.0\"\ndescription=\"Sample\"\nicon=\"package\"\nlocation=\"Right Panel\"\ncapability=\"panel.sample\"\nview=\"right.panel\"\nscript=\"sample.js\"\nstyle=\"sample.css\"\n{extra}\n"
        )
    }
    fn document(id: &str, extra: &str) -> String {
        format!("version=1\n{}", declaration(id, extra))
    }
    #[test]
    fn install_uninstall_restore_and_projection() {
        let f = Fixture::new();
        fs::write(&f.config,format!("{}{}",document("github","logic=\"process\"\nprocess_entry=\"dist/plugin.cjs\"\nprocess_order=\"parallel\""),
            declaration("sample","logic=\"embedded\""))).unwrap();
        let c = f.catalog();
        assert_eq!(c.list().unwrap()[0]["installed"], false);
        c.install("sample").unwrap();
        c.install("github").unwrap();
        c.install("github").unwrap();
        assert_eq!(
            read_optional_json(&f.profile.join("extensions-installed.json"))
                .unwrap()
                .unwrap(),
            json!({"version":1,"installed":["github","sample"]})
        );
        let c = f.catalog();
        let spec = c.require_installed("github").unwrap();
        assert_eq!(spec.process_order.as_deref(), Some("parallel"));
        assert!(
            serde_json::to_value(spec)
                .unwrap()
                .get("installed")
                .is_none()
        );
        assert!(
            c.require_installed("sample")
                .unwrap()
                .process_entry
                .is_none()
        );
        c.uninstall("github").unwrap();
        assert!(f.catalog().require_installed("github").is_err());
        assert!(c.install("unknown").is_err());
    }
    #[test]
    fn published_identity_and_persistence() {
        let f = Fixture::new();
        let original = document("sample", "logic=\"embedded\"");
        fs::write(&f.config, &original).unwrap();
        let c = f.catalog();
        let generated = document(
            "agent-demo",
            "logic=\"process\"\nprocess_entry=\"dist/plugin.cjs\"\nprocess_order=\"serial\"",
        );
        c.publish("agent-demo", &generated).unwrap();
        c.install("agent-demo").unwrap();
        assert_eq!(f.catalog().list().unwrap()[1]["installed"], true);
        assert_eq!(
            f.catalog()
                .require_installed("agent-demo")
                .unwrap()
                .process_entry
                .as_deref(),
            Some("dist/plugin.cjs")
        );
        assert!(c.publish("sample", &original).is_err());
        assert!(c.publish("wrong", &generated).is_err());
        assert!(
            c.preview_publication(
                "sample",
                &document("sample", "logic=\"embedded\"\nbuilt_in=true")
            )
            .is_err()
        );
        assert_eq!(fs::read_to_string(&f.config).unwrap(), original);
    }
    #[test]
    fn process_entry_rejects_unsafe_windows_and_posix_paths() {
        for path in [
            "../outside.mjs",
            "src/../outside.mjs",
            "./src/index.mjs",
            "/tmp/backend.mjs",
            "C:/backend.mjs",
            "src\\index.mjs",
            "src//index.mjs",
            "src/.hidden.mjs",
            "src/index.mjs?query=1",
            "src/index.ts",
            "src/%2e%2e/evil.mjs",
            "src/index.mjs#fragment",
            "NUL.mjs",
            "src/COM1.mjs",
            "src/folder./index.mjs",
        ] {
            let extra = format!(
                "logic=\"process\"\nprocess_entry={}\nprocess_order=\"parallel\"",
                json!(path)
            );
            assert!(parse_specs(&document("sample", &extra)).is_err(), "{path}");
        }
        assert!(
            parse_specs(&document(
                "sample",
                "logic=\"embedded\"\nprocess_order=\"serial\""
            ))
            .is_err()
        );
        assert_eq!(parse_specs(&document("sample","logic=\"process\"\nprocess_entry=\"src/workers/backend.mjs\"\nprocess_order=\"serial\"")).unwrap()[0]["processEntry"],"src/workers/backend.mjs");
    }
    #[test]
    fn optional_overview_and_model_api_validation() {
        let valid = "logic=\"embedded\"\nstartup=\"retain\"\noverview={enabled=true,label=\"Activity\",labels={vi=\"Hoạt động\",en=\"Activity\"},icon=\"package\",summary=\"text\",action=\"open-extension\",target=\"sample\"}";
        let spec = parse_specs(&document("sample", valid)).unwrap().remove(0);
        assert_eq!(spec["overview"]["labels"]["vi"], "Hoạt động");
        assert_eq!(spec["startup"], "retain");
        assert!(spec.get("builtIn").is_none());
        assert!(parse_specs(&document("sample", &valid.replace("vi=", "de="))).is_err());
        assert!(
            parse_specs(&document(
                "sample",
                &valid.replace("target=\"sample\"", "target=\"wrong\"")
            ))
            .is_err()
        );
        let model=document("sample","logic=\"embedded\"\nmodel_prefixes=[\"test/\"]\nrequested_apis=[\"chat_workspace.models.register\",\"chat_workspace.models.refresh\"]").replace("panel.sample","models.register");
        let parsed = parse_specs(&model).unwrap();
        assert_eq!(parsed[0]["modelPrefixes"], json!(["test/"]));
        assert!(parse_specs(&model.replace("models.refresh", "models.invalid")).is_err());
        assert!(parse_specs(&model.replace("[\"test/\"]", "[\"test/\",\"test/\"]")).is_err());
    }
    #[test]
    fn icon_owned_and_exact_bytes() {
        let f = Fixture::new();
        let package = f.root.join("plugins").join("sample");
        fs::create_dir_all(&package).unwrap();
        fs::write(package.join("icon.svg"), b"<svg/>").unwrap();
        let manifest = document("sample", "logic=\"embedded\"")
            .replace("icon=\"package\"", "icon=\"asset:icon.svg\"");
        fs::write(&f.config, &manifest).unwrap();
        let c = f.catalog();
        assert_eq!(
            c.list().unwrap()[0]["iconUrl"],
            "data:image/svg+xml;base64,PHN2Zy8+"
        );
        fs::write(
            &f.config,
            manifest.replace("asset:icon.svg", "asset:../outside.svg"),
        )
        .unwrap();
        assert!(c.list().is_err());
        fs::write(&f.config, &manifest).unwrap();
        fs::write(package.join("icon.svg"), b"not svg").unwrap();
        assert!(c.list().is_err());
    }
    #[test]
    fn invalid_state_and_failed_mutation_leave_installation_unchanged() {
        let f = Fixture::new();
        fs::write(&f.config, document("sample", "logic=\"embedded\"")).unwrap();
        let state = f.profile.join("extensions-installed.json");
        fs::write(&state, r#"{"version":1,"installed":["sample","sample"]}"#).unwrap();
        assert!(Catalog::new(&f.config, &f.profile).is_err());
        fs::remove_file(&state).unwrap();
        let c = f.catalog();
        fs::create_dir(&state).unwrap();
        assert!(c.install("sample").is_err());
        assert!(c.require_installed("sample").is_err());
        assert_eq!(fs::read_dir(&f.profile).unwrap().count(), 1);
        fs::remove_dir(&state).unwrap();
        c.install("sample").unwrap();
        assert!(c.require_installed("sample").is_ok());
    }
    #[test]
    fn concurrent_installs_do_not_lose_updates() {
        let f = Fixture::new();
        fs::write(
            &f.config,
            format!(
                "{}{}",
                document("first", "logic=\"embedded\""),
                declaration("second", "logic=\"embedded\"")
            ),
        )
        .unwrap();
        let c = f.catalog();
        std::thread::scope(|s| {
            s.spawn(|| c.install("first").unwrap());
            s.spawn(|| c.install("second").unwrap());
        });
        assert_eq!(
            read_optional_json(&f.profile.join("extensions-installed.json"))
                .unwrap()
                .unwrap()["installed"],
            json!(["first", "second"])
        );
    }
    #[test]
    fn built_in_and_malformed_publication_preserve_authority() {
        let f = Fixture::new();
        fs::write(
            &f.config,
            document("sample", "logic=\"embedded\"\nbuilt_in=true"),
        )
        .unwrap();
        let c = f.catalog();
        assert!(c.require_installed("sample").unwrap().built_in);
        assert_eq!(c.list().unwrap()[0]["installed"], true);
        assert_eq!(
            c.install("sample").unwrap_err().message,
            "Built-in extension cannot be installed"
        );
        assert_eq!(
            c.uninstall("sample").unwrap_err().message,
            "Built-in extension cannot be uninstalled"
        );
        assert!(!f.profile.join("extensions-installed.json").exists());
        let source = document("agent-demo", "logic=\"embedded\"");
        fs::write(
            f.profile.join("extensions-published.json"),
            serde_json::to_vec(&json!({
                "version":1,"extensions":[{"id":"wrong","toml":source}]
            }))
            .unwrap(),
        )
        .unwrap();
        let error = c.list().unwrap_err();
        assert_eq!(error.message, "Invalid published extension declaration");
        assert_eq!(error.data, vec![json!({"id":"wrong"})]);
    }
}
