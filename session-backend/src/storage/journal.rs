//! Portable, bounded and crash-recoverable Session commit receipts.
//!
//! The *record* contract is version 1; the independent JSON graph *wire*
//! format is version 2. Neither a provider EOF nor journal publication is a
//! SQLite ACK. The Root owner must acknowledge its SQLite commit before
//! calling `remove_after_sqlite_ack`.
//!
//! The JavaScript codec can represent cyclic objects, aliases, sparse arrays,
//! dates, maps, sets, typed buffers and undefined. serde_json cannot retain
//! their identity/semantics. This implementation rejects such graph nodes on
//! read, leaves the original file untouched and reports it to recovery.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{Map, Number, Value};
use uuid::Uuid;

use crate::error::{HHError, JsonValue};
use crate::sha256::hex_sha256;

const MAGIC: &[u8] = b"HH-SESSION-JOURNAL-2\n";
const FOLDER: &str = ".pending-session-commits";
const FORMAT: &str = "hh-journal-graph";
const WIRE_VERSION: u64 = 2;
const RECORD_VERSION: u32 = 1;
const JS_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_FILE_BYTES: usize = 64 * 1024 * 1024;
const MAX_NODE_COUNT: usize = 200_000;
const MAX_REPLAY_FILES: usize = 4096;
const MAX_DEPTH: usize = 128;

#[derive(Clone, Debug, PartialEq)]
pub struct SessionCommitJournal {
    pub version: u32,
    pub owner: String,
    pub run_id: String,
    pub created_at_ms: u64,
    pub events: Vec<Value>,
    pub terminal_frames: Vec<JournalTerminalFrame>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct JournalTerminalFrame {
    pub stream_id: String,
    pub cursor: u64,
    pub frame: JournalTerminalPayload,
}

#[derive(Clone, Debug, PartialEq)]
pub struct JournalTerminalPayload {
    pub conversation_id: String,
    pub terminal_id: String,
    pub bytes_base64: String,
    pub kind: String,
}

#[derive(Clone, Debug)]
pub struct InvalidSessionJournal {
    pub filename: String,
    pub error: HHError,
}

#[derive(Clone, Debug, Default)]
pub struct JournalRecovery {
    pub records: Vec<SessionCommitJournal>,
    /// Invalid and unsupported receipts remain on disk for investigation.
    pub invalid: Vec<InvalidSessionJournal>,
}

#[derive(Clone, Debug)]
pub struct SessionJournal {
    directory: PathBuf,
}

fn invalid(operation: &str, message: impl Into<String>) -> HHError {
    HHError::new("root", operation, "validation_error", message)
}

fn io_error(operation: &str, path: &Path, error: std::io::Error) -> HHError {
    let mut cause = HHError::new("filesystem", operation, "system_error", error.to_string());
    let mut context = std::collections::BTreeMap::new();
    context.insert(
        "path".to_owned(),
        JsonValue::String(path.to_string_lossy().into_owned()),
    );
    context.insert(
        "io_kind".to_owned(),
        JsonValue::String(format!("{:?}", error.kind())),
    );
    if let Some(code) = error.raw_os_error() {
        context.insert("code".to_owned(), JsonValue::integer(i64::from(code)));
    }
    cause.data.push(JsonValue::Object(context));
    cause
}

fn with_path(mut error: HHError, path: &Path) -> HHError {
    let mut details = std::collections::BTreeMap::new();
    details.insert(
        "path".to_owned(),
        JsonValue::String(path.to_string_lossy().into_owned()),
    );
    error.data.push(JsonValue::Object(details));
    error
}

fn combine_failures(operation: &str, mut failures: Vec<HHError>) -> Result<(), HHError> {
    match failures.len() {
        0 => Ok(()),
        1 => Err(failures.pop().expect("one failure")),
        _ => {
            let mut summary = HHError::new(
                "root",
                operation,
                "dependency_error",
                "Session journal persistence or independent cleanup failed",
            );
            summary.causes = failures;
            Err(summary)
        }
    }
}

fn check_folder(dir: &Path, operation: &str) -> Result<(), HHError> {
    let metadata = fs::symlink_metadata(dir).map_err(|e| io_error(operation, dir, e))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(with_path(
            invalid(operation, "Journal folder is not a real directory"),
            dir,
        ));
    }
    Ok(())
}

/// Directory durability on Windows is limited by the standard Win32 directory
/// handle API. Only its precise unsupported directory operation is exempt:
/// any regular file I/O and every other failure still propagates.
fn sync_directory(dir: &Path) -> Result<(), HHError> {
    let file = match File::open(dir) {
        Ok(file) => file,
        Err(e)
            if cfg!(windows)
                && matches!(
                    e.kind(),
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::IsADirectory
                ) =>
        {
            return Ok(());
        }
        Err(e) => return Err(io_error("open_journal_directory", dir, e)),
    };
    match file.sync_all() {
        Ok(()) => Ok(()),
        Err(e)
            if cfg!(windows)
                && matches!(
                    e.kind(),
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::IsADirectory
                ) =>
        {
            Ok(())
        }
        Err(e) => Err(io_error("sync_journal_directory", dir, e)),
    }
}

fn name_for(run_id: &str) -> String {
    format!("{}.session", hex_sha256(run_id.as_bytes()))
}

