//! Message Hub CLI binary stdio transport used by the Native Session adapter.
//!
//! Wire format is owned by Message Hub: u32 little-endian body length,
//! version=1, kind/op/ok/u64 request id, five UTF-8 length-prefixed fields,
//! i64 timeout, u32 workers, opaque CBOR bytes, optional nested HHError.
//! The adapter correlates transport replies; it does not interpret the CBOR,
//! infer Native Session EOF, emit a Send seal, or create closure authority.

use std::collections::{BTreeMap, HashMap};
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

use crate::error::{HHError, JsonNumber, JsonValue};

pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_PENDING_COMMANDS: usize = 1024;
pub const MAX_DIAGNOSTIC_FIELDS: usize = 4096;
pub const MAX_DIAGNOSTIC_DEPTH: usize = 32;
pub const MAX_ERROR_CAUSE_DEPTH: usize = 16;
pub const MAX_STDERR_BYTES: usize = 16_384;
pub const DEFAULT_READY_TIMEOUT: Duration = Duration::from_secs(60);

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameKind {
    Command = 1,
    Result = 2,
    Data = 3,
    Receipt = 4,
    Ready = 5,
}

impl FrameKind {
    fn from_byte(value: u8) -> Result<Self, HHError> {
        match value {
            1 => Ok(Self::Command),
            2 => Ok(Self::Result),
            3 => Ok(Self::Data),
            4 => Ok(Self::Receipt),
            5 => Ok(Self::Ready),
            _ => Err(protocol("decode_frame", "Unknown Message Hub frame kind")),
        }
    }
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HubOperation {
    None = 0,
    RegisterAddress = 1,
    Send = 2,
    UnregisterAddress = 3,
    Ack = 4,
    Receive = 5,
    Close = 6,
}

impl HubOperation {
    fn from_byte(value: u8) -> Result<Self, HHError> {
        match value {
            0 => Ok(Self::None),
            1 => Ok(Self::RegisterAddress),
            2 => Ok(Self::Send),
            3 => Ok(Self::UnregisterAddress),
            4 => Ok(Self::Ack),
            5 => Ok(Self::Receive),
            6 => Ok(Self::Close),
            _ => Err(protocol("decode_frame", "Unknown Message Hub operation")),
        }
    }

