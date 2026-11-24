//! Validated Native Session V2 commands and EventPort wire events.
//!
//! Source authorities:
//! - lib/session-runtime-v2/src/{commands,events}.ts and their contracts
//! - package/sessions_v2/executable/runtime/{command,runtime_event}.cpp
//!
//! CBOR transport remains another module's responsibility. Every u64 in a
//! command's neutral JSON representation carries the exact tagged BigInt
//! marker that must be converted into a CBOR unsigned integer by the codec.
//! This module does not grant tool execution, infer Session closure from EOF,
//! or manufacture a Native end-of-session receipt.

use crate::error::{HHError, JsonNumber, JsonValue};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

pub const NATIVE_SESSION_PROTOCOL_VERSION: u64 = 5;
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_CAUSE_DEPTH: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventReference {
    pub r#type: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct NativeEvent {
    pub kind: String,
    pub sequence: u64,
    pub timestamp_ms: u64,
    pub source: String,
    pub level: i64,
    pub event_type: String,
    pub references: Vec<EventReference>,
    pub data: Value,
    pub command_id: Option<u64>,
    pub state: Option<String>,
    pub result: Option<Value>,
    pub protocol_version: Option<u64>,
    pub exit_code: Option<i64>,
    /// Original nested HHError from data.error, if present.
    pub error: Option<HHError>,
}

impl NativeEvent {
    /// The conversation-store JSON event envelope. This contains no invented
    /// native closure/terminal evidence, only the validated original fields.
    pub fn to_runtime_value(&self) -> Value {
        let mut event = json!({
            "kind": self.kind,
            "sequence": json_uint64(self.sequence),
            "timestamp_ms": json_uint64(self.timestamp_ms),
            "source": self.source,
            "level": self.level,
            "type": self.event_type,
            "references": self.references.iter().map(|reference| json!({
                "type": reference.r#type,
                "value": reference.value
            })).collect::<Vec<_>>(),
            "data": self.data,
        });
        if let Some(id) = self.command_id {
            event["command_id"] = json_uint64(id);
        }
        if let Some(state) = &self.state {
            event["state"] = json!(state);
        }
        if let Some(result) = &self.result {
            event["result"] = result.clone();
        }
        if let Some(version) = self.protocol_version {
            event["protocol_version"] = json!(version);
        }
        if let Some(exit_code) = self.exit_code {
            event["exit_code"] = json!(exit_code);
        }
        event
    }

    pub fn is_error_event(&self) -> bool {
        self.level >= 4 || self.error.is_some()
    }
}

fn json_value(value: &Value) -> JsonValue {
    match value {
        Value::Null => JsonValue::Null,
        Value::Bool(flag) => JsonValue::Bool(*flag),
        Value::Number(number) => JsonValue::Number(
            JsonNumber::parse(&number.to_string()).expect("serde_json number syntax"),
        ),
        Value::String(text) => JsonValue::String(text.clone()),
        Value::Array(items) => JsonValue::Array(items.iter().map(json_value).collect()),
        Value::Object(fields) => JsonValue::Object(
            fields
                .iter()
                .map(|(key, value)| (key.clone(), json_value(value)))
                .collect(),
        ),
    }
}

fn field_error(operation: &str, kind: &str, message: &str, field: &str, value: &Value) -> HHError {
    let mut error = HHError::new("session_api", operation, kind, message);
    let mut item = BTreeMap::new();
    item.insert("field".to_owned(), JsonValue::String(field.to_owned()));
    item.insert("value".to_owned(), json_value(value));
    error.data.push(JsonValue::Object(item));
    error
}

fn command_error(operation: &str, message: &str, field: &str, value: &Value) -> HHError {
    field_error(operation, "validation_error", message, field, value)
}

fn wire_error(raw: &Value, path: &str, message: &str, value: &Value) -> HHError {
    let mut error = HHError::new("session_api", "parse_event", "protocol_error", message);
    error.data.push(json_value(&json!({
        "schema_errors": [{ "path": path, "message": message, "value": value }],
        "raw": raw,
    })));
    error
}

/// Canonical graph JSON bigint marker shared with the other Root Rust modules.
/// Serialize this neutral representation to a CBOR **unsigned integer**, not
/// as an ordinary CBOR map, when encoding commands.
pub fn tagged_uint64(value: u64) -> Value {
    json!({ "$hh_type": "bigint", "value": value.to_string() })
}

/// EventPort JSON uses safe JSON numbers and explicit markers beyond JS's range.
pub fn json_uint64(value: u64) -> Value {
    if value <= MAX_SAFE_INTEGER {
        json!(value)
    } else {
        tagged_uint64(value)
    }
}

/// Accept only JS-safe integer Number or canonical two-field BigInt marker.
/// Noncanonical strings, overflow, fractional numbers and negative values fail.
pub fn uint64_value(value: &Value) -> Option<u64> {
    if let Some(number) = value.as_u64().filter(|v| *v <= MAX_SAFE_INTEGER) {
        return Some(number);
    }
    if let Some(floating) = value.as_f64() {
        if floating.is_finite()
            && floating >= 0.0
            && floating <= MAX_SAFE_INTEGER as f64
            && floating.fract() == 0.0
        {
            return Some(floating as u64);
        }
    }
    let fields = value.as_object()?;
    if fields.len() != 2 || fields.get("$hh_type")?.as_str()? != "bigint" {
        return None;
    }
    let digits = fields.get("value")?.as_str()?;
    if digits.is_empty()
        || (digits.len() > 1 && digits.starts_with('0'))
        || !digits.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    digits.parse::<u64>().ok()
}

fn signed_safe_integer(value: &Value) -> Option<i64> {
    let number = value.as_number()?;
    if let Some(integer) = number.as_i64() {
        if integer.unsigned_abs() <= MAX_SAFE_INTEGER {
            return Some(integer);
        }
    }
    if let Some(floating) = number.as_f64() {
        if floating.is_finite()
            && floating.fract() == 0.0
            && floating.abs() <= MAX_SAFE_INTEGER as f64
        {
            return Some(floating as i64);
        }
    }
    None
}

fn positive_uint64(value: &Value, operation: &str, field: &str) -> Result<u64, HHError> {
    uint64_value(value)
        .filter(|number| *number != 0)
        .ok_or_else(|| command_error(operation, "Value must be a positive uint64", field, value))
}

fn command_uint64(value: &Value, operation: &str, field: &str) -> Result<u64, HHError> {
    uint64_value(value)
        .ok_or_else(|| command_error(operation, "Value must be a uint64", field, value))
}

fn required_object<'a>(
    value: &'a Value,
    operation: &str,
    field: &str,
) -> Result<&'a Map<String, Value>, HHError> {
    value
        .as_object()
        .ok_or_else(|| command_error(operation, "Expected object", field, value))
}

fn required_nonempty_text<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    operation: &str,
) -> Result<&'a str, HHError> {
    let value = object.get(key).unwrap_or(&Value::Null);
    value
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| command_error(operation, "Expected nonempty string", key, value))
}

fn is_nonempty_path(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|text| !text.is_empty() && !text.contains('\0'))
}

