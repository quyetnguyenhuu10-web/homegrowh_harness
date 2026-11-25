//! Terminal resource tracking from original Native events, independent of
//! renderer/ToolStatus. PTY output remains opaque bytes until display.
use crate::{
    event_store::{ConversationEventStore, TerminalFrame, MAX_BATCH_TERMINALS},
    native_session::uint64_value,
    HHError,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

fn fault(message: &str) -> HHError {
    HHError::root("terminal_inbox", "protocol_error", message)
}
fn terminal_id(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| s.starts_with("term-") && s.len() > 5 && s.encode_utf16().count() <= 256)
}
fn identity(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
}
fn safe_uint(v: &Value) -> Option<u64> {
    v.as_u64().filter(|n| *n <= 9_007_199_254_740_991)
}

struct Call {
    call_id: String,
    sequence: u64,
    run: bool,
    batch_size: Option<usize>,
    native_ids: HashSet<String>,
    started: HashSet<String>,
    completed: HashSet<String>,
    command_indexes: HashMap<u64, String>,
    result: bool,
}

/// Created by the owning per-Send pipeline, not by an HTTP claim. Retain it
/// through Session closure if the composer still needs terminal cleanup.
#[derive(Default)]
pub struct TerminalOwnership {
    calls: Vec<Call>,
}