fn is_receipt_name(name: &str) -> bool {
    name.len() == 72
        && name.ends_with(".session")
        && name.as_bytes()[..64]
            .iter()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
}

fn read_bounded(path: &Path) -> Result<Vec<u8>, HHError> {
    let metadata =
        fs::symlink_metadata(path).map_err(|e| io_error("read_session_journal", path, e))?;
    if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES as u64 {
        return Err(with_path(
            invalid(
                "read_session_journal",
                "Not a regular bounded Session journal file",
            ),
            path,
        ));
    }
    let file = File::open(path).map_err(|e| io_error("read_session_journal", path, e))?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take((MAX_FILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| io_error("read_session_journal", path, e))?;
    if bytes.len() > MAX_FILE_BYTES {
        return Err(with_path(
            invalid(
                "read_session_journal",
                "Session journal exceeds file size limit",
            ),
            path,
        ));
    }
    Ok(bytes)
}

fn strict_fields<'a>(
    value: &'a Value,
    keys: &[&str],
    operation: &str,
) -> Result<&'a Map<String, Value>, HHError> {
    let fields = value
        .as_object()
        .ok_or_else(|| invalid(operation, "Expected graph object"))?;
    if fields.len() != keys.len() || keys.iter().any(|key| !fields.contains_key(*key)) {
        return Err(invalid(
            operation,
            "Missing or unsupported fields in Session journal",
        ));
    }
    Ok(fields)
}

fn string<'a>(obj: &'a Map<String, Value>, key: &str, operation: &str) -> Result<&'a str, HHError> {
    obj.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(operation, format!("Expected string field: {key}")))
}

fn safe_unsigned(obj: &Map<String, Value>, key: &str, operation: &str) -> Result<u64, HHError> {
    let number = obj.get(key).and_then(Value::as_u64);
    match number {
        Some(value) if value <= JS_SAFE_INTEGER => Ok(value),
        _ => Err(invalid(
            operation,
            format!("Expected safe unsigned integer: {key}"),
        )),
    }
}

fn canonical_bigint(text: &str) -> bool {
    let digits = text.strip_prefix('-').unwrap_or(text);
    !digits.is_empty()
        && (digits.len() <= 1 || !digits.starts_with('0'))
        && digits.bytes().all(|b| b.is_ascii_digit())
        && text != "-0"
}

fn tagged_bigint(value: &Value) -> Result<Option<&str>, HHError> {
    let Some(fields) = value.as_object() else {
        return Ok(None);
    };
    if !fields.contains_key("$hh_type") {
        return Ok(None);
    }
    if fields.len() != 2 || fields.get("$hh_type").and_then(Value::as_str) != Some("bigint") {
        return Err(invalid(
            "encode_session_journal",
            "Unsupported typed journal JSON marker",
        ));
    }
    let number = string(fields, "value", "encode_session_journal")?;
    if !canonical_bigint(number) {
        return Err(invalid(
            "encode_session_journal",
            "Invalid BigInt decimal value",
        ));
    }
    Ok(Some(number))
}

fn check_number(number: &Number) -> Result<(), HHError> {
    if let Some(integer) = number.as_i64() {
        if integer.unsigned_abs() > JS_SAFE_INTEGER {
            return Err(invalid(
                "encode_session_journal",
                "Unsafe JSON integer: use tagged bigint",
            ));
        }
        return Ok(());
    }
    if let Some(integer) = number.as_u64() {
        if integer > JS_SAFE_INTEGER {
            return Err(invalid(
                "encode_session_journal",
                "Unsafe JSON integer: use tagged bigint",
            ));
        }
        return Ok(());
    }
    if let Some(float) = number.as_f64() {
        if float.is_finite() {
            return Ok(());
        }
    }
    Err(invalid(
        "encode_session_journal",
        "Invalid or non-finite JSON number",
    ))
}

/// Traverse the exact Node/Bun graph shape, using a reference node for each
/// object/array and preserving serde_json's insertion order of object keys.
fn encode_token(value: &Value, nodes: &mut Vec<Value>, depth: usize) -> Result<Value, HHError> {
    if depth > MAX_DEPTH {
        return Err(invalid(
            "encode_session_journal",
            "Graph depth limit exceeded",
        ));
    }
    match value {
        Value::Null | Value::Bool(_) | Value::String(_) => Ok(value.clone()),
        Value::Number(number) => {
            check_number(number)?;
            if number.to_string().starts_with("-0") && number.as_f64() == Some(0.0) {
                Ok(serde_json::json!({"t":"number","value":"-0"}))
            } else {
                Ok(value.clone())
            }
        }
        Value::Array(values) => {
            if nodes.len() >= MAX_NODE_COUNT || values.len() > MAX_NODE_COUNT {
                return Err(invalid(
                    "encode_session_journal",
                    "Graph node/array limit exceeded",
                ));
            }
            let id = nodes.len();
            nodes.push(Value::Null);
            let mut entries = Vec::with_capacity(values.len());
            for (index, element) in values.iter().enumerate() {
                entries.push(Value::Array(vec![
                    Value::from(index as u64),
                    encode_token(element, nodes, depth + 1)?,
                ]));
            }
            nodes[id] = serde_json::json!({"kind":"array","length":values.len(),"entries":entries});
            Ok(serde_json::json!({"t":"ref","id":id}))
        }
        Value::Object(fields) => {
            if let Some(bigint) = tagged_bigint(value)? {
                return Ok(serde_json::json!({"t":"bigint","value":bigint}));
            }
            if nodes.len() >= MAX_NODE_COUNT || fields.len() > MAX_NODE_COUNT {
                return Err(invalid(
                    "encode_session_journal",
                    "Graph node/object limit exceeded",
                ));
            }
            let id = nodes.len();
            nodes.push(Value::Null);
            let mut entries = Vec::with_capacity(fields.len());
            for (key, element) in fields {
                entries.push(Value::Array(vec![
                    Value::String(key.clone()),
                    encode_token(element, nodes, depth + 1)?,
                ]));
            }
            nodes[id] = serde_json::json!({"kind":"object","entries":entries});
            Ok(serde_json::json!({"t":"ref","id":id}))
        }
    }
}