fn derive_event_kind(source: &str, event_type: &str) -> &'static str {
    match (source, event_type) {
        ("provider", "http_error") => "provider_http_error",
        ("provider", "failed") => "provider_failed",
        ("sessions_v2", "failed") => "session_failed",
        ("sessions_v2", "secondary_error") => "session_secondary_error",
        ("session_runtime", "ready") => "ready",
        ("session_runtime", "protocol_error") => "protocol_error",
        ("session_runtime", "runtime_failed") => "runtime_failed",
        ("session_runtime", "command_finished") => "command_finished",
        ("session_runtime", "command_failed") => "command_failed",
        _ => "event",
    }
}

pub fn is_hh_error(value: &Value) -> bool {
    fn check(value: &Value, depth: usize) -> bool {
        if depth > MAX_CAUSE_DEPTH {
            return false;
        }
        let Some(fields) = value.as_object() else {
            return false;
        };
        if fields.len() != 6
            || !["source", "operation", "type", "message", "data", "causes"]
                .iter()
                .all(|field| fields.contains_key(*field))
        {
            return false;
        }
        if ["source", "operation", "type", "message"]
            .iter()
            .any(|field| !fields[*field].is_string())
            || !fields["data"].is_array()
        {
            return false;
        }
        fields["causes"]
            .as_array()
            .is_some_and(|causes| causes.iter().all(|cause| check(cause, depth + 1)))
    }
    check(value, 0)
}

pub(crate) fn hh_error_from_value(value: &Value) -> Option<HHError> {
    if !is_hh_error(value) {
        return None;
    }
    fn parse(value: &Value) -> HHError {
        let fields = value.as_object().expect("schema checked");
        HHError {
            source: fields["source"]
                .as_str()
                .expect("schema checked")
                .to_owned(),
            operation: fields["operation"]
                .as_str()
                .expect("schema checked")
                .to_owned(),
            r#type: fields["type"].as_str().expect("schema checked").to_owned(),
            message: fields["message"]
                .as_str()
                .expect("schema checked")
                .to_owned(),
            data: fields["data"]
                .as_array()
                .expect("schema checked")
                .iter()
                .map(json_value)
                .collect(),
            causes: fields["causes"]
                .as_array()
                .expect("schema checked")
                .iter()
                .map(parse)
                .collect(),
        }
    }
    Some(parse(value))
}

/// Decode exactly seven EventPort slots:
/// [sequence, timestamp_ms, source, level, type, [[ref_type, ref_value]...], data].
/// Recognize command responses and HHError without granting Native EOF authority.
pub fn parse_event(raw: &Value) -> Result<NativeEvent, HHError> {
    let Some(array) = raw.as_array().filter(|array| array.len() == 7) else {
        return Err(wire_error(raw, "", "Invalid EventPort wire event", raw));
    };
    let sequence = uint64_value(&array[0])
        .ok_or_else(|| wire_error(raw, "sequence", "Event sequence must be uint64", &array[0]))?;
    let timestamp_ms = uint64_value(&array[1]).ok_or_else(|| {
        wire_error(
            raw,
            "timestamp_ms",
            "Event timestamp_ms must be uint64",
            &array[1],
        )
    })?;
    let source = array[2]
        .as_str()
        .ok_or_else(|| wire_error(raw, "source", "Event source must be a string", &array[2]))?;
    let level = signed_safe_integer(&array[3])
        .ok_or_else(|| wire_error(raw, "level", "Event level must be an integer", &array[3]))?;
    let event_type = array[4]
        .as_str()
        .ok_or_else(|| wire_error(raw, "type", "Event type must be a string", &array[4]))?;
    let raw_references = array[5].as_array().ok_or_else(|| {
        wire_error(
            raw,
            "references",
            "Event references must be an array",
            &array[5],
        )
    })?;
    let mut references = Vec::with_capacity(raw_references.len());
    for (index, value) in raw_references.iter().enumerate() {
        let valid = value
            .as_array()
            .filter(|pair| pair.len() == 2 && pair[0].is_string() && pair[1].is_string());
        let Some(pair) = valid else {
            return Err(wire_error(
                raw,
                &format!("references[{index}]"),
                "Invalid event reference",
                value,
            ));
        };
        references.push(EventReference {
            r#type: pair[0].as_str().expect("checked").to_owned(),
            value: pair[1].as_str().expect("checked").to_owned(),
        });
    }

    let data = array[6].clone();
    let payload = data.as_object();
    let kind = derive_event_kind(source, event_type);
    let raw_error = payload.and_then(|obj| obj.get("error"));
    let cancel_event = source == "sessions_v2"
        && matches!(
            event_type,
            "cancel_started" | "cancel_finished" | "cancel_failed"
        );
    if cancel_event {
        let command_id = payload.and_then(|obj| obj.get("command_id"));
        if command_id.and_then(uint64_value).is_none_or(|id| id == 0) {
            return Err(wire_error(
                raw,
                "data.command_id",
                "Cancel event must contain a positive uint64 command_id",
                command_id.unwrap_or(&Value::Null),
            ));
        }
    }
    let failed_kind = matches!(
        kind,
        "protocol_error"
            | "runtime_failed"
            | "command_failed"
            | "provider_http_error"
            | "provider_failed"
            | "session_failed"
            | "session_secondary_error"
    );
    if (level >= 4
        || failed_kind
        || raw_error.is_some()
        || (cancel_event && event_type == "cancel_failed"))
        && !raw_error.is_some_and(is_hh_error)
    {
        return Err(wire_error(
            raw,
            "data.error",
            "Error event data.error must be HHError",
            raw_error.unwrap_or(&Value::Null),
        ));
    }
    let mut result = NativeEvent {
        kind: kind.to_owned(),
        sequence,
        timestamp_ms,
        source: source.to_owned(),
        level,
        event_type: event_type.to_owned(),
        references,
        data: data.clone(),
        command_id: None,
        state: None,
        result: None,
        protocol_version: None,
        exit_code: None,
        error: raw_error.and_then(hh_error_from_value),
    };
    if matches!(kind, "command_finished" | "command_failed") {
        let command_id = payload.and_then(|obj| obj.get("command_id"));
        result.command_id = Some(
            command_id
                .and_then(uint64_value)
                .filter(|id| *id > 0)
                .ok_or_else(|| {
                    wire_error(
                        raw,
                        "data.command_id",
                        "Command event must contain a positive uint64 command_id",
                        command_id.unwrap_or(&Value::Null),
                    )
                })?,
        );
        if kind == "command_finished" {
            let state = payload
                .and_then(|obj| obj.get("state"))
                .unwrap_or(&Value::Null);
            result.state = Some(
                state
                    .as_str()
                    .ok_or_else(|| {
                        wire_error(
                            raw,
                            "data.state",
                            "command_finished event must contain a state",
                            state,
                        )
                    })?
                    .to_owned(),
            );
            let value = payload.and_then(|obj| obj.get("result")).ok_or_else(|| {
                wire_error(
                    raw,
                    "data.result",
                    "command_finished event must contain a result",
                    &Value::Null,
                )
            })?;
            result.result = Some(value.clone());
        }
    }
    if kind == "ready" {
        if let Some(protocol_version) = payload.and_then(|obj| obj.get("protocol_version")) {
            result.protocol_version = Some(
                uint64_value(protocol_version)
                    .filter(|n| *n > 0 && *n <= MAX_SAFE_INTEGER)
                    .ok_or_else(|| {
                        wire_error(
                            raw,
                            "data.protocol_version",
                            "Protocol version must be a positive integer",
                            protocol_version,
                        )
                    })?,
            );
        }
    }
    if kind == "runtime_failed" {
        if let Some(exit_code) = payload.and_then(|obj| obj.get("exit_code")) {
            result.exit_code = Some(signed_safe_integer(exit_code).ok_or_else(|| {
                wire_error(
                    raw,
                    "data.exit_code",
                    "Runtime exit_code must be an integer",
                    exit_code,
                )
            })?);
        }
    }
    Ok(result)
}

