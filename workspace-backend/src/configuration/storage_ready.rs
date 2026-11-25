//! Validate the Chat-owned SQLite index without reading a Root database,
//! creating metadata, retrying, or waiting for an external writer.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::WireValue,
};
use rusqlite::{Connection, OpenFlags, types::ValueRef};
use serde_json::json;
use std::{collections::HashSet, fs, io, path::Path, time::Duration};

const OP: &str = "workspace_storage";

fn protocol(message: &str) -> HhError {
    HhError::new("desktop", OP, "protocol_error", message)
}

fn os_error(cause: &io::Error, api: &str, path: &Path) -> HhError {
    let mut error = HhError::from_std_error("chat_workspace", OP, cause);
    error
        .data
        .push(json!({"api":api,"path":path.to_string_lossy()}));
    error
}

fn sql_error(cause: &rusqlite::Error, api: &str, path: &Path) -> HhError {
    let mut error = HhError::from_std_error("chat_workspace", OP, cause);
    error
        .data
        .push(json!({"api":api,"path":path.to_string_lossy()}));
    if let rusqlite::Error::SqliteFailure(code, message) = cause {
        error
            .data
            .push(json!({"code":code.extended_code,"category":"sqlite",
            "sqlite_code":format!("{:?}",code.code),"sqlite_message":message}));
    }
    error
}

fn invalid_index(cause: HhError) -> HhError {
    HhError::with_causes(
        "desktop",
        OP,
        "protocol_error",
        "Migrated Chat Workspace SQLite index is invalid",
        vec![],
        vec![cause],
    )
}

fn valid_id(id: &[u8]) -> bool {
    (1..=160).contains(&id.len())
        && id[0].is_ascii_alphanumeric()
        && id[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'_' | b'-'))
}

/// Accept a missing index only when initialization was requested and the
/// metadata directory is absent or empty. An existing index is opened once,
/// read-only, and the busy handler explicitly disabled.
pub fn require_workspace_storage_ready(
    workspace_db_path: &Path,
    initialize_empty: bool,
) -> Result<(), WireHhError> {
    if !workspace_db_path.is_absolute() {
        return Err(protocol("Chat Workspace SQLite path must be absolute").into());
    }
    match fs::symlink_metadata(workspace_db_path) {
        Ok(entry) if !entry.is_file() || entry.file_type().is_symlink() => {
            let mut error = protocol("Chat Workspace SQLite path is not a regular file");
            error
                .data
                .push(json!({"path":workspace_db_path.to_string_lossy()}));
            return Err(error.into());
        }
        Ok(_) => {}
        Err(cause) if cause.kind() == io::ErrorKind::NotFound => {
            if initialize_empty {
                if let Some(parent) = workspace_db_path.parent() {
                    match fs::read_dir(parent) {
                        Ok(mut entries) => match entries.next() {
                            None => return Ok(()),
                            Some(Ok(_)) => {}
                            Some(Err(error)) => {
                                return Err(os_error(&error, "readdir", parent).into());
                            }
                        },
                        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
                        Err(error) => return Err(os_error(&error, "readdir", parent).into()),
                    }
                }
            }
            let mut error = protocol("Chat Workspace index is missing from its metadata directory");
            error
                .data
                .push(json!({"workspaceDbPath":workspace_db_path.to_string_lossy()}));
            return Err(error.into());
        }
        Err(cause) => return Err(os_error(&cause, "lstat", workspace_db_path).into()),
    }

    let wrap =
        |cause: &rusqlite::Error, api| invalid_index(sql_error(cause, api, workspace_db_path));
    let connection =
        Connection::open_with_flags(workspace_db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| wrap(&e, "sqlite3_open_v2"))?;
    let validation = (|| -> Result<(), HhError> {
        connection
            .busy_timeout(Duration::ZERO)
            .map_err(|e| wrap(&e, "sqlite3_busy_timeout"))?;
        let mut statement = connection
            .prepare("SELECT conversation_id FROM repository_links")
            .map_err(|e| wrap(&e, "sqlite3_prepare_v2"))?;
        let mut rows = statement.query([]).map_err(|e| wrap(&e, "sqlite3_step"))?;
        let mut ids = HashSet::new();
        while let Some(row) = rows.next().map_err(|e| wrap(&e, "sqlite3_step"))? {
            let id = row.get_ref(0).map_err(|e| wrap(&e, "sqlite3_column"))?;
            if !matches!(id, ValueRef::Text(text) if valid_id(text) && ids.insert(text.to_vec())) {
                return Err(protocol(
                    "Chat Workspace contains an invalid or duplicate conversation ID",
                ));
            }
        }
        Ok(())
    })();
    // Statement and rows were dropped before close. Preserve independent errors.
    let close = connection
        .close()
        .map_err(|(_, e)| wrap(&e, "sqlite3_close"));
    match (validation, close) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(error), Ok(())) | (Ok(()), Err(error)) => Err(error.into()),
        (Err(mut error), Err(close_error)) => {
            error.causes.push(close_error);
            Err(error.into())
        }
    }
}