fn encode_graph(value: &Value) -> Result<Vec<u8>, HHError> {
    let mut nodes = Vec::new();
    let root = encode_token(value, &mut nodes, 0)?;
    let graph = serde_json::json!({
        "format": FORMAT,
        "version": WIRE_VERSION,
        "root": root,
        "nodes": nodes,
    });
    let body =
        serde_json::to_vec(&graph).map_err(|e| invalid("encode_session_journal", e.to_string()))?;
    if body.len() + MAGIC.len() + 65 > MAX_FILE_BYTES {
        return Err(invalid(
            "encode_session_journal",
            "Encoded journal exceeds file size limit",
        ));
    }
    let digest = hex_sha256(&body);
    let mut output = Vec::with_capacity(MAGIC.len() + 65 + body.len());
    output.extend_from_slice(MAGIC);
    output.extend_from_slice(digest.as_bytes());
    output.push(b'\n');
    output.extend_from_slice(&body);
    Ok(output)
}

struct GraphDecoder<'a> {
    nodes: &'a [Value],
    /// 0 = unseen, 1 = resolving, 2 = consumed. A reference to a previously
    /// resolved object aliases identity; one to an active node is a cycle.
    /// Neither is representable with serde_json, so both are rejected.
    state: Vec<u8>,
}

impl GraphDecoder<'_> {
    fn token(&mut self, input: &Value, depth: usize) -> Result<Value, HHError> {
        let operation = "decode_session_journal";
        if depth > MAX_DEPTH {
            return Err(invalid(operation, "Journal graph depth limit exceeded"));
        }
        match input {
            Value::Null | Value::Bool(_) | Value::String(_) => Ok(input.clone()),
            Value::Number(number) => {
                if number.as_f64().is_some_and(f64::is_finite) {
                    Ok(input.clone())
                } else {
                    Err(invalid(operation, "Invalid graph number"))
                }
            }
            Value::Array(_) => Err(invalid(operation, "Invalid graph token array")),
            Value::Object(fields) => {
                let kind = string(fields, "t", operation)?;
                match kind {
                    "bigint" => {
                        if fields.len() != 2 {
                            return Err(invalid(operation, "Unsupported bigint token fields"));
                        }
                        let value = string(fields, "value", operation)?;
                        if !canonical_bigint(value) {
                            return Err(invalid(operation, "Invalid BigInt token"));
                        }
                        Ok(serde_json::json!({"$hh_type":"bigint","value":value}))
                    }
                    "ref" => {
                        if fields.len() != 2 {
                            return Err(invalid(operation, "Unsupported graph reference fields"));
                        }
                        let id = fields
                            .get("id")
                            .and_then(Value::as_u64)
                            .ok_or_else(|| invalid(operation, "Invalid graph reference index"))?;
                        let id = usize::try_from(id)
                            .map_err(|_| invalid(operation, "Graph reference index overflow"))?;
                        if id >= self.nodes.len() {
                            return Err(invalid(operation, "Graph reference out of bounds"));
                        }
                        if self.state[id] != 0 {
                            return Err(invalid(
                                operation,
                                "Unsupported cyclic or aliased graph reference",
                            ));
                        }
                        self.state[id] = 1;
                        let value = self.node(id, depth)?;
                        self.state[id] = 2;
                        Ok(value)
                    }
                    "number"
                        if fields.len() == 2
                            && fields.get("value").and_then(Value::as_str) == Some("-0") =>
                    {
                        serde_json::from_str::<Value>("-0.0")
                            .map_err(|e| invalid(operation, format!("Invalid negative zero: {e}")))
                    }
                    "number" | "undefined" => Err(invalid(
                        operation,
                        "Unsupported non-JSON graph scalar; original receipt preserved",
                    )),
                    _ => Err(invalid(operation, "Unknown graph token kind")),
                }
            }
        }
    }

    fn node(&mut self, id: usize, depth: usize) -> Result<Value, HHError> {
        let operation = "decode_session_journal";
        let node = self.nodes[id]
            .as_object()
            .ok_or_else(|| invalid(operation, "Graph node is not an object"))?;
        let kind = string(node, "kind", operation)?;
        match kind {
            "object" => {
                if node.len() != 2 {
                    return Err(invalid(operation, "Unknown graph object fields"));
                }
                let entries = node
                    .get("entries")
                    .and_then(Value::as_array)
                    .ok_or_else(|| invalid(operation, "Invalid object entries"))?;
                if entries.len() > MAX_NODE_COUNT {
                    return Err(invalid(operation, "Object entries limit exceeded"));
                }
                let mut fields = Map::new();
                for pair in entries {
                    let pair = pair
                        .as_array()
                        .filter(|a| a.len() == 2)
                        .ok_or_else(|| invalid(operation, "Malformed graph object entry"))?;
                    let key = pair[0]
                        .as_str()
                        .ok_or_else(|| invalid(operation, "Non-string graph object key"))?;
                    if fields.contains_key(key) {
                        return Err(invalid(operation, "Duplicate graph object key"));
                    }
                    fields.insert(key.to_owned(), self.token(&pair[1], depth + 1)?);
                }
                Ok(Value::Object(fields))
            }
            "array" => {
                if node.len() != 3 {
                    return Err(invalid(operation, "Unknown graph array fields"));
                }
                let length = node
                    .get("length")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| invalid(operation, "Missing graph array length"))?;
                let length = usize::try_from(length)
                    .map_err(|_| invalid(operation, "Array length overflow"))?;
                if length > MAX_NODE_COUNT {
                    return Err(invalid(operation, "Array size limit exceeded"));
                }
                let entries = node
                    .get("entries")
                    .and_then(Value::as_array)
                    .ok_or_else(|| invalid(operation, "Missing graph array entries"))?;
                if entries.len() != length {
                    return Err(invalid(
                        operation,
                        "Sparse graph arrays are not representable",
                    ));
                }
                let mut array: Vec<Option<Value>> = vec![None; length];
                for pair in entries {
                    let pair = pair
                        .as_array()
                        .filter(|a| a.len() == 2)
                        .ok_or_else(|| invalid(operation, "Malformed graph array entry"))?;
                    let index = pair[0]
                        .as_u64()
                        .ok_or_else(|| invalid(operation, "Invalid graph array index"))?;
                    let index = usize::try_from(index)
                        .map_err(|_| invalid(operation, "Graph array index overflow"))?;
                    let slot = array
                        .get_mut(index)
                        .ok_or_else(|| invalid(operation, "Graph array index out of range"))?;
                    if slot.is_some() {
                        return Err(invalid(operation, "Duplicate graph array index"));
                    }
                    *slot = Some(self.token(&pair[1], depth + 1)?);
                }
                let mut values = Vec::with_capacity(length);
                for entry in array {
                    values.push(
                        entry.ok_or_else(|| invalid(operation, "Graph array contains a hole"))?,
                    );
                }
                Ok(Value::Array(values))
            }
            "bytes" | "date" | "set" | "map" | "regexp" => Err(invalid(
                operation,
                "Unsupported JavaScript graph node; original receipt preserved",
            )),
            _ => Err(invalid(operation, "Unknown Session journal node kind")),
        }
    }
}