/// Successful ready proves the peer's wire protocol, not Native Session EOF.
/// The process identity, if provided, must be separately checked against the
/// child PID by the process owner (session_api.public.ts).
pub fn require_ready_handshake(event: &NativeEvent) -> Result<(), HHError> {
    if event.kind != "ready" || event.protocol_version != Some(NATIVE_SESSION_PROTOCOL_VERSION) {
        return Err(field_error(
            "open_runtime",
            "protocol_error",
            "Session runtime ready handshake requires protocol version 5",
            "protocol_version",
            &event.to_runtime_value(),
        ));
    }
    if event.error.is_some() {
        return Err(event.error.clone().expect("checked"));
    }
    if let Some(process_id) = event
        .data
        .as_object()
        .and_then(|data| data.get("process_id"))
    {
        if signed_safe_integer(process_id).is_none_or(|id| id <= 0) {
            return Err(field_error(
                "open_runtime",
                "protocol_error",
                "Runtime ready process_id must be a positive integer",
                "process_id",
                process_id,
            ));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq)]
pub enum SessionCommand {
    RegisterSession {
        command_id: u64,
        config: Value,
    },
    DeclareRequest {
        command_id: u64,
    },
    CloseSession {
        command_id: u64,
    },
    StartRequest {
        command_id: u64,
    },
    RequestStatus {
        command_id: u64,
    },
    ApproveTool {
        command_id: u64,
        turn_id: u64,
        tool_index: u64,
    },
    ApproveTools {
        command_id: u64,
        turn_id: u64,
        tool_indices: Vec<u64>,
    },
    CompleteRequest {
        command_id: u64,
        turn_id: u64,
    },
    CancelSession {
        command_id: u64,
    },
    ExternalToolResult {
        command_id: u64,
        turn_id: u64,
        tool_index: u64,
        tool_call_id: String,
        tool_name: String,
        result: Value,
    },
    EnqueueUserMessage {
        command_id: u64,
        input_id: String,
        content: String,
    },
    PauseSession {
        command_id: u64,
    },
    ResumeSession {
        command_id: u64,
    },
    RetryRequest {
        command_id: u64,
        failed_turn_id: u64,
        origin_turn_id: u64,
        attempt: u8,
        maximum: u8,
    },
}

impl SessionCommand {
    pub fn opcode(&self) -> u8 {
        match self {
            Self::RegisterSession { .. } => 1,
            Self::DeclareRequest { .. } => 2,
            Self::CloseSession { .. } => 8,
            Self::StartRequest { .. } => 9,
            Self::RequestStatus { .. } => 10,
            Self::ApproveTool { .. } => 11,
            Self::CompleteRequest { .. } => 12,
            Self::CancelSession { .. } => 13,
            Self::ExternalToolResult { .. } => 17,
            Self::EnqueueUserMessage { .. } => 18,
            Self::ApproveTools { .. } => 19,
            Self::PauseSession { .. } => 20,
            Self::ResumeSession { .. } => 21,
            Self::RetryRequest { .. } => 22,
        }
    }

    pub fn command_id(&self) -> u64 {
        match self {
            Self::RegisterSession { command_id, .. }
            | Self::DeclareRequest { command_id }
            | Self::CloseSession { command_id }
            | Self::StartRequest { command_id }
            | Self::RequestStatus { command_id }
            | Self::ApproveTool { command_id, .. }
            | Self::ApproveTools { command_id, .. }
            | Self::CompleteRequest { command_id, .. }
            | Self::CancelSession { command_id }
            | Self::ExternalToolResult { command_id, .. }
            | Self::EnqueueUserMessage { command_id, .. }
            | Self::PauseSession { command_id }
            | Self::ResumeSession { command_id }
            | Self::RetryRequest { command_id, .. } => *command_id,
        }
    }

    pub fn operation(&self) -> &'static str {
        match self {
            Self::RegisterSession { .. } => "register_session",
            Self::DeclareRequest { .. } => "declare_request",
            Self::CloseSession { .. } => "close",
            Self::StartRequest { .. } => "start_request",
            Self::RequestStatus { .. } => "request_status",
            Self::ApproveTool { .. } => "approve_tool",
            Self::ApproveTools { .. } => "approve_tools",
            Self::CompleteRequest { .. } => "complete_request",
            Self::CancelSession { .. } => "cancel_session",
            Self::ExternalToolResult { .. } => "external_tool_result",
            Self::EnqueueUserMessage { .. } => "enqueue_user_message",
            Self::PauseSession { .. } => "pause_session",
            Self::ResumeSession { .. } => "resume_session",
            Self::RetryRequest { .. } => "retry_request",
        }
    }

    /// Return a neutral CBOR value tree as JSON values. Tagged bigint markers
    /// denote u64 integer nodes and MUST be mapped to numeric CBOR major type 0
    /// by native_cbor before the native runtime receives the command.
    pub fn to_wire_value(&self) -> Result<Vec<Value>, HHError> {
        let id = tagged_uint64(self.command_id());
        let opcode = json!(self.opcode());
        let candidate = match self {
            Self::RegisterSession { config, .. } => {
                vec![id, opcode, config.clone()]
            }
            Self::DeclareRequest { .. }
            | Self::CloseSession { .. }
            | Self::StartRequest { .. }
            | Self::RequestStatus { .. }
            | Self::CancelSession { .. }
            | Self::PauseSession { .. }
            | Self::ResumeSession { .. } => vec![id, opcode],
            Self::ApproveTool {
                turn_id,
                tool_index,
                ..
            } => vec![
                id,
                opcode,
                json!({
                    "turn_id": tagged_uint64(*turn_id),
                    "tool_index": tagged_uint64(*tool_index)
                }),
            ],
            Self::ApproveTools {
                turn_id,
                tool_indices,
                ..
            } => vec![
                id,
                opcode,
                json!({
                    "turn_id": tagged_uint64(*turn_id),
                    "tool_indices": tool_indices.iter().copied().map(tagged_uint64).collect::<Vec<_>>()
                }),
            ],
            Self::CompleteRequest { turn_id, .. } => {
                vec![id, opcode, json!({"turn_id": tagged_uint64(*turn_id)})]
            }
            Self::ExternalToolResult {
                turn_id,
                tool_index,
                tool_call_id,
                tool_name,
                result,
                ..
            } => vec![
                id,
                opcode,
                json!({
                    "turn_id": tagged_uint64(*turn_id),
                    "tool_index": tagged_uint64(*tool_index),
                    "tool_call_id": tool_call_id,
                    "tool_name": tool_name,
                    "result": result
                }),
            ],
            Self::EnqueueUserMessage {
                input_id, content, ..
            } => vec![
                id,
                opcode,
                json!({"input_id": input_id, "content": content}),
            ],
            Self::RetryRequest {
                failed_turn_id,
                origin_turn_id,
                attempt,
                maximum,
                ..
            } => vec![
                id,
                opcode,
                json!({
                    "failed_turn_id": tagged_uint64(*failed_turn_id),
                    "origin_turn_id": tagged_uint64(*origin_turn_id),
                    "attempt": attempt,
                    "maximum": maximum
                }),
            ],
        };
        let decoded = decode_command(&candidate)?;
        // Registration normalizes the two required context counters to BigInt
        // markers, so its validated value can differ from caller JSON numbers.
        if self != &decoded && !matches!(self, Self::RegisterSession { .. }) {
            return Err(command_error(
                self.operation(),
                "Command representation mismatch",
                "command",
                &Value::Array(candidate),
            ));
        }
        Ok(decoded.normalized_wire())
    }

    fn normalized_wire(&self) -> Vec<Value> {
        let id = tagged_uint64(self.command_id());
        let opcode = json!(self.opcode());
        match self {
            Self::RegisterSession { config, .. } => vec![id, opcode, config.clone()],
            Self::DeclareRequest { .. }
            | Self::CloseSession { .. }
            | Self::StartRequest { .. }
            | Self::RequestStatus { .. }
            | Self::CancelSession { .. }
            | Self::PauseSession { .. }
            | Self::ResumeSession { .. } => vec![id, opcode],
            Self::ApproveTool {
                turn_id,
                tool_index,
                ..
            } => vec![
                id,
                opcode,
                json!({
                    "turn_id": tagged_uint64(*turn_id),
                    "tool_index": tagged_uint64(*tool_index)
                }),
            ],
            Self::ApproveTools {
                turn_id,
                tool_indices,
                ..
            } => vec![
                id,
                opcode,
                json!({
                    "turn_id": tagged_uint64(*turn_id),
                    "tool_indices": tool_indices.iter().copied().map(tagged_uint64).collect::<Vec<_>>()
                }),
            ],
            Self::CompleteRequest { turn_id, .. } => {
                vec![id, opcode, json!({"turn_id": tagged_uint64(*turn_id)})]
            }
            Self::ExternalToolResult {
                turn_id,
                tool_index,
                tool_call_id,
                tool_name,
                result,
                ..
            } => vec![
                id,
                opcode,
                json!({
                    "turn_id": tagged_uint64(*turn_id),
                    "tool_index": tagged_uint64(*tool_index),
                    "tool_call_id": tool_call_id,
                    "tool_name": tool_name,
                    "result": result
                }),
            ],
            Self::EnqueueUserMessage {
                input_id, content, ..
            } => vec![
                id,
                opcode,
                json!({"input_id": input_id, "content": content}),
            ],
            Self::RetryRequest {
                failed_turn_id,
                origin_turn_id,
                attempt,
                maximum,
                ..
            } => vec![
                id,
                opcode,
                json!({
                    "failed_turn_id": tagged_uint64(*failed_turn_id),
                    "origin_turn_id": tagged_uint64(*origin_turn_id),
                    "attempt": attempt,
                    "maximum": maximum
                }),
            ],
        }
    }
}

