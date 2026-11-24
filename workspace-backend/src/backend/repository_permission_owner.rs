//! Repository permissions retain the installed Native lock/rollback authority.
//! All persisted changes are one actual read/write/commit/close transaction.
//! A Send lease writes pending without commit; only Native close restores it.
use super::repository_store::{RepositoryFileLease, RepositoryLink, RepositoryMetadataLock};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireText, WireValue as W},
    native_file_lock::NativeFileLock,
};
use futures_util::future::BoxFuture;
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Component, Path, PathBuf},
    sync::{
        Arc, Mutex as SyncMutex, Weak,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::Mutex;
use uuid::Uuid;

pub type PermissionResult<T> = Result<T, WireHhError>;
type R<T> = PermissionResult<T>;
fn err(op: &str, msg: &str) -> WireHhError {
    HhError::new("desktop", op, "protocol_error", msg).into()
}
fn data_err(op: &str, msg: &str, data: W) -> WireHhError {
    let mut e = err(op, msg);
    e.data.push(data);
    e
}
fn io_err(op: &str, api: &str, p: &Path, c: &io::Error) -> WireHhError {
    let mut e: WireHhError = HhError::from_std_error("desktop", op, c).into();
    e.data.push(serde_json::json!({"api":api,"path":p}).into());
    e
}
fn st(s: &str) -> W {
    W::String(s.into())
}
fn tx(s: &WireText) -> W {
    W::String(s.clone())
}
fn obj<const N: usize>(fields: [(&str, W); N]) -> W {
    W::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn put(v: &mut WireObject, k: &str, x: W) {
    v.insert(k.into(), x);
}
fn get<'a>(v: &'a WireObject, k: &str) -> Option<&'a W> {
    v.get(&WireText::from(k))
}
fn str_field<'a>(v: &'a W, k: &str) -> Option<&'a str> {
    v.get(k).and_then(W::as_str)
}
fn path_value(p: &Path) -> W {
    st(&p.to_string_lossy())
}
fn cleanup<T>(work: R<T>, close: R<()>) -> R<T> {
    match (work, close) {
        (Ok(v), Ok(())) => Ok(v),
        (Err(e), Ok(())) => Err(e),
        (work, Err(close)) => {
            let mut e = err("access", "Failed to release native file lock");
            if let Err(work) = work {
                e.causes.push(work);
            }
            e.causes.push(close);
            Err(e)
        }
    }
}
fn read_cleanup<T>(path: &Path, work: R<T>, close: R<()>) -> R<T> {
    match (work, close) {
        (Ok(v), Ok(())) => Ok(v),
        (Err(e), Ok(())) | (Ok(_), Err(e)) => Err(e),
        (Err(read), Err(close)) => {
            let mut e: WireHhError = HhError::new(
                "desktop_file_lock",
                "read_snapshot",
                "dependency_error",
                "Reading and releasing the file both failed",
            )
            .into();
            e.data.push(obj([("path", path_value(path))]));
            e.causes = vec![read, close];
            Err(e)
        }
    }
}
fn resolve(path: &Path) -> io::Result<PathBuf> {
    let path = std::path::absolute(path)?;
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if out.file_name().is_some() {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    Ok(out)
}
fn path_key(path: &Path) -> R<String> {
    let path = resolve(path).map_err(|c| io_err("access", "resolve", path, &c))?;
    let key = path.to_string_lossy().into_owned();
    Ok(if cfg!(windows) {
        key.to_lowercase()
    } else {
        key
    })
}
fn repository(raw: &WireText, file: &Path, workspace: &Path, require_identity: bool) -> R<W> {
    let source: String = char::decode_utf16(raw.utf16().iter().copied())
        .map(|c| match c {
            Ok(c) => c.to_string(),
            Err(e) => format!("\\u{:04x}", e.unpaired_surrogate()),
        })
        .collect();
    let value = W::parse_js(&source).map_err(|cause| {
        let mut e = data_err(
            "read_repository",
            "Invalid repository metadata JSON",
            obj([("path", path_value(file)), ("payload", tx(raw))]),
        );
        e.causes
            .push(HhError::from_std_error("desktop", "JSON.parse", &cause).into());
        e
    })?;
    let matching = || -> Option<bool> {
        let p = value.get("repository")?.get("path")?.as_str()?;
        let actual = Path::new(p);
        if !actual.is_absolute() {
            return Some(false);
        }
        let left = resolve(actual).ok()?.to_string_lossy().to_lowercase();
        let right = resolve(workspace).ok()?.to_string_lossy().to_lowercase();
        let id_ok = !require_identity
            || file
                .parent()
                .and_then(Path::file_name)
                .and_then(|v| v.to_str())
                .is_some_and(|id| str_field(&value, "conversation_id") == Some(id));
        Some(id_ok && left == right)
    };
    if matching() != Some(true) {
        return Err(err(
            "access",
            "Repository identity does not match this conversation",
        ));
    }
    Ok(value)
}
fn repo(v: &W) -> &WireObject {
    v.get("repository")
        .and_then(W::as_object)
        .expect("validated repository")
}
fn repo_mut(v: &mut W) -> &mut WireObject {
    let W::Object(root) = v else {
        unreachable!("validated metadata")
    };
    let Some(W::Object(r)) = root.get_mut(&WireText::from("repository")) else {
        unreachable!("validated repository")
    };
    r
}
/// Indent the exact JS wire serialization without round-tripping through a
/// Unicode-lossy serde string (metadata may contain isolated UTF-16 units).
fn pretty(v: &W) -> WireText {
    let source = v.to_json();
    let bytes = source.as_bytes();
    let mut out = Vec::new();
    let mut depth = 0usize;
    let mut string = false;
    let mut escape = false;
    fn newline(out: &mut Vec<u8>, depth: usize) {
        out.push(b'\n');
        out.extend(std::iter::repeat_n(b' ', depth * 2));
    }
    for (i, &b) in bytes.iter().enumerate() {
        if string {
            out.push(b);
            if escape {
                escape = false
            } else if b == b'\\' {
                escape = true
            } else if b == b'"' {
                string = false
            }
            continue;
        }
        match b {
            b'"' => {
                string = true;
                out.push(b);
            }
            b'{' | b'[' => {
                out.push(b);
                depth += 1;
                if !matches!(bytes.get(i + 1), Some(b'}' | b']')) {
                    newline(&mut out, depth);
                }
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
                if !matches!(
                    i.checked_sub(1).and_then(|i| bytes.get(i)),
                    Some(b'{' | b'[')
                ) {
                    newline(&mut out, depth);
                }
                out.push(b);
            }
            b',' => {
                out.push(b);
                newline(&mut out, depth);
            }
            b':' => out.extend_from_slice(b": "),
            _ => out.push(b),
        }
    }
    out.push(b'\n');
    String::from_utf8(out)
        .expect("JS JSON serialization UTF8")
        .into()
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccessChoice {
    pub id: String,
    pub network_access: String,
}
impl AccessChoice {
    pub fn from_wire(v: &W) -> R<Self> {
        let id = str_field(v, "id")
            .filter(|s| !s.is_empty())
            .ok_or_else(|| err("set_access", "Invalid access choice"))?;
        let network = str_field(v, "network_access")
            .filter(|s| matches!(*s, "none" | "internet_client"))
            .ok_or_else(|| err("set_access", "Invalid access choice"))?;
        if str_field(v, "filesystem_access") != Some("read_write") {
            return Err(err("set_access", "Invalid access choice"));
        }
        Ok(Self {
            id: id.to_owned(),
            network_access: network.to_owned(),
        })
    }
    pub fn to_wire(&self) -> W {
        obj([
            ("id", st(&self.id)),
            ("filesystem_access", st("read_write")),
            ("network_access", st(&self.network_access)),
        ])
    }
    fn validate(&self) -> R<()> {
        Self::from_wire(&self.to_wire()).map(|_| ())
    }
    fn apply(&self, r: &mut WireObject) {
        put(r, "access", st(&self.id));
        put(r, "filesystem_access", st("read_write"));
        put(r, "network_access", st(&self.network_access));
    }
}
pub const FILESYSTEM_MODES: [&str; 4] = [
    "workspace_rw_deny",
    "workspace_rw_ask",
    "workspace_rw_auto",
    "workspace_ro_ask",
];
fn mode(v: Option<&W>, file: &Path, op: &str) -> R<String> {
    if let Some(v) = v {
        if let Some(s) = v.as_str().filter(|s| FILESYSTEM_MODES.contains(s)) {
            return Ok(s.to_owned());
        }
        return Err(data_err(
            op,
            "Invalid saved filesystem mode",
            obj([("file", path_value(file))]),
        ));
    }
    Ok("workspace_rw_deny".into())
}
fn host_loopback(v: Option<&W>, file: &Path, op: &str) -> R<bool> {
    match v {
        None => Ok(false),
        Some(W::Bool(b)) => Ok(*b),
        _ => Err(data_err(
            op,
            "Invalid saved localhost permission",
            obj([("file", path_value(file))]),
        )),
    }
}
#[derive(Clone, Debug)]
pub struct SendPermissionSelection {
    pub access: AccessChoice,
    pub filesystem_mode: Option<String>,
    pub host_loopback: Option<bool>,
    pub read_only_folders: Option<Vec<String>>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PermissionSnapshot {
    pub mode: String,
    pub host_loopback: bool,
    pub read_only_folders: Vec<String>,
}
impl PermissionSnapshot {
    pub fn to_wire(&self) -> W {
        obj([
            ("mode", st(&self.mode)),
            ("hostLoopback", W::Bool(self.host_loopback)),
            ("readOnlyFolders", paths_wire(&self.read_only_folders)),
        ])
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FolderInspection {
    pub paths: Vec<String>,
    pub changed: bool,
}
impl FolderInspection {
    pub fn to_wire(&self) -> W {
        obj([
            ("paths", paths_wire(&self.paths)),
            ("changed", W::Bool(self.changed)),
        ])
    }
}
fn paths_wire(paths: &[String]) -> W {
    W::Array(paths.iter().map(|p| st(p)).collect())
}
fn paths_shape(paths: &[String]) -> bool {
    paths.len() <= 256
        && paths
            .iter()
            .all(|s| !s.trim().is_empty() && !s.contains('\0') && Path::new(s).is_absolute())
}
fn saved_paths(v: Option<&W>, file: &Path) -> R<Vec<String>> {
    let Some(v) = v else { return Ok(vec![]) };
    v.as_array()
        .and_then(|a| {
            a.iter()
                .map(|s| s.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()
        })
        .ok_or_else(|| {
            data_err(
                "read_only_folders",
                "Invalid saved read-only directory list",
                obj([("file", path_value(file))]),
            )
        })
}
fn canonical_text(p: &Path) -> R<String> {
    let s = p.to_str().ok_or_else(|| {
        err(
            "read_only_folders",
            "Directory path cannot be represented in the native wire",
        )
    })?;
    #[cfg(windows)]
    {
        if let Some(s) = s.strip_prefix(r"\\?\UNC\") {
            return Ok(format!(r"\\{s}"));
        }
        if let Some(s) = s
            .strip_prefix(r"\\?\")
            .filter(|s| s.as_bytes().get(1) == Some(&b':'))
        {
            return Ok(s.to_owned());
        }
    }
    Ok(s.to_owned())
}
pub fn validate_read_only_folders(paths: &[String]) -> R<Vec<String>> {
    if !paths_shape(paths) {
        return Err(err(
            "read_only_folders",
            "Expected up to 256 absolute directory paths",
        ));
    }
    let mut seen = HashSet::new();
    let mut result = vec![];
    for selected in paths {
        let p = Path::new(selected);
        let canonical =
            fs::canonicalize(p).map_err(|c| io_err("read_only_folders", "realpath", p, &c))?;
        if !fs::metadata(&canonical)
            .map_err(|c| io_err("read_only_folders", "stat", &canonical, &c))?
            .is_dir()
        {
            return Err(data_err(
                "read_only_folders",
                "Read-only permission accepts directories only",
                obj([("path", st(selected))]),
            ));
        }
        let path = canonical_text(&canonical)?;
        let key = if cfg!(windows) {
            path.to_lowercase()
        } else {
            path.clone()
        };
        if !seen.insert(key) {
            return Err(data_err(
                "read_only_folders",
                "Duplicate read-only directory",
                obj([("path", st(selected))]),
            ));
        }
        result.push(path);
    }
    Ok(result)
}
fn filter_read_only_folders(paths: &[String], file: &Path) -> R<FolderInspection> {
    if !paths_shape(paths) {
        return Err(data_err(
            "read_only_folders",
            "Invalid saved read-only directory list",
            obj([("file", path_value(file))]),
        ));
    }
    let mut result = vec![];
    for path in paths {
        let p = Path::new(path);
        match fs::canonicalize(p).and_then(fs::metadata) {
            Ok(m) if m.is_dir() => result.push(path.clone()),
            Ok(_) => {}
            Err(c)
                if matches!(
                    c.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) => {}
            Err(c) => return Err(io_err("read_only_folders", "realpath/stat", p, &c)),
        }
    }
    Ok(FolderInspection {
        changed: result.len() != paths.len(),
        paths: result,
    })
}

type Slot = Mutex<Vec<(Uuid, NativeFileLock)>>;
struct OwnerState {
    slots: SyncMutex<HashMap<String, Weak<Slot>>>,
    closing: AtomicBool,
    orphan_errors: SyncMutex<Vec<WireHhError>>,
}
/// Owns routing to opening/live Native handles. The per-path gate is held only
/// across an actual open/read/close operation; no waiting on timer or retrying
/// external contention. Short readers finish before new writers open.
#[derive(Clone)]
pub struct RepositoryPermissionOwner {
    state: Arc<OwnerState>,
    require_identity: bool,
}
impl Default for RepositoryPermissionOwner {
    fn default() -> Self {
        Self::new(true)
    }
}
impl RepositoryPermissionOwner {
    pub fn new(require_conversation_identity: bool) -> Self {
        Self {
            state: Arc::new(OwnerState {
                slots: SyncMutex::new(HashMap::new()),
                closing: AtomicBool::new(false),
                orphan_errors: SyncMutex::new(vec![]),
            }),
            require_identity: require_conversation_identity,
        }
    }
    fn admission(&self) -> R<()> {
        if self.state.closing.load(Ordering::Acquire) {
            Err(err(
                "access",
                "Repository permission owner is closing or closed",
            ))
        } else {
            Ok(())
        }
    }
    fn slot(&self, file: &Path) -> R<Arc<Slot>> {
        let key = path_key(file)?;
        let mut slots = self.state.slots.lock().expect("permission slots lock");
        self.admission()?;
        slots.retain(|_, slot| slot.strong_count() > 0);
        if let Some(slot) = slots.get(&key).and_then(Weak::upgrade) {
            return Ok(slot);
        }
        let slot = Arc::new(Mutex::new(vec![]));
        slots.insert(key, Arc::downgrade(&slot));
        Ok(slot)
    }
    pub async fn lock_file(&self, file: &Path, executable: &Path) -> R<OwnedRepositoryLease> {
        let slot = self.slot(file)?;
        let mut g = slot.lock().await;
        self.admission()?;
        // A second independent writer reaches the Native lock once. Do not
        // turn a true external/native contention into a waiting loop.
        let native = NativeFileLock::open(executable, file).await?;
        let id = Uuid::new_v4();
        g.push((id, native.clone()));
        drop(g);
        Ok(OwnedRepositoryLease {
            slot,
            id,
            native: Some(native),
            close_result: None,
            state: self.state.clone(),
        })
    }
    pub async fn read_locked_file(&self, file: &Path, executable: &Path) -> R<WireText> {
        let slot = self.slot(file)?;
        let mut g = slot.lock().await;
        self.admission()?;
        if let Some((id, native)) = g.first().cloned() {
            if !native.is_closing() {
                return native.read().await;
            }
            let result = native.close().await;
            g.retain(|(i, _)| *i != id);
            result?;
        }
        let lock = NativeFileLock::open(executable, file).await?;
        let result = lock.read().await;
        read_cleanup(file, result, lock.close().await)
    }
    pub async fn close_all(&self) -> R<()> {
        self.state.closing.store(true, Ordering::Release);
        let slots: Vec<_> = self
            .state
            .slots
            .lock()
            .expect("permission slots lock")
            .values()
            .filter_map(Weak::upgrade)
            .collect();
        let mut errors = vec![];
        for slot in slots {
            let mut g = slot.lock().await;
            // Preserve admitted handles if this caller drops its future.
            while let Some((id, native)) = g.first().cloned() {
                if let Err(e) = native.close().await {
                    errors.push(e)
                }
                g.retain(|(i, _)| *i != id);
            }
        }
        errors.append(
            &mut self
                .state
                .orphan_errors
                .lock()
                .expect("permission cleanup lock"),
        );
        if errors.is_empty() {
            Ok(())
        } else {
            let mut e = err("access", "Failed to release native file locks");
            e.causes = errors;
            Err(e)
        }
    }
    async fn document(&self, link: &RepositoryLink, exe: &Path) -> R<W> {
        let text = self.read_locked_file(&link.repository_file, exe).await?;
        repository(
            &text,
            &link.repository_file,
            &link.repository_path,
            self.require_identity,
        )
    }
    async fn edit<T>(
        &self,
        link: &RepositoryLink,
        exe: &Path,
        change: impl FnOnce(&mut W) -> R<(T, bool)>,
    ) -> R<T> {
        let mut lease = self.lock_file(&link.repository_file, exe).await?;
        let result = async {
            let raw = lease.read().await?;
            let mut document = repository(
                &raw,
                &link.repository_file,
                &link.repository_path,
                self.require_identity,
            )?;
            let (result, changed) = change(&mut document)?;
            if changed {
                lease.write(pretty(&document)).await?;
                lease.commit().await?;
            }
            Ok(result)
        }
        .await;
        cleanup(result, lease.close().await)
    }
    pub async fn read_access(
        &self,
        link: &RepositoryLink,
        exe: &Path,
        choices: &[AccessChoice],
    ) -> R<AccessChoice> {
        let d = self.document(link, exe).await?;
        let r = repo(&d);
        choices
            .iter()
            .find(|c| {
                get(r, "network_access").and_then(W::as_str) == Some(c.network_access.as_str())
                    && get(r, "filesystem_access").and_then(W::as_str) == Some("read_write")
                    && get(r, "access")
                        .and_then(W::as_str)
                        .is_some_and(|s| s == "pending" || s == c.id)
            })
            .cloned()
            .ok_or_else(|| {
                let mut data = WireObject::new();
                put(&mut data, "file", path_value(&link.repository_file));
                for k in ["access", "network_access", "filesystem_access"] {
                    if let Some(v) = get(r, k) {
                        put(&mut data, k, v.clone());
                    }
                }
                data_err(
                    "read_access",
                    "Persisted repository permission is invalid",
                    W::Object(data),
                )
            })
    }
    pub async fn save_access(
        &self,
        link: &RepositoryLink,
        exe: &Path,
        choice: &AccessChoice,
    ) -> R<()> {
        choice.validate()?;
        self.edit(link, exe, |d| {
            choice.apply(repo_mut(d));
            Ok(((), true))
        })
        .await
    }
    pub async fn read_filesystem_mode(&self, link: &RepositoryLink, exe: &Path) -> R<String> {
        let d = self.document(link, exe).await?;
        mode(
            get(repo(&d), "filesystem_mode"),
            &link.repository_file,
            "read_filesystem_mode",
        )
    }
    pub async fn save_filesystem_mode(
        &self,
        link: &RepositoryLink,
        exe: &Path,
        selected: &str,
    ) -> R<()> {
        if !FILESYSTEM_MODES.contains(&selected) {
            return Err(err("set_filesystem_mode", "Unknown filesystem mode"));
        }
        self.edit(link, exe, |d| {
            put(repo_mut(d), "filesystem_mode", st(selected));
            Ok(((), true))
        })
        .await
    }
    pub async fn read_host_loopback(&self, link: &RepositoryLink, exe: &Path) -> R<bool> {
        let d = self.document(link, exe).await?;
        host_loopback(
            get(repo(&d), "host_loopback"),
            &link.repository_file,
            "read_host_loopback",
        )
    }
    pub async fn save_host_loopback(
        &self,
        link: &RepositoryLink,
        exe: &Path,
        enabled: bool,
    ) -> R<()> {
        self.edit(link, exe, |d| {
            put(repo_mut(d), "host_loopback", W::Bool(enabled));
            Ok(((), true))
        })
        .await
    }
    pub async fn read_read_only_folders(
        &self,
        link: &RepositoryLink,
        exe: &Path,
    ) -> R<Vec<String>> {
        let d = self.document(link, exe).await?;
        validate_read_only_folders(&saved_paths(
            get(repo(&d), "read_only_folders"),
            &link.repository_file,
        )?)
    }
    pub async fn save_read_only_folders(
        &self,
        link: &RepositoryLink,
        exe: &Path,
        paths: &[String],
    ) -> R<Vec<String>> {
        let paths = validate_read_only_folders(paths)?;
        self.edit(link, exe, |d| {
            put(repo_mut(d), "read_only_folders", paths_wire(&paths));
            Ok((paths, true))
        })
        .await
    }
    pub async fn inspect_read_only_folders(
        &self,
        link: &RepositoryLink,
        exe: &Path,
    ) -> R<FolderInspection> {
        let d = self.document(link, exe).await?;
        let stored = get(repo(&d), "read_only_folders").filter(|v| !v.is_null());
        filter_read_only_folders(
            &saved_paths(stored, &link.repository_file)?,
            &link.repository_file,
        )
    }
    pub async fn prune_read_only_folders(
        &self,
        link: &RepositoryLink,
        exe: &Path,
    ) -> R<FolderInspection> {
        self.edit(link, exe, |d| {
            let stored = get(repo(d), "read_only_folders").filter(|v| !v.is_null());
            let result = filter_read_only_folders(
                &saved_paths(stored, &link.repository_file)?,
                &link.repository_file,
            )?;
            if result.changed {
                put(repo_mut(d), "read_only_folders", paths_wire(&result.paths));
            }
            let changed = result.changed;
            Ok((result, changed))
        })
        .await
    }
    pub async fn save_send_permissions(
        &self,
        link: &RepositoryLink,
        exe: &Path,
        selection: &SendPermissionSelection,
    ) -> R<PermissionSnapshot> {
        selection.access.validate()?;
        self.edit(link, exe, |d| {
            let r = repo(d);
            let mode = match &selection.filesystem_mode {
                Some(s) if FILESYSTEM_MODES.contains(&s.as_str()) => s.clone(),
                Some(_) => return Err(err("set_filesystem_mode", "Unknown filesystem mode")),
                None => mode(
                    get(r, "filesystem_mode"),
                    &link.repository_file,
                    "set_filesystem_mode",
                )?,
            };
            let loopback = match selection.host_loopback {
                Some(b) => b,
                None => host_loopback(
                    get(r, "host_loopback"),
                    &link.repository_file,
                    "set_host_loopback",
                )?,
            };
            let paths = match &selection.read_only_folders {
                Some(paths) => paths.clone(),
                None => saved_paths(get(r, "read_only_folders"), &link.repository_file)?,
            };
            let paths = validate_read_only_folders(&paths)?;
            let r = repo_mut(d);
            selection.access.apply(r);
            put(r, "filesystem_mode", st(&mode));
            put(r, "host_loopback", W::Bool(loopback));
            if selection.read_only_folders.is_some() {
                put(r, "read_only_folders", paths_wire(&paths));
            }
            Ok((
                PermissionSnapshot {
                    mode,
                    host_loopback: loopback,
                    read_only_folders: paths,
                },
                true,
            ))
        })
        .await
    }
    pub async fn acquire_access(
        &self,
        link: &RepositoryLink,
        exe: &Path,
        choice: &AccessChoice,
        expected_host_loopback: bool,
    ) -> R<AccessLease> {
        choice.validate()?;
        let mut lease = self.lock_file(&link.repository_file, exe).await?;
        let result = async {
            let raw = lease.read().await?;
            let mut d = repository(
                &raw,
                &link.repository_file,
                &link.repository_path,
                self.require_identity,
            )?;
            let r = repo(&d);
            if get(r, "access").and_then(W::as_str) != Some(choice.id.as_str())
                || get(r, "network_access").and_then(W::as_str)
                    != Some(choice.network_access.as_str())
                || get(r, "filesystem_access").and_then(W::as_str) != Some("read_write")
                || host_loopback(
                    get(r, "host_loopback"),
                    &link.repository_file,
                    "acquire_access",
                )? != expected_host_loopback
            {
                return Err(err(
                    "acquire_access",
                    "Permission changed before the native lock was acquired",
                ));
            }
            put(repo_mut(&mut d), "access", st("pending"));
            lease.write(pretty(&d)).await?;
            Ok(())
        }
        .await;
        if let Err(e) = result {
            return cleanup(Err(e), lease.close().await);
        }
        Ok(AccessLease {
            network_access: choice.network_access.clone(),
            host_loopback: expected_host_loopback,
            lease,
        })
    }
    pub async fn set_permission(
        &self,
        link: &RepositoryLink,
        exe: &Path,
        field: &str,
        value: &W,
        choices: &[AccessChoice],
    ) -> R<()> {
        match field {
            "access" => {
                let choice = choices
                    .iter()
                    .find(|c| value.as_str() == Some(c.id.as_str()))
                    .ok_or_else(|| err("set_access", "Unknown access choice"))?;
                self.save_access(link, exe, choice).await
            }
            "filesystem_mode" => {
                self.save_filesystem_mode(
                    link,
                    exe,
                    value
                        .as_str()
                        .ok_or_else(|| err("set_filesystem_mode", "Unknown filesystem mode"))?,
                )
                .await
            }
            "host_loopback" => {
                self.save_host_loopback(
                    link,
                    exe,
                    value
                        .as_bool()
                        .ok_or_else(|| err("set_host_loopback", "Invalid localhost permission"))?,
                )
                .await
            }
            _ => Err(err("set_permission", "Unknown permission field")),
        }
    }
}
pub struct OwnedRepositoryLease {
    slot: Arc<Slot>,
    id: Uuid,
    native: Option<NativeFileLock>,
    close_result: Option<R<()>>,
    state: Arc<OwnerState>,
}
impl OwnedRepositoryLease {
    fn native(&self) -> R<&NativeFileLock> {
        self.native
            .as_ref()
            .ok_or_else(|| err("access", "File lock is closed"))
    }
    pub async fn read(&self) -> R<WireText> {
        self.native()?.read().await
    }
    pub async fn write(&self, text: WireText) -> R<()> {
        self.native()?.write(text).await
    }
    pub async fn commit(&self) -> R<()> {
        self.native()?.commit().await
    }
    pub async fn restore(&self) -> R<()> {
        self.native()?.restore().await
    }
    pub async fn close(&mut self) -> R<()> {
        let Some(native) = self.native.as_ref() else {
            return self
                .close_result
                .clone()
                .expect("closed lease has exit receipt");
        };
        let mut g = self.slot.lock().await;
        let result = native.close().await;
        g.retain(|(id, _)| *id != self.id);
        self.native = None;
        self.close_result = Some(result.clone());
        result
    }
}
impl Drop for OwnedRepositoryLease {
    fn drop(&mut self) {
        if let Some(native) = self.native.take() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                let (slot, id, state) = (self.slot.clone(), self.id, self.state.clone());
                handle.spawn(async move {
                    let mut g = slot.lock().await;
                    if let Err(e) = native.close().await {
                        state
                            .orphan_errors
                            .lock()
                            .expect("permission cleanup lock")
                            .push(e);
                    }
                    g.retain(|(i, _)| *i != id);
                });
            }
            // If the runtime is already gone, no success receipt is published;
            // dropping the final Native handle initiates actual EOF cleanup.
        }
    }
}
pub struct AccessLease {
    pub network_access: String,
    pub host_loopback: bool,
    lease: OwnedRepositoryLease,
}
impl AccessLease {
    pub async fn close(&mut self) -> R<()> {
        self.lease.close().await
    }
    pub async fn read(&self) -> R<WireText> {
        self.lease.read().await
    }
}
impl RepositoryFileLease for OwnedRepositoryLease {
    fn read(&mut self) -> BoxFuture<'_, R<WireText>> {
        Box::pin(async move { OwnedRepositoryLease::read(self).await })
    }
    fn write(&mut self, text: WireText) -> BoxFuture<'_, R<()>> {
        Box::pin(async move { OwnedRepositoryLease::write(self, text).await })
    }
    fn commit(&mut self) -> BoxFuture<'_, R<()>> {
        Box::pin(async move { OwnedRepositoryLease::commit(self).await })
    }
    fn close(&mut self) -> BoxFuture<'_, R<()>> {
        Box::pin(async move { OwnedRepositoryLease::close(self).await })
    }
}
impl RepositoryMetadataLock for RepositoryPermissionOwner {
    fn lock_file(
        &self,
        file: PathBuf,
        executable: PathBuf,
    ) -> BoxFuture<'_, R<Box<dyn RepositoryFileLease>>> {
        Box::pin(async move {
            Ok(
                Box::new(RepositoryPermissionOwner::lock_file(self, &file, &executable).await?)
                    as Box<dyn RepositoryFileLease>,
            )
        })
    }
    fn read_locked_file(&self, file: PathBuf, executable: PathBuf) -> BoxFuture<'_, R<WireText>> {
        Box::pin(async move {
            RepositoryPermissionOwner::read_locked_file(self, &file, &executable).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn metadata_preserves_unknown_utf16_and_rejects_foreign_identity() {
        let root = std::env::temp_dir().join("repo-permission");
        let file = root.join("id").join("repo.json");
        let raw=serde_json::json!({"conversation_id":"id","repository":{"path":root,"access":"none"},"other":[{},[],"x"]}).to_string();
        let v = repository(&raw.into(), &file, &root, true).unwrap();
        let text = pretty(&v);
        assert_eq!(W::parse_js(text.as_str().unwrap()).unwrap(), v);
        assert!(
            repository(
                &pretty(&v),
                &root.join("other").join("repo.json"),
                &root,
                true
            )
            .is_err()
        );
        let w = W::parse_js(r#"{"x":"\ud800","y":[{},"a,b",[]]}"#).unwrap();
        assert_eq!(W::parse_js(pretty(&w).as_str().unwrap()).unwrap(), w);
    }
    #[test]
    fn folder_validation_and_prune_preserve_spelling() {
        let root = std::env::temp_dir().join(format!("hh-permission-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let dir = root.join("dir");
        fs::create_dir(&dir).unwrap();
        let file = root.join("file");
        fs::write(&file, b"x").unwrap();
        let selected = dir.to_string_lossy().into_owned();
        assert_eq!(
            validate_read_only_folders(&[selected.clone()])
                .unwrap()
                .len(),
            1
        );
        assert!(validate_read_only_folders(&[selected.clone(), selected.clone()]).is_err());
        assert!(validate_read_only_folders(&[file.to_string_lossy().into_owned()]).is_err());
        let inspection = filter_read_only_folders(
            &[
                selected.clone(),
                file.to_string_lossy().into_owned(),
                root.join("missing").to_string_lossy().into_owned(),
            ],
            &root.join("repo.json"),
        )
        .unwrap();
        assert_eq!(
            inspection,
            FolderInspection {
                paths: vec![selected],
                changed: true
            }
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn defaults_only_absent_not_malformed() {
        let file = Path::new("repo.json");
        assert_eq!(
            mode(None, file, "read_filesystem_mode").unwrap(),
            "workspace_rw_deny"
        );
        assert!(mode(Some(&W::Null), file, "read_filesystem_mode").is_err());
        assert!(!host_loopback(None, file, "read_host_loopback").unwrap());
        assert!(host_loopback(Some(&st("false")), file, "read_host_loopback").is_err());
    }
}