fn decode_graph(bytes: &[u8]) -> Result<Value, HHError> {
    let operation = "decode_session_journal";
    if bytes.len() < MAGIC.len() + 65 || bytes.len() > MAX_FILE_BYTES || !bytes.starts_with(MAGIC) {
        return Err(invalid(
            operation,
            "Missing or oversized portable Session journal",
        ));
    }
    let hash = &bytes[MAGIC.len()..MAGIC.len() + 64];
    if !hash
        .iter()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
        || bytes[MAGIC.len() + 64] != b'\n'
    {
        return Err(invalid(operation, "Invalid journal checksum header"));
    }
    let body = &bytes[MAGIC.len() + 65..];
    if hex_sha256(body).as_bytes() != hash {
        return Err(invalid(operation, "Session journal checksum mismatch"));
    }
    // Invalid UTF-8 must not silently become replacement characters as it
    // would in Node's Buffer.toString("utf8").
    std::str::from_utf8(body).map_err(|_| invalid(operation, "Non-UTF-8 journal graph"))?;
    let graph: Value = serde_json::from_slice(body)
        .map_err(|e| invalid(operation, format!("Invalid graph JSON: {e}")))?;
    let graph = strict_fields(&graph, &["format", "version", "root", "nodes"], operation)?;
    if string(graph, "format", operation)? != FORMAT
        || graph.get("version").and_then(Value::as_u64) != Some(WIRE_VERSION)
    {
        return Err(invalid(operation, "Unknown Session journal graph format"));
    }
    let nodes = graph
        .get("nodes")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid(operation, "Missing Session journal graph nodes"))?;
    if nodes.len() > MAX_NODE_COUNT {
        return Err(invalid(operation, "Journal graph node limit exceeded"));
    }
    let mut decoder = GraphDecoder {
        nodes,
        state: vec![0; nodes.len()],
    };
    let root = decoder.token(&graph["root"], 0)?;
    if decoder.state.iter().any(|v| *v != 2) {
        return Err(invalid(
            operation,
            "Journal graph contains unreferenced nodes",
        ));
    }
    Ok(root)
}

fn string_field(
    fields: &Map<String, Value>,
    name: &str,
    operation: &str,
) -> Result<String, HHError> {
    Ok(string(fields, name, operation)?.to_owned())
}