fn require_keys(
    object: &Map<String, Value>,
    fields: &[&str],
    operation: &str,
) -> Result<(), HHError> {
    if object.len() == fields.len() && fields.iter().all(|key| object.contains_key(*key)) {
        return Ok(());
    }
    Err(command_error(
        operation,
        "Command payload contains missing or unexpected fields",
        "payload",
        &Value::Object(object.clone()),
    ))
}

fn field_uint64(
    object: &Map<String, Value>,
    key: &str,
    operation: &str,
    positive: bool,
) -> Result<u64, HHError> {
    let value = object.get(key).unwrap_or(&Value::Null);
    if positive {
        positive_uint64(value, operation, key)
    } else {
        command_uint64(value, operation, key)
    }
}

fn bounded_text<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    max: usize,
    operation: &str,
) -> Result<&'a str, HHError> {
    let text = required_nonempty_text(object, key, operation)?;
    if text.len() > max || text.contains('\0') {
        return Err(command_error(
            operation,
            "Expected bounded nonempty UTF-8 string without NUL",
            key,
            &object[key],
        ));
    }
    Ok(text)
}

fn tool_result_envelope(result: &Value, operation: &str) -> Result<(), HHError> {
    let fields = required_object(result, operation, "result")?;
    require_keys(fields, &["value", "error"], operation)?;
    if fields["value"].is_null() == fields["error"].is_null() {
        return Err(command_error(
            operation,
            "Result envelope must contain exactly one non-null value or error",
            "result",
            result,
        ));
    }
    if !fields["error"].is_null() && !is_hh_error(&fields["error"]) {
        return Err(command_error(
            operation,
            "Result error must be a six-field HHError",
            "result.error",
            &fields["error"],
        ));
    }
    Ok(())
}

fn valid_windows_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    (bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\'))
        || path.starts_with("\\\\")
}

