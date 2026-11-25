//! Root-owned flat conversation catalog, backed by the original on-disk SQLite
//! index. This is NOT the separate per-conversation event/seal store.
//!
//! The index owns only IDs, titles and database-file names. Never derive an
//! owner by scanning arbitrary directories. A staged deletion is restored or
//! purged only after reading the original, trustworthy SQLite index.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::error::{HHError, JsonValue};
use crate::event_store::ConversationEventStore;
use crate::http::{Route, ValidatedJson};
use crate::identity::ConversationId;
use crate::transport::{OperationFuture, RootOperations};

pub const DEFAULT_TITLE: &str = "Cuộc trò chuyện mới";
pub const DATABASE_FILE: &str = "conversation.db";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Conversation {
    pub id: String,
    pub title: String,
    pub directory: PathBuf,
    pub database_file: String,
}

impl Conversation {
    pub fn presentation(&self) -> Value {
        json!({ "id": self.id, "title": self.title })
    }
}

/// One Root process serializes filesystem/SQLite compound mutations using this
/// lock, while SQLite itself arbitrates CAS against independent processes.
pub struct Catalog {
    root: PathBuf,
    index: PathBuf,
    mutation: Mutex<()>,
}

impl Catalog {
    pub fn open(root: impl AsRef<Path>, index: impl AsRef<Path>) -> Result<Self, HHError> {
        let root = root.as_ref();
        let index = index.as_ref();
        if !root.is_absolute()
            || !index.is_absolute()
            || root
                .components()
                .any(|part| matches!(part, Component::ParentDir))
            || index
                .components()
                .any(|part| matches!(part, Component::ParentDir))
        {
            return Err(invalid(
                "catalog",
                "Conversation root and catalog database must be absolute paths",
            ));
        }
        if !index.starts_with(root) || index == root {
            return Err(invalid(
                "catalog",
                "Catalog SQLite path must be inside conversation root",
            ));
        }
        fs::create_dir_all(root).map_err(|e| file_error("catalog", "create_dir_all(root)", e))?;
        checked_real_directory(root, "Conversation root is not a real directory")?;
        let root =
            fs::canonicalize(root).map_err(|e| file_error("catalog", "canonicalize(root)", e))?;

        let parent = index
            .parent()
            .ok_or_else(|| invalid("catalog", "Invalid catalog path"))?;
        fs::create_dir_all(parent)
            .map_err(|e| file_error("catalog", "create_dir_all(parent)", e))?;
        let actual_parent = fs::canonicalize(parent)
            .map_err(|e| file_error("catalog", "canonicalize(parent)", e))?;
        if !actual_parent.starts_with(&root) || actual_parent == root && index.file_name().is_none()
        {
            return Err(invalid(
                "catalog",
                "Catalog SQLite parent escapes conversation root",
            ));
        }
        let filename = index
            .file_name()
            .ok_or_else(|| invalid("catalog", "Invalid catalog SQLite filename"))?;
        let index = actual_parent.join(filename);
        let db_existed = match fs::symlink_metadata(&index) {
            Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => true,
            Ok(_) => return Err(invalid("catalog", "Catalog SQLite must be a real file")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(file_error("catalog", "symlink_metadata(index)", e)),
        };
        let tombstones = staged_entries(&root)?;
        if !tombstones.is_empty() && !db_existed {
            return Err(invalid(
                "catalog_recovery",
                "Cannot recover staged data without the original SQLite index",
            ));
        }
        let instance = Self {
            root,
            index,
            mutation: Mutex::new(()),
        };
        let connection = instance.connect()?;
        if !tombstones.is_empty() && !has_schema(&connection)? {
            return Err(invalid(
                "catalog_recovery",
                "Cannot recover staged data without the original catalog table",
            ));
        }
        if !tombstones.is_empty() {
            verify_index_for_recovery(&connection)?;
        }
        connection
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS conversations \
             (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, database_file TEXT NOT NULL)",
            )
            .map_err(|e| sqlite_error("catalog", e))?;
        instance.recover_staged_with(&connection, tombstones)?;
        Ok(instance)
    }

    pub fn index_path(&self) -> &Path {
        &self.index
    }
    pub fn root_path(&self) -> &Path {
        &self.root
    }

    fn connect(&self) -> Result<Connection, HHError> {
        let connection = Connection::open(&self.index).map_err(|e| sqlite_error("catalog", e))?;
        connection
            .busy_timeout(Duration::from_millis(5000))
            .map_err(|e| sqlite_error("catalog", e))?;
        connection
            .execute_batch("PRAGMA journal_mode = DELETE; PRAGMA busy_timeout = 5000")
            .map_err(|e| sqlite_error("catalog", e))?;
        Ok(connection)
    }