fn record_to_value(record: &SessionCommitJournal) -> Result<Value, HHError> {
    validate_record(record)?;
    let mut root = Map::new();
    root.insert("version".into(), Value::from(record.version));
    root.insert("owner".into(), Value::String(record.owner.clone()));
    root.insert("runId".into(), Value::String(record.run_id.clone()));
    root.insert("createdAtMs".into(), Value::from(record.created_at_ms));
    root.insert("events".into(), Value::Array(record.events.clone()));
    let mut terminal_frames = Vec::with_capacity(record.terminal_frames.len());
    for entry in &record.terminal_frames {
        let mut frame = Map::new();
        frame.insert(
            "conversationId".into(),
            Value::String(entry.frame.conversation_id.clone()),
        );
        frame.insert(
            "terminalId".into(),
            Value::String(entry.frame.terminal_id.clone()),
        );
        frame.insert(
            "bytesBase64".into(),
            Value::String(entry.frame.bytes_base64.clone()),
        );
        frame.insert("kind".into(), Value::String(entry.frame.kind.clone()));
        let mut outer = Map::new();
        outer.insert("streamId".into(), Value::String(entry.stream_id.clone()));
        outer.insert("cursor".into(), Value::from(entry.cursor));
        outer.insert("frame".into(), Value::Object(frame));
        terminal_frames.push(Value::Object(outer));
    }
    root.insert("terminalFrames".into(), Value::Array(terminal_frames));
    Ok(Value::Object(root))
}

fn record_from_value(value: &Value) -> Result<SessionCommitJournal, HHError> {
    let operation = "decode_session_journal";
    let root = strict_fields(
        value,
        &[
            "version",
            "owner",
            "runId",
            "createdAtMs",
            "events",
            "terminalFrames",
        ],
        operation,
    )?;
    let version = root
        .get("version")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .ok_or_else(|| invalid(operation, "Invalid Session receipt record version"))?;
    let mut terminal_frames = Vec::new();
    let raw_frames = root
        .get("terminalFrames")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid(operation, "Missing terminalFrames array"))?;
    if raw_frames.len() > MAX_NODE_COUNT {
        return Err(invalid(operation, "Terminal frame limit exceeded"));
    }
    for entry in raw_frames {
        let outer = strict_fields(entry, &["streamId", "cursor", "frame"], operation)?;
        let frame = strict_fields(
            outer.get("frame").expect("validated frame key"),
            &["conversationId", "terminalId", "bytesBase64", "kind"],
            operation,
        )?;
        terminal_frames.push(JournalTerminalFrame {
            stream_id: string_field(outer, "streamId", operation)?,
            cursor: safe_unsigned(outer, "cursor", operation)?,
            frame: JournalTerminalPayload {
                conversation_id: string_field(frame, "conversationId", operation)?,
                terminal_id: string_field(frame, "terminalId", operation)?,
                bytes_base64: string_field(frame, "bytesBase64", operation)?,
                kind: string_field(frame, "kind", operation)?,
            },
        });
    }
    let record = SessionCommitJournal {
        version,
        owner: string_field(root, "owner", operation)?,
        run_id: string_field(root, "runId", operation)?,
        created_at_ms: safe_unsigned(root, "createdAtMs", operation)?,
        events: root
            .get("events")
            .and_then(Value::as_array)
            .ok_or_else(|| invalid(operation, "Missing events array"))?
            .clone(),
        terminal_frames,
    };
    validate_record(&record)?;
    Ok(record)
}

fn validate_record(record: &SessionCommitJournal) -> Result<(), HHError> {
    let operation = "validate_session_journal";
    if record.version != RECORD_VERSION {
        return Err(invalid(operation, "Unknown Session journal record version"));
    }
    if record.owner.is_empty()
        || record.run_id.is_empty()
        || record.run_id.len() > MAX_FILE_BYTES
        || record.created_at_ms > JS_SAFE_INTEGER
        || record.events.len() > MAX_NODE_COUNT
        || record.terminal_frames.len() > MAX_NODE_COUNT
    {
        return Err(invalid(
            operation,
            "Invalid owner, runId, createdAtMs or batch size",
        ));
    }
    for item in &record.terminal_frames {
        if item.cursor > JS_SAFE_INTEGER
            || item.stream_id.is_empty()
            || item.frame.conversation_id.is_empty()
            || item.frame.terminal_id.is_empty()
            || !matches!(item.frame.kind.as_str(), "output" | "completed")
        {
            return Err(invalid(operation, "Invalid terminal stream receipt"));
        }
        if item.frame.bytes_base64.len() > MAX_FILE_BYTES {
            return Err(invalid(
                operation,
                "Terminal bytesBase64 length exceeds limit",
            ));
        }
        let decoded = BASE64
            .decode(item.frame.bytes_base64.as_bytes())
            .map_err(|_| invalid(operation, "Invalid terminal bytesBase64"))?;
        if BASE64.encode(&decoded) != item.frame.bytes_base64 {
            return Err(invalid(operation, "Noncanonical terminal bytesBase64"));
        }
    }
    Ok(())
}

fn decode_record(bytes: &[u8]) -> Result<SessionCommitJournal, HHError> {
    record_from_value(&decode_graph(bytes)?)
}

impl SessionJournal {
    /// The supplied directory is the conversation owner's existing directory.
    /// Receipts are stored in its dedicated hidden child directory.
    pub fn new(directory: &Path) -> Self {
        Self {
            directory: directory.to_path_buf(),
        }
    }

    /// Root folder as supplied by the authoritative SQLite owner.
    pub fn directory(&self) -> &Path {
        &self.directory
    }

    pub fn journal_path(&self, run_id: &str) -> PathBuf {
        self.directory.join(FOLDER).join(name_for(run_id))
    }