fn validate_grouped_config(config: &Value) -> Result<Value, HHError> {
    let operation = "register_session";
    let groups = required_object(config, operation, "config")?;
    let model = groups.get("model").ok_or_else(|| {
        command_error(
            operation,
            "Session V2 requires grouped config",
            "model",
            &Value::Null,
        )
    })?;
    let model = required_object(model, operation, "model")?;
    for key in [
        "id",
        "url",
        "credential_signature",
        "provider_id",
        "protocol_id",
    ] {
        required_nonempty_text(model, key, operation)?;
    }
    if model.get("transport_id").and_then(Value::as_str) != Some("http_sse") {
        return Err(command_error(
            operation,
            "Model transport_id must be http_sse",
            "model.transport_id",
            model.get("transport_id").unwrap_or(&Value::Null),
        ));
    }
    if let Some(value) = model.get("reasoning_effort") {
        if value.as_str().is_none_or(str::is_empty) {
            return Err(command_error(
                operation,
                "reasoning_effort must be a nonempty string",
                "model.reasoning_effort",
                value,
            ));
        }
    }
    if let Some(value) = model.get("transcript") {
        if !value.is_boolean() {
            return Err(command_error(
                operation,
                "transcript must be a boolean",
                "model.transcript",
                value,
            ));
        }
    }
    if let Some(value) = model.get("multimodal") {
        let Some(items) = value.as_array() else {
            return Err(command_error(
                operation,
                "multimodal must be a list",
                "model.multimodal",
                value,
            ));
        };
        let mut seen = std::collections::HashSet::new();
        if items.iter().any(|item| {
            !item.as_str().is_some_and(|text| {
                matches!(text, "image" | "video" | "audio") && seen.insert(text)
            })
        }) {
            return Err(command_error(
                operation,
                "multimodal must be a unique list of image/video/audio",
                "model.multimodal",
                value,
            ));
        }
    }
    let protocol = groups.get("protocol").ok_or_else(|| {
        command_error(
            operation,
            "Missing protocol configuration",
            "protocol",
            &Value::Null,
        )
    })?;
    let protocol = required_object(protocol, operation, "protocol")?;
    if !protocol.get("registry_path").is_some_and(is_nonempty_path) {
        return Err(command_error(
            operation,
            "protocol.registry_path must be a path",
            "protocol.registry_path",
            protocol.get("registry_path").unwrap_or(&Value::Null),
        ));
    }
    if let Some(value) = protocol.get("include_thinking_in_history") {
        if !value.is_boolean() {
            return Err(command_error(
                operation,
                "include_thinking_in_history must be a boolean",
                "protocol.include_thinking_in_history",
                value,
            ));
        }
    }
    let conversation = groups.get("conversation").ok_or_else(|| {
        command_error(
            operation,
            "Missing conversation",
            "conversation",
            &Value::Null,
        )
    })?;
    let conversation = required_object(conversation, operation, "conversation")?;
    if !conversation.get("history").is_some_and(Value::is_array)
        || !conversation.get("current").is_some_and(Value::is_object)
    {
        return Err(command_error(
            operation,
            "conversation history/current is invalid",
            "conversation",
            &Value::Object(conversation.clone()),
        ));
    }
    if let Some(owner) = conversation.get("terminal_owner_id") {
        if !owner.as_str().is_some_and(|owner| {
            !owner.is_empty()
                && owner.encode_utf16().count() <= 160
                && !owner.chars().any(|c| (c as u32) < 32)
        }) {
            return Err(command_error(
                operation,
                "Invalid terminal_owner_id",
                "conversation.terminal_owner_id",
                owner,
            ));
        }
    }
    if let Some(path) = conversation.get("conversation_db_path") {
        if !path
            .as_str()
            .is_some_and(|text| valid_windows_absolute(text) && !text.contains('\0'))
        {
            return Err(command_error(
                operation,
                "conversation_db_path must be an absolute Windows path",
                "conversation.conversation_db_path",
                path,
            ));
        }
    }
    let endpoint = conversation.get("mcp_endpoint");
    let address = conversation.get("mcp_address");
    if endpoint.is_some() != address.is_some()
        || endpoint.is_some_and(|value| !is_nonempty_path(value))
        || address.is_some_and(|value| {
            !is_nonempty_path(value)
                || value
                    .as_str()
                    .is_some_and(|text| text.encode_utf16().count() > 128)
        })
    {
        return Err(command_error(
            operation,
            "MCP endpoint and address must be provided together",
            "conversation.mcp",
            &Value::Object(conversation.clone()),
        ));
    }

    let tools = groups
        .get("tools")
        .ok_or_else(|| command_error(operation, "Missing tools", "tools", &Value::Null))?;
    let tools = required_object(tools, operation, "tools")?;
    if !tools.get("definitions").is_some_and(Value::is_array)
        || !tools
            .get("result_timeout_ms")
            .and_then(signed_safe_integer)
            .is_some_and(|value| value == -1 || value > 0)
    {
        return Err(command_error(
            operation,
            "tools definitions/timeout is invalid",
            "tools",
            &Value::Object(tools.clone()),
        ));
    }
    if let Some(groups) = tools.get("groups") {
        let Some(groups) = groups.as_object() else {
            return Err(command_error(
                operation,
                "Tool groups must map names to definitions arrays",
                "tools.groups",
                groups,
            ));
        };
        if groups.iter().any(|(key, definitions)| {
            let mut chars = key.chars();
            !chars.next().is_some_and(|first| first.is_ascii_lowercase())
                || !chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_')
                || !definitions.is_array()
        }) {
            return Err(command_error(
                operation,
                "Tool groups must map names to definitions arrays",
                "tools.groups",
                &Value::Object(groups.clone()),
            ));
        }
    }
    let runtime = groups
        .get("runtime")
        .ok_or_else(|| command_error(operation, "Missing runtime", "runtime", &Value::Null))?;
    let runtime = required_object(runtime, operation, "runtime")?;
    if !runtime.get("runtime_path").is_some_and(is_nonempty_path) {
        return Err(command_error(
            operation,
            "runtime configuration is invalid",
            "runtime",
            &Value::Object(runtime.clone()),
        ));
    }
    let executor = runtime.get("tool_executor").ok_or_else(|| {
        command_error(
            operation,
            "Native Session requires Chat Tool Executor IPC endpoint and address",
            "runtime.tool_executor",
            &Value::Null,
        )
    })?;
    let executor = required_object(executor, operation, "runtime.tool_executor")?;
    if !executor.get("endpoint").is_some_and(is_nonempty_path)
        || !executor.get("address").is_some_and(is_nonempty_path)
    {
        return Err(command_error(
            operation,
            "Native Session requires Chat Tool Executor IPC endpoint and address",
            "runtime.tool_executor",
            &Value::Object(executor.clone()),
        ));
    }
    if runtime.keys().any(|key| {
        !matches!(
            key.as_str(),
            "runtime_path" | "session_timeout_ms" | "tool_executor"
        )
    }) {
        return Err(command_error(
            operation,
            "Native Session cannot receive tool permission policy or unknown runtime fields",
            "runtime",
            &Value::Object(runtime.clone()),
        ));
    }
    if let Some(timeout) = runtime.get("session_timeout_ms") {
        if !signed_safe_integer(timeout).is_some_and(|n| n == -1 || n > 0) {
            return Err(command_error(
                operation,
                "Invalid session_timeout_ms",
                "runtime.session_timeout_ms",
                timeout,
            ));
        }
    }

    let context = groups
        .get("context")
        .ok_or_else(|| command_error(operation, "Missing context", "context", &Value::Null))?;
    let context = required_object(context, operation, "context")?;
    let limit = field_uint64(context, "limit_tokens", operation, true)?;
    let threshold = field_uint64(context, "compact_threshold_tokens", operation, false)?;
    let previous = context.get("previous_request_context_usage");
    let previous_count = context.get("previous_history_message_count");
    let fingerprint = context.get("previous_history_fingerprint");
    if (previous.is_some() != previous_count.is_some())
        || (previous.is_some() != fingerprint.is_some())
        || fingerprint.is_some_and(|value| {
            !value.as_str().is_some_and(|text| {
                text.len() == 64
                    && text
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
        })
    {
        return Err(command_error(
            operation,
            "Previous usage requires count and SHA-256 model-facing history fingerprint",
            "context.previous_history_fingerprint",
            fingerprint.unwrap_or(&Value::Null),
        ));
    }
    let mut normalized = config.clone();
    normalized["context"]["limit_tokens"] = tagged_uint64(limit);
    normalized["context"]["compact_threshold_tokens"] = tagged_uint64(threshold);
    if let Some(value) = previous {
        normalized["context"]["previous_request_context_usage"] = tagged_uint64(command_uint64(
            value,
            operation,
            "context.previous_request_context_usage",
        )?);
    }
    if let Some(value) = previous_count {
        normalized["context"]["previous_history_message_count"] = tagged_uint64(command_uint64(
            value,
            operation,
            "context.previous_history_message_count",
        )?);
    }
    Ok(normalized)
}

/// Decode the C++ SessionCommand CBOR *value* tree after neutral CBOR decode.
/// This validates payload shape and carries each u64 losslessly as a Rust u64.
/// The registry model/config retains opaque JSON history without rewriting it.
pub fn decode_command(raw: &[Value]) -> Result<SessionCommand, HHError> {
    let raw_event = Value::Array(raw.to_vec());
    if !(2..=3).contains(&raw.len()) {
        return Err(command_error(
            "decode_command",
            "Command must have two or three fields",
            "command",
            &raw_event,
        ));
    }
    let id = positive_uint64(&raw[0], "decode_command", "command_id")?;
    let opcode = uint64_value(&raw[1])
        .filter(|value| *value <= u8::MAX as u64)
        .ok_or_else(|| {
            command_error(
                "decode_command",
                "Command opcode must be an unsigned integer",
                "opcode",
                &raw[1],
            )
        })? as u8;
    let operation = match opcode {
        1 => "register_session",
        2 => "declare_request",
        8 => "close",
        9 => "start_request",
        10 => "request_status",
        11 => "approve_tool",
        12 => "complete_request",
        13 => "cancel_session",
        17 => "external_tool_result",
        18 => "enqueue_user_message",
        19 => "approve_tools",
        20 => "pause_session",
        21 => "resume_session",
        22 => "retry_request",
        _ => {
            return Err(command_error(
                "decode_command",
                "Command opcode is unsupported",
                "opcode",
                &raw[1],
            ))
        }
    };
    let has_payload = matches!(opcode, 1 | 11 | 12 | 17 | 18 | 19 | 22);
    if raw.len() != if has_payload { 3 } else { 2 } {
        return Err(command_error(
            operation,
            if has_payload {
                "Command requires a payload"
            } else {
                "Command does not accept payload"
            },
            "command",
            &raw_event,
        ));
    }
    let empty = Value::Null;
    let payload = raw.get(2).unwrap_or(&empty);
    let command = match opcode {
        1 => SessionCommand::RegisterSession {
            command_id: id,
            config: validate_grouped_config(payload)?,
        },
        2 => SessionCommand::DeclareRequest { command_id: id },
        8 => SessionCommand::CloseSession { command_id: id },
        9 => SessionCommand::StartRequest { command_id: id },
        10 => SessionCommand::RequestStatus { command_id: id },
        13 => SessionCommand::CancelSession { command_id: id },
        20 => SessionCommand::PauseSession { command_id: id },
        21 => SessionCommand::ResumeSession { command_id: id },
        11 => {
            let obj = required_object(payload, operation, "payload")?;
            require_keys(obj, &["turn_id", "tool_index"], operation)?;
            SessionCommand::ApproveTool {
                command_id: id,
                turn_id: field_uint64(obj, "turn_id", operation, true)?,
                tool_index: field_uint64(obj, "tool_index", operation, false)?,
            }
        }
        19 => {
            let obj = required_object(payload, operation, "payload")?;
            require_keys(obj, &["turn_id", "tool_indices"], operation)?;
            let indices = obj["tool_indices"]
                .as_array()
                .filter(|items| !items.is_empty() && items.len() <= 64)
                .ok_or_else(|| {
                    command_error(
                        operation,
                        "Expected 1..64 tool indices",
                        "tool_indices",
                        &obj["tool_indices"],
                    )
                })?;
            let mut last = None;
            let mut tool_indices = Vec::with_capacity(indices.len());
            for item in indices {
                let index = command_uint64(item, operation, "tool_index")?;
                if last.is_some_and(|previous| previous >= index) {
                    return Err(command_error(
                        operation,
                        "Tool indices must be strictly increasing",
                        "tool_indices",
                        &obj["tool_indices"],
                    ));
                }
                last = Some(index);
                tool_indices.push(index);
            }
            SessionCommand::ApproveTools {
                command_id: id,
                turn_id: field_uint64(obj, "turn_id", operation, true)?,
                tool_indices,
            }
        }
        12 => {
            let obj = required_object(payload, operation, "payload")?;
            require_keys(obj, &["turn_id"], operation)?;
            SessionCommand::CompleteRequest {
                command_id: id,
                turn_id: field_uint64(obj, "turn_id", operation, true)?,
            }
        }
        17 => {
            let obj = required_object(payload, operation, "payload")?;
            require_keys(
                obj,
                &[
                    "turn_id",
                    "tool_index",
                    "tool_call_id",
                    "tool_name",
                    "result",
                ],
                operation,
            )?;
            let call_id = required_nonempty_text(obj, "tool_call_id", operation)?;
            let name = required_nonempty_text(obj, "tool_name", operation)?;
            if ![
                "ExtensionDeploy",
                "ExtensionList",
                "ExtensionOpen",
                "SendMessage",
                "ListConversations",
                "Execute",
            ]
            .contains(&name)
            {
                return Err(command_error(
                    operation,
                    "Exact Extension*/Execute call identity is required",
                    "tool_name",
                    &obj["tool_name"],
                ));
            }
            tool_result_envelope(&obj["result"], operation)?;
            SessionCommand::ExternalToolResult {
                command_id: id,
                turn_id: field_uint64(obj, "turn_id", operation, true)?,
                tool_index: field_uint64(obj, "tool_index", operation, false)?,
                tool_call_id: call_id.to_owned(),
                tool_name: name.to_owned(),
                result: obj["result"].clone(),
            }
        }
        18 => {
            let obj = required_object(payload, operation, "payload")?;
            require_keys(obj, &["input_id", "content"], operation)?;
            SessionCommand::EnqueueUserMessage {
                command_id: id,
                input_id: bounded_text(obj, "input_id", 256, operation)?.to_owned(),
                content: bounded_text(obj, "content", 65_536, operation)?.to_owned(),
            }
        }
        22 => {
            let obj = required_object(payload, operation, "payload")?;
            require_keys(
                obj,
                &["failed_turn_id", "origin_turn_id", "attempt", "maximum"],
                operation,
            )?;
            let attempt = field_uint64(obj, "attempt", operation, true)?;
            let maximum = field_uint64(obj, "maximum", operation, true)?;
            if maximum > 100 || attempt > maximum {
                return Err(command_error(
                    operation,
                    "Invalid retry attempt or maximum",
                    "payload",
                    payload,
                ));
            }
            SessionCommand::RetryRequest {
                command_id: id,
                failed_turn_id: field_uint64(obj, "failed_turn_id", operation, true)?,
                origin_turn_id: field_uint64(obj, "origin_turn_id", operation, true)?,
                attempt: attempt as u8,
                maximum: maximum as u8,
            }
        }
        _ => {
            return Err(command_error(
                "decode_command",
                "Command opcode is unsupported",
                "opcode",
                &raw[1],
            ))
        }
    };
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(source: &str, event_type: &str, level: i64, data: Value) -> Value {
        json!([1, 2, source, level, event_type, [], data])
    }

    fn error() -> Value {
        json!({
            "source": "session_runtime",
            "operation": "run",
            "type": "system_error",
            "message": "native failure",
            "data": [{"code": 123}],
            "causes": [{
                "source": "win32",
                "operation": "CreateFileW",
                "type": "system_error",
                "message": "denied",
                "data": [{"native_code": 5}],
                "causes": []
            }]
        })
    }

    fn config() -> Value {
        json!({
            "model": {
                "id": "mock", "url": "http://127.0.0.1/v1/responses",
                "credential_signature": "sig",
                "provider_id": "mock", "protocol_id": "mock_responses",
                "transport_id": "http_sse",
                "transcript": true,
                "multimodal": ["image", "audio"]
            },
            "protocol": {
                "registry_path": "C:\\model_protocol.json",
                "include_thinking_in_history": true
            },
            "conversation": {
                "history": [], "current": {"messages": []},
                "compaction_prompt": "Summarize.",
                "terminal_owner_id": "conversation_123"
            },
            "tools": {"definitions": [], "groups": {"computer": []}, "result_timeout_ms": 60000},
            "context": {
                "limit_tokens": tagged_uint64(u64::MAX),
                "compact_threshold_tokens": 1234
            },
            "runtime": {
                "runtime_path": "C:\\runtimev2.toml",
                "session_timeout_ms": -1,
                "tool_executor": {"endpoint": "\\\\.\\pipe\\tool", "address": "tool.execution"}
            }
        })
    }

    #[test]
    fn eventport_seven_slot_shape_references_and_kinds() {
        let mut raw = event(
            "session_runtime",
            "ready",
            2,
            json!({"protocol_version": NATIVE_SESSION_PROTOCOL_VERSION, "process_id": 314}),
        );
        raw[0] = tagged_uint64(u64::MAX);
        raw[5] = json!([["command_id", "18446744073709551615"], ["stream_id", "s"]]);
        let ready = parse_event(&raw).unwrap();
        assert_eq!(ready.kind, "ready");
        assert_eq!(ready.sequence, u64::MAX);
        assert_eq!(ready.timestamp_ms, 2);
        assert_eq!(ready.references[0].r#type, "command_id");
        assert_eq!(ready.references[0].value, u64::MAX.to_string());
        assert_eq!(ready.protocol_version, Some(5));
        require_ready_handshake(&ready).unwrap();
        assert_eq!(
            ready.to_runtime_value()["sequence"],
            tagged_uint64(u64::MAX)
        );
        assert_eq!(ready.to_runtime_value()["kind"], "ready");
        for (source, event_type, expected) in [
            ("provider", "http_error", "provider_http_error"),
            ("provider", "failed", "provider_failed"),
            ("sessions_v2", "failed", "session_failed"),
            ("sessions_v2", "secondary_error", "session_secondary_error"),
            ("session_runtime", "protocol_error", "protocol_error"),
            ("session_runtime", "runtime_failed", "runtime_failed"),
            ("session_runtime", "command_finished", "command_finished"),
            ("session_runtime", "command_failed", "command_failed"),
            ("provider", "response.completed", "event"),
            ("sessions_v2", "session_eof", "event"),
        ] {
            assert_eq!(derive_event_kind(source, event_type), expected);
        }
    }

    #[test]
    fn bad_eventport_shape_and_uint64_overflow_fail_closed() {
        for raw in [
            json!([]),
            json!([1, 2, "provider", 2, "data", []]),
            json!([1, 2, "provider", 2, "data", [], null, "extra"]),
            json!({"sequence": 1}),
        ] {
            let error = parse_event(&raw).unwrap_err();
            assert_eq!(error.operation, "parse_event");
            assert_eq!(error.r#type, "protocol_error");
            assert_eq!(error.data.len(), 1);
        }
        for sequence in [
            json!(9_007_199_254_740_992_u64),
            json!({"$hh_type":"bigint", "value":"18446744073709551616"}),
            json!({"$hh_type":"bigint", "value":"01"}),
            json!({"$hh_type":"bigint", "value":"-1"}),
            json!({"$hh_type":"bigint", "value":"1","extra":true}),
            json!(-1),
            json!(1.5),
            json!("1"),
        ] {
            let mut raw = event("provider", "data", 2, json!({}));
            raw[0] = sequence;
            assert_eq!(parse_event(&raw).unwrap_err().r#type, "protocol_error");
        }
        let mut raw = event("provider", "data", 2, json!({}));
        raw[1] = tagged_uint64(u64::MAX);
        assert_eq!(parse_event(&raw).unwrap().timestamp_ms, u64::MAX);
        raw[3] = json!(2.5);
        assert!(parse_event(&raw).is_err());
        raw[3] = json!(2);
        raw[5] = json!([{"type":"command_id","value":"1"}]);
        assert!(parse_event(&raw).is_err());
        raw[5] = json!([["command_id", 1]]);
        assert!(parse_event(&raw).is_err());
    }

    #[test]
    fn command_finished_requires_positive_id_state_and_present_result() {
        let mut raw = event(
            "session_runtime",
            "command_finished",
            2,
            json!({"command_id": tagged_uint64(u64::MAX), "state": "streaming", "result": null}),
        );
        let finished = parse_event(&raw).unwrap();
        assert_eq!(finished.command_id, Some(u64::MAX));
        assert_eq!(finished.state.as_deref(), Some("streaming"));
        assert_eq!(finished.result, Some(Value::Null));
        assert!(!finished.is_error_event());
        assert_eq!(
            finished.to_runtime_value()["command_id"],
            tagged_uint64(u64::MAX)
        );
        raw[6]["command_id"] = json!(0);
        assert!(parse_event(&raw).is_err());
        raw[6]["command_id"] = json!(1);
        raw[6].as_object_mut().unwrap().remove("result");
        assert!(parse_event(&raw).is_err());
        raw[6]["result"] = json!({});
        raw[6]["state"] = json!(null);
        assert!(parse_event(&raw).is_err());
    }

    #[test]
    fn every_failure_requires_exact_nested_hherror_and_cancel_id() {
        let failure = event(
            "session_runtime",
            "command_failed",
            4,
            json!({"command_id": 10, "error": error()}),
        );
        let parsed = parse_event(&failure).unwrap();
        assert_eq!(parsed.kind, "command_failed");
        assert!(parsed.is_error_event());
        assert_eq!(
            parsed.error.unwrap().causes[0].data[0],
            JsonValue::Object({
                let mut obj = BTreeMap::new();
                obj.insert("native_code".to_owned(), JsonValue::integer(5));
                obj
            })
        );
        for invalid_error in [
            json!({}),
            json!({"source":"x","type":"x","message":"x","data":[],"causes":[]}),
            json!({"source":"x","operation":"x","type":"x","message":"x","data":[],"causes":[],"extra":1}),
            json!({"source":"x","operation":"x","type":"x","message":"x","data":[],"causes":[{}]}),
        ] {
            let mut raw = failure.clone();
            raw[6]["error"] = invalid_error;
            assert!(parse_event(&raw).is_err());
        }
        for kind in ["failed", "secondary_error"] {
            assert!(parse_event(&event("sessions_v2", kind, 2, json!({}))).is_err());
        }
        for kind in ["cancel_started", "cancel_finished", "cancel_failed"] {
            assert!(parse_event(&event("sessions_v2", kind, 2, json!({}))).is_err());
            let valid = event(
                "sessions_v2",
                kind,
                2,
                json!({"command_id":11, "error": error()}),
            );
            assert!(parse_event(&valid).is_ok());
        }
    }

    #[test]
    fn ready_and_runtime_error_metadata_rules() {
        let mut ready = event(
            "session_runtime",
            "ready",
            2,
            json!({"protocol_version": 5, "process_id": 1}),
        );
        let parsed = parse_event(&ready).unwrap();
        require_ready_handshake(&parsed).unwrap();
        ready[6]["protocol_version"] = json!(4);
        assert!(require_ready_handshake(&parse_event(&ready).unwrap()).is_err());
        ready[6]["protocol_version"] = json!(0);
        assert!(parse_event(&ready).is_err());
        ready[6]["protocol_version"] = json!(5);
        ready[6]["process_id"] = json!(0);
        assert!(require_ready_handshake(&parse_event(&ready).unwrap()).is_err());
        let mut failure = event(
            "session_runtime",
            "runtime_failed",
            5,
            json!({"error": error(), "exit_code": -7}),
        );
        assert_eq!(parse_event(&failure).unwrap().exit_code, Some(-7));
        failure[6]["exit_code"] = json!(1.5);
        assert!(parse_event(&failure).is_err());
    }

    #[test]
    fn every_supported_opcode_roundtrips_through_neutral_value() {
        let commands = vec![
            SessionCommand::DeclareRequest { command_id: 1 },
            SessionCommand::CloseSession { command_id: 2 },
            SessionCommand::StartRequest { command_id: 3 },
            SessionCommand::RequestStatus { command_id: 4 },
            SessionCommand::ApproveTool {
                command_id: 5,
                turn_id: u64::MAX,
                tool_index: 0,
            },
            SessionCommand::ApproveTools {
                command_id: 6,
                turn_id: 2,
                tool_indices: vec![0, 9, u64::MAX],
            },
            SessionCommand::CompleteRequest {
                command_id: 7,
                turn_id: 7,
            },
            SessionCommand::CancelSession { command_id: 8 },
            SessionCommand::ExternalToolResult {
                command_id: 9,
                turn_id: 10,
                tool_index: 11,
                tool_call_id: "call123".into(),
                tool_name: "Execute".into(),
                result: json!({"value":{"ok":true},"error":null}),
            },
            SessionCommand::EnqueueUserMessage {
                command_id: 10,
                input_id: "i1".into(),
                content: "hello".into(),
            },
            SessionCommand::PauseSession { command_id: 11 },
            SessionCommand::ResumeSession { command_id: 12 },
            SessionCommand::RetryRequest {
                command_id: 13,
                failed_turn_id: u64::MAX,
                origin_turn_id: 3,
                attempt: 2,
                maximum: 10,
            },
        ];
        for command in commands {
            let wire = command.to_wire_value().unwrap();
            assert_eq!(wire[0], tagged_uint64(command.command_id()));
            assert_eq!(wire[1], json!(command.opcode()));
            assert_eq!(decode_command(&wire).unwrap(), command);
        }
    }

    #[test]
    fn register_grouped_config_validates_and_preserves_all_uint64_bits() {
        let command = SessionCommand::RegisterSession {
            command_id: 42,
            config: config(),
        };
        let encoded = command.to_wire_value().unwrap();
        assert_eq!(
            encoded[2]["context"]["limit_tokens"],
            tagged_uint64(u64::MAX)
        );
        assert_eq!(
            encoded[2]["context"]["compact_threshold_tokens"],
            tagged_uint64(1234)
        );
        let parsed = decode_command(&encoded).unwrap();
        assert_eq!(parsed.opcode(), 1);
        assert_eq!(parsed.command_id(), 42);
        let mut bad = encoded.clone();
        bad[2]["runtime"]["permissions"] = json!({"roots":["C:\\"]});
        assert!(decode_command(&bad).is_err());
        bad = encoded.clone();
        bad[2]["context"]["limit_tokens"] = json!(9_007_199_254_740_992_u64);
        assert!(decode_command(&bad).is_err());
        bad = encoded.clone();
        bad[2]["context"]["previous_history_fingerprint"] = json!("f".repeat(64));
        assert!(decode_command(&bad).is_err());
        bad[2]["context"]["previous_request_context_usage"] = json!(1);
        bad[2]["context"]["previous_history_message_count"] = json!(0);
        assert!(decode_command(&bad).is_ok());
    }

    #[test]
    fn command_decoding_rejects_unknown_opcode_extras_and_bad_controls() {
        for command in [
            json!([]),
            json!([1]),
            json!([1, 99]),
            json!([0, 2]),
            json!([{"$hh_type":"bigint","value":"18446744073709551616"},2]),
            json!([1, 2, {}]),
            json!([1, 11]),
            json!([1,11,{"turn_id":1, "tool_index":0,"unexpected":true}]),
            json!([1,11,{"turn_id":0,"tool_index":0}]),
            json!([1,19,{"turn_id":1,"tool_indices":[]}]),
            json!([1,19,{"turn_id":1,"tool_indices":[2,1]}]),
            json!([1,19,{"turn_id":1,"tool_indices":[1,1]}]),
            json!([1,12,{"turn_id":null}]),
            json!([1,18,{"input_id":"","content":"hi"}]),
            json!([1,18,{"input_id":"x","content":""}]),
            json!([1,22,{"failed_turn_id":1,"origin_turn_id":1,"attempt":0,"maximum":1}]),
            json!([1,22,{"failed_turn_id":1,"origin_turn_id":1,"attempt":2,"maximum":1}]),
            json!([1,22,{"failed_turn_id":1,"origin_turn_id":1,"attempt":1,"maximum":101}]),
        ] {
            let array = command.as_array().unwrap();
            assert!(decode_command(array).is_err(), "accepted {command}");
        }
        assert!(SessionCommand::EnqueueUserMessage {
            command_id: 1,
            input_id: "id".into(),
            content: "a".repeat(65_537)
        }
        .to_wire_value()
        .is_err());
        assert!(SessionCommand::ApproveTools {
            command_id: 1,
            turn_id: 1,
            tool_indices: vec![0, 0]
        }
        .to_wire_value()
        .is_err());
    }

    #[test]
    fn external_result_requires_exact_identity_and_error_contract() {
        let mut raw = json!([1,17,{
            "turn_id":1, "tool_index":0, "tool_call_id":"t",
            "tool_name":"Execute", "result":{"value":null, "error":error()}
        }]);
        assert_eq!(
            decode_command(raw.as_array().unwrap()).unwrap().opcode(),
            17
        );
        raw[2]["tool_name"] = json!("Arbitrary");
        assert!(decode_command(raw.as_array().unwrap()).is_err());
        raw[2]["tool_name"] = json!("Execute");
        raw[2]["result"] = json!({"value":null,"error":null});
        assert!(decode_command(raw.as_array().unwrap()).is_err());
        raw[2]["result"] = json!({"value":1,"error":error()});
        assert!(decode_command(raw.as_array().unwrap()).is_err());
        raw[2]["result"] = json!({"value":null,"error":{}});
        assert!(decode_command(raw.as_array().unwrap()).is_err());
    }

    #[test]
    fn parse_never_forges_native_closure_from_provider_completion_or_eof() {
        let response = event(
            "provider",
            "response.completed",
            2,
            json!({"response":{"status":"completed"}}),
        );
        let parsed = parse_event(&response).unwrap();
        assert_eq!(parsed.kind, "event");
        assert_eq!(parsed.command_id, None);
        let eof = event("sessions_v2", "eof", 2, json!({}));
        let parsed = parse_event(&eof).unwrap();
        assert_eq!(parsed.kind, "event");
        assert_eq!(parsed.result, None);
    }
}
