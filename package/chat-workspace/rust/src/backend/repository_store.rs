//! Local repository metadata, index and active-model persistence.
//! No Root database, remote deletion authority, native-lock implementation or retry.
use super::model_catalog::ModelSelectionStore;
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue as W},
};
use futures_util::future::BoxFuture;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::json;
use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{Mutex as AsyncMutex, MutexGuard};
use uuid::Uuid;

pub type RepositoryResult<T> = Result<T, WireHhError>;
type R<T> = RepositoryResult<T>;
const SOURCE: &str = "chat_workspace_repository";
const COLUMNS: &str =
    "conversation_id, repository_path, repository_file, model_directory, chat_vendor_extension_id";

fn fail(op: &str, msg: &str, data: Vec<W>) -> WireHhError {
    let mut e: WireHhError = HhError::new(SOURCE, op, "state_error", msg).into();
    e.data = data;
    e
}
fn id_data(id: &str) -> Vec<W> {
    vec![json!({"conversationId":id}).into()]
}
fn path_data(key: &str, p: &Path) -> Vec<W> {
    vec![json!({(key):p.to_string_lossy()}).into()]
}
fn io_error(op: &str, api: &str, p: &Path, e: &io::Error) -> WireHhError {
    let mut out = HhError::from_std_error(SOURCE, op, e);
    out.data
        .push(json!({"api":api,"path":p.to_string_lossy(),"code":e.raw_os_error()}));
    out.into()
}
fn rename_error(op: &str, from: &Path, to: &Path, e: &io::Error) -> WireHhError {
    let mut err = io_error(op, "rename", from, e);
    err.data
        .push(json!({"destination":to.to_string_lossy()}).into());
    err
}
fn sql_error(op: &str, api: &str, path: &Path, e: &rusqlite::Error) -> WireHhError {
    let mut out = HhError::from_std_error(SOURCE, op, e);
    out.data
        .push(json!({"api":api,"path":path.to_string_lossy()}));
    if let rusqlite::Error::SqliteFailure(code, message) = e {
        out.data.push(json!({"category":"sqlite","code":code.extended_code,"sqlite_code":format!("{:?}",code.code),"sqlite_message":message}));
    }
    out.into()
}
fn with_cause(mut error: WireHhError, cause: WireHhError) -> WireHhError {
    error.causes.push(cause);
    error
}
fn combine<T>(work: R<T>, cleanup: R<()>) -> R<T> {
    match (work, cleanup) {
        (Ok(v), Ok(())) => Ok(v),
        (Err(e), Ok(())) | (Ok(_), Err(e)) => Err(e),
        (Err(mut e), Err(c)) => {
            e.causes.push(c);
            Err(e)
        }
    }
}
fn dual(
    op: &str,
    message: &str,
    data: Vec<W>,
    work: WireHhError,
    cleanup: WireHhError,
) -> WireHhError {
    let mut e: WireHhError = HhError::new("desktop", op, "protocol_error", message).into();
    e.data = data;
    e.causes = vec![work, cleanup];
    e
}
fn valid_id(id: &str) -> bool {
    let mut b = id.bytes();
    id.len() <= 160
        && b.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && b.all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn require_id(id: &str) -> R<()> {
    if !valid_id(id) {
        return Err(fail(
            "repository_link",
            "Invalid conversation ID",
            id_data(id),
        ));
    }
    Ok(())
}
fn require_vendor(id: Option<&str>) -> R<()> {
    if let Some(id) = id {
        let mut b = id.bytes();
        if id.len() > 80
            || !b.next().is_some_and(|b| b.is_ascii_lowercase())
            || !b.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(fail(
                "repository_link",
                "Invalid vendor extension ID",
                vec![json!({"extensionId":id}).into()],
            ));
        }
    }
    Ok(())
}
fn normalize(path: &Path) -> PathBuf {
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
    out
}
fn absolute(path: &Path, op: &str) -> R<PathBuf> {
    std::path::absolute(path)
        .map(|p| normalize(&p))
        .map_err(|e| io_error(op, "resolve", path, &e))
}
fn same_path(a: &Path, b: &Path, op: &str) -> R<bool> {
    let a = absolute(a, op)?;
    let b = absolute(b, op)?;
    #[cfg(windows)]
    {
        Ok(a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase())
    }
    #[cfg(not(windows))]
    {
        Ok(a == b)
    }
}
fn path_string<'a>(path: &'a Path, op: &str) -> R<&'a str> {
    path.to_str().ok_or_else(|| {
        fail(
            op,
            "Filesystem path is not representable as a repository link",
            path_data("path", path),
        )
    })
}
fn real_directory(path: &Path, op: &str, message: &str, key: &str) -> R<()> {
    let info = fs::symlink_metadata(path).map_err(|e| io_error(op, "lstat", path, &e))?;
    if !info.is_dir() || info.file_type().is_symlink() {
        return Err(fail(op, message, path_data(key, path)));
    }
    Ok(())
}
fn trim_js(s: &str) -> &str {
    s.trim_matches(|c:char|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'))
}
fn decode_text(raw: &WireText, op: &str, path: &Path) -> R<W> {
    let source: String = char::decode_utf16(raw.utf16().iter().copied())
        .map(|c| match c {
            Ok(c) => c.to_string(),
            Err(e) => format!("\\u{:04x}", e.unpaired_surrogate()),
        })
        .collect();
    W::parse_js(&source).map_err(|e| {
        let mut error = HhError::from_std_error(SOURCE, op, &e);
        error
            .data
            .push(json!({"api":"JSON.parse","path":path.to_string_lossy()}));
        let mut error: WireHhError = error.into();
        error.data.push(W::Object(
            [(WireText::from("payload"), W::String(raw.clone()))]
                .into_iter()
                .collect(),
        ));
        error
    })
}
fn object<const N: usize>(a: [(&str, W); N]) -> W {
    W::Object(a.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn string(s: &str) -> W {
    W::String(s.into())
}
fn pretty(value: &W) -> String {
    // The wire serializer retains UTF16 escapes and numeric spelling; format
    // the JSON token stream without decoding strings through serde_json.
    let raw = value.to_json();
    let mut out = String::new();
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if in_string {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
            continue;
        }
        match c {
            '"' => {
                in_string = true;
                out.push(c);
            }
            '{' | '[' => {
                out.push(c);
                let close = if c == '{' { '}' } else { ']' };
                if chars.peek() == Some(&close) {
                    out.push(chars.next().expect("peek"));
                } else {
                    depth += 1;
                    out.push('\n');
                    out.push_str(&"  ".repeat(depth));
                }
            }
            '}' | ']' => {
                depth = depth.saturating_sub(1);
                out.push('\n');
                out.push_str(&"  ".repeat(depth));
                out.push(c);
            }
            ',' => {
                out.push_str(",\n");
                out.push_str(&"  ".repeat(depth));
            }
            ':' => out.push_str(": "),
            _ => out.push(c),
        }
    }
    out.push('\n');
    out
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceRepositoryConfig {
    pub workspace_root: PathBuf,
    pub config_path: PathBuf,
}
pub fn read_workspace_repository_config(config_path: &Path) -> R<WorkspaceRepositoryConfig> {
    let path = absolute(config_path, "workspace_config")?;
    let config_error = |cause| {
        with_cause(
            fail(
                "workspace_config",
                "Cannot read Chat Workspace configuration",
                path_data("path", &path),
            ),
            cause,
        )
    };
    let raw = fs::read(&path)
        .map_err(|e| config_error(io_error("workspace_config", "readFile", &path, &e)))?;
    let document: toml::Value =
        String::from_utf8_lossy(&raw)
            .parse()
            .map_err(|e: toml::de::Error| {
                config_error(HhError::from_std_error(SOURCE, "parse_toml", &e).into())
            })?;
    let directory = document
        .get("storage")
        .and_then(|v| v.get("workspace_db_directory"))
        .and_then(toml::Value::as_str)
        .filter(|v| !trim_js(v).is_empty())
        .ok_or_else(|| {
            fail(
                "workspace_config",
                "Missing storage.workspace_db_directory",
                path_data("path", &path),
            )
        })?;
    let parent = path.parent().ok_or_else(|| {
        fail(
            "workspace_config",
            "Cannot resolve Chat Workspace configuration directory",
            path_data("path", &path),
        )
    })?;
    Ok(WorkspaceRepositoryConfig {
        workspace_root: absolute(&parent.join(directory), "workspace_config")?,
        config_path: path,
    })
}

/// Link shape is validated on every SQL read. Path fields are never taken from
/// Root replies or untrusted repo.json without comparison against this owner.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RepositoryLink {
    pub conversation_id: String,
    pub repository_path: PathBuf,
    pub repository_file: PathBuf,
    pub model_directory: PathBuf,
    pub chat_vendor_extension_id: Option<String>,
}
impl RepositoryLink {
    pub fn to_wire(&self) -> W {
        let mut result = object([
            ("conversationId", string(&self.conversation_id)),
            (
                "repositoryPath",
                string(&self.repository_path.to_string_lossy()),
            ),
            (
                "repositoryFile",
                string(&self.repository_file.to_string_lossy()),
            ),
            (
                "modelDirectory",
                string(&self.model_directory.to_string_lossy()),
            ),
        ]);
        if let (Some(vendor), W::Object(o)) = (&self.chat_vendor_extension_id, &mut result) {
            o.insert(
                "chat_vendor".into(),
                object([("extension_id", string(vendor))]),
            );
        }
        result
    }
}
/// The permission owner is the only native-file-lock authority. The store
/// uses its shared reader and exclusive lease, never a second raw reader.
pub trait RepositoryMetadataLock: Send + Sync {
    fn lock_file(
        &self,
        file: PathBuf,
        executable: PathBuf,
    ) -> BoxFuture<'_, R<Box<dyn RepositoryFileLease>>>;
    fn read_locked_file(&self, file: PathBuf, executable: PathBuf) -> BoxFuture<'_, R<WireText>>;
}
pub trait RepositoryFileLease: Send {
    fn read(&mut self) -> BoxFuture<'_, R<WireText>>;
    fn write(&mut self, text: WireText) -> BoxFuture<'_, R<()>>;
    fn commit(&mut self) -> BoxFuture<'_, R<()>>;
    fn close(&mut self) -> BoxFuture<'_, R<()>>;
}
/// Holds local admission until the permission operation or lease acquisition
/// completes. The returned native lease continues to own the OS lock.
pub struct PermissionLink<'a> {
    pub link: RepositoryLink,
    pub executable: PathBuf,
    _lane: MutexGuard<'a, ()>,
}
struct State {
    db: Option<Connection>,
    staged: HashSet<String>,
}
pub struct RepositoryStore {
    pub workspace_root: PathBuf,
    pub db_path: PathBuf,
    native_executable: PathBuf,
    locks: Arc<dyn RepositoryMetadataLock>,
    state: Mutex<State>,
    lane: AsyncMutex<()>,
}
fn closed() -> WireHhError {
    fail(
        "workspace_store",
        "Workspace repository store is closed",
        vec![],
    )
}
fn database(state: &State) -> R<&Connection> {
    state.db.as_ref().ok_or_else(closed)
}
fn row_link(row: &rusqlite::Row<'_>) -> rusqlite::Result<RepositoryLink> {
    Ok(RepositoryLink {
        conversation_id: row.get(0)?,
        repository_path: PathBuf::from(row.get::<_, String>(1)?),
        repository_file: PathBuf::from(row.get::<_, String>(2)?),
        model_directory: PathBuf::from(row.get::<_, String>(3)?),
        chat_vendor_extension_id: row.get(4)?,
    })
}
fn tombstone_id(name: &str) -> Option<&str> {
    let rest = name.strip_prefix(".unlinked-")?;
    let split = rest.len().checked_sub(37)?;
    if !rest.is_char_boundary(split)
        || !rest.is_char_boundary(split + 1)
        || rest.as_bytes().get(split) != Some(&b'-')
    {
        return None;
    }
    let (id, uuid) = (&rest[..split], &rest[split + 1..]);
    if !valid_id(id)
        || uuid.len() != 36
        || !uuid.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_digit() || matches!(b, b'a'..=b'f')
            }
        })
    {
        return None;
    }
    Some(id)
}
impl RepositoryStore {
    pub fn open(
        workspace_root: &Path,
        native_executable: &Path,
        locks: Arc<dyn RepositoryMetadataLock>,
    ) -> R<Arc<Self>> {
        if !workspace_root.is_absolute() {
            return Err(fail(
                "workspace_open",
                "Workspace metadata root must be an absolute directory",
                vec![],
            ));
        }
        if !native_executable.is_absolute() {
            return Err(fail(
                "workspace_open",
                "A native file-lock executable is required",
                vec![],
            ));
        }
        let root = absolute(workspace_root, "workspace_open")?;
        fs::create_dir_all(&root).map_err(|e| io_error("workspace_open", "mkdir", &root, &e))?;
        real_directory(
            &root,
            "workspace_open",
            "Workspace metadata root must be a real directory",
            "workspaceRoot",
        )?;
        let db_path = root.join("workspace.sqlite");
        let connection = Connection::open(&db_path)
            .map_err(|e| sql_error("workspace_open", "sqlite3_open_v2", &db_path, &e))?;
        let init = (|| {
            // No SQLite busy handler may wait/retry on an external writer.
            connection
                .busy_timeout(Duration::ZERO)
                .map_err(|e| sql_error("workspace_open", "sqlite3_busy_timeout", &db_path, &e))?;
            let mode: String = connection
                .query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0))
                .map_err(|e| sql_error("workspace_open", "journal_mode", &db_path, &e))?;
            if !mode.eq_ignore_ascii_case("delete") {
                return Err(fail(
                    "workspace_open",
                    "Workspace SQLite must use DELETE journaling for cross-database atomicity",
                    vec![
                        json!({"dbPath":db_path.to_string_lossy(),"mode":{"journal_mode":mode}})
                            .into(),
                    ],
                ));
            }
            connection.execute_batch("CREATE TABLE IF NOT EXISTS repository_links (conversation_id TEXT PRIMARY KEY, repository_path TEXT NOT NULL, repository_file TEXT NOT NULL, model_directory TEXT NOT NULL, chat_vendor_extension_id TEXT) STRICT")
                .map_err(|e|sql_error("workspace_open","sqlite3_exec",&db_path,&e))?;
            let mut query = connection
                .prepare("PRAGMA table_info(repository_links)")
                .map_err(|e| sql_error("workspace_open", "sqlite3_prepare_v2", &db_path, &e))?;
            let columns = query
                .query_map([], |r| r.get::<_, String>(1))
                .map_err(|e| sql_error("workspace_open", "sqlite3_step", &db_path, &e))?
                .collect::<rusqlite::Result<HashSet<_>>>()
                .map_err(|e| sql_error("workspace_open", "sqlite3_column", &db_path, &e))?;
            if ![
                "conversation_id",
                "repository_path",
                "repository_file",
                "model_directory",
                "chat_vendor_extension_id",
            ]
            .iter()
            .all(|c| columns.contains(*c))
            {
                return Err(fail(
                    "workspace_open",
                    "Workspace repository index schema is incompatible",
                    path_data("dbPath", &db_path),
                ));
            }
            Ok(())
        })();
        if let Err(e) = init {
            let close = connection
                .close()
                .map_err(|(_, e)| sql_error("workspace_open", "sqlite3_close", &db_path, &e));
            return combine(Err(e), close);
        }
        let store = Arc::new(Self {
            workspace_root: root,
            db_path,
            native_executable: native_executable.to_path_buf(),
            locks,
            state: Mutex::new(State {
                db: Some(connection),
                staged: HashSet::new(),
            }),
            lane: AsyncMutex::new(()),
        });
        if let Err(e) = store.recover_tombstones() {
            let close = store.close_index();
            return combine(Err(e), close);
        }
        Ok(store)
    }
    fn state(&self) -> R<std::sync::MutexGuard<'_, State>> {
        self.state.lock().map_err(|_| {
            fail(
                "workspace_store",
                "Workspace repository state lock poisoned",
                vec![],
            )
        })
    }
    fn record(&self, mut row: RepositoryLink) -> R<RepositoryLink> {
        require_id(&row.conversation_id)?;
        require_vendor(row.chat_vendor_extension_id.as_deref())?;
        let directory = self.workspace_root.join(&row.conversation_id);
        if !row.repository_path.is_absolute()
            || !row.repository_file.is_absolute()
            || !row.model_directory.is_absolute()
            || !same_path(&directory, &row.model_directory, "workspace_link")?
            || !same_path(
                &directory.join("repo.json"),
                &row.repository_file,
                "workspace_link",
            )?
        {
            return Err(fail(
                "workspace_link",
                "Repository link escapes its workspace metadata owner",
                id_data(&row.conversation_id),
            ));
        }
        row.repository_path = normalize(&row.repository_path);
        row.repository_file = normalize(&row.repository_file);
        row.model_directory = normalize(&row.model_directory);
        Ok(row)
    }
    fn get_inner(&self, state: &State, id: &str) -> R<Option<RepositoryLink>> {
        let db = database(state)?;
        require_id(id)?;
        let query = format!("SELECT {COLUMNS} FROM repository_links WHERE conversation_id=?");
        let row = db
            .query_row(&query, [id], row_link)
            .optional()
            .map_err(|e| sql_error("workspace_link", "sqlite3_step", &self.db_path, &e))?;
        row.map(|r| self.record(r)).transpose()
    }
    pub fn get(&self, id: &str) -> R<Option<RepositoryLink>> {
        let state = self.state()?;
        self.get_inner(&state, id)
    }
    pub fn list(&self) -> R<Vec<RepositoryLink>> {
        let state = self.state()?;
        let db = database(&state)?;
        let query = format!("SELECT {COLUMNS} FROM repository_links ORDER BY rowid");
        let mut stmt = db
            .prepare(&query)
            .map_err(|e| sql_error("workspace_link", "sqlite3_prepare_v2", &self.db_path, &e))?;
        let rows = stmt
            .query_map([], row_link)
            .map_err(|e| sql_error("workspace_link", "sqlite3_step", &self.db_path, &e))?;
        rows.map(|r| {
            r.map_err(|e| sql_error("workspace_link", "sqlite3_column", &self.db_path, &e))
                .and_then(|r| self.record(r))
        })
        .collect()
    }
    pub fn require_link(&self, id: &str) -> R<RepositoryLink> {
        let state = self.state()?;
        if state.staged.contains(id) {
            return Err(fail(
                "workspace_link",
                "Conversation metadata is staged for deletion",
                id_data(id),
            ));
        }
        self.get_inner(&state, id)?.ok_or_else(|| {
            fail(
                "workspace_link",
                "Conversation has no repository link",
                id_data(id),
            )
        })
    }
    pub async fn permission_link(&self, id: &str) -> R<PermissionLink<'_>> {
        let lane = self.lane.lock().await;
        let link = self.require_link(id)?;
        Ok(PermissionLink {
            link,
            executable: self.native_executable.clone(),
            _lane: lane,
        })
    }
    fn recover_tombstones(&self) -> R<()> {
        for entry in fs::read_dir(&self.workspace_root)
            .map_err(|e| io_error("workspace_recover", "readdir", &self.workspace_root, &e))?
        {
            let entry = entry
                .map_err(|e| io_error("workspace_recover", "readdir", &self.workspace_root, &e))?;
            let name = entry.file_name();
            let Some(id) = name.to_str().and_then(tombstone_id) else {
                continue;
            };
            let staged = entry.path();
            real_directory(
                &staged,
                "workspace_recover",
                "Staged workspace metadata is not a real directory",
                "stagedPath",
            )?;
            let original = self.workspace_root.join(id);
            if self.get(id)?.is_some() {
                match fs::symlink_metadata(&original){
                    Ok(_)=>return Err(fail("workspace_recover","Live workspace metadata conflicts with a staged folder",vec![json!({"original":original.to_string_lossy(),"stagedPath":staged.to_string_lossy()}).into()])),
                    Err(e) if e.kind()==io::ErrorKind::NotFound=>{},
                    Err(e)=>return Err(io_error("workspace_recover","lstat",&original,&e)),
                }
                fs::rename(&staged, &original)
                    .map_err(|e| rename_error("workspace_recover", &staged, &original, &e))?;
            } else {
                fs::remove_dir_all(&staged)
                    .map_err(|e| io_error("workspace_recover", "rm", &staged, &e))?;
            }
        }
        Ok(())
    }
    pub async fn link(
        &self,
        id: &str,
        repository: &Path,
        vendor: Option<&str>,
    ) -> R<RepositoryLink> {
        let _lane = self.lane.lock().await;
        {
            let state = self.state()?;
            database(&state)?;
        }
        require_id(id)?;
        require_vendor(vendor)?;
        if !repository.is_absolute() {
            return Err(fail(
                "repository_link",
                "Repository path must be absolute",
                path_data("repositoryPath", repository),
            ));
        }
        let repository = absolute(repository, "repository_link")?;
        if !fs::metadata(&repository)
            .map_err(|e| io_error("repository_link", "stat", &repository, &e))?
            .is_dir()
        {
            return Err(fail(
                "repository_link",
                "Repository path must be a directory",
                path_data("repositoryPath", &repository),
            ));
        }
        if self.get(id)?.is_some() {
            return Err(fail(
                "repository_link",
                "Conversation already has a repository link",
                id_data(id),
            ));
        }
        {
            if self.state()?.staged.contains(id) {
                return Err(fail(
                    "workspace_link",
                    "Conversation metadata is staged for deletion",
                    id_data(id),
                ));
            }
        }
        let directory = self.workspace_root.join(id);
        let file = directory.join("repo.json");
        let repository_text = path_string(&repository, "repository_link")?;
        let directory_text = path_string(&directory, "repository_link")?;
        let file_text = path_string(&file, "repository_link")?;
        let mut document = object([
            ("conversation_id", string(id)),
            ("database_file", string("conversation.db")),
            (
                "repository",
                object([
                    ("path", string(repository_text)),
                    ("access", string("none")),
                    ("filesystem_access", string("read_write")),
                    ("network_access", string("none")),
                ]),
            ),
        ]);
        if let (Some(vendor), W::Object(o)) = (vendor, &mut document) {
            o.insert(
                "chat_vendor".into(),
                object([("extension_id", string(vendor))]),
            );
        }
        // Do not remove a preexisting directory on an exclusive mkdir failure.
        fs::create_dir(&directory)
            .map_err(|e| io_error("repository_link", "mkdir", &directory, &e))?;
        let insert = (|| {
            let mut output = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&file)
                .map_err(|e| io_error("repository_link", "open", &file, &e))?;
            output
                .write_all(pretty(&document).as_bytes())
                .map_err(|e| io_error("repository_link", "writeFile", &file, &e))?;
            drop(output);
            let state = self.state()?;
            let db = database(&state)?;
            let changed=db.execute("INSERT INTO repository_links (conversation_id,repository_path,repository_file,model_directory,chat_vendor_extension_id) VALUES (?,?,?,?,?)",
                params![id,repository_text,file_text,directory_text,vendor]).map_err(|e|sql_error("repository_link","sqlite3_step",&self.db_path,&e))?;
            if changed != 1 {
                return Err(fail(
                    "repository_link",
                    "Repository link insertion did not create exactly one row",
                    id_data(id),
                ));
            }
            Ok(())
        })();
        if let Err(e) = insert {
            return match fs::remove_dir_all(&directory)
                .map_err(|e| io_error("rollback_link", "rm", &directory, &e))
            {
                Ok(()) => Err(e),
                Err(c) => Err(dual(
                    "repository_link",
                    "Link creation and rollback both failed",
                    id_data(id),
                    e,
                    c,
                )),
            };
        }
        // The INSERT committed. A later read failure must never delete a
        // committed link's directory; return the exact admitted link instead.
        Ok(RepositoryLink {
            conversation_id: id.to_owned(),
            repository_path: repository,
            repository_file: file,
            model_directory: directory,
            chat_vendor_extension_id: vendor.map(str::to_owned),
        })
    }
    fn validate_metadata(&self, document: W, link: &RepositoryLink) -> R<W> {
        let repository = document
            .get("repository")
            .and_then(|r| r.get("path"))
            .and_then(W::as_str);
        if document.get("conversation_id").and_then(W::as_str) != Some(&link.conversation_id)
            || repository.is_none()
            || !same_path(
                Path::new(repository.unwrap()),
                &link.repository_path,
                "repository_read",
            )?
        {
            return Err(fail(
                "repository_read",
                "Repository metadata disagrees with the SQLite link",
                id_data(&link.conversation_id),
            ));
        }
        let vendor = document.get("chat_vendor");
        if vendor.is_some() != link.chat_vendor_extension_id.is_some()
            || link.chat_vendor_extension_id.as_deref().is_some_and(|id| {
                vendor
                    .and_then(|v| v.get("extension_id"))
                    .and_then(W::as_str)
                    != Some(id)
            })
        {
            return Err(fail(
                "repository_read",
                "Vendor metadata disagrees with the SQLite link",
                id_data(&link.conversation_id),
            ));
        }
        Ok(document)
    }
    async fn read_with_lease(
        &self,
        lease: &mut dyn RepositoryFileLease,
        link: &RepositoryLink,
    ) -> R<W> {
        let raw = lease.read().await?;
        self.validate_metadata(
            decode_text(&raw, "repository_read", &link.repository_file)?,
            link,
        )
    }
    pub async fn metadata(&self, id: &str) -> R<W> {
        let permit = self.permission_link(id).await?;
        let link = &permit.link;
        let raw = self
            .locks
            .read_locked_file(link.repository_file.clone(), permit.executable.clone())
            .await
            .and_then(|raw| decode_text(&raw, "repository_read", &link.repository_file))
            .map_err(|e| {
                with_cause(
                    fail(
                        "repository_read",
                        "Cannot read linked repository metadata",
                        path_data("path", &link.repository_file),
                    ),
                    e,
                )
            })?;
        self.validate_metadata(raw, link)
    }
    pub async fn rename(&self, id: &str, title: &str) -> R<String> {
        let permit = self.permission_link(id).await?;
        let link = &permit.link;
        let trimmed = trim_js(title);
        if trimmed.is_empty() || trimmed.encode_utf16().count() > 100 || title.contains('\0') {
            return Err(fail(
                "rename_conversation",
                "Conversation title must contain 1 to 100 characters",
                vec![],
            ));
        }
        let mut lease = self
            .locks
            .lock_file(link.repository_file.clone(), permit.executable.clone())
            .await?;
        let work = async {
            let mut document = self.read_with_lease(lease.as_mut(), link).await?;
            if let W::Object(o) = &mut document {
                o.insert("title".into(), string(trimmed));
            }
            lease.write(pretty(&document).into()).await?;
            lease.commit().await?;
            Ok(trimmed.to_owned())
        }
        .await;
        let close = lease.close().await;
        combine(work, close)
    }
    async fn stage_with_lane(self: &Arc<Self>, id: &str) -> R<StagedUnlink> {
        let owner = self.require_link(id)?;
        // Local admission is already exclusive. Native must prove that no
        // Session holds the lock, then close before Windows folder rename.
        real_directory(
            &owner.model_directory,
            "repository_unlink",
            "Workspace metadata is not a real directory",
            "directory",
        )?;
        let mut lease = self
            .locks
            .lock_file(
                owner.repository_file.clone(),
                self.native_executable.clone(),
            )
            .await?;
        let read = self.read_with_lease(lease.as_mut(), &owner).await;
        let close = lease.close().await;
        combine(read, close)?;
        let staged_path = self
            .workspace_root
            .join(format!(".unlinked-{id}-{}", Uuid::new_v4()));
        match fs::symlink_metadata(&staged_path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(io_error("repository_unlink", "lstat", &staged_path, &e)),
            Ok(_) => {
                return Err(fail(
                    "repository_unlink",
                    "Staged workspace metadata already exists",
                    path_data("stagedPath", &staged_path),
                ));
            }
        }
        {
            let mut state = self.state()?;
            database(&state)?;
            state.staged.insert(id.to_owned());
        }
        if let Err(e) = fs::rename(&owner.model_directory, &staged_path) {
            self.state()?.staged.remove(id);
            return Err(rename_error(
                "repository_unlink",
                &owner.model_directory,
                &staged_path,
                &e,
            ));
        }
        Ok(StagedUnlink {
            store: self.clone(),
            conversation_id: id.to_owned(),
            original: owner.model_directory,
            staged_path,
            settled: false,
            committed: false,
        })
    }
    pub async fn stage_unlink(self: &Arc<Self>, id: &str) -> R<StagedUnlink> {
        let _lane = self.lane.lock().await;
        self.stage_with_lane(id).await
    }
    pub async fn unlink(self: &Arc<Self>, id: &str) -> R<()> {
        let _lane = self.lane.lock().await;
        let mut stage = self.stage_with_lane(id).await?;
        if let Err(e) = stage.commit_delete_inner() {
            return match stage.rollback_inner() {
                Ok(()) => Err(e),
                Err(c) => Err(dual(
                    "repository_unlink",
                    "Unlink and rollback both failed",
                    id_data(id),
                    e,
                    c,
                )),
            };
        }
        stage.finalize_inner()
    }
    fn stored_model(selection: &W, path: &Path) -> R<W> {
        let model = selection
            .get("model_id")
            .filter(|v| v.as_text().is_some_and(|t| !t.utf16().is_empty()))
            .ok_or_else(|| {
                fail(
                    "model_active",
                    "Invalid persisted model selection",
                    path_data("path", path),
                )
            })?;
        let effort = selection.get("reasoning_effort");
        if effort.is_some_and(|v| v.as_text().is_none()) {
            return Err(fail(
                "model_active",
                "Invalid persisted model selection",
                path_data("path", path),
            ));
        }
        let mut validated = object([("model_id", model.clone())]);
        if let (Some(e), W::Object(o)) = (effort, &mut validated) {
            o.insert("reasoning_effort".into(), e.clone());
        }
        Ok(validated)
    }
    pub async fn read_active_model(&self, id: &str) -> R<Option<W>> {
        let _lane = self.lane.lock().await;
        let link = self.require_link(id)?;
        let path = link.model_directory.join("model_active.json");
        let raw = match fs::read(&path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(io_error("model_active", "readFile", &path, &e)),
        };
        let model = decode_text(
            &WireText::from(String::from_utf8_lossy(&raw).into_owned()),
            "model_active",
            &path,
        )
        .map_err(|e| {
            with_cause(
                fail(
                    "model_active",
                    "Cannot parse saved model selection",
                    path_data("path", &path),
                ),
                e,
            )
        })?;
        Self::stored_model(&model, &path).map(Some)
    }
    pub async fn write_active_model(&self, id: &str, selection: &W) -> R<()> {
        let _lane = self.lane.lock().await;
        let link = self.require_link(id)?;
        let path = link.model_directory.join("model_active.json");
        let validated = Self::stored_model(selection, &path)?;
        let temporary = link
            .model_directory
            .join(format!(".model_active.json.{}.tmp", Uuid::new_v4()));
        // Only clean up a temporary file whose exclusive create succeeded.
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|e| io_error("model_active", "open", &temporary, &e))?;
        let written = file
            .write_all(pretty(&validated).as_bytes())
            .map_err(|e| io_error("model_active", "writeFile", &temporary, &e));
        drop(file);
        let work = written.and_then(|_| {
            fs::rename(&temporary, &path)
                .map_err(|e| rename_error("model_active", &temporary, &path, &e))
        });
        if let Err(e) = work {
            let cleanup = match fs::remove_file(&temporary) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(io_error("model_cleanup", "rm", &temporary, &e)),
            };
            return match cleanup {
                Ok(()) => Err(e),
                Err(c) => Err(dual(
                    "model_active",
                    "Model write and cleanup both failed",
                    path_data("path", &path),
                    e,
                    c,
                )),
            };
        }
        Ok(())
    }
    fn close_index(&self) -> R<()> {
        let mut state = self.state()?;
        if let Some(db) = state.db.take() {
            if let Err((db, e)) = db.close() {
                state.db = Some(db);
                return Err(sql_error(
                    "workspace_store",
                    "sqlite3_close",
                    &self.db_path,
                    &e,
                ));
            }
        }
        Ok(())
    }
    pub async fn close(&self) -> R<()> {
        let _lane = self.lane.lock().await;
        self.close_index()
    }
}
impl ModelSelectionStore for RepositoryStore {
    fn read(&self, id: WireText) -> BoxFuture<'_, R<Option<W>>> {
        Box::pin(async move {
            let id = id.as_str().ok_or_else(|| {
                fail(
                    "repository_link",
                    "Invalid conversation ID",
                    vec![object([("conversationId", W::String(id.clone()))])],
                )
            })?;
            self.read_active_model(id).await
        })
    }
    fn write(&self, id: WireText, selection: W) -> BoxFuture<'_, R<()>> {
        Box::pin(async move {
            let id = id.as_str().ok_or_else(|| {
                fail(
                    "repository_link",
                    "Invalid conversation ID",
                    vec![object([("conversationId", W::String(id.clone()))])],
                )
            })?;
            self.write_active_model(id, &selection).await
        })
    }
}
/// Exact local staged directory. Dropping an unsettled stage does not claim
/// rollback or deletion; the committed index remains recovery authority.
pub struct StagedUnlink {
    store: Arc<RepositoryStore>,
    conversation_id: String,
    original: PathBuf,
    pub staged_path: PathBuf,
    settled: bool,
    committed: bool,
}
impl StagedUnlink {
    fn commit_delete_inner(&mut self) -> R<()> {
        if self.committed {
            return Ok(());
        }
        if self.settled {
            return Err(fail(
                "repository_unlink",
                "Repository unlink stage is already settled",
                id_data(&self.conversation_id),
            ));
        }
        let state = self.store.state()?;
        let db = database(&state)?;
        let deleted = db
            .execute(
                "DELETE FROM repository_links WHERE conversation_id=?",
                [&self.conversation_id],
            )
            .map_err(|e| sql_error("repository_unlink", "sqlite3_step", &self.store.db_path, &e))?;
        if deleted != 1 {
            return Err(fail(
                "repository_unlink",
                "Repository link changed during deletion",
                id_data(&self.conversation_id),
            ));
        }
        self.committed = true;
        Ok(())
    }
    fn rollback_inner(&mut self) -> R<()> {
        if self.settled {
            return Ok(());
        }
        if self.committed || self.store.get(&self.conversation_id)?.is_none() {
            return Err(fail(
                "repository_rollback",
                "Cannot restore metadata after committed unlink",
                id_data(&self.conversation_id),
            ));
        }
        match fs::symlink_metadata(&self.original){
            Ok(_)=>return Err(fail("repository_rollback","Live workspace metadata conflicts with a staged folder",vec![json!({"original":self.original.to_string_lossy(),"stagedPath":self.staged_path.to_string_lossy()}).into()])),
            Err(e) if e.kind()==io::ErrorKind::NotFound=>{},
            Err(e)=>return Err(io_error("repository_rollback","lstat",&self.original,&e)),
        }
        fs::rename(&self.staged_path, &self.original).map_err(|e| {
            rename_error("repository_rollback", &self.staged_path, &self.original, &e)
        })?;
        self.settled = true;
        self.store.state()?.staged.remove(&self.conversation_id);
        Ok(())
    }
    fn finalize_inner(&mut self) -> R<()> {
        if self.settled {
            return Ok(());
        }
        if self.store.get(&self.conversation_id)?.is_some() {
            return Err(fail(
                "repository_finalize",
                "Repository link must be committed as deleted before finalizing",
                id_data(&self.conversation_id),
            ));
        }
        self.committed = true;
        real_directory(
            &self.staged_path,
            "repository_finalize",
            "Staged workspace metadata is not a real directory",
            "stagedPath",
        )?;
        fs::remove_dir_all(&self.staged_path)
            .map_err(|e| io_error("repository_finalize", "rm", &self.staged_path, &e))?;
        self.settled = true;
        self.store.state()?.staged.remove(&self.conversation_id);
        Ok(())
    }
    pub async fn commit_delete(&mut self) -> R<()> {
        let store = self.store.clone();
        let _lane = store.lane.lock().await;
        self.commit_delete_inner()
    }
    pub async fn rollback(&mut self) -> R<()> {
        let store = self.store.clone();
        let _lane = store.lane.lock().await;
        self.rollback_inner()
    }
    pub async fn finalize(&mut self) -> R<()> {
        let store = self.store.clone();
        let _lane = store.lane.lock().await;
        self.finalize_inner()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // Fixture lock represents an injected Native port ONLY in tests. Production
    // requires the permission owner's actual lock/commit/close implementation.
    struct FixtureLock;
    struct FixtureLease {
        path: PathBuf,
        pending: Option<WireText>,
    }
    impl RepositoryMetadataLock for FixtureLock {
        fn lock_file(
            &self,
            file: PathBuf,
            _: PathBuf,
        ) -> BoxFuture<'_, R<Box<dyn RepositoryFileLease>>> {
            Box::pin(async move {
                Ok(Box::new(FixtureLease {
                    path: file,
                    pending: None,
                }) as Box<dyn RepositoryFileLease>)
            })
        }
        fn read_locked_file(&self, file: PathBuf, _: PathBuf) -> BoxFuture<'_, R<WireText>> {
            Box::pin(async move {
                fs::read(&file)
                    .map(|v| String::from_utf8_lossy(&v).into_owned().into())
                    .map_err(|e| io_error("test", "read", &file, &e))
            })
        }
    }
    impl RepositoryFileLease for FixtureLease {
        fn read(&mut self) -> BoxFuture<'_, R<WireText>> {
            Box::pin(async move {
                fs::read(&self.path)
                    .map(|v| String::from_utf8_lossy(&v).into_owned().into())
                    .map_err(|e| io_error("test", "read", &self.path, &e))
            })
        }
        fn write(&mut self, text: WireText) -> BoxFuture<'_, R<()>> {
            Box::pin(async move {
                self.pending = Some(text);
                Ok(())
            })
        }
        fn commit(&mut self) -> BoxFuture<'_, R<()>> {
            Box::pin(async move {
                let text = self.pending.take().expect("test pending text");
                fs::write(&self.path, text.as_str().unwrap())
                    .map_err(|e| io_error("test", "write", &self.path, &e))
            })
        }
        fn close(&mut self) -> BoxFuture<'_, R<()>> {
            Box::pin(async { Ok(()) })
        }
    }
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!("hh-repo-{}", Uuid::new_v4()));
            fs::create_dir_all(p.join("repo")).unwrap();
            Self(p)
        }
        fn open(&self) -> Arc<RepositoryStore> {
            RepositoryStore::open(
                &self.0.join("store"),
                &self.0.join("native.exe"),
                Arc::new(FixtureLock),
            )
            .unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn wire(s: &str) -> W {
        W::parse_js(s).unwrap()
    }
    #[tokio::test]
    async fn link_model_rename_stage_rollback_unlink() {
        let fixture = Fixture::new();
        let store = fixture.open();
        let link = store
            .link("c", &fixture.0.join("repo"), Some("extension"))
            .await
            .unwrap();
        assert_eq!(store.list().unwrap(), vec![link.clone()]);
        assert!(
            store
                .metadata("c")
                .await
                .unwrap()
                .get("chat_vendor")
                .is_some()
        );
        assert_eq!(store.rename("c", "  Hello  ").await.unwrap(), "Hello");
        assert_eq!(
            store
                .metadata("c")
                .await
                .unwrap()
                .get("title")
                .and_then(W::as_str),
            Some("Hello")
        );
        assert!(store.read_active_model("c").await.unwrap().is_none());
        store
            .write_active_model(
                "c",
                &wire(r#"{"model_id":"m","reasoning_effort":"high","extra":"drop"}"#),
            )
            .await
            .unwrap();
        store
            .write_active_model("c", &wire(r#"{"model_id":"n"}"#))
            .await
            .unwrap();
        assert_eq!(
            store.read_active_model("c").await.unwrap(),
            Some(wire(r#"{"model_id":"n"}"#))
        );
        assert!(
            store
                .write_active_model("c", &wire(r#"{"model_id":"bad","reasoning_effort":null}"#))
                .await
                .is_err()
        );
        let mut stage = store.stage_unlink("c").await.unwrap();
        assert!(stage.staged_path.is_dir());
        assert!(!link.model_directory.exists());
        assert!(store.require_link("c").is_err());
        assert!(store.get("c").unwrap().is_some());
        assert!(stage.finalize().await.is_err());
        stage.rollback().await.unwrap();
        stage.rollback().await.unwrap();
        assert!(link.model_directory.is_dir());
        assert!(store.require_link("c").is_ok());
        store.unlink("c").await.unwrap();
        assert!(store.get("c").unwrap().is_none());
        assert!(!link.model_directory.exists());
        assert!(fixture.0.join("repo").is_dir());
        store.close().await.unwrap();
        assert!(store.list().is_err());
        store.close().await.unwrap();
    }
    #[tokio::test]
    async fn tombstone_recovery_follows_real_committed_index() {
        let fixture = Fixture::new();
        let store = fixture.open();
        let repo = fixture.0.join("repo");
        let one = store.link("one", &repo, None).await.unwrap();
        let two = store.link("two", &repo, None).await.unwrap();
        let stage = store.stage_unlink("one").await.unwrap();
        let mut committed = store.stage_unlink("two").await.unwrap();
        committed.commit_delete().await.unwrap();
        assert!(committed.rollback().await.is_err());
        let one_tomb = stage.staged_path.clone();
        let two_tomb = committed.staged_path.clone();
        store.close().await.unwrap();
        drop(stage);
        drop(committed);
        drop(store);
        let reopened = fixture.open();
        assert!(one.model_directory.is_dir());
        assert!(!one_tomb.exists());
        assert!(!two.model_directory.exists());
        assert!(!two_tomb.exists());
        assert!(reopened.get("one").unwrap().is_some());
        assert!(reopened.get("two").unwrap().is_none());
        reopened.close().await.unwrap();
    }
    #[tokio::test]
    async fn busy_returns_native_sqlite_code_and_never_overwrites_orphan() {
        let fixture = Fixture::new();
        let store = fixture.open();
        let repo = fixture.0.join("repo");
        fs::create_dir(store.workspace_root.join("orphan")).unwrap();
        fs::write(
            store.workspace_root.join("orphan").join("marker"),
            "original",
        )
        .unwrap();
        assert!(store.link("orphan", &repo, None).await.is_err());
        assert_eq!(
            fs::read_to_string(store.workspace_root.join("orphan").join("marker")).unwrap(),
            "original"
        );
        let other = Connection::open(&store.db_path).unwrap();
        other.busy_timeout(Duration::ZERO).unwrap();
        other.execute_batch("BEGIN EXCLUSIVE").unwrap();
        let err = store.link("locked", &repo, None).await.unwrap_err();
        assert!(
            err.data
                .iter()
                .any(|d| d.get("category").and_then(W::as_str) == Some("sqlite"))
        );
        assert!(!store.workspace_root.join("locked").exists());
        other.execute_batch("ROLLBACK").unwrap();
        store.close().await.unwrap();
    }
}