    /// Publish one immutable receipt. First fsync a private file; read and
    /// validate its on-disk bytes; then hard-link to the final name. Hard-link
    /// publication fails if a prior receipt with that runId exists.
    pub fn write(&self, record: &SessionCommitJournal) -> Result<(), HHError> {
        let value = record_to_value(record)?;
        let bytes = encode_graph(&value)?;
        let dir = self.directory.join(FOLDER);
        fs::create_dir_all(&dir)
            .map_err(|e| io_error("create_session_journal_directory", &dir, e))?;
        check_folder(&dir, "write_session_journal")?;

        let temp = dir.join(format!(".{}.tmp", Uuid::new_v4()));
        let final_path = self.journal_path(&record.run_id);
        let mut failures = Vec::new();
        let mut created = false;

        let publish = (|| -> Result<(), HHError> {
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options
                .open(&temp)
                .map_err(|e| io_error("create_session_journal", &temp, e))?;
            created = true;
            file.write_all(&bytes)
                .map_err(|e| io_error("write_session_journal", &temp, e))?;
            file.sync_all()
                .map_err(|e| io_error("sync_session_journal", &temp, e))?;
            // Close the writable handle before opening a separate reader.
            drop(file);
            let on_disk = read_bounded(&temp)?;
            if on_disk != bytes {
                return Err(with_path(
                    invalid(
                        "publish_session_journal",
                        "Journal readback differs from fsynced bytes",
                    ),
                    &temp,
                ));
            }
            let checked = decode_record(&on_disk).map_err(|e| with_path(e, &temp))?;
            if checked != *record {
                return Err(with_path(
                    invalid(
                        "publish_session_journal",
                        "Journal readback changed decoded record",
                    ),
                    &temp,
                ));
            }
            fs::hard_link(&temp, &final_path)
                .map_err(|e| io_error("publish_session_journal", &final_path, e))
        })();
        if let Err(error) = publish {
            failures.push(error);
        }
        if created {
            if let Err(error) =
                fs::remove_file(&temp).map_err(|e| io_error("cleanup_session_journal", &temp, e))
            {
                failures.push(error);
            }
        }
        if failures.is_empty() {
            if let Err(error) = sync_directory(&dir) {
                failures.push(error);
            }
        }
        combine_failures("write_session_journal", failures)
    }

    /// Read a specifically named receipt immediately before committing it to
    /// SQLite. Revalidate its content, version, owner and SHA-256 runId name.
    pub fn read_one(&self, run_id: &str, owner: &str) -> Result<SessionCommitJournal, HHError> {
        if owner.is_empty() || run_id.is_empty() {
            return Err(invalid("read_session_journal", "Expected runId and owner"));
        }
        let path = self.journal_path(run_id);
        check_folder(&self.directory.join(FOLDER), "read_session_journal")?;
        let bytes = read_bounded(&path)?;
        let record = decode_record(&bytes).map_err(|e| with_path(e, &path))?;
        if record.owner != owner || record.run_id != run_id {
            return Err(with_path(
                invalid("read_session_journal", "Mismatched owner or runId receipt"),
                &path,
            ));
        }
        Ok(record)
    }

