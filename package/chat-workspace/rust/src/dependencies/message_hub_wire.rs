//! Chat-local implementation of the Native Message Hub binary frame contract.
//! Raw strings, binary diagnostics, full-width integers and IEEE bits are kept
//! losslessly in the codec. JSON conversion occurs only at the error boundary.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::WireValue as W,
};
use std::collections::BTreeMap;
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
type R<T> = Result<T, WireHhError>;
fn fault(op: &str, kind: &str, msg: &str) -> WireHhError {
    HhError::new("message_hub", op, kind, msg).into()
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameKind {
    Command = 1,
    Result = 2,
    Data = 3,
    Receipt = 4,
    Ready = 5,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Operation {
    None = 0,
    Register = 1,
    Send = 2,
    Unregister = 3,
    Ack = 4,
    Receive = 5,
    Close = 6,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HubValue {
    Null,
    Text(Vec<u8>),
    Integer(i64),
    Boolean(bool),
    FloatBits(u64),
    Blob(Vec<u8>),
    Array(Vec<Self>),
    Object(BTreeMap<Vec<u8>, Self>),
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HubError {
    pub source: Vec<u8>,
    pub operation: Vec<u8>,
    pub kind: Vec<u8>,
    pub message: Vec<u8>,
    pub data: Vec<HubValue>,
    pub causes: Vec<Self>,
}
fn lossy(x: &[u8]) -> String {
    String::from_utf8_lossy(x).into_owned()
}
impl HubValue {
    pub fn to_json_wire(&self) -> W {
        match self {
            Self::Null => W::Null,
            Self::Text(v) => W::String(lossy(v).into()),
            Self::Integer(v) if v.unsigned_abs() > 9_007_199_254_740_991 => {
                W::String(v.to_string().into())
            }
            Self::Integer(v) => serde_json::json!(v).into(),
            Self::Boolean(v) => W::Bool(*v),
            Self::FloatBits(v) => serde_json::json!(f64::from_bits(*v)).into(),
            Self::Blob(v) => serde_json::json!({"type":"Buffer","data":v}).into(),
            Self::Array(v) => W::Array(v.iter().map(Self::to_json_wire).collect()),
            Self::Object(v) => W::Object(
                v.iter()
                    .map(|(k, v)| (lossy(k).into(), v.to_json_wire()))
                    .collect(),
            ),
        }
    }
}
impl HubError {
    pub fn to_wire(&self) -> WireHhError {
        WireHhError {
            source: lossy(&self.source).into(),
            operation: lossy(&self.operation).into(),
            kind: lossy(&self.kind).into(),
            message: lossy(&self.message).into(),
            data: self.data.iter().map(HubValue::to_json_wire).collect(),
            causes: self.causes.iter().map(Self::to_wire).collect(),
        }
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HubFrame {
    pub kind: FrameKind,
    pub operation: Operation,
    pub request_id: u64,
    pub ok: bool,
    pub address: Vec<u8>,
    pub handle: Vec<u8>,
    pub reply_address: Vec<u8>,
    pub message_id: Vec<u8>,
    pub status: Vec<u8>,
    pub timeout_ms: i64,
    pub workers: u32,
    pub payload: Vec<u8>,
    pub error: Option<HubError>,
}
impl HubFrame {
    pub fn command(operation: Operation, request_id: u64) -> Self {
        Self {
            kind: FrameKind::Command,
            operation,
            request_id,
            ok: true,
            address: vec![],
            handle: vec![],
            reply_address: vec![],
            message_id: vec![],
            status: vec![],
            timeout_ms: -1,
            workers: 0,
            payload: vec![],
            error: None,
        }
    }
}
struct Writer {
    bytes: Vec<u8>,
    overflow: bool,
}
impl Writer {
    fn append(&mut self, v: &[u8]) -> R<()> {
        // Native validates all fields before checking the aggregate size.
        // Keep that error precedence without allocating an oversized frame.
        if self.overflow || v.len() > MAX_FRAME_BYTES - self.bytes.len() {
            self.overflow = true;
        } else {
            self.bytes.extend_from_slice(v);
        }
        Ok(())
    }
    fn byte(&mut self, v: u8) -> R<()> {
        self.append(&[v])
    }
    fn u32(&mut self, v: u32) -> R<()> {
        self.append(&v.to_le_bytes())
    }
    fn u64(&mut self, v: u64) -> R<()> {
        self.append(&v.to_le_bytes())
    }
    fn chunk(&mut self, v: &[u8], msg: &str) -> R<()> {
        if v.len() > MAX_FRAME_BYTES {
            return Err(fault("encode_frame", "protocol_error", msg));
        }
        self.u32(v.len() as u32)?;
        self.append(v)
    }
    fn text(&mut self, v: &[u8]) -> R<()> {
        self.chunk(v, "Text too large")
    }
    fn blob(&mut self, v: &[u8]) -> R<()> {
        self.chunk(v, "Payload too large")
    }
    fn count(&mut self, n: usize, msg: &str) -> R<()> {
        if n > 4096 {
            return Err(fault("encode_frame", "protocol_error", msg));
        }
        self.u32(n as u32)
    }
    fn value(&mut self, v: &HubValue, d: usize) -> R<()> {
        if d > 32 {
            return Err(fault(
                "encode_frame",
                "protocol_error",
                "Error data nesting exceeds limit",
            ));
        }
        match v {
            HubValue::Null => self.byte(0),
            HubValue::Text(v) => {
                self.byte(1)?;
                self.text(v)
            }
            HubValue::Integer(v) => {
                self.byte(2)?;
                self.u64(*v as u64)
            }
            HubValue::Boolean(v) => {
                self.byte(3)?;
                self.byte(u8::from(*v))
            }
            HubValue::FloatBits(v) => {
                self.byte(4)?;
                self.u64(*v)
            }
            HubValue::Blob(v) => {
                self.byte(5)?;
                self.blob(v)
            }
            HubValue::Array(v) => {
                self.byte(6)?;
                self.count(v.len(), "Error array exceeds limit")?;
                for v in v {
                    self.value(v, d + 1)?;
                }
                Ok(())
            }
            HubValue::Object(v) => {
                self.byte(7)?;
                self.count(v.len(), "Error object exceeds limit")?;
                for (k, v) in v {
                    self.text(k)?;
                    self.value(v, d + 1)?;
                }
                Ok(())
            }
        }
    }
    fn error(&mut self, e: &HubError, d: usize) -> R<()> {
        if d > 16 {
            return Err(fault(
                "encode_frame",
                "protocol_error",
                "Error cause nesting exceeds limit",
            ));
        }
        for s in [&e.source, &e.operation, &e.kind, &e.message] {
            self.text(s)?;
        }
        if e.data.len() > 4096 || e.causes.len() > 4096 {
            return Err(fault(
                "encode_frame",
                "protocol_error",
                "Too many error diagnostics or causes",
            ));
        }
        self.u32(e.data.len() as u32)?;
        for v in &e.data {
            self.value(v, 0)?;
        }
        self.u32(e.causes.len() as u32)?;
        for c in &e.causes {
            self.error(c, d + 1)?;
        }
        Ok(())
    }
}
fn decode_fault(msg: &str) -> WireHhError {
    fault("decode_frame", "protocol_error", msg)
}
struct Reader<'a> {
    body: &'a [u8],
    pos: usize,
}
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize, msg: &str) -> R<&'a [u8]> {
        if n > self.body.len() - self.pos {
            return Err(decode_fault(msg));
        }
        let p = self.pos;
        self.pos += n;
        Ok(&self.body[p..self.pos])
    }
    fn byte(&mut self) -> R<u8> {
        Ok(self.take(1, "Truncated binary frame")?[0])
    }
    fn u32(&mut self) -> R<u32> {
        Ok(u32::from_le_bytes(
            self.take(4, "Truncated binary frame")?.try_into().unwrap(),
        ))
    }
    fn u64(&mut self) -> R<u64> {
        Ok(u64::from_le_bytes(
            self.take(8, "Truncated binary frame")?.try_into().unwrap(),
        ))
    }
    fn chunk(&mut self) -> R<Vec<u8>> {
        let n = self.u32()? as usize;
        Ok(self.take(n, "Truncated binary field")?.to_vec())
    }
    fn flag(&mut self, msg: &str) -> R<bool> {
        match self.byte()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(decode_fault(msg)),
        }
    }
    fn count(&mut self, msg: &str) -> R<usize> {
        let n = self.u32()? as usize;
        if n > 4096 {
            return Err(decode_fault(msg));
        }
        Ok(n)
    }
    fn value(&mut self, d: usize) -> R<HubValue> {
        if d > 32 {
            return Err(decode_fault("Error data nesting exceeds limit"));
        }
        Ok(match self.byte()? {
            0 => HubValue::Null,
            1 => HubValue::Text(self.chunk()?),
            2 => HubValue::Integer(self.u64()? as i64),
            3 => HubValue::Boolean(self.flag("Invalid error boolean")?),
            4 => HubValue::FloatBits(self.u64()?),
            5 => HubValue::Blob(self.chunk()?),
            6 => {
                let n = self.count("Error array exceeds limit")?;
                let mut a = Vec::with_capacity(n);
                for _ in 0..n {
                    a.push(self.value(d + 1)?);
                }
                HubValue::Array(a)
            }
            7 => {
                let n = self.count("Error object exceeds limit")?;
                let mut a = BTreeMap::new();
                for _ in 0..n {
                    let k = self.chunk()?;
                    let v = self.value(d + 1)?;
                    a.entry(k).or_insert(v);
                }
                HubValue::Object(a)
            }
            _ => return Err(decode_fault("Unknown error data type")),
        })
    }
    fn error(&mut self, d: usize) -> R<HubError> {
        if d > 16 {
            return Err(decode_fault("Error cause nesting exceeds limit"));
        }
        let source = self.chunk()?;
        let operation = self.chunk()?;
        let kind = self.chunk()?;
        let message = self.chunk()?;
        let n = self.count("Too many error diagnostics")?;
        let mut data = Vec::with_capacity(n);
        for _ in 0..n {
            data.push(self.value(0)?);
        }
        let n = self.count("Too many error causes")?;
        let mut causes = Vec::with_capacity(n);
        for _ in 0..n {
            causes.push(self.error(d + 1)?);
        }
        Ok(HubError {
            source,
            operation,
            kind,
            message,
            data,
            causes,
        })
    }
}
pub fn encode_body(frame: &HubFrame) -> R<Vec<u8>> {
    let mut w = Writer {
        bytes: Vec::new(),
        overflow: false,
    };
    w.append(&[
        1,
        frame.kind as u8,
        frame.operation as u8,
        u8::from(frame.ok),
    ])?;
    w.u64(frame.request_id)?;
    for s in [
        &frame.address,
        &frame.handle,
        &frame.reply_address,
        &frame.message_id,
        &frame.status,
    ] {
        w.text(s)?;
    }
    w.u64(frame.timeout_ms as u64)?;
    w.u32(frame.workers)?;
    w.blob(&frame.payload)?;
    w.byte(u8::from(frame.error.is_some()))?;
    if let Some(e) = &frame.error {
        w.error(e, 0)?;
    }
    if w.overflow {
        return Err(fault(
            "encode_frame",
            "invalid_argument",
            "Binary frame exceeds 16 MiB",
        ));
    }
    Ok(w.bytes)
}
pub fn encode_frame(frame: &HubFrame) -> R<Vec<u8>> {
    let body = encode_body(frame)?;
    let mut result = Vec::with_capacity(body.len() + 4);
    result.extend_from_slice(&(body.len() as u32).to_le_bytes());
    result.extend_from_slice(&body);
    Ok(result)
}
pub fn decode_body(body: &[u8]) -> R<HubFrame> {
    if body.len() > MAX_FRAME_BYTES {
        return Err(decode_fault("Binary frame exceeds 16 MiB"));
    }
    let mut r = Reader { body, pos: 0 };
    if r.byte()? != 1 {
        return Err(decode_fault("Unsupported wire version"));
    }
    let raw_kind = r.byte()?;
    let raw_operation = r.byte()?;
    let kind = match raw_kind {
        1 => FrameKind::Command,
        2 => FrameKind::Result,
        3 => FrameKind::Data,
        4 => FrameKind::Receipt,
        5 => FrameKind::Ready,
        _ => return Err(decode_fault("Unknown frame kind or operation")),
    };
    let operation = match raw_operation {
        0 => Operation::None,
        1 => Operation::Register,
        2 => Operation::Send,
        3 => Operation::Unregister,
        4 => Operation::Ack,
        5 => Operation::Receive,
        6 => Operation::Close,
        _ => return Err(decode_fault("Unknown frame kind or operation")),
    };
    let ok = r.flag("Invalid result flag")?;
    let request_id = r.u64()?;
    let address = r.chunk()?;
    let handle = r.chunk()?;
    let reply_address = r.chunk()?;
    let message_id = r.chunk()?;
    let status = r.chunk()?;
    let timeout_ms = r.u64()? as i64;
    let workers = r.u32()?;
    let payload = r.chunk()?;
    let error = if r.flag("Invalid error flag")? {
        Some(r.error(0)?)
    } else {
        None
    };
    if r.pos != body.len() {
        return Err(decode_fault("Trailing bytes in binary frame"));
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
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_binary_command() {
        let mut f = HubFrame::command(Operation::Send, 0x8877665544332211);
        f.address = b"x".to_vec();
        f.payload = vec![0, 255];
        let b = encode_frame(&f).unwrap();
        assert_eq!(
            &b[..16],
            &[
                52, 0, 0, 0, 1, 1, 2, 1, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88
            ]
        );
        assert_eq!(decode_body(&b[4..]).unwrap(), f);
    }
    #[test]
    fn raw_values_and_nested_causes() {
        let e = HubError {
            source: vec![255],
            operation: b"op".to_vec(),
            kind: b"err".to_vec(),
            message: b"msg".to_vec(),
            data: vec![
                HubValue::Integer(i64::MIN),
                HubValue::Blob(vec![0, 255]),
                HubValue::FloatBits(0x7ff8000000000011),
            ],
            causes: vec![],
        };
        let mut f = HubFrame::command(Operation::Send, u64::MAX);
        f.kind = FrameKind::Result;
        f.ok = false;
        let mut parent = e.clone();
        parent.causes.push(e);
        f.error = Some(parent);
        let bytes = encode_body(&f).unwrap();
        assert_eq!(decode_body(&bytes).unwrap(), f);
    }
    #[test]
    fn malformed_frames_fail() {
        let f = HubFrame::command(Operation::Register, 1);
        let b = encode_body(&f).unwrap();
        for n in 0..b.len() {
            assert!(decode_body(&b[..n]).is_err());
        }
        let mut invalid = b.clone();
        invalid[3] = 2;
        assert!(decode_body(&invalid).is_err());
        let mut extra = b;
        extra.push(0);
        assert!(decode_body(&extra).is_err());
    }
    fn empty_error() -> HubError {
        HubError {
            source: vec![],
            operation: vec![],
            kind: vec![],
            message: vec![],
            data: vec![],
            causes: vec![],
        }
    }
    fn expect_encode_error(f: &HubFrame, kind: &str, message: &str) {
        let e = encode_body(f).unwrap_err();
        assert_eq!(e.source.as_str(), Some("message_hub"));
        assert_eq!(e.operation.as_str(), Some("encode_frame"));
        assert_eq!(e.kind.as_str(), Some(kind));
        assert_eq!(e.message.as_str(), Some(message));
        assert!(e.data.is_empty() && e.causes.is_empty());
    }
    #[test]
    fn exact_encoder_field_and_collection_limits() {
        let mut f = HubFrame::command(Operation::Send, 1);
        f.address = vec![0; MAX_FRAME_BYTES + 1];
        expect_encode_error(&f, "protocol_error", "Text too large");
        f.address.clear();
        f.payload = vec![0; MAX_FRAME_BYTES + 1];
        expect_encode_error(&f, "protocol_error", "Payload too large");
        f.payload.clear();
        let mut e = empty_error();
        e.data = vec![HubValue::Array(vec![HubValue::Null; 4097])];
        f.error = Some(e);
        expect_encode_error(&f, "protocol_error", "Error array exceeds limit");
        f.error.as_mut().unwrap().data = vec![HubValue::Object(
            (0..4097u32)
                .map(|n| (n.to_le_bytes().to_vec(), HubValue::Null))
                .collect(),
        )];
        expect_encode_error(&f, "protocol_error", "Error object exceeds limit");
        f.error.as_mut().unwrap().data = vec![HubValue::Null; 4097];
        expect_encode_error(&f, "protocol_error", "Too many error diagnostics or causes");
        f.error.as_mut().unwrap().data.clear();
        f.error.as_mut().unwrap().causes = vec![empty_error(); 4097];
        expect_encode_error(&f, "protocol_error", "Too many error diagnostics or causes");
    }
    #[test]
    fn native_error_precedence_after_aggregate_overflow() {
        let mut f = HubFrame::command(Operation::Send, 1);
        f.payload = vec![0; MAX_FRAME_BYTES];
        expect_encode_error(&f, "invalid_argument", "Binary frame exceeds 16 MiB");
        let mut e = empty_error();
        e.data = vec![HubValue::Array(vec![HubValue::Null; 4097])];
        f.error = Some(e);
        expect_encode_error(&f, "protocol_error", "Error array exceeds limit");
        f.error.as_mut().unwrap().causes = vec![empty_error(); 4097];
        expect_encode_error(&f, "protocol_error", "Too many error diagnostics or causes");
    }
    #[test]
    fn truncated_header_precedes_invalid_kind() {
        let e = decode_body(&[1, 255]).unwrap_err();
        assert_eq!(e.message.as_str(), Some("Truncated binary frame"));
    }
}