    fn cli_command(self) -> bool {
        matches!(
            self,
            Self::RegisterAddress
                | Self::Send
                | Self::UnregisterAddress
                | Self::Receive
                | Self::Close
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HubFrame {
    pub kind: FrameKind,
    pub operation: HubOperation,
    pub request_id: u64,
    pub ok: bool,
    pub address: String,
    pub handle: String,
    pub reply_address: String,
    pub message_id: String,
    pub status: String,
    pub timeout_ms: i64,
    pub workers: u32,
    pub payload: Vec<u8>,
    /// Original Message Hub six-field error, including nested OS diagnostics.
    pub error: Option<HHError>,
}

impl HubFrame {
    #[cfg(test)]
    fn blank(kind: FrameKind, operation: HubOperation, request_id: u64) -> Self {
        Self {
            kind,
            operation,
            request_id,
            ok: true,
            address: String::new(),
            handle: String::new(),
            reply_address: String::new(),
            message_id: String::new(),
            status: String::new(),
            timeout_ms: -1,
            workers: 0,
            payload: Vec::new(),
            error: None,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct CommandFields {
    pub address: String,
    pub handle: String,
    pub reply_address: String,
    pub message_id: String,
    pub status: String,
    /// -1 means the native hub's default/infinite receive wait.
    pub timeout_ms: Option<i64>,
    pub workers: u32,
    /// Opaque CBOR, owned by Session's separate event/command codec.
    pub payload: Vec<u8>,
}

fn protocol(operation: &str, message: impl Into<String>) -> HHError {
    HHError::new("message_hub", operation, "protocol_error", message)
}

fn system(operation: &str, error: std::io::Error) -> HHError {
    let mut failure = HHError::new("message_hub", operation, "system_error", error.to_string());
    let mut details = BTreeMap::new();
    details.insert(
        "io_kind".into(),
        JsonValue::String(format!("{:?}", error.kind())),
    );
    if let Some(code) = error.raw_os_error() {
        details.insert("code".into(), JsonValue::integer(i64::from(code)));
    }
    failure.data.push(JsonValue::Object(details));
    failure
}

fn field_failure(operation: &str, message: &str) -> HHError {
    HHError::new("message_hub", operation, "validation_error", message)
}

struct Writer {
    bytes: Vec<u8>,
}

impl Writer {
    fn new() -> Self {
        Self {
            bytes: Vec::with_capacity(128),
        }
    }

    fn u8(&mut self, n: u8) {
        self.bytes.push(n);
    }

    fn u32(&mut self, n: u32) {
        self.bytes.extend_from_slice(&n.to_le_bytes());
    }

    fn u64(&mut self, n: u64) {
        self.bytes.extend_from_slice(&n.to_le_bytes());
    }

    fn i64(&mut self, n: i64) {
        self.bytes.extend_from_slice(&n.to_le_bytes());
    }

    fn blob(&mut self, bytes: &[u8]) -> Result<(), HHError> {
        let length = u32::try_from(bytes.len())
            .map_err(|_| field_failure("encode_frame", "Message Hub binary field too long"))?;
        if bytes.len() > MAX_FRAME_BYTES {
            return Err(field_failure(
                "encode_frame",
                "Message Hub binary field exceeds 16 MiB",
            ));
        }
        self.u32(length);
        self.bytes.extend_from_slice(bytes);
        if self.bytes.len() > MAX_FRAME_BYTES {
            return Err(field_failure(
                "encode_frame",
                "Message Hub binary frame exceeds 16 MiB",
            ));
        }
        Ok(())
    }

    fn string(&mut self, text: &str) -> Result<(), HHError> {
        self.blob(text.as_bytes())
    }

    fn finish(self) -> Result<Vec<u8>, HHError> {
        if self.bytes.is_empty() || self.bytes.len() > MAX_FRAME_BYTES {
            return Err(field_failure(
                "encode_frame",
                "Message Hub binary frame exceeds 16 MiB",
            ));
        }
        let mut outer = Vec::with_capacity(self.bytes.len() + 4);
        outer.extend_from_slice(&(self.bytes.len() as u32).to_le_bytes());
        outer.extend(self.bytes);
        Ok(outer)
    }
}

fn validate_command(operation: HubOperation, fields: &CommandFields) -> Result<(), HHError> {
    if !operation.cli_command() {
        return Err(field_failure(
            "hub_command",
            "Unsupported Message Hub CLI operation",
        ));
    }
    if matches!(fields.timeout_ms, Some(value) if value < -1) {
        return Err(field_failure("hub_command", "Invalid timeout_ms"));
    }
    match operation {
        HubOperation::RegisterAddress | HubOperation::Send if fields.address.is_empty() => {
            Err(field_failure("hub_command", "Missing Message Hub address"))
        }
        HubOperation::UnregisterAddress | HubOperation::Receive if fields.handle.is_empty() => {
            Err(field_failure("hub_command", "Missing Message Hub handle"))
        }
        _ => Ok(()),
    }
}

/// Encodes exactly one **command** with a uint32-le body length prefix.
/// Request IDs start at one. Request and response correlation belongs to
/// NativeHubProcess, while this pure function can validate fixture vectors.
pub fn encode_command(
    request_id: u64,
    operation: HubOperation,
    fields: &CommandFields,
) -> Result<Vec<u8>, HHError> {
    if request_id == 0 {
        return Err(field_failure("encode_frame", "Zero command request_id"));
    }
    validate_command(operation, fields)?;
    let mut out = Writer::new();
    out.u8(1);
    out.u8(FrameKind::Command as u8);
    out.u8(operation as u8);
    out.u8(1);
    out.u64(request_id);
    out.string(&fields.address)?;
    out.string(&fields.handle)?;
    out.string(&fields.reply_address)?;
    out.string(&fields.message_id)?;
    out.string(&fields.status)?;
    out.i64(fields.timeout_ms.unwrap_or(-1));
    out.u32(fields.workers);
    out.blob(&fields.payload)?;
    out.u8(0); // Commands cannot carry an error report.
    out.finish()
}

struct Reader<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, offset: 0 }
    }

    fn take(&mut self, len: usize) -> Result<&'a [u8], HHError> {
        let until = self
            .offset
            .checked_add(len)
            .ok_or_else(|| protocol("decode_frame", "Frame offset overflow"))?;
        if until > self.bytes.len() {
            return Err(protocol(
                "decode_frame",
                "Truncated Message Hub binary frame",
            ));
        }
        let bytes = &self.bytes[self.offset..until];
        self.offset = until;
        Ok(bytes)
    }

    fn u8(&mut self) -> Result<u8, HHError> {
        Ok(self.take(1)?[0])
    }

    fn u32(&mut self) -> Result<u32, HHError> {
        Ok(u32::from_le_bytes(
            self.take(4)?.try_into().expect("bounded four bytes"),
        ))
    }

    fn u64(&mut self) -> Result<u64, HHError> {
        Ok(u64::from_le_bytes(
            self.take(8)?.try_into().expect("bounded eight bytes"),
        ))
    }

    fn i64(&mut self) -> Result<i64, HHError> {
        Ok(i64::from_le_bytes(
            self.take(8)?.try_into().expect("bounded eight bytes"),
        ))
    }

    fn blob(&mut self) -> Result<&'a [u8], HHError> {
        let len = self.u32()? as usize;
        self.take(len)
    }

    fn string(&mut self) -> Result<String, HHError> {
        let bytes = self.blob()?;
        String::from_utf8(bytes.to_vec())
            .map_err(|_| protocol("decode_frame", "Invalid UTF-8 Message Hub field"))
    }

    fn value(&mut self, depth: usize) -> Result<JsonValue, HHError> {
        if depth > MAX_DIAGNOSTIC_DEPTH {
            return Err(protocol(
                "decode_frame",
                "Message Hub diagnostic depth exceeded",
            ));
        }
        match self.u8()? {
            0 => Ok(JsonValue::Null),
            1 => Ok(JsonValue::String(self.string()?)),
            2 => Ok(JsonValue::integer(self.i64()?)),
            3 => match self.u8()? {
                0 => Ok(JsonValue::Bool(false)),
                1 => Ok(JsonValue::Bool(true)),
                _ => Err(protocol("decode_frame", "Invalid Message Hub boolean")),
            },
            4 => {
                let float = f64::from_bits(self.u64()?);
                if float.is_finite() {
                    let text = if float == 0.0 && float.is_sign_negative() {
                        "-0".to_owned()
                    } else {
                        float.to_string()
                    };
                    Ok(JsonValue::Number(JsonNumber::parse(&text).ok_or_else(
                        || protocol("decode_frame", "Invalid diagnostic floating-point value"),
                    )?))
                } else {
                    // HHError JSON cannot represent NaN/Infinity as JSON numbers.
                    // Carry the exact original u64 IEEE-754 bits in a tagged field.
                    let mut tagged = BTreeMap::new();
                    tagged.insert("$hh_type".into(), JsonValue::String("f64_bits".into()));
                    tagged.insert(
                        "bits".into(),
                        JsonValue::String(format!("{:016x}", float.to_bits())),
                    );
                    Ok(JsonValue::Object(tagged))
                }
            }
            5 => {
                let bytes = self.blob()?;
                let mut tagged = BTreeMap::new();
                tagged.insert("$hh_type".into(), JsonValue::String("bytes".into()));
                tagged.insert("base64".into(), JsonValue::String(BASE64.encode(bytes)));
                Ok(JsonValue::Object(tagged))
            }
            6 => {
                let count = self.u32()? as usize;
                if count > MAX_DIAGNOSTIC_FIELDS {
                    return Err(protocol(
                        "decode_frame",
                        "Message Hub diagnostic array too large",
                    ));
                }
                let mut result = Vec::with_capacity(count);
                for _ in 0..count {
                    result.push(self.value(depth + 1)?);
                }
                Ok(JsonValue::Array(result))
            }
            7 => {
                let count = self.u32()? as usize;
                if count > MAX_DIAGNOSTIC_FIELDS {
                    return Err(protocol(
                        "decode_frame",
                        "Message Hub diagnostic object too large",
                    ));
                }
                let mut result = BTreeMap::new();
                for _ in 0..count {
                    let key = self.string()?;
                    if result.contains_key(&key) {
                        return Err(protocol(
                            "decode_frame",
                            "Duplicate diagnostic object field",
                        ));
                    }
                    result.insert(key, self.value(depth + 1)?);
                }
                Ok(JsonValue::Object(result))
            }
            _ => Err(protocol(
                "decode_frame",
                "Unknown Message Hub diagnostic type",
            )),
        }
    }

    fn error(&mut self, depth: usize) -> Result<HHError, HHError> {
        if depth > MAX_ERROR_CAUSE_DEPTH {
            return Err(protocol("decode_frame", "Message Hub error depth exceeded"));
        }
        let source = self.string()?;
        let operation = self.string()?;
        let kind = self.string()?;
        let message = self.string()?;
        let data_len = self.u32()? as usize;
        if data_len > MAX_DIAGNOSTIC_FIELDS {
            return Err(protocol(
                "decode_frame",
                "Too many Message Hub error diagnostics",
            ));
        }
        let mut data = Vec::with_capacity(data_len);
        for _ in 0..data_len {
            data.push(self.value(0)?);
        }
        let causes_len = self.u32()? as usize;
        if causes_len > MAX_DIAGNOSTIC_FIELDS {
            return Err(protocol(
                "decode_frame",
                "Too many Message Hub error causes",
            ));
        }
        let mut causes = Vec::with_capacity(causes_len);
        for _ in 0..causes_len {
            causes.push(self.error(depth + 1)?);
        }
        Ok(HHError {
            source,
            operation,
            r#type: kind,
            message,
            data,
            causes,
        })
    }
}

/// Decode one **body**, after the stdio length prefix. No trailing bytes,
/// unknown operations, invalid flags or malformed recursive diagnostics pass.
pub fn decode_frame(body: &[u8]) -> Result<HubFrame, HHError> {
    if body.is_empty() || body.len() > MAX_FRAME_BYTES {
        return Err(protocol("decode_frame", "Invalid Message Hub body size"));
    }
    let mut reader = Reader::new(body);
    if reader.u8()? != 1 {
        return Err(protocol(
            "decode_frame",
            "Unsupported Message Hub frame version",
        ));
    }
    let kind = FrameKind::from_byte(reader.u8()?)?;
    let operation = HubOperation::from_byte(reader.u8()?)?;
    let ok = match reader.u8()? {
        0 => false,
        1 => true,
        _ => return Err(protocol("decode_frame", "Invalid Message Hub result flag")),
    };
    let request_id = reader.u64()?;
    let address = reader.string()?;
    let handle = reader.string()?;
    let reply_address = reader.string()?;
    let message_id = reader.string()?;
    let status = reader.string()?;
    let timeout_ms = reader.i64()?;
    let workers = reader.u32()?;
    let payload = reader.blob()?.to_vec();
    let error = match reader.u8()? {
        0 => None,
        1 => Some(reader.error(0)?),
        _ => return Err(protocol("decode_frame", "Invalid Message Hub error flag")),
    };
    if reader.offset != body.len() {
        return Err(protocol("decode_frame", "Trailing Message Hub frame data"));
    }
    if ok && error.is_some() {
        return Err(protocol("decode_frame", "Successful frame contains error"));
    }
    if !ok && error.is_none() {
        return Err(protocol(
            "decode_frame",
            "Failed frame lacks six-field error",
        ));
    }
    Ok(HubFrame {
        kind,
        operation,
        request_id,
        ok,
        address,
        handle,
        reply_address,
        message_id,
        status,
        timeout_ms,
        workers,
        payload,
        error,
    })
}

/// Decode one complete prefixed frame, rejecting missing/extra bytes.
pub fn decode_prefixed_frame(data: &[u8]) -> Result<HubFrame, HHError> {
    if data.len() < 4 {
        return Err(protocol(
            "decode_frame",
            "Truncated Message Hub length header",
        ));
    }
    let length = u32::from_le_bytes(data[..4].try_into().expect("four bytes")) as usize;
    if length == 0 || length > MAX_FRAME_BYTES {
        return Err(protocol(
            "decode_frame",
            "Invalid Message Hub stdio frame length",
        ));
    }
    if data.len() != length + 4 {
        return Err(protocol(
            "decode_frame",
            "Truncated or trailing Message Hub stdio data",
        ));
    }
    decode_frame(&data[4..])
}

/// Async bounded framing; clean EOF is returned only if no header byte was
/// read. A truncated header/body is always a protocol error.
pub async fn read_prefixed_frame<R: AsyncRead + Unpin>(
    source: &mut R,
) -> Result<Option<HubFrame>, HHError> {
    let mut prefix = [0u8; 4];
    match source.read(&mut prefix[..1]).await {
        Ok(0) => return Ok(None),
        Ok(_) => {}
        Err(error) => return Err(system("hub_read_header", error)),
    }
    source
        .read_exact(&mut prefix[1..])
        .await
        .map_err(|error| map_read_error("hub_read_header", error))?;
    let length = u32::from_le_bytes(prefix) as usize;
    if length == 0 || length > MAX_FRAME_BYTES {
        return Err(protocol(
            "hub_read",
            "Invalid Message Hub stdio frame length",
        ));
    }
    let mut body = vec![0; length];
    source
        .read_exact(&mut body)
        .await
        .map_err(|error| map_read_error("hub_read_body", error))?;
    decode_frame(&body).map(Some)
}

fn map_read_error(operation: &str, error: std::io::Error) -> HHError {
    if error.kind() == std::io::ErrorKind::UnexpectedEof {
        protocol(operation, "Truncated Message Hub stdio frame")
    } else {
        system(operation, error)
    }
}

pub async fn write_prefixed_frame<W: AsyncWrite + Unpin>(
    target: &mut W,
    encoded: &[u8],
) -> Result<(), HHError> {
    decode_prefixed_frame(encoded)?;
    target
        .write_all(encoded)
        .await
        .map_err(|error| system("hub_write", error))?;
    target
        .flush()
        .await
        .map_err(|error| system("hub_flush", error))
}

struct PendingCommand {
    operation: HubOperation,
    reply: oneshot::Sender<Result<HubFrame, HHError>>,
}

struct ClientState {
    ready_seen: bool,
    ready: Option<oneshot::Sender<Result<HubFrame, HHError>>>,
    pending: HashMap<u64, PendingCommand>,
    failure: Option<HHError>,
}

impl ClientState {
    fn new(ready: oneshot::Sender<Result<HubFrame, HHError>>) -> Self {
        Self {
            ready_seen: false,
            ready: Some(ready),
            pending: HashMap::new(),
            failure: None,
        }
    }
}

/// Diagnostics are never promoted into Native lifecycle proof. They only
/// explain why the binary Message Hub client process/stdio ceased working.
#[derive(Default)]
struct ProcessDiagnostics {
    stderr_tail: Vec<u8>,
    exit_status: Option<String>,
}

fn process_failure(
    operation: &str,
    message: impl Into<String>,
    executable: &Path,
    args: &[OsString],
    diagnostics: &ProcessDiagnostics,
    cause: Option<HHError>,
) -> HHError {
    let mut failure = HHError::new("message_hub_process", operation, "process_error", message);
    let mut fields = BTreeMap::new();
    fields.insert(
        "path".into(),
        JsonValue::String(executable.to_string_lossy().into_owned()),
    );
    fields.insert(
        "arguments".into(),
        JsonValue::Array(
            args.iter()
                .map(|argument| JsonValue::String(argument.to_string_lossy().into_owned()))
                .collect(),
        ),
    );
    if let Some(status) = &diagnostics.exit_status {
        fields.insert("exit_status".into(), JsonValue::String(status.clone()));
    }
    if !diagnostics.stderr_tail.is_empty() {
        fields.insert(
            "stderr".into(),
            JsonValue::String(String::from_utf8_lossy(&diagnostics.stderr_tail).into_owned()),
        );
    }
    failure.data.push(JsonValue::Object(fields));
    if let Some(cause) = cause {
        failure.causes.push(cause);
    }
    if let Some(native) = last_hh_error_from_stderr(&diagnostics.stderr_tail) {
        failure.causes.push(native);
    }
    failure
}

/// Recognize only a valid six-field error JSON object from the most recent
/// diagnostic line, preserving the OS cause instead of flattening it to text.
fn last_hh_error_from_stderr(stderr: &[u8]) -> Option<HHError> {
    let text = std::str::from_utf8(stderr).ok()?.trim();
    if text.is_empty() {
        return None;
    }
    let parse = |line: &str| {
        serde_json::from_str::<serde_json::Value>(line)
            .ok()
            .and_then(|value| hh_error_from_json(&value, 0))
    };
    parse(text).or_else(|| text.lines().rev().find_map(|line| parse(line.trim())))
}

fn hh_error_from_json(value: &serde_json::Value, depth: usize) -> Option<HHError> {
    if depth > MAX_ERROR_CAUSE_DEPTH {
        return None;
    }
    let fields = value.as_object()?;
    if fields.len() != 6
        || !["source", "operation", "type", "message", "data", "causes"]
            .iter()
            .all(|key| fields.contains_key(*key))
    {
        return None;
    }
    let data = fields.get("data")?.as_array()?;
    let causes = fields.get("causes")?.as_array()?;
    if data.len() > MAX_DIAGNOSTIC_FIELDS || causes.len() > MAX_DIAGNOSTIC_FIELDS {
        return None;
    }
    Some(HHError {
        source: fields.get("source")?.as_str()?.to_owned(),
        operation: fields.get("operation")?.as_str()?.to_owned(),
        r#type: fields.get("type")?.as_str()?.to_owned(),
        message: fields.get("message")?.as_str()?.to_owned(),
        data: data
            .iter()
            .map(|item| json_diagnostic(item, 0))
            .collect::<Option<Vec<_>>>()?,
        causes: causes
            .iter()
            .map(|item| hh_error_from_json(item, depth + 1))
            .collect::<Option<Vec<_>>>()?,
    })
}

fn json_diagnostic(value: &serde_json::Value, depth: usize) -> Option<JsonValue> {
    if depth > MAX_DIAGNOSTIC_DEPTH {
        return None;
    }
    match value {
        serde_json::Value::Null => Some(JsonValue::Null),
        serde_json::Value::Bool(value) => Some(JsonValue::Bool(*value)),
        serde_json::Value::String(value) => Some(JsonValue::String(value.clone())),
        serde_json::Value::Number(value) => {
            Some(JsonValue::Number(JsonNumber::parse(&value.to_string())?))
        }
        serde_json::Value::Array(items) if items.len() <= MAX_DIAGNOSTIC_FIELDS => {
            Some(JsonValue::Array(
                items
                    .iter()
                    .map(|item| json_diagnostic(item, depth + 1))
                    .collect::<Option<Vec<_>>>()?,
            ))
        }
        serde_json::Value::Object(fields) if fields.len() <= MAX_DIAGNOSTIC_FIELDS => {
            Some(JsonValue::Object(
                fields
                    .iter()
                    .map(|(key, item)| Some((key.to_owned(), json_diagnostic(item, depth + 1)?)))
                    .collect::<Option<BTreeMap<_, _>>>()?,
            ))
        }
        _ => None,
    }
}

fn fail_all(state: &Arc<Mutex<ClientState>>, error: HHError) {
    let mut state = state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if state.failure.is_some() {
        return;
    }
    state.failure = Some(error.clone());
    if let Some(ready) = state.ready.take() {
        let _ = ready.send(Err(error.clone()));
    }
    for (_, pending) in state.pending.drain() {
        let _ = pending.reply.send(Err(error.clone()));
    }
}

fn validate_dispatch_frame(state: &mut ClientState, frame: HubFrame) -> Result<(), HHError> {
    if frame.kind == FrameKind::Ready {
        if state.ready_seen || frame.request_id != 0 || frame.operation != HubOperation::None {
            return Err(protocol(
                "hub_read",
                "Duplicate or invalid Message Hub startup ready frame",
            ));
        }
        state.ready_seen = true;
        if !frame.ok {
            return Err(frame.error.unwrap_or_else(|| {
                protocol("hub_startup", "Message Hub failed startup without error")
            }));
        }
        if let Some(ready) = state.ready.take() {
            let _ = ready.send(Ok(frame));
        }
        return Ok(());
    }
    if !state.ready_seen {
        return Err(protocol(
            "hub_read",
            "Message Hub reply arrived before ready",
        ));
    }
    if frame.request_id == 0 {
        return Err(protocol(
            "hub_read",
            "Unexpected Message Hub zero request_id",
        ));
    }
    let pending = state
        .pending
        .get(&frame.request_id)
        .ok_or_else(|| protocol("hub_read", "Unexpected or duplicate Message Hub request_id"))?;
    match frame.kind {
        FrameKind::Result if frame.operation == pending.operation => {}
        FrameKind::Data | FrameKind::Receipt
            if pending.operation == HubOperation::Receive
                && frame.operation == HubOperation::None
                && frame.ok
                && frame.error.is_none() =>
        {
            if frame.kind == FrameKind::Receipt
                && (frame.message_id.is_empty()
                    || !matches!(
                        frame.status.as_str(),
                        "accepted" | "delivered" | "failed" | "unconfirmed"
                    ))
            {
                return Err(protocol(
                    "hub_receive",
                    "Invalid Message Hub delivery receipt",
                ));
            }
        }
        _ => {
            return Err(protocol(
                "hub_read",
                "Mismatched Message Hub reply kind or operation",
            ))
        }
    }
    if frame.kind == FrameKind::Result && frame.ok {
        if matches!(pending.operation, HubOperation::RegisterAddress) && frame.handle.is_empty() {
            return Err(protocol(
                "hub_register",
                "Message Hub returned an empty handle",
            ));
        }
        if matches!(pending.operation, HubOperation::Send) && frame.message_id.is_empty() {
            return Err(protocol(
                "hub_send",
                "Message Hub returned an empty message_id",
            ));
        }
    }
    let pending = state
        .pending
        .remove(&frame.request_id)
        .expect("validated pending command");
    let reply = if frame.ok {
        Ok(frame)
    } else {
        Err(frame.error.expect("failed frame validated by decode_frame"))
    };
    let _ = pending.reply.send(reply);
    Ok(())
}

async fn stdout_loop<R: AsyncRead + Unpin>(
    mut stdout: R,
    state: &Arc<Mutex<ClientState>>,
) -> Result<(), HHError> {
    loop {
        let frame = read_prefixed_frame(&mut stdout).await?;
        let Some(frame) = frame else {
            return Err(protocol("hub_read", "Message Hub child stdout reached EOF"));
        };
        let mut guard = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.failure.is_some() {
            return Ok(());
        }
        validate_dispatch_frame(&mut guard, frame)?;
    }
}

async fn stderr_loop<R: AsyncRead + Unpin>(
    mut stderr: R,
    diagnostics: Arc<Mutex<ProcessDiagnostics>>,
) {
    let mut chunk = [0u8; 4096];
    loop {
        match stderr.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(size) => {
                let mut guard = diagnostics
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.stderr_tail.extend_from_slice(&chunk[..size]);
                if guard.stderr_tail.len() > MAX_STDERR_BYTES {
                    let extra = guard.stderr_tail.len() - MAX_STDERR_BYTES;
                    guard.stderr_tail.drain(..extra);
                }
            }
        }
    }
}

/// An owned child Message Hub CLI instance (client or server); only the
/// client receives command frames. Ready confirms its own Hub process is
/// initialized. A delivered receipt confirms Message Hub transport delivery,
/// not a native Session termination, tool completion or Send seal.
///
/// The child is killed on explicit stop/drop. Pending requests all reject on
/// stdout truncation, invalid correlation, unexpected EOF or process exit.
pub struct NativeHubProcess {
    executable: PathBuf,
    stdin: AsyncMutex<ChildStdin>,
    state: Arc<Mutex<ClientState>>,
    next_request_id: AtomicU64,
    stop_signal: Mutex<Option<oneshot::Sender<()>>>,
}

impl NativeHubProcess {
    /// Launch a real child with binary pipes, bounded stderr capture and
    /// startup deadline. Each child has its own ready and pending map.
    pub async fn spawn_ready(
        executable: &Path,
        args: &[OsString],
        ready_timeout: Duration,
    ) -> Result<Self, HHError> {
        let mut command = Command::new(executable);
        command.args(args);
        command
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command
            .spawn()
            .map_err(|error| system("hub_spawn_child", error))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| protocol("hub_spawn_child", "Missing Message Hub child stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| protocol("hub_spawn_child", "Missing Message Hub child stdout"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| protocol("hub_spawn_child", "Missing Message Hub child stderr"))?;
        let (ready_sender, ready_receiver) = oneshot::channel();
        let state = Arc::new(Mutex::new(ClientState::new(ready_sender)));
        let diagnostics = Arc::new(Mutex::new(ProcessDiagnostics::default()));
        let (stop_sender, stop_receiver) = oneshot::channel();

        let stderr_capture = Arc::clone(&diagnostics);
        tokio::spawn(async move {
            stderr_loop(stderr, stderr_capture).await;
        });

        let stdout_state = Arc::clone(&state);
        let stdout_path = executable.to_path_buf();
        let stdout_args = args.to_vec();
        let stdout_diagnostics = Arc::clone(&diagnostics);
        tokio::spawn(async move {
            let result = stdout_loop(stdout, &stdout_state).await;
            if let Err(cause) = result {
                tokio::task::yield_now().await;
                let snapshot = stdout_diagnostics
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let failure = process_failure(
                    "hub_read",
                    "Message Hub child stdout failed or closed",
                    &stdout_path,
                    &stdout_args,
                    &snapshot,
                    Some(cause),
                );
                drop(snapshot);
                fail_all(&stdout_state, failure);
            }
        });

        let child_state = Arc::clone(&state);
        let child_path = executable.to_path_buf();
        let child_args = args.to_vec();
        let child_diagnostics = Arc::clone(&diagnostics);
        tokio::spawn(async move {
            let mut stop_receiver = stop_receiver;
            let wait_result = tokio::select! {
                result = child.wait() => result,
                _ = &mut stop_receiver => {
                    let _ = child.start_kill();
                    child.wait().await
                }
            };
            {
                let mut status = child_diagnostics
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                status.exit_status = Some(match &wait_result {
                    Ok(code) => format!("{code}"),
                    Err(error) => format!("wait_error: {error}"),
                });
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
            let snapshot = child_diagnostics
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let error = process_failure(
                "message_hub_process",
                "Message Hub executable exited",
                &child_path,
                &child_args,
                &snapshot,
                wait_result.err().map(|e| system("hub_wait_child", e)),
            );
            drop(snapshot);
            fail_all(&child_state, error);
        });

        let process = Self {
            executable: executable.to_path_buf(),
            stdin: AsyncMutex::new(stdin),
            state,
            next_request_id: AtomicU64::new(1),
            stop_signal: Mutex::new(Some(stop_sender)),
        };
        match tokio::time::timeout(ready_timeout, ready_receiver).await {
            Ok(Ok(Ok(_frame))) => Ok(process),
            Ok(Ok(Err(error))) => {
                process.stop();
                Err(error)
            }
            Ok(Err(_)) => {
                process.stop();
                Err(protocol(
                    "hub_startup",
                    "Message Hub child closed before ready",
                ))
            }
            Err(_) => {
                process.stop();
                Err(HHError::new(
                    "message_hub_process",
                    "hub_startup",
                    "timeout",
                    "Message Hub child startup deadline exceeded",
                ))
            }
        }
    }

    pub fn executable(&self) -> &Path {
        &self.executable
    }

    pub fn terminal_error(&self) -> Option<HHError> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .failure
            .clone()
    }

    /// Issue one correlated command. The native CLI may complete receive out
    /// of order; the request_id map isolates concurrent replies.
    pub async fn command(
        &self,
        operation: HubOperation,
        fields: CommandFields,
    ) -> Result<HubFrame, HHError> {
        if !operation.cli_command() {
            return Err(field_failure(
                "hub_command",
                "Unsupported Message Hub CLI operation",
            ));
        }
        let id = self
            .next_request_id
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
                (current > 0 && current < u64::MAX).then_some(current + 1)
            })
            .map_err(|_| field_failure("hub_command", "Message Hub request IDs exhausted"))?;
        let bytes = encode_command(id, operation, &fields)?;
        let (tx, rx) = oneshot::channel();
        {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(error) = &state.failure {
                return Err(error.clone());
            }
            if !state.ready_seen {
                return Err(protocol("hub_command", "Message Hub is not ready"));
            }
            if state.pending.len() >= MAX_PENDING_COMMANDS {
                return Err(field_failure(
                    "hub_command",
                    "Too many pending Message Hub commands",
                ));
            }
            if state
                .pending
                .insert(
                    id,
                    PendingCommand {
                        operation,
                        reply: tx,
                    },
                )
                .is_some()
            {
                return Err(protocol(
                    "hub_command",
                    "Duplicate Message Hub request identity",
                ));
            }
        }
        let mut pending_guard = PendingGuard {
            state: Arc::clone(&self.state),
            request_id: id,
        };
        {
            let mut stdin = self.stdin.lock().await;
            let write_result = async {
                stdin.write_all(&bytes).await?;
                stdin.flush().await
            }
            .await;
            if let Err(error) = write_result {
                let error = system("hub_command_write", error);
                fail_all(&self.state, error.clone());
                return Err(error);
            }
        }
        let outcome = rx
            .await
            .map_err(|_| protocol("hub_command", "Message Hub reply channel dropped"))?;
        pending_guard.request_id = 0;
        outcome
    }

