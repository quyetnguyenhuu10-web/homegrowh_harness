//! Root-owned transcript, feedback and SQLite snapshot operations.
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use uuid::Uuid;

use crate::catalog::Catalog;
use crate::error::{HHError, JsonValue};
use crate::event_store::ConversationEventStore;
use crate::identity::SendId;

fn invalid(operation: &str, message: &str) -> HHError {
    HHError::root(operation, "validation_error", message)
}

fn send_identity<'a>(input: &'a Value, operation: &str) -> Result<&'a str, HHError> {
    let id = input
        .get("sendId")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(operation, "Expected a conversation and Send identity"))?;
    SendId::parse(id).map_err(|_| invalid(operation, "Invalid Send identity"))?;
    Ok(id)
}

fn owner_store(
    catalog: &Catalog,
    input: &Value,
    operation: &str,
) -> Result<ConversationEventStore, HHError> {
    let id = input
        .get("conversationId")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(operation, "Expected a conversation identity"))?;
    ConversationEventStore::open(&catalog.owner(id)?)
}

fn cursor(value: Option<&Value>) -> Result<Option<(i64, usize)>, HHError> {
    let Some(value) = value else { return Ok(None) };
    let bad = || invalid("transcript", "Invalid transcript cursor");
    let (position, offset) = value
        .as_str()
        .and_then(|s| s.split_once(':'))
        .ok_or_else(bad)?;
    let decimal = |s: &str, max: usize| {
        !s.is_empty()
            && s.len() <= max
            && s.bytes().all(|c| c.is_ascii_digit())
            && (s.len() == 1 || !s.starts_with('0'))
    };
    if !decimal(position, 19) || !decimal(offset, 16) {
        return Err(bad());
    }
    let p = position
        .parse::<i64>()
        .ok()
        .filter(|p| *p > 0)
        .ok_or_else(bad)?;
    let n = offset
        .parse::<u64>()
        .ok()
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or_else(bad)?;
    let n = usize::try_from(n).map_err(|_| bad())?;
    Ok(Some((p, n)))
}

pub fn transcript(catalog: &Catalog, input: &Value) -> Result<Value, HHError> {
    let send = send_identity(input, "transcript")?;
    let after = cursor(input.get("cursor"))?;
    let store = owner_store(catalog, input, "transcript")?;
    let page = store.read_send_raw_page(send, after, 32)?;
    let mut result = json!({"text":page["text"]});
    if page["has_more"] == true {
        result["nextCursor"] = page["next_cursor"].clone();
    }
    Ok(result)
}

pub fn feedback(catalog: &Catalog, input: &Value) -> Result<Value, HHError> {
    let send = send_identity(input, "feedback")?;
    let rating = match input.get("rating") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if matches!(s.as_str(), "like" | "dislike") => Some(s.as_str()),
        _ => return Err(invalid("feedback", "Invalid Send feedback")),
    };
    let store = owner_store(catalog, input, "feedback")?;
    store.set_send_feedback(send, rating)?;
    Ok(json!({"rating":rating}))
}

/// Holds the fresh private snapshot directory until the last response byte is
/// streamed or the connection is canceled. Never points at a live database.
#[derive(Debug)]
pub struct DatabaseSnapshot {
    directory: PathBuf,
    path: PathBuf,
}

impl DatabaseSnapshot {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for DatabaseSnapshot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}

fn file_error(api: &str, cause: std::io::Error) -> HHError {
    let mut error = HHError::root("export_database", "system_error", &cause.to_string());
    let mut data = std::collections::BTreeMap::new();
    data.insert("api".into(), JsonValue::String(api.into()));
    if let Some(code) = cause.raw_os_error() {
        data.insert("code".into(), JsonValue::integer(i64::from(code)));
    }
    error.data.push(JsonValue::Object(data));
    error
}

pub fn export_database(
    catalog: &Catalog,
    conversation_id: &str,
) -> Result<DatabaseSnapshot, HHError> {
    let owner = catalog.owner(conversation_id)?;
    let store = ConversationEventStore::open(&owner)?;
    let directory = catalog
        .root_path()
        .join(format!(".snapshot-{}", Uuid::new_v4()));
    fs::create_dir(&directory).map_err(|e| file_error("create_dir", e))?;
    let snapshot = DatabaseSnapshot {
        path: directory.join("conversation.sqlite"),
        directory,
    };
    store.backup_to(snapshot.path())?;
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_original_cursor_contract() {
        for s in [
            "0:0",
            "01:0",
            "1:00",
            "1:-1",
            "1:9007199254740992",
            "9223372036854775808:0",
            "1:0:0",
        ] {
            assert!(cursor(Some(&json!(s))).is_err(), "{s}");
        }
        assert_eq!(
            cursor(Some(&json!("9223372036854775807:42"))).unwrap(),
            Some((i64::MAX, 42))
        );
        assert!(cursor(Some(&Value::Null)).is_err());
        assert_eq!(cursor(None).unwrap(), None);
    }

    #[test]
    fn snapshot_has_committed_wal_data_and_owns_cleanup() {
        let root = std::env::temp_dir().join(format!("hh-store-routes-{}", Uuid::new_v4()));
        let catalog = Catalog::open(&root, root.join("catalog.sqlite")).unwrap();
        let owner = catalog.create(Some("owned")).unwrap();
        let store = ConversationEventStore::open(&owner).unwrap();
        let db = rusqlite::Connection::open(store.path()).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE snapshot_test(v TEXT); INSERT INTO snapshot_test VALUES('committed');").unwrap();
        let snapshot = export_database(&catalog, "owned").unwrap();
        let path = snapshot.path().to_owned();
        let exported = rusqlite::Connection::open(&path).unwrap();
        assert_eq!(
            exported
                .query_row("SELECT v FROM snapshot_test", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "committed"
        );
        db.execute("INSERT INTO snapshot_test VALUES('later')", [])
            .unwrap();
        assert_eq!(
            exported
                .query_row("SELECT COUNT(*) FROM snapshot_test", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
        drop(exported);
        drop(snapshot);
        assert!(!path.exists());
        assert!(store.path().exists());
        drop(db);
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }
}
