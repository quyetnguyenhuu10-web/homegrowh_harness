//! Fixture bytes generated with the unchanged original Node TypeScript
//! session_journal_codec.shared_leaf.ts encodeJournal on Node v24.
//! This test has no Node runtime requirement and detects wire-format drift.

use std::fs;
use std::path::PathBuf;

use hh_root_backend::journal::SessionJournal;
use hh_root_backend::sha256::hex_sha256;
use serde_json::json;
use uuid::Uuid;

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("hh-cross-runtime-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn native_node_typescript_portable_bytes_decode_and_reencode_exactly() {
    let original = include_bytes!("fixtures/node_portable_v2.session");
    let src = Temp::new();
    let folder = src.0.join(".pending-session-commits");
    fs::create_dir_all(&folder).unwrap();
    let filename = format!("{}.session", hex_sha256(b"node-run-1"));
    fs::write(folder.join(filename), original).unwrap();
    let reader = SessionJournal::new(&src.0);
    let record = reader.read_one("node-run-1", "node-owner").unwrap();
    assert_eq!(record.version, 1);
    assert_eq!(record.created_at_ms, 1_700_000_000_000);
    assert_eq!(record.events.len(), 1);
    assert_eq!(
        record.events[0]["sequence"],
        json!({"$hh_type":"bigint","value":"1"})
    );
    assert_eq!(
        record.events[0]["timestamp_ms"],
        json!({"$hh_type":"bigint","value":"5"})
    );
    assert_eq!(record.events[0]["data"]["text"], "Xin chào từ Node");
    assert_eq!(record.terminal_frames[0].frame.bytes_base64, "YWJj");

    let dest = Temp::new();
    let writer = SessionJournal::new(&dest.0);
    writer.write(&record).unwrap();
    let written = fs::read(writer.journal_path("node-run-1")).unwrap();
    assert_eq!(
        written, original,
        "Rust and original Node codec differ on wire bytes"
    );
}