    /// Stops only the owned Message Hub CLI child. This is a transport action;
    /// it never proves Native Session closure or Send completion.
    pub fn stop(&self) {
        fail_all(
            &self.state,
            HHError::new(
                "message_hub_process",
                "hub_stop",
                "closed",
                "Message Hub transport explicitly stopped",
            ),
        );
        let sender = self
            .stop_signal
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(sender) = sender {
            let _ = sender.send(());
        }
    }
}

impl Drop for NativeHubProcess {
    fn drop(&mut self) {
        self.stop();
    }
}

/// A cancelled command future cannot leak its pending slot or silently adopt
/// another caller's response.
struct PendingGuard {
    state: Arc<Mutex<ClientState>>,
    request_id: u64,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        if self.request_id != 0 {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.pending.remove(&self.request_id);
        }
    }
}

pub async fn spawn_hub_cli(
    executable: &Path,
    arguments: &[impl AsRef<OsStr>],
) -> Result<NativeHubProcess, HHError> {
    let arguments: Vec<OsString> = arguments
        .iter()
        .map(|argument| argument.as_ref().to_os_string())
        .collect();
    NativeHubProcess::spawn_ready(executable, &arguments, DEFAULT_READY_TIMEOUT).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_frame(frame: &HubFrame) -> Vec<u8> {
        assert!(frame.error.is_none());
        let mut out = Writer::new();
        out.u8(1);
        out.u8(frame.kind as u8);
        out.u8(frame.operation as u8);
        out.u8(u8::from(frame.ok));
        out.u64(frame.request_id);
        out.string(&frame.address).unwrap();
        out.string(&frame.handle).unwrap();
        out.string(&frame.reply_address).unwrap();
        out.string(&frame.message_id).unwrap();
        out.string(&frame.status).unwrap();
        out.i64(frame.timeout_ms);
        out.u32(frame.workers);
        out.blob(&frame.payload).unwrap();
        out.u8(0);
        out.finish().unwrap()
    }

    #[test]
    fn little_endian_utf8_cbor_opaque_and_exact_frame_shape() {
        let encoded = encode_command(
            0x0102_0304_0506_0708,
            HubOperation::Send,
            &CommandFields {
                address: "session.🦀.commands".into(),
                reply_address: "session.🦀.events".into(),
                payload: vec![0, 255, 128, 1, 2, 3],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(encoded[4], 1);
        assert_eq!(encoded[5], FrameKind::Command as u8);
        assert_eq!(encoded[6], HubOperation::Send as u8);
        assert_eq!(&encoded[8..16], &[8, 7, 6, 5, 4, 3, 2, 1]);
        assert_eq!(
            u32::from_le_bytes(encoded[..4].try_into().unwrap()) as usize,
            encoded.len() - 4
        );
        let decoded = decode_prefixed_frame(&encoded).unwrap();
        assert_eq!(decoded.address, "session.🦀.commands");
        assert_eq!(decoded.reply_address, "session.🦀.events");
        assert_eq!(decoded.payload, vec![0, 255, 128, 1, 2, 3]);
        assert_eq!(decoded.timeout_ms, -1);
        assert_eq!(decoded.request_id, 0x0102_0304_0506_0708);
        assert_eq!(decoded.operation, HubOperation::Send);
        assert!(encode_command(0, HubOperation::Send, &CommandFields::default()).is_err());
        assert!(encode_command(1, HubOperation::Ack, &CommandFields::default()).is_err());
        assert!(encode_command(
            1,
            HubOperation::Send,
            &CommandFields {
                address: "a".into(),
                payload: vec![0; MAX_FRAME_BYTES],
                ..Default::default()
            }
        )
        .is_err());
    }

    #[test]
    fn corrupted_version_flags_length_and_trailing_bytes_are_rejected() {
        let good = fixture_frame(&HubFrame::blank(FrameKind::Ready, HubOperation::None, 0));
        assert_eq!(decode_prefixed_frame(&good).unwrap().kind, FrameKind::Ready);
        for offset in [4usize, 5, 6, 7] {
            let mut bad = good.clone();
            bad[offset] = 99;
            assert!(
                decode_prefixed_frame(&bad).is_err(),
                "corrupt offset: {offset}"
            );
        }
        let mut bad = good.clone();
        bad.extend_from_slice(&[0]);
        assert!(decode_prefixed_frame(&bad).is_err());
        let mut truncated = good.clone();
        truncated.pop();
        assert!(decode_prefixed_frame(&truncated).is_err());
        let invalid_length = (MAX_FRAME_BYTES as u32 + 1).to_le_bytes();
        assert!(decode_prefixed_frame(&invalid_length).is_err());
        assert!(decode_frame(&vec![0; MAX_FRAME_BYTES + 1]).is_err());
    }

    #[test]
    fn decodes_full_nested_hh_error_with_binary_and_large_integer_diagnostics() {
        let mut w = Writer::new();
        w.u8(1);
        w.u8(FrameKind::Result as u8);
        w.u8(HubOperation::Send as u8);
        w.u8(0);
        w.u64(19);
        for _ in 0..5 {
            w.string("").unwrap();
        }
        w.i64(-1);
        w.u32(0);
        w.blob(&[]).unwrap();
        w.u8(1);
        for part in [
            "message_hub",
            "send",
            "dependency_error",
            "transport failed",
        ] {
            w.string(part).unwrap();
        }
        w.u32(2);
        w.u8(5); // bytes diagnostic
        w.blob(&[0, 255, 0x80]).unwrap();
        w.u8(2); // int64 diagnostic
        w.i64(i64::MAX);
        w.u32(1); // nested cause
        for part in ["win32", "WriteFile", "system_error", "Access denied"] {
            w.string(part).unwrap();
        }
        w.u32(1);
        w.u8(7); // object diagnostic
        w.u32(2);
        w.string("api").unwrap();
        w.u8(1);
        w.string("WriteFile").unwrap();
        w.string("code").unwrap();
        w.u8(2);
        w.i64(5);
        w.u32(0);
        let encoded = w.finish().unwrap();
        let frame = decode_prefixed_frame(&encoded).unwrap();
        assert!(!frame.ok);
        let error = frame.error.unwrap();
        assert_eq!(error.r#type, "dependency_error");
        assert_eq!(error.causes[0].source, "win32");
        assert_eq!(error.causes[0].operation, "WriteFile");
        match &error.causes[0].data[0] {
            JsonValue::Object(fields) => {
                assert_eq!(
                    fields.get("api"),
                    Some(&JsonValue::String("WriteFile".into()))
                );
                assert_eq!(fields.get("code"), Some(&JsonValue::integer(5)));
            }
            unexpected => panic!("expected native diagnostic object: {unexpected:?}"),
        }
        assert!(error.to_json().contains("9223372036854775807"));
        assert!(error.to_json().contains("AP+A"));
    }

    #[tokio::test]
    async fn stdio_stream_reader_bounds_truncation_and_distinguishes_clean_eof() {
        let (mut writer, mut reader) = tokio::io::duplex(1024);
        writer.write_all(&[7, 0]).await.unwrap();
        drop(writer);
        assert_eq!(
            read_prefixed_frame(&mut reader).await.unwrap_err().r#type,
            "protocol_error"
        );
        let (mut writer, mut reader) = tokio::io::duplex(1024);
        writer.write_all(&[9, 0, 0, 0, 1, 2, 3]).await.unwrap();
        drop(writer);
        assert_eq!(
            read_prefixed_frame(&mut reader).await.unwrap_err().r#type,
            "protocol_error"
        );
        let (mut writer, mut reader) = tokio::io::duplex(1024);
        writer
            .write_all(&((MAX_FRAME_BYTES as u32) + 1).to_le_bytes())
            .await
            .unwrap();
        drop(writer);
        assert_eq!(
            read_prefixed_frame(&mut reader).await.unwrap_err().r#type,
            "protocol_error"
        );
        let (writer, mut reader) = tokio::io::duplex(1024);
        drop(writer);
        assert!(read_prefixed_frame(&mut reader).await.unwrap().is_none());
    }

    #[test]
    fn duplicate_id_unmatched_kind_and_second_ready_fail_closed() {
        let (ready_tx, _ready_rx) = oneshot::channel();
        let mut state = ClientState::new(ready_tx);
        validate_dispatch_frame(
            &mut state,
            HubFrame::blank(FrameKind::Ready, HubOperation::None, 0),
        )
        .unwrap();
        assert!(validate_dispatch_frame(
            &mut state,
            HubFrame::blank(FrameKind::Ready, HubOperation::None, 0)
        )
        .is_err());
        let (reply_tx, reply_rx) = oneshot::channel();
        state.pending.insert(
            11,
            PendingCommand {
                operation: HubOperation::Receive,
                reply: reply_tx,
            },
        );
        let mut data = HubFrame::blank(FrameKind::Data, HubOperation::None, 11);
        data.payload = vec![0x80, 0x00, 0xff];
        validate_dispatch_frame(&mut state, data).unwrap();
        assert_eq!(
            reply_rx.blocking_recv().unwrap().unwrap().payload,
            vec![0x80, 0x00, 0xff]
        );
        assert!(validate_dispatch_frame(
            &mut state,
            HubFrame::blank(FrameKind::Data, HubOperation::None, 11)
        )
        .is_err());
        assert!(validate_dispatch_frame(
            &mut state,
            HubFrame::blank(FrameKind::Result, HubOperation::Send, 12)
        )
        .is_err());
    }

    // This is a real OS child using stdin/stdout pipes. The tiny Node peer
    // implements the native wire envelope, but emits NO Session/Send closure
    // proof; verifying transport framing cannot authorize a Native EOF.
    const CHILD_JS: &str = r#"
const mode = process.argv[1] || 'normal';
function blob(bytes) {
  const b = Buffer.from(bytes);
  const len = Buffer.alloc(4); len.writeUInt32LE(b.length);
  return Buffer.concat([len, b]);
}
function text(s) { return blob(Buffer.from(s, 'utf8')); }
function frame(kind, op, id, opt = {}) {
  const header = Buffer.alloc(12);
  header[0] = 1; header[1] = kind; header[2] = op; header[3] = 1;
  header.writeBigUInt64LE(id, 4);
  const limits = Buffer.alloc(12); limits.writeBigInt64LE(-1n, 0);
  const body = Buffer.concat([
    header, text(opt.address || ''), text(opt.handle || ''),
    text(''), text(opt.message_id || ''), text(opt.status || ''),
    limits, blob(opt.payload || Buffer.alloc(0)), Buffer.from([0])
  ]);
  return blob(body);
}
if (mode === 'invalid_length') {
  const prefix = Buffer.alloc(4); prefix.writeUInt32LE(16*1024*1024 + 1);
  process.stdout.write(prefix);
  process.stdout.end();
} else {
  process.stdout.write(frame(5, 0, 0n));
}
let buffered = Buffer.alloc(0);
process.stdin.on('data', incoming => {
  buffered = Buffer.concat([buffered, incoming]);
  while (buffered.length >= 4) {
    const size = buffered.readUInt32LE(0);
    if (size <= 0 || size > 16*1024*1024) process.exit(4);
    if (buffered.length < size + 4) break;
    const body = buffered.subarray(4, 4 + size);
    buffered = buffered.subarray(4 + size);
    const op = body[2], id = body.readBigUInt64LE(4);
    if (mode === 'eof') return process.stdout.end(() => process.exit(0));
    if (mode === 'truncated') {
      return process.stdout.write(Buffer.from([9,0,0,0,1]), () => process.exit(0));
    }
    let response;
    if (op === 1) response = frame(2, op, id, {handle:'real-child-handle'});
    else if (op === 2) response = frame(2, op, id, {message_id:'real-child-message'});
    else if (op === 5) response = frame(3, 0, id, {payload:Buffer.from([0,255,128,42])});
    else response = frame(2, op, id);
    if (mode === 'wrong_id') {
      response = frame(2, op, id + 1n, {handle:'wrong-id'});
    }
    process.stdout.write(response);
    if (mode === 'duplicate') process.stdout.write(response);
    if (op === 6) process.stdout.end(() => process.exit(0));
  }
});
"#;

    fn node_present() -> bool {
        std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_ok_and(|result| result.status.success())
    }

    async fn spawn_node(mode: &str) -> NativeHubProcess {
        NativeHubProcess::spawn_ready(
            Path::new("node"),
            &[
                OsString::from("-e"),
                OsString::from(CHILD_JS),
                OsString::from(mode),
            ],
            Duration::from_secs(6),
        )
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn real_child_stdio_ready_register_send_receive_and_close() {
        if !node_present() {
            eprintln!("node unavailable: skipping real OS child smoke");
            return;
        }
        let child = spawn_node("normal").await;
        let register = child
            .command(
                HubOperation::RegisterAddress,
                CommandFields {
                    address: "session.owner.events".into(),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(register.kind, FrameKind::Result);
        assert_eq!(register.handle, "real-child-handle");
        assert_eq!(register.request_id, 1);
        let sent = child
            .command(
                HubOperation::Send,
                CommandFields {
                    address: "session.owner.commands".into(),
                    payload: vec![0, 255, 7],
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(sent.message_id, "real-child-message");
        assert_eq!(sent.request_id, 2);
        let event = child
            .command(
                HubOperation::Receive,
                CommandFields {
                    handle: register.handle,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(event.kind, FrameKind::Data);
        assert_eq!(event.operation, HubOperation::None);
        assert_eq!(event.payload, vec![0, 255, 128, 42]);
        assert_eq!(event.request_id, 3);
        child.stop();
        assert!(child.terminal_error().is_some());
    }

    #[tokio::test]
    async fn real_child_duplicate_wrong_id_truncation_and_eof_reject_pending() {
        if !node_present() {
            eprintln!("node unavailable: skipping real OS child failure smoke");
            return;
        }
        for mode in ["duplicate", "wrong_id", "truncated", "eof"] {
            let child = spawn_node(mode).await;
            let outcome = tokio::time::timeout(
                Duration::from_secs(4),
                child.command(
                    HubOperation::RegisterAddress,
                    CommandFields {
                        address: "session.owner.events".into(),
                        ..Default::default()
                    },
                ),
            )
            .await
            .expect("pending child I/O must terminate");
            if mode == "duplicate" {
                // First reply may win the race; the duplicated identity must
                // still poison the transport and block all later commands.
                assert!(outcome.is_ok());
                for _ in 0..100 {
                    if child.terminal_error().is_some() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                assert!(
                    child.terminal_error().is_some(),
                    "duplicate response must fail closed"
                );
            } else {
                assert!(outcome.is_err(), "{mode} should reject a pending request");
            }
            child.stop();
        }
    }

    #[tokio::test]
    async fn real_child_invalid_startup_length_fails_before_any_command() {
        if !node_present() {
            return;
        }
        let result = NativeHubProcess::spawn_ready(
            Path::new("node"),
            &[
                OsString::from("-e"),
                OsString::from(CHILD_JS),
                OsString::from("invalid_length"),
            ],
            Duration::from_secs(6),
        )
        .await;
        assert!(result.is_err());
    }
}