    pub fn list(&self) -> Result<Vec<Conversation>, HHError> {
        let connection = self.connect()?;
        let mut query = connection
            .prepare("SELECT id, title, database_file FROM conversations ORDER BY rowid")
            .map_err(|e| sqlite_error("catalog", e))?;
        let rows = query
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| sqlite_error("catalog", e))?;
        let mut conversations = vec![];
        for row in rows {
            let (id, title, database_file) = row.map_err(|e| sqlite_error("catalog", e))?;
            conversations.push(self.checked_owner(&id, &title, &database_file)?);
        }
        Ok(conversations)
    }

    /// Resolve only from the committed index; never adopt a client directory.
    pub fn owner(&self, id: &str) -> Result<Conversation, HHError> {
        ConversationId::parse(id)?;
        let db = self.connect()?;
        let row: Option<(String, String)> = db
            .query_row(
                "SELECT title,database_file FROM conversations WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| sqlite_error("conversation", e))?;
        let (title, file) = row.ok_or_else(|| {
            HHError::root("conversation", "not_found", "Conversation is unavailable")
        })?;
        self.checked_owner(id, &title, &file)
    }

    pub fn create(&self, requested_id: Option<&str>) -> Result<Conversation, HHError> {
        let _guard = self.mutation.lock().map_err(|_| state_error())?;
        let id = match requested_id {
            None | Some("new") => Uuid::new_v4().to_string(),
            Some(value) => ConversationId::parse(value)?.as_str().to_owned(),
        };
        let directory = self.root.join(&id);
        let connection = self.connect()?;
        // A directory left by another process is never adopted as a new owner.
        if connection
            .query_row("SELECT 1 FROM conversations WHERE id=?1", [&id], |_| Ok(()))
            .optional()
            .map_err(|e| sqlite_error("create_conversation", e))?
            .is_some()
        {
            return Err(HHError::root(
                "create_conversation",
                "conflict",
                "Conversation ID already exists",
            ));
        }
        fs::create_dir(&directory).map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                HHError::root(
                    "create_conversation",
                    "conflict",
                    "Conversation directory already exists",
                )
            } else {
                file_error("create_conversation", "create_dir", e)
            }
        })?;
        let inserted = connection.execute(
            "INSERT INTO conversations(id,title,database_file) VALUES(?1,?2,?3)",
            params![id, DEFAULT_TITLE, DATABASE_FILE],
        );
        if let Err(sqlite) = inserted {
            let original = sqlite_error("create_conversation", sqlite);
            if let Err(cleanup) = fs::remove_dir(&directory) {
                let mut combined =
                    invalid("create_conversation", "Creation and rollback both failed");
                combined.causes = vec![original, file_error("rollback", "remove_dir", cleanup)];
                return Err(combined);
            }
            return Err(original);
        }
        Ok(Conversation {
            id,
            title: DEFAULT_TITLE.to_owned(),
            directory,
            database_file: DATABASE_FILE.to_owned(),
        })
    }

    pub fn rename(
        &self,
        id: &str,
        title: &str,
        if_title: Option<&str>,
    ) -> Result<Conversation, HHError> {
        let _guard = self.mutation.lock().map_err(|_| state_error())?;
        ConversationId::parse(id)?;
        // JavaScript title.length counts UTF-16 code units, not bytes/chars.
        if title.encode_utf16().count() > 100
            || title.trim().is_empty()
            || title.contains('\0')
            || if_title.is_some_and(|expected| expected != DEFAULT_TITLE)
        {
            return Err(invalid(
                "rename_conversation",
                "Invalid conditional conversation title update",
            ));
        }
        let next = title.trim();
        let connection = self.connect()?;
        let updated = if let Some(expected) = if_title {
            connection.execute(
                "UPDATE conversations SET title=?1 WHERE id=?2 AND title=?3",
                params![next, id, expected],
            )
        } else {
            connection.execute(
                "UPDATE conversations SET title=?1 WHERE id=?2",
                params![next, id],
            )
        }
        .map_err(|e| sqlite_error("rename_conversation", e))?;
        let (title, database_file): (String, String) = connection
            .query_row(
                "SELECT title, database_file FROM conversations WHERE id=?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| sqlite_error("rename_conversation", e))?
            .ok_or_else(|| {
                HHError::root(
                    "rename_conversation",
                    "not_found",
                    "Conversation no longer exists",
                )
            })?;
        debug_assert!(updated <= 1);
        self.checked_owner(id, &title, &database_file)
    }

    /// Called only by the composed Root after journal recovery, exclusive
    /// operation fencing and confirmed resident shutdown.
    pub(crate) fn remove_closed_owner(&self, owner: &Conversation) -> Result<(), HHError> {
        let _guard = self.mutation.lock().map_err(|_| state_error())?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| sqlite_error("delete_conversation", e))?;
        let (title, file): (String, String) = tx
            .query_row(
                "SELECT title,database_file FROM conversations WHERE id=?1",
                [&owner.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| sqlite_error("delete_conversation", e))?
            .ok_or_else(|| {
                HHError::root(
                    "delete_conversation",
                    "not_found",
                    "Conversation no longer exists",
                )
            })?;
        let current = self.checked_owner(&owner.id, &title, &file)?;
        if current.directory != owner.directory || current.database_file != owner.database_file {
            return Err(invalid("delete_conversation", "Conversation owner changed"));
        }
        let stage = self
            .root
            .join(format!(".flat-delete-{}-{}", owner.id, Uuid::new_v4()));
        fs::rename(&current.directory, &stage)
            .map_err(|e| file_error("delete_conversation", "rename(live_to_staged)", e))?;
        let result = (|| {
            let n = tx
                .execute("DELETE FROM conversations WHERE id=?1", [&owner.id])
                .map_err(|e| sqlite_error("delete_conversation", e))?;
            if n != 1 {
                return Err(invalid(
                    "delete_conversation",
                    "Catalog changed during deletion",
                ));
            }
            tx.commit()
                .map_err(|e| sqlite_error("delete_conversation", e))
        })();
        if let Err(mut issue) = result {
            // An ambiguous commit must not blindly restore the live directory.
            let indexed = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM conversations WHERE id=?1)",
                [&owner.id],
                |r| r.get::<_, bool>(0),
            );
            match indexed {
                Ok(true) => {
                    if let Err(e) = fs::rename(&stage, &current.directory) {
                        issue.causes.push(file_error(
                            "delete_rollback",
                            "rename(staged_to_live)",
                            e,
                        ));
                    }
                }
                Ok(false) => {}
                Err(e) => issue.causes.push(sqlite_error("delete_rollback", e)),
            }
            return Err(issue);
        }
        fs::remove_dir_all(&stage)
            .map_err(|e| file_error("delete_finalize", "remove_dir_all(staged)", e))
    }

    /// An external Root deletion lifecycle is REQUIRED before actually staging
    /// or deleting a live conversation. No HTTP delete is exposed by this slice.
    /// Startup recovery only resolves tombstones produced by a previously
    /// authorized owner: the authoritative committed index decides their fate.
    fn recover_staged_with(
        &self,
        database: &Connection,
        tombstones: Vec<StagedEntry>,
    ) -> Result<(), HHError> {
        for stage in tombstones {
            let row_exists = database
                .query_row(
                    "SELECT id FROM conversations WHERE id=?1",
                    [&stage.id],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(|e| sqlite_error("catalog_recovery", e))?
                .is_some();
            let live = self.root.join(&stage.id);
            if row_exists {
                if fs::symlink_metadata(&live).is_ok() {
                    return Err(invalid(
                        "catalog_recovery",
                        "Both live and staged conversation directories exist",
                    ));
                }
                fs::rename(&stage.path, &live)
                    .map_err(|e| file_error("catalog_recovery", "rename(staged_to_live)", e))?;
            } else {
                fs::remove_dir_all(&stage.path)
                    .map_err(|e| file_error("catalog_recovery", "remove_dir_all(staged)", e))?;
            }
        }
        Ok(())
    }

    fn checked_owner(
        &self,
        id: &str,
        title: &str,
        database_file: &str,
    ) -> Result<Conversation, HHError> {
        ConversationId::parse(id)?;
        if title.trim().is_empty() || title.encode_utf16().count() > 100 || title.contains('\0') {
            return Err(invalid("catalog", "Invalid stored conversation metadata"));
        }
        let directory = self.root.join(id);
        checked_real_directory(&directory, "Conversation storage is not a real directory")?;
        let mut filename = checked_database_filename(database_file)?;
        let pointer = directory.join("database_owner.json");
        match fs::symlink_metadata(&pointer) {
            Ok(metadata) => {
                if !metadata.is_file() || metadata.file_type().is_symlink() {
                    return Err(invalid("catalog", "Invalid active database pointer"));
                }
                let bytes = fs::read(&pointer)
                    .map_err(|e| file_error("catalog", "read(database_owner.json)", e))?;
                let metadata: Value = serde_json::from_slice(&bytes)
                    .map_err(|_| invalid("catalog", "Invalid active database pointer"))?;
                filename = checked_database_filename(
                    metadata
                        .get("database_file")
                        .and_then(Value::as_str)
                        .ok_or_else(|| invalid("catalog", "Invalid active database pointer"))?,
                )?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(file_error(
                    "catalog",
                    "symlink_metadata(database_owner.json)",
                    e,
                ))
            }
        }
        Ok(Conversation {
            id: id.to_owned(),
            title: title.to_owned(),
            directory,
            database_file: filename,
        })
    }
}