impl TerminalOwnership {
    fn latest(&mut self, call_id: &str, sequence: u64) -> Option<&mut Call> {
        self.calls
            .iter_mut()
            .filter(|c| c.call_id == call_id && c.sequence < sequence && !c.result)
            .max_by_key(|c| c.sequence)
    }
    pub fn observe(&mut self, raw: &Value) -> Result<(), HHError> {
        if raw["source"] != "sessions_v2" || !raw["data"].is_object() {
            return Ok(());
        }
        let data = &raw["data"];
        match raw["type"].as_str() {
            Some("tool_snapshot" | "tool_batch_snapshot") => {
                let tool = &data["tool_call"];
                let name = tool["function"]["name"].as_str();
                if !matches!(name, Some("TerminalRun" | "TerminalWrite")) {
                    return Ok(());
                }
                let call_id = identity(&tool["id"])
                    .ok_or_else(|| fault("Missing Native terminal call ID"))?;
                let sequence = uint64_value(&raw["sequence"])
                    .ok_or_else(|| fault("Missing Native terminal snapshot sequence"))?;
                if self
                    .calls
                    .iter()
                    .any(|c| c.call_id == call_id && c.sequence == sequence)
                {
                    return Ok(());
                }
                if self.calls.len() >= 8192 {
                    return Err(fault("Terminal ownership capacity exceeded"));
                }
                let args = &tool["function"]["arguments"];
                let parsed = args
                    .as_str()
                    .and_then(|s| serde_json::from_str::<Value>(s).ok());
                let args = parsed.as_ref().unwrap_or(args);
                self.calls.push(Call {
                    call_id: call_id.into(),
                    sequence,
                    run: name == Some("TerminalRun"),
                    batch_size: args["commands"].as_array().map(Vec::len),
                    native_ids: HashSet::new(),
                    started: HashSet::new(),
                    completed: HashSet::new(),
                    command_indexes: HashMap::new(),
                    result: false,
                });
            }
            Some("terminal_started") => {
                let call_id = identity(&data["tool_call_id"])
                    .ok_or_else(|| fault("Missing Native terminal start call"))?;
                let id = terminal_id(&data["terminal_id"])
                    .ok_or_else(|| fault("Missing Native terminal ID"))?;
                let sequence = uint64_value(&raw["sequence"])
                    .ok_or_else(|| fault("Missing Native terminal start sequence"))?;
                if data["pty"] != false
                    || data
                        .get("command_index")
                        .is_some_and(|v| safe_uint(v).is_none())
                {
                    return Err(fault("Malformed Native terminal start"));
                }
                let call = self
                    .latest(call_id, sequence)
                    .filter(|c| c.run)
                    .ok_or_else(|| fault("Terminal start has no active TerminalRun snapshot"))?;
                if let Some(size) = call.batch_size {
                    let index = safe_uint(&data["command_index"])
                        .filter(|i| *i < size as u64)
                        .ok_or_else(|| {
                            fault("Terminal batch start has no matching command index")
                        })?;
                    match call.command_indexes.get(&index) {
                        Some(prior) if prior != id => {
                            return Err(fault("Terminal command index changed identity"))
                        }
                        None if call.native_ids.contains(id) => {
                            return Err(fault("Duplicate Native terminal in one batch"))
                        }
                        _ => {}
                    }
                    call.command_indexes.insert(index, id.into());
                } else if !call.native_ids.is_empty() && !call.native_ids.contains(id) {
                    return Err(fault("Terminal command changed identity before result"));
                }
                call.native_ids.insert(id.into());
                call.started.insert(id.into());
            }
            Some("tool_result" | "tool_batch_result") => {
                if let Some(call_id) = identity(&data["call_id"]) {
                    let sequence = uint64_value(&raw["sequence"])
                        .ok_or_else(|| fault("Missing Native tool result sequence"))?;
                    if let Some(call) = self.latest(call_id, sequence) {
                        bind_result(call, &data["result"])?;
                        call.result = true;
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
    pub fn native_commands(&self) -> Vec<String> {
        let mut ids: Vec<_> = self
            .calls
            .iter()
            .flat_map(|c| c.native_ids.iter().cloned())
            .collect();
        ids.sort();
        ids.dedup();
        ids
    }
    pub fn owns_active_run(&self, call_id: &str, id: &str) -> bool {
        self.calls.iter().any(|c| {
            c.run
                && c.call_id == call_id
                && c.started.contains(id)
                && c.native_ids.contains(id)
                && !c.completed.contains(id)
                && !c.result
        })
    }
    pub fn completed(&mut self, id: &str) {
        for call in &mut self.calls {
            if call.native_ids.contains(id) {
                call.completed.insert(id.into());
            }
        }
    }
}

fn bind_result(call: &mut Call, raw: &Value) -> Result<(), HHError> {
    let mut body = &raw["content"];
    if let Some(parts) = body.as_array() {
        body = parts
            .iter()
            .find(|v| v["type"] == "input_text" && v["text"].is_string())
            .map(|v| &v["text"])
            .unwrap_or(&Value::Null);
    }
    let parsed = body
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let body = parsed.as_ref().unwrap_or(body);
    let Some(results) = body["results"].as_array() else {
        return Ok(());
    };
    let mut ids = HashSet::new();
    for result in results {
        let value = &result["value"];
        if !value.is_object() {
            continue;
        }
        let candidates = if value["batch"] == true {
            value["commands"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(std::slice::from_ref(value))
        } else {
            std::slice::from_ref(value)
        };
        for candidate in candidates {
            if let Some(id) = terminal_id(&candidate["terminalId"])
                .or_else(|| terminal_id(&candidate["terminal_id"]))
                .or_else(|| terminal_id(&value["terminalId"]))
            {
                ids.insert(id.to_owned());
            }
            if ids.len() > 8192 {
                return Err(fault("Terminal result capacity exceeded"));
            }
        }
    }
    call.native_ids.extend(ids);
    Ok(())
}

/// Read a batch from the trusted owner inbox; validate every frame before
/// writing anything. The original journal/inbox frames carry command_id=1.
/// The returned through cursor is safe to ACK to the producer ONLY after the
/// real SQLite transaction, including replay after lost ACK. No in-memory
/// processed-cursor cache can claim a durable receipt.
pub(crate) fn persist_inbox_batch(
    store: &ConversationEventStore,
    owner: &str,
    batch: &Value,
    ownership: &mut TerminalOwnership,
) -> Result<u64, HHError> {
    let stream_id =
        identity(&batch["streamId"]).ok_or_else(|| fault("Missing terminal stream identity"))?;
    let after =
        safe_uint(&batch["after"]).ok_or_else(|| fault("Invalid terminal batch after cursor"))?;
    let through = safe_uint(&batch["through"])
        .ok_or_else(|| fault("Invalid terminal batch through cursor"))?;
    let frames = batch["frames"]
        .as_array()
        .filter(|a| a.len() <= MAX_BATCH_TERMINALS)
        .ok_or_else(|| fault("Invalid bounded terminal batch"))?;
    if after.checked_add(frames.len() as u64) != Some(through) {
        return Err(fault("Terminal batch has inconsistent cursor range"));
    }
    if after > store.terminal_cursor(stream_id)? {
        return Err(fault("Terminal inbox cursor skips durable deliveries"));
    }
    let mut prepared = Vec::with_capacity(frames.len());
    for (i, frame) in frames.iter().enumerate() {
        if frame["conversationId"] != owner {
            return Err(fault("PTY frame belongs to another conversation"));
        }
        let id =
            identity(&frame["terminalId"]).ok_or_else(|| fault("Missing terminal frame ID"))?;
        let completed = match frame["kind"].as_str() {
            Some("output") => false,
            Some("completed") => true,
            _ => return Err(fault("Invalid terminal frame kind")),
        };
        let bytes = frame["bytesBase64"]
            .as_str()
            .ok_or_else(|| fault("Missing terminal frame bytes"))?;
        prepared.push(TerminalFrame {
            stream_id: stream_id.into(),
            cursor: after + i as u64 + 1,
            terminal_id: id.into(),
            command_id: 1,
            bytes_base64: bytes.into(),
            completed,
            timing: None,
        });
    }
    store.append_session_prefix(&[], &prepared)?;
    for frame in prepared.iter().filter(|f| f.completed) {
        ownership.completed(&frame.terminal_id);
    }
    Ok(through)
}