    /// Recover all healthy receipts, and preserve/report malformed, legacy V8,
    /// or graph-feature-unsupported receipts in the original directory.
    pub fn read_recovering(&self, owner: &str) -> Result<JournalRecovery, HHError> {
        if owner.is_empty() {
            return Err(invalid("read_session_journal", "Empty recovery owner"));
        }
        let dir = self.directory.join(FOLDER);
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(JournalRecovery::default());
            }
            Err(e) => return Err(io_error("read_session_journals", &dir, e)),
        };
        check_folder(&dir, "read_session_journals")?;
        let mut filenames = Vec::new();
        for result in entries {
            let entry = result.map_err(|e| io_error("read_session_journals", &dir, e))?;
            let name = entry.file_name();
            if let Some(name) = name.to_str() {
                if is_receipt_name(name) {
                    if filenames.len() >= MAX_REPLAY_FILES {
                        return Err(invalid(
                            "read_session_journals",
                            "Session journal file count exceeds recovery limit",
                        ));
                    }
                    filenames.push(name.to_owned());
                }
            }
        }
        filenames.sort();
        let mut recovery = JournalRecovery::default();
        for name in filenames {
            let path = dir.join(&name);
            let decoded = (|| -> Result<SessionCommitJournal, HHError> {
                let bytes = read_bounded(&path)?;
                let record = decode_record(&bytes).map_err(|e| with_path(e, &path))?;
                if record.owner != owner || name_for(&record.run_id) != name {
                    return Err(with_path(
                        invalid(
                            "read_session_journal",
                            "Mismatched receipt owner or filename",
                        ),
                        &path,
                    ));
                }
                Ok(record)
            })();
            match decoded {
                Ok(record) => recovery.records.push(record),
                Err(error) => recovery.invalid.push(InvalidSessionJournal {
                    filename: name,
                    error,
                }),
            }
        }
        recovery.records.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.run_id.cmp(&b.run_id))
        });
        Ok(recovery)
    }

    /// Strict read, for callers that require every receipt to be valid.
    /// For availability despite corruption, use read_recovering and log invalid.
    pub fn read(&self, owner: &str) -> Result<Vec<SessionCommitJournal>, HHError> {
        let recovery = self.read_recovering(owner)?;
        if let Some(first) = recovery.invalid.into_iter().next() {
            return Err(first.error);
        }
        Ok(recovery.records)
    }

    /// The caller must invoke this only after its SQLite transaction has
    /// committed successfully. Missing files are idempotently acknowledged.
    pub fn remove_after_sqlite_ack(&self, run_id: &str) -> Result<(), HHError> {
        if run_id.is_empty() {
            return Err(invalid("remove_session_journal", "Empty runId"));
        }
        let dir = self.directory.join(FOLDER);
        let path = self.journal_path(run_id);
        if !dir.exists() {
            return Ok(());
        }
        check_folder(&dir, "remove_session_journal")?;
        match fs::remove_file(&path) {
            Ok(()) => sync_directory(&dir),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(io_error("remove_session_journal", &path, e)),
        }
    }

    /// Compatibility with the TS leaf name. Invoke only after SQLite ACK.
    pub fn remove(&self, run_id: &str) -> Result<(), HHError> {
        self.remove_after_sqlite_ack(run_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Fixture {
        root: PathBuf,
        journal: SessionJournal,
    }

    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("hh-root-session-journal-{}", Uuid::new_v4()));
            fs::create_dir(&root).expect("test owned temporary directory");
            Self {
                journal: SessionJournal::new(&root),
                root,
            }
        }

        fn record(id: &str, timestamp: u64) -> SessionCommitJournal {
            SessionCommitJournal {
                version: 1,
                owner: "owner".into(),
                run_id: id.into(),
                created_at_ms: timestamp,
                events: vec![json!({
                    "kind":"event",
                    "sequence":{"$hh_type":"bigint","value":"9007199254740993"},
                    "timestamp_ms":{"$hh_type":"bigint","value":"18446744073709551615"},
                    "data":{"utf8":"Thông điệp 🦀","numbers":[1,2,3]}
                })],
                terminal_frames: vec![JournalTerminalFrame {
                    stream_id: "stream-1".into(),
                    cursor: 1,
                    frame: JournalTerminalPayload {
                        conversation_id: "owner".into(),
                        terminal_id: "terminal-1".into(),
                        bytes_base64: BASE64.encode(b"one\0two"),
                        kind: "output".into(),
                    },
                }],
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn writes_exact_magic_sha256_graph_and_recovers_utf8_bigint_in_completion_order() {
        let fixture = Fixture::new();
        let ordered = vec![
            Fixture::record("z-last", 9),
            Fixture::record("z-same", 2),
            Fixture::record("a-same", 2),
        ];
        for record in &ordered {
            fixture.journal.write(record).unwrap();
        }
        let filename = fixture.journal.journal_path("z-last");
        assert_eq!(
            filename.file_name().unwrap().to_str().unwrap(),
            name_for("z-last")
        );
        let bytes = fs::read(&filename).unwrap();
        assert!(bytes.starts_with(MAGIC));
        let body = &bytes[MAGIC.len() + 65..];
        assert_eq!(
            &bytes[MAGIC.len()..MAGIC.len() + 64],
            hex_sha256(body).as_bytes()
        );
        let graph: Value = serde_json::from_slice(body).unwrap();
        assert_eq!(graph["version"], 2);
        assert_eq!(graph["format"], FORMAT);
        assert!(String::from_utf8(body.to_vec())
            .unwrap()
            .contains("Thông điệp 🦀"));
        let recovered = fixture.journal.read("owner").unwrap();
        assert_eq!(
            recovered
                .iter()
                .map(|item| item.run_id.as_str())
                .collect::<Vec<_>>(),
            ["a-same", "z-same", "z-last"]
        );
        assert_eq!(recovered[2], ordered[0]);
        assert_eq!(
            recovered[2].events[0]["timestamp_ms"],
            json!({"$hh_type":"bigint","value":"18446744073709551615"})
        );
        assert_eq!(
            fixture.journal.read_one("z-last", "owner").unwrap(),
            ordered[0]
        );
        assert!(fixture.journal.read_one("z-last", "other").is_err());
        fixture.journal.remove_after_sqlite_ack("z-last").unwrap();
        fixture.journal.remove_after_sqlite_ack("z-last").unwrap();
        assert!(!filename.exists());
        assert_eq!(fixture.journal.read("owner").unwrap().len(), 2);
    }

    #[test]
    fn duplicate_publication_never_overwrites_old_bytes_and_cleans_temporary_files() {
        let fixture = Fixture::new();
        let record = Fixture::record("duplicate", 1);
        fixture.journal.write(&record).unwrap();
        let path = fixture.journal.journal_path("duplicate");
        let before = fs::read(&path).unwrap();
        let mut replacement = record.clone();
        replacement.events.push(json!({"unexpected":"overwrite"}));
        let failure = fixture.journal.write(&replacement).unwrap_err();
        assert_eq!(failure.r#type, "system_error");
        assert_eq!(failure.operation, "publish_session_journal");
        assert_eq!(fs::read(&path).unwrap(), before);
        let entries: Vec<_> = fs::read_dir(fixture.root.join(FOLDER))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(entries, vec![name_for("duplicate")]);
    }

    #[test]
    fn corruption_truncation_foreign_formats_and_owner_mismatch_remain_on_disk() {
        let fixture = Fixture::new();
        let healthy = Fixture::record("healthy", 3);
        fixture.journal.write(&healthy).unwrap();
        for id in ["corrupt", "truncated", "legacy", "wrong-owner"] {
            fixture.journal.write(&Fixture::record(id, 1)).unwrap();
        }
        let corrupt = fixture.journal.journal_path("corrupt");
        let mut bad = fs::read(&corrupt).unwrap();
        *bad.last_mut().unwrap() ^= 1;
        fs::write(&corrupt, &bad).unwrap();
        let truncated = fixture.journal.journal_path("truncated");
        let bytes = fs::read(&truncated).unwrap();
        fs::write(&truncated, &bytes[..bytes.len() / 2]).unwrap();
        let legacy = fixture.journal.journal_path("legacy");
        fs::write(&legacy, b"unreadable Bun/Node V8 receipt").unwrap();
        let owner = fixture.journal.journal_path("wrong-owner");
        let mut wrong = Fixture::record("wrong-owner", 1);
        wrong.owner = "another-owner".to_owned();
        fs::write(
            &owner,
            encode_graph(&record_to_value(&wrong).unwrap()).unwrap(),
        )
        .unwrap();

        let result = fixture.journal.read_recovering("owner").unwrap();
        assert_eq!(result.records, vec![healthy]);
        assert_eq!(result.invalid.len(), 4);
        assert!(result
            .invalid
            .iter()
            .any(|v| v.filename == name_for("corrupt")));
        assert!(fixture.journal.read("owner").is_err());
        for path in [&corrupt, &truncated, &legacy, &owner] {
            assert!(
                path.is_file(),
                "invalid receipt must remain on disk: {path:?}"
            );
        }
    }

    #[test]
    fn reads_an_actual_node_style_acyclic_graph_with_bigint_tokens() {
        let graph = json!({
            "format": "hh-journal-graph",
            "version": 2,
            "root": {"t":"ref","id":0},
            "nodes": [
                {"kind":"object","entries":[
                    ["version",1],["owner","owner"],["runId","external"],["createdAtMs",5],
                    ["events",{"t":"ref","id":1}],["terminalFrames",{"t":"ref","id":3}]
                ]},
                {"kind":"array","length":1,"entries":[[0,{"t":"ref","id":2}]]},
                {"kind":"object","entries":[
                    ["sequence",{"t":"bigint","value":"9007199254740993"}],
                    ["content","Tôi 🦀 dùng UTF-8"]
                ]},
                {"kind":"array","length":0,"entries":[]}
            ]
        });
        let body = serde_json::to_vec(&graph).unwrap();
        let mut file = MAGIC.to_vec();
        file.extend_from_slice(hex_sha256(&body).as_bytes());
        file.push(b'\n');
        file.extend(body);
        let record = decode_record(&file).unwrap();
        assert_eq!(record.run_id, "external");
        assert_eq!(
            record.events[0]["sequence"],
            json!({"$hh_type":"bigint","value":"9007199254740993"})
        );
        assert_eq!(record.events[0]["content"], "Tôi 🦀 dùng UTF-8");
    }

    #[test]
    fn rejects_graph_aliases_cycles_sparse_arrays_undefined_and_typed_binary() {
        for graph in [
            json!({
                "format":FORMAT,"version":2,"root":{"t":"ref","id":0},
                "nodes":[{"kind":"array","length":2,"entries":[
                    [0,{"t":"ref","id":1}],[1,{"t":"ref","id":1}]]},
                    {"kind":"object","entries":[]}]
            }),
            json!({
                "format":FORMAT,"version":2,"root":{"t":"ref","id":0},
                "nodes":[{"kind":"object","entries":[["self",{"t":"ref","id":0}]]}]
            }),
            json!({
                "format":FORMAT,"version":2,"root":{"t":"ref","id":0},
                "nodes":[{"kind":"array","length":2,"entries":[[1,"value"]]}]
            }),
            json!({
                "format":FORMAT,"version":2,"root":{"t":"undefined"},"nodes":[]
            }),
            json!({
                "format":FORMAT,"version":2,"root":{"t":"ref","id":0},
                "nodes":[{"kind":"bytes","type":"Buffer","base64":"AQI="}]
            }),
        ] {
            let body = serde_json::to_vec(&graph).unwrap();
            let mut bytes = MAGIC.to_vec();
            bytes.extend(hex_sha256(&body).bytes());
            bytes.push(b'\n');
            bytes.extend(body);
            assert!(
                decode_graph(&bytes).is_err(),
                "must reject unsupported graph: {graph}"
            );
        }
    }

    #[test]
    fn large_journal_and_malformed_numeric_marker_are_bounded_and_rejected() {
        let fixture = Fixture::new();
        let mut record = Fixture::record("large", 9);
        record.events.push(json!({"raw":"x".repeat(2_000_000)}));
        fixture.journal.write(&record).unwrap();
        assert!(
            fs::metadata(fixture.journal.journal_path("large"))
                .unwrap()
                .len()
                > 2_000_000
        );
        assert_eq!(fixture.journal.read_one("large", "owner").unwrap(), record);
        record
            .events
            .push(json!({"sequence":{"$hh_type":"bigint","value":"00"}}));
        assert!(fixture.journal.write(&record).is_err());
        assert!(fixture.journal.journal_path("large").exists());
    }
}