/// Real SQLite-backed operations for the three Catalog-only routes. Deletion
/// is deliberately withheld until Root has verified the dispatcher flush,
/// absence of active Send, and resident native runtime shutdown.
#[derive(Clone)]
pub struct CatalogOperations {
    catalog: Arc<Catalog>,
    lifecycle: Arc<tokio::sync::RwLock<()>>,
    closing: Arc<AtomicBool>,
}

impl CatalogOperations {
    pub fn new(catalog: Catalog) -> Self {
        Self::from_shared(Arc::new(catalog))
    }
    pub(crate) fn from_shared(catalog: Arc<Catalog>) -> Self {
        Self {
            catalog,
            lifecycle: Arc::new(tokio::sync::RwLock::new(())),
            closing: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl RootOperations for CatalogOperations {
    fn execute(&self, route: Route, input: Option<ValidatedJson>) -> OperationFuture<'_> {
        let catalog = self.catalog.clone();
        let lifecycle = self.lifecycle.clone();
        let closing = self.closing.clone();
        Box::pin(async move {
            if closing.load(Ordering::Acquire) {
                return Err(HHError::root(
                    "catalog",
                    "unavailable",
                    "Root owner is shutting down",
                ));
            }
            let ownership = lifecycle.read_owned().await;
            if closing.load(Ordering::Acquire) {
                return Err(HHError::root(
                    "catalog",
                    "unavailable",
                    "Root owner is shutting down",
                ));
            }
            tokio::task::spawn_blocking(move || {
                // A canceled HTTP task does not cancel this SQLite transition.
                // Keep the read guard until the mutation has truly finished.
                let _ownership = ownership;
                execute_catalog(&catalog, route, input)
            })
            .await
            .map_err(|error| HHError::root("catalog", "system_error", &error.to_string()))?
        })
    }

    fn fence(&self) {
        self.closing.store(true, Ordering::Release);
    }

    fn drain(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), HHError>> + Send + '_>> {
        Box::pin(async move {
            let _ownership = self.lifecycle.write().await;
            Ok(())
        })
    }
}

fn execute_catalog(
    catalog: &Catalog,
    route: Route,
    input: Option<ValidatedJson>,
) -> Result<Value, HHError> {
    match route {
        Route::ListConversations => Ok(Value::Array(
            catalog
                .list()?
                .iter()
                .map(Conversation::presentation)
                .collect(),
        )),
        Route::CreateConversation => {
            let value = input.ok_or_else(|| {
                invalid(
                    "create_conversation",
                    "Expected an optional conversation ID",
                )
            })?;
            let object = value.value.as_object().ok_or_else(|| {
                invalid(
                    "create_conversation",
                    "Expected an optional conversation ID",
                )
            })?;
            if object.keys().any(|key| key != "id") {
                return Err(invalid(
                    "create_conversation",
                    "Expected an optional conversation ID",
                ));
            }
            let id = object
                .get("id")
                .map(|value| {
                    value.as_str().ok_or_else(|| {
                        invalid(
                            "create_conversation",
                            "Expected an optional conversation ID",
                        )
                    })
                })
                .transpose()?;
            catalog.create(id).map(|entry| entry.presentation())
        }
        Route::RenameConversation => {
            let value = input
                .ok_or_else(|| invalid("rename_conversation", "Invalid conversation title"))?;
            let object = value
                .value
                .as_object()
                .ok_or_else(|| invalid("rename_conversation", "Invalid conversation title"))?;
            if object
                .keys()
                .any(|key| !matches!(key.as_str(), "conversationId" | "title" | "ifTitle"))
            {
                return Err(invalid(
                    "rename_conversation",
                    "Invalid conditional conversation title update",
                ));
            }
            let id = object
                .get("conversationId")
                .and_then(Value::as_str)
                .ok_or_else(|| invalid("rename_conversation", "Invalid conversation ID"))?;
            let title = object
                .get("title")
                .and_then(Value::as_str)
                .ok_or_else(|| invalid("rename_conversation", "Invalid conversation title"))?;
            let if_title = object
                .get("ifTitle")
                .map(|value| {
                    value.as_str().ok_or_else(|| {
                        invalid(
                            "rename_conversation",
                            "Invalid conditional conversation title update",
                        )
                    })
                })
                .transpose()?;
            catalog
                .rename(id, title, if_title)
                .map(|entry| entry.presentation())
        }
        Route::ReadHistory => {
            let input = input
                .ok_or_else(|| invalid("history", "Expected conversation ID"))?
                .value;
            let owner = catalog.owner(
                input["conversationId"]
                    .as_str()
                    .ok_or_else(|| invalid("history", "Invalid conversation ID"))?,
            )?;
            Ok(ConversationEventStore::open(&owner)?
                .read_canonical_events()?
                .wire())
        }
        Route::TerminalOutput | Route::TerminalHistory => {
            let input = input
                .ok_or_else(|| invalid("terminal", "Expected terminal frame and conversation"))?
                .value;
            let owner = catalog.owner(
                input["conversationId"]
                    .as_str()
                    .ok_or_else(|| invalid("terminal", "Invalid conversation ID"))?,
            )?;
            let store = ConversationEventStore::open(&owner)?;
            let bounded = |value: &Value| {
                value
                    .as_u64()
                    .filter(|n| (1..=9_007_199_254_740_991).contains(n))
                    .ok_or_else(|| invalid("terminal", "Invalid terminal cursor or command ID"))
            };
            let string = |value: &Value| {
                value
                    .as_str()
                    .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
                    .map(str::to_owned)
                    .ok_or_else(|| invalid("terminal", "Invalid terminal identity"))
            };
            if route == Route::TerminalHistory {
                return store.read_terminal_stream(
                    &string(&input["terminal_id"])?,
                    bounded(&input["command_id"])?,
                );
            }
            let frame = &input["frame"];
            let bytes = frame["bytes_base64"]
                .as_str()
                .filter(|s| s.len() <= 720000)
                .ok_or_else(|| invalid("terminal_output", "Invalid terminal frame bytes"))?;
            let completed = frame["completed"]
                .as_bool()
                .ok_or_else(|| invalid("terminal_output", "Invalid terminal completion flag"))?;
            let timing = match (frame.get("started_at_ms"),frame.get("finished_at_ms")) {
                (None,None) => None,
                (Some(start),Some(end)) if completed => {
                    let (start,end) = start.as_u64().zip(end.as_u64())
                        .filter(|(s,e)| s <= e && *e <= 9_007_199_254_740_991)
                        .ok_or_else(|| invalid("terminal_output","Invalid terminal completion timing"))?;
                    Some((start,end))
                }
                _ => return Err(invalid("terminal_output","Invalid terminal completion timing")),
            };
            store.append_terminal_delta(&crate::event_store::TerminalFrame {
                stream_id: string(&frame["stream_id"])?,
                cursor: bounded(&frame["cursor"])?,
                terminal_id: string(&frame["terminal_id"])?,
                command_id: bounded(&frame["command_id"])?,
                bytes_base64: bytes.to_owned(),
                completed,
                timing,
            })
        }
        Route::ReadSendStates => {
            let value = input
                .ok_or_else(|| invalid("read_send_states", "Invalid bounded Send seal query"))?;
            let obj = value
                .value
                .as_object()
                .ok_or_else(|| invalid("read_send_states", "Invalid bounded Send seal query"))?;
            if obj.len() != 2 || !obj.contains_key("conversationId") || !obj.contains_key("sendIds")
            {
                return Err(invalid(
                    "read_send_states",
                    "Invalid bounded Send seal query",
                ));
            }
            let id = obj
                .get("conversationId")
                .and_then(Value::as_str)
                .ok_or_else(|| invalid("read_send_states", "Invalid bounded Send seal query"))?;
            let ids = obj
                .get("sendIds")
                .and_then(Value::as_array)
                .ok_or_else(|| invalid("read_send_states", "Invalid bounded Send seal query"))?;
            if ids.len() > 256 {
                return Err(invalid(
                    "read_send_states",
                    "Invalid bounded Send seal query",
                ));
            }
            let ids = ids
                .iter()
                .map(|value| {
                    value
                        .as_str()
                        .filter(|id| !id.is_empty() && id.encode_utf16().count() <= 256)
                        .map(str::to_owned)
                        .ok_or_else(|| {
                            invalid("read_send_states", "Invalid bounded Send seal query")
                        })
                })
                .collect::<Result<Vec<_>, _>>()?;
            let owner = catalog.owner(id)?;
            let states = ConversationEventStore::open(&owner)?.read_send_states(&ids)?;
            let mut projected = serde_json::Map::new();
            for id in &ids {
                if !projected.contains_key(id) {
                    if let Some(state) = states.get(id) {
                        projected.insert(id.clone(), state.json());
                    }
                }
            }
            Ok(Value::Object(projected))
        }
        _ => Err(HHError::root(
            "request",
            "unavailable",
            "Root operation requires durable Session/Native owner not installed",
        )),
    }
}

struct StagedEntry {
    id: String,
    path: PathBuf,
}

fn staged_entries(root: &Path) -> Result<Vec<StagedEntry>, HHError> {
    let mut result = vec![];
    for entry in
        fs::read_dir(root).map_err(|e| file_error("catalog_recovery", "read_dir(root)", e))?
    {
        let entry = entry.map_err(|e| file_error("catalog_recovery", "read_dir(entry)", e))?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            return Err(invalid(
                "catalog_recovery",
                "Invalid staged conversation directory name",
            ));
        };
        let Some(suffix) = name.strip_prefix(".flat-delete-") else {
            continue;
        };
        if suffix.len() < 38 {
            return Err(invalid(
                "catalog_recovery",
                "Invalid staged conversation directory name",
            ));
        }
        let (id, separator_and_uuid) = suffix.split_at(suffix.len() - 37);
        let uuid = separator_and_uuid.strip_prefix('-').ok_or_else(|| {
            invalid(
                "catalog_recovery",
                "Invalid staged conversation directory name",
            )
        })?;
        ConversationId::parse(id)?;
        if Uuid::parse_str(uuid)
            .map(|value| value.to_string() != uuid)
            .unwrap_or(true)
        {
            return Err(invalid(
                "catalog_recovery",
                "Invalid staged conversation directory name",
            ));
        }
        let metadata = fs::symlink_metadata(entry.path())
            .map_err(|e| file_error("catalog_recovery", "symlink_metadata(stage)", e))?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(invalid(
                "catalog_recovery",
                "Staged conversation is not a real directory",
            ));
        }
        result.push(StagedEntry {
            id: id.to_owned(),
            path: entry.path(),
        });
    }
    result.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(result)
}