/// Historical identity-set check; no I/O and no live admission use. Root
/// may serve additional Chat clients, so live navigation uses intersection.
pub fn require_workspace_catalog_match(
    workspace_ids: &[WireValue],
    root_ids: &[WireValue],
) -> Result<(), WireHhError> {
    fn validate<'a>(rows: &'a [WireValue], message: &str) -> Result<HashSet<&'a str>, WireHhError> {
        let mut ids = HashSet::new();
        for row in rows {
            let id = row
                .as_str()
                .filter(|value| valid_id(value.as_bytes()))
                .filter(|value| ids.insert(*value))
                .ok_or_else(|| WireHhError::from(protocol(message)))?;
            debug_assert!(ids.contains(id));
        }
        Ok(ids)
    }
    let local = validate(
        workspace_ids,
        "Invalid or duplicated Chat Workspace conversation ID",
    )?;
    let root = validate(root_ids, "Invalid or duplicated Root conversation ID")?;
    for (rows, other, message) in [
        (
            workspace_ids,
            &root,
            "Chat Workspace link has no matching Root conversation",
        ),
        (
            root_ids,
            &local,
            "Root conversation is missing a Chat Workspace link",
        ),
    ] {
        for row in rows {
            let id = row.as_str().expect("validated ID");
            if !other.contains(id) {
                let mut error = protocol(message);
                error.data.push(json!({"conversationId":id}));
                return Err(error.into());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        path::PathBuf,
        sync::atomic::{AtomicU64, Ordering},
    };
    static NEXT: AtomicU64 = AtomicU64::new(0);
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "hh-chat-storage-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&root).unwrap();
            Self(root)
        }
        fn db(&self) -> PathBuf {
            self.0.join("workspace.sqlite")
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn empty_init_is_read_only_and_nonempty_directory_fails() {
        let f = Fixture::new();
        let path = f.db();
        assert!(require_workspace_storage_ready(&path, false).is_err());
        assert!(require_workspace_storage_ready(&path, true).is_ok());
        assert!(
            require_workspace_storage_ready(&f.0.join("missing").join("workspace.sqlite"), true)
                .is_ok()
        );
        assert!(!path.exists());
        fs::write(f.0.join("unexpected"), b"x").unwrap();
        assert!(require_workspace_storage_ready(&path, true).is_err());
        assert!(require_workspace_storage_ready(&f.0, true).is_err());
        assert!(require_workspace_storage_ready(Path::new("relative.sqlite"), true).is_err());
    }

    #[test]
    fn sqlite_validation_and_native_failure_provenance() {
        let f = Fixture::new();
        let path = f.db();
        let conn = Connection::open(&path).unwrap();
        let error = require_workspace_storage_ready(&path, false).unwrap_err();
        assert!(!error.causes.is_empty());
        conn.execute_batch("CREATE TABLE repository_links(conversation_id); INSERT INTO repository_links VALUES('A-1'),('b_2');").unwrap();
        assert!(require_workspace_storage_ready(&path, false).is_ok());
        conn.execute("INSERT INTO repository_links VALUES('A-1')", [])
            .unwrap();
        assert_eq!(
            require_workspace_storage_ready(&path, false)
                .unwrap_err()
                .message
                .as_str(),
            Some("Chat Workspace contains an invalid or duplicate conversation ID")
        );
        conn.execute_batch(
            "DELETE FROM repository_links; INSERT INTO repository_links VALUES(123);",
        )
        .unwrap();
        assert!(require_workspace_storage_ready(&path, false).is_err());
        conn.execute_batch(
            "DELETE FROM repository_links; INSERT INTO repository_links VALUES('bad/path');",
        )
        .unwrap();
        assert!(require_workspace_storage_ready(&path, false).is_err());
        conn.execute_batch("DELETE FROM repository_links; BEGIN EXCLUSIVE;")
            .unwrap();
        let err = require_workspace_storage_ready(&path, false).unwrap_err();
        assert!(err.causes.iter().any(|cause| {
            cause.data.iter().any(|value| {
                value.get("sqlite_code").and_then(WireValue::as_str) == Some("DatabaseBusy")
            })
        }));
        conn.execute_batch("ROLLBACK").unwrap();
    }

    #[test]
    fn historical_identity_match_is_order_independent_but_strict() {
        let a = WireValue::String("a".into());
        let b = WireValue::String("b".into());
        assert!(
            require_workspace_catalog_match(&[a.clone(), b.clone()], &[b.clone(), a.clone()])
                .is_ok()
        );
        assert!(require_workspace_catalog_match(&[a.clone(), a.clone()], &[a.clone()]).is_err());
        assert_eq!(
            require_workspace_catalog_match(&[a], &[b])
                .unwrap_err()
                .data[0]
                .get("conversationId")
                .and_then(WireValue::as_str),
            Some("a")
        );
    }
}