fn checked_real_directory(path: &Path, message: &str) -> Result<(), HHError> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|e| file_error("catalog", "symlink_metadata(directory)", e))?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(invalid("catalog", message));
    }
    Ok(())
}

fn checked_database_filename(value: &str) -> Result<String, HHError> {
    if value.is_empty()
        || value.len() > 255
        || matches!(value, "." | "..")
        || ["repo.json", "database_owner.json"]
            .iter()
            .any(|v| v.eq_ignore_ascii_case(value))
        || value
            .chars()
            .any(|c| c.is_control() || r#"/\<>:"|?*"#.contains(c))
        || value.ends_with(['.', ' '])
        || ["-wal", "-shm", "-journal"]
            .iter()
            .any(|suffix| value.to_ascii_lowercase().ends_with(suffix))
        || ["con", "prn", "aux", "nul"].iter().any(|prefix| {
            value.eq_ignore_ascii_case(prefix)
                || value
                    .to_ascii_lowercase()
                    .starts_with(&format!("{prefix}."))
        })
        || (["com", "lpt"].iter().any(|prefix| {
            let v = value.to_ascii_lowercase();
            v.strip_prefix(prefix).is_some_and(|rest| {
                let n = rest.as_bytes().first().copied();
                matches!(n, Some(b'1'..=b'9'))
                    && (rest.len() == 1 || rest.as_bytes().get(1) == Some(&b'.'))
            })
        }))
    {
        return Err(invalid("catalog", "Unsafe conversation database filename"));
    }
    Ok(value.to_owned())
}

fn has_schema(connection: &Connection) -> Result<bool, HHError> {
    Ok(connection
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversations'",
            [],
            |_| Ok(()),
        )
        .optional()
        .map_err(|e| sqlite_error("catalog_recovery", e))?
        .is_some())
}

/// A structurally corrupt index cannot authorize physical deletion of staged
/// directories. Validate the committed index in full before mutating the
/// filesystem, not merely the row associated with the first tombstone.
fn verify_index_for_recovery(connection: &Connection) -> Result<(), HHError> {
    let integrity: String = connection
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(|error| sqlite_error("catalog_recovery", error))?;
    if integrity != "ok" {
        return Err(invalid(
            "catalog_recovery",
            "Catalog SQLite failed integrity check",
        ));
    }
    let mut query = connection
        .prepare("SELECT id, title, database_file FROM conversations")
        .map_err(|error| sqlite_error("catalog_recovery", error))?;
    let rows = query
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|error| sqlite_error("catalog_recovery", error))?;
    for row in rows {
        let (id, title, filename) = row.map_err(|error| sqlite_error("catalog_recovery", error))?;
        if ConversationId::parse(&id).is_err()
            || title.trim().is_empty()
            || title.encode_utf16().count() > 100
            || title.contains('\0')
            || checked_database_filename(&filename).is_err()
        {
            return Err(invalid(
                "catalog_recovery",
                "Catalog index contains invalid owner metadata",
            ));
        }
    }
    Ok(())
}

fn invalid(operation: &str, message: &str) -> HHError {
    HHError::root(operation, "validation_error", message)
}

fn state_error() -> HHError {
    HHError::root(
        "catalog",
        "system_error",
        "Catalog mutation mutex is unavailable",
    )
}

fn sqlite_error(operation: &str, error: rusqlite::Error) -> HHError {
    let mut result = HHError::new("sqlite", operation, "system_error", error.to_string());
    if let rusqlite::Error::SqliteFailure(code, _) = &error {
        let mut data = BTreeMap::new();
        data.insert("api".to_owned(), JsonValue::String("sqlite3".to_owned()));
        data.insert(
            "code".to_owned(),
            JsonValue::integer(i64::from(code.extended_code)),
        );
        result.data.push(JsonValue::Object(data));
    }
    result
}

fn file_error(operation: &str, api: &str, error: std::io::Error) -> HHError {
    let mut result = HHError::new("filesystem", operation, "system_error", error.to_string());
    let mut data = BTreeMap::new();
    data.insert("api".into(), JsonValue::String(api.to_owned()));
    if let Some(code) = error.raw_os_error() {
        data.insert("code".into(), JsonValue::integer(i64::from(code)));
    }
    result.data.push(JsonValue::Object(data));
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TemporaryRoot(PathBuf);

    impl TemporaryRoot {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("hh-root-catalog-rust-{}", Uuid::new_v4()));
            fs::create_dir(&path).expect("unique temp root");
            Self(path)
        }

        fn index(&self) -> PathBuf {
            self.0.join("catalog.sqlite")
        }
        fn open(&self) -> Catalog {
            Catalog::open(&self.0, self.index()).unwrap()
        }
    }

    impl Drop for TemporaryRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn creates_exact_sqlite_schema_rollback_journal_and_real_directory() {
        let temp = TemporaryRoot::new();
        let catalog = temp.open();
        assert!(catalog.list().unwrap().is_empty());
        let a = catalog.create(Some("native-1")).unwrap();
        assert_eq!(a.id, "native-1");
        assert_eq!(a.title, DEFAULT_TITLE);
        assert_eq!(a.database_file, DATABASE_FILE);
        assert!(a.directory.is_dir());
        assert!(
            !a.directory.join(DATABASE_FILE).exists(),
            "Catalog does not pretend to have opened the conversation event store"
        );
        let database = Connection::open(temp.index()).unwrap();
        assert_eq!(
            database
                .query_row(
                    "SELECT database_file FROM conversations WHERE id='native-1'",
                    [],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
            DATABASE_FILE
        );
        assert_eq!(
            database
                .query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))
                .unwrap()
                .to_lowercase(),
            "delete"
        );
        assert!(catalog.create(Some("native-1")).unwrap_err().r#type == "conflict");
        assert_eq!(catalog.list().unwrap().len(), 1);
    }

    #[test]
    fn cas_does_not_replace_user_title_and_survives_restart() {
        let temp = TemporaryRoot::new();
        {
            let catalog = temp.open();
            let a = catalog.create(Some("A_name")).unwrap();
            assert_eq!(
                catalog
                    .rename(&a.id, "  First auto name  ", Some(DEFAULT_TITLE))
                    .unwrap()
                    .title,
                "First auto name"
            );
            assert_eq!(
                catalog.rename(&a.id, "Manual", None).unwrap().title,
                "Manual"
            );
            assert_eq!(
                catalog
                    .rename(&a.id, "stale auto", Some(DEFAULT_TITLE))
                    .unwrap()
                    .title,
                "Manual"
            );
            assert_eq!(catalog.list().unwrap()[0].title, "Manual");
            let generated = catalog.create(Some("new")).unwrap();
            assert_ne!(generated.id, "new");
            assert!(Uuid::parse_str(&generated.id).is_ok());
            assert!(catalog.create(None).is_ok());
        }
        let reopened = temp.open();
        let rows = reopened.list().unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].title, "Manual");
        assert_eq!(rows[0].id, "A_name");
        assert_eq!(rows[1].title, DEFAULT_TITLE);
        assert_eq!(rows[2].title, DEFAULT_TITLE);
    }

    #[test]
    fn external_sqlite_cas_still_controls_stale_root_rename() {
        let temp = TemporaryRoot::new();
        let catalog = temp.open();
        catalog.create(Some("abc")).unwrap();
        let external = Connection::open(temp.index()).unwrap();
        external
            .execute(
                "UPDATE conversations SET title='Other process' WHERE id='abc'",
                [],
            )
            .unwrap();
        let result = catalog
            .rename("abc", "root stale name", Some(DEFAULT_TITLE))
            .unwrap();
        assert_eq!(result.title, "Other process");
        assert_eq!(catalog.list().unwrap()[0].title, "Other process");
    }

    #[test]
    fn rejects_bad_ids_title_lengths_and_does_not_own_unindexed_directories() {
        let temp = TemporaryRoot::new();
        let catalog = temp.open();
        for id in ["", "_bad", "-bad", "../outside", "a/b", "a\\b", "é", "a.b"] {
            assert_eq!(
                catalog.create(Some(id)).unwrap_err().r#type,
                "validation_error",
                "{id}"
            );
        }
        let long = "x".repeat(101);
        catalog.create(Some("good")).unwrap();
        assert_eq!(
            catalog.rename("good", &long, None).unwrap_err().r#type,
            "validation_error"
        );
        assert_eq!(
            catalog
                .rename("good", &"😀".repeat(51), None)
                .unwrap_err()
                .r#type,
            "validation_error"
        );
        assert_eq!(
            catalog.rename("good", " \0 ", None).unwrap_err().r#type,
            "validation_error"
        );
        assert_eq!(
            catalog
                .rename("good", "x", Some("not-default"))
                .unwrap_err()
                .r#type,
            "validation_error"
        );
        assert_eq!(
            catalog.rename("missing", "x", None).unwrap_err().r#type,
            "not_found"
        );
        fs::create_dir(temp.0.join("orphan")).unwrap();
        assert_eq!(catalog.list().unwrap().len(), 1);
        assert_eq!(
            catalog.create(Some("orphan")).unwrap_err().r#type,
            "conflict"
        );
        assert!(temp.0.join("orphan").is_dir());
    }

    #[test]
    fn validates_database_owner_pointer_and_filename_without_following_paths() {
        let temp = TemporaryRoot::new();
        let catalog = temp.open();
        let owner = catalog.create(Some("abc")).unwrap();
        fs::write(
            owner.directory.join("database_owner.json"),
            r#"{"database_file":"backup.db"}"#,
        )
        .unwrap();
        assert_eq!(catalog.list().unwrap()[0].database_file, "backup.db");
        for invalid in [
            "../outside.db",
            "repo.json",
            "database_owner.json",
            "CON",
            "lpt9.db",
            "bad-wal",
            "name.",
            r"folder\file",
            "",
        ] {
            fs::write(
                owner.directory.join("database_owner.json"),
                json!({"database_file": invalid}).to_string(),
            )
            .unwrap();
            assert_eq!(
                catalog.list().unwrap_err().r#type,
                "validation_error",
                "{invalid}"
            );
        }
        fs::write(owner.directory.join("database_owner.json"), "{broken").unwrap();
        assert_eq!(catalog.list().unwrap_err().r#type, "validation_error");
    }

    fn tombstone(temp: &TemporaryRoot, id: &str) -> PathBuf {
        temp.0.join(format!(".flat-delete-{id}-{}", Uuid::new_v4()))
    }

    #[test]
    fn staged_recovery_restores_indexed_data_and_purges_only_committed_deleted_data() {
        let temp = TemporaryRoot::new();
        let original = temp.open();
        let live = original.create(Some("keep")).unwrap();
        fs::write(live.directory.join("proof.txt"), b"must survive").unwrap();
        let stage = tombstone(&temp, "keep");
        fs::rename(&live.directory, &stage).unwrap();
        let restored = temp.open();
        assert_eq!(restored.list().unwrap()[0].id, "keep");
        assert!(restored.root_path().join("keep/proof.txt").is_file());
        assert!(!stage.exists());

        let doomed = restored.create(Some("deleted")).unwrap();
        fs::write(doomed.directory.join("proof.txt"), b"committed deletion").unwrap();
        let stage = tombstone(&temp, "deleted");
        fs::rename(&doomed.directory, &stage).unwrap();
        let index = Connection::open(temp.index()).unwrap();
        index
            .execute("DELETE FROM conversations WHERE id='deleted'", [])
            .unwrap();
        drop(index);
        let recovered = temp.open();
        assert!(!stage.exists());
        assert!(!doomed.directory.exists());
        assert_eq!(recovered.list().unwrap().len(), 1);
    }

    #[test]
    fn staged_data_never_deleted_if_index_missing_or_corrupt() {
        let temp = TemporaryRoot::new();
        let catalog = temp.open();
        let created = catalog.create(Some("keep")).unwrap();
        let stage = tombstone(&temp, "keep");
        fs::rename(&created.directory, &stage).unwrap();
        fs::remove_file(temp.index()).unwrap();
        let error = Catalog::open(&temp.0, temp.index()).err().unwrap();
        assert_eq!(error.operation, "catalog_recovery");
        assert!(stage.is_dir());
        assert!(!temp.index().exists());
        fs::write(temp.index(), "not a SQLite index").unwrap();
        assert!(Catalog::open(&temp.0, temp.index()).is_err());
        assert!(stage.is_dir());
    }

    #[test]
    fn malformed_unrelated_sqlite_owner_blocks_staged_deletion_before_any_mutation() {
        let temp = TemporaryRoot::new();
        let catalog = temp.open();
        let doomed = catalog.create(Some("deleted")).unwrap();
        fs::write(doomed.directory.join("data.txt"), "must remain").unwrap();
        let stage = tombstone(&temp, "deleted");
        fs::rename(&doomed.directory, &stage).unwrap();
        let db = Connection::open(temp.index()).unwrap();
        db.execute("DELETE FROM conversations WHERE id='deleted'", [])
            .unwrap();
        db.execute(
            "INSERT INTO conversations(id,title,database_file) VALUES('malformed', '', '../escape.db')",
            [],
        ).unwrap();
        drop(db);
        let error = Catalog::open(&temp.0, temp.index()).err().unwrap();
        assert_eq!(error.operation, "catalog_recovery");
        assert!(stage.join("data.txt").is_file());
        assert!(!doomed.directory.exists());
    }

    #[test]
    fn staged_recovery_refuses_double_live_directory_and_unknown_tombstone() {
        let temp = TemporaryRoot::new();
        let catalog = temp.open();
        let created = catalog.create(Some("both")).unwrap();
        let stage = tombstone(&temp, "both");
        fs::create_dir(&stage).unwrap();
        fs::write(stage.join("data"), "not safe to delete").unwrap();
        let error = Catalog::open(&temp.0, temp.index()).err().unwrap();
        assert_eq!(error.operation, "catalog_recovery");
        assert!(created.directory.is_dir());
        assert!(stage.is_dir());
        fs::remove_dir_all(&stage).unwrap();
        let forged = temp.0.join(".flat-delete-unknown-not-a-uuid");
        fs::create_dir(&forged).unwrap();
        assert!(Catalog::open(&temp.0, temp.index()).is_err());
        assert!(forged.is_dir());
    }

    #[test]
    fn catalog_path_cannot_escape_root_or_reinterpret_foreign_folders() {
        let temp = TemporaryRoot::new();
        let outside =
            std::env::temp_dir().join(format!("hh-catalog-foreign-{}.sqlite", Uuid::new_v4()));
        assert_eq!(
            Catalog::open(&temp.0, &outside).err().unwrap().r#type,
            "validation_error"
        );
        assert!(!outside.exists());
        let unsafe_path = temp.0.join("nested/../catalog.sqlite");
        assert_eq!(
            Catalog::open(&temp.0, unsafe_path).err().unwrap().r#type,
            "validation_error"
        );
    }

    #[tokio::test]
    async fn shutdown_fence_rejects_future_catalog_requests_and_drains_inflight_ownership() {
        let temp = TemporaryRoot::new();
        let owner = CatalogOperations::new(temp.open());
        let in_flight = owner.lifecycle.clone().read_owned().await;
        owner.fence();
        let drain_owner = owner.clone();
        let drainage = tokio::spawn(async move { drain_owner.drain().await });
        tokio::task::yield_now().await;
        assert!(
            !drainage.is_finished(),
            "inflight SQLite ownership must block close()"
        );
        drop(in_flight);
        drainage.await.unwrap().unwrap();
        let error = owner
            .execute(Route::ListConversations, None)
            .await
            .unwrap_err();
        assert_eq!(error.r#type, "unavailable");
        assert!(owner.catalog.list().unwrap().is_empty());
    }
}
